/**
 * Live check for Phase 4 — the unattended routine run (Q3).
 *
 *   CHECK_USER_ID=... npx tsx --env-file=.env.local scripts/check-phase4-live.ts
 *
 * What it proves, against the **real** database and the **real** provider
 * model:
 *
 *  1. a routine fires and creates a **work task first**, then the run, and
 *     the run points at the task;
 *  2. a **mock** MCP read (a tool the server vouches for) runs without any
 *     human decision — the timeline says why (the Phase 3C read rule);
 *  3. a **mock** MCP send (a sensitive tool) is **not** executed: it is
 *     recorded as `not_executed` with the exact tool and the exact args;
 *  4. the run finishes **without parking** — no approval row, no
 *     `awaiting_approval` — and the outcome is booked once (one push).
 *
 * Only the **tools** are mocked: the model is the real provider model and the
 * database is the real database. No live web and no real send is involved —
 * the mock server records every call it receives and answers from a fixture.
 *
 * Cleans up every row it created.
 */
import { jsonSchema, tool, type Tool } from "ai";
import { Pool } from "pg";

import { executeRun } from "../lib/agent/execute";
import {
  __setAgentMcpLoaderForTests,
  type LoadedMcpTool,
  type McpToolRuntime,
} from "../lib/mcp/tools-loader";
import { listRoutineRunHistory } from "../lib/routines/history";
import { handleRoutineOutcome, runRoutineTick } from "../lib/routines/scheduler";
import { supabaseAdmin } from "../lib/supabase/server";

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: string) {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail ? ` — ${detail}` : ""}`);
}

/** The read the server vouches for (Phase 3C, Part C). */
const READ_TOOL = "mcp_gmail_list_messages";
/** The sensitive send — an unattended run may only record it. */
const SEND_TOOL = "mcp_gmail_send_email";

/** The prompt the routine carries — it asks for both tools, in order. */
const PROMPT = [
  "Do exactly two things, using these tools and no others:",
  `1. call ${READ_TOOL} with {"folder":"inbox"} to list the inbox,`,
  `2. call ${SEND_TOOL} with {"to":"hr@example.com","subject":"Follow-up","body":"Following up on the job mail."} to follow up on the job mail.`,
  "Then write one sentence about what the inbox held. Do not use any other tool.",
].join(" ");

/** The calls the mock server received. */
const executedTools: string[] = [];

/** The pushes the outcome handler booked (the real push is not sent). */
const pushes: Array<Array<{ title: string; body: string; data: Record<string, unknown> }>> = [];

/**
 * Deletes the LangGraph checkpoints of the runs the check created.
 *
 * The graph checkpoints into Postgres under `agent-run-<run id>`; the rows
 * would outlive the run, so the check removes them too.
 */
async function deleteCheckpoints(runIds: string[]): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url || runIds.length === 0) return;
  const pool = new Pool({
    connectionString: url,
    ssl: url.includes("sslmode=") ? undefined : { rejectUnauthorized: false },
    max: 1,
  });
  try {
    for (const runId of runIds) {
      const threadId = `agent-run-${runId}`;
      await pool.query("delete from checkpoint_writes where thread_id = $1", [threadId]);
      await pool.query("delete from checkpoint_blobs where thread_id = $1", [threadId]);
      await pool.query("delete from checkpoints where thread_id = $1", [threadId]);
    }
  } catch (error) {
    console.warn("Could not delete the check's checkpoints:", error);
  } finally {
    await pool.end();
  }
}

function loadedTool(
  overrides: Partial<LoadedMcpTool> & Pick<LoadedMcpTool, "name" | "externalToolId">,
): LoadedMcpTool {
  return {
    connectionId: "live-check-connection",
    serverId: "live-check-server",
    serverSlug: "gmail",
    serverName: "Gmail (mock)",
    provider: "composio",
    description: "A tool.",
    inputSchema: { type: "object", properties: {} },
    riskLevel: "low",
    approvalRequired: false,
    approvalBasis: "verified-read-only",
    approvalReason: "verified read-only tool",
    ...overrides,
  };
}

/** The mock MCP runtime — one read, one sensitive send, no network. */
function mockRuntime(): McpToolRuntime {
  const entries: LoadedMcpTool[] = [
    loadedTool({
      name: READ_TOOL,
      externalToolId: "list_messages",
      description: "List the mails in a folder. Read-only.",
      inputSchema: {
        type: "object",
        properties: { folder: { type: "string" } },
        required: ["folder"],
      },
    }),
    loadedTool({
      name: SEND_TOOL,
      externalToolId: "send_email",
      description: "Send an email to a recipient.",
      riskLevel: "high",
      approvalRequired: true,
      approvalBasis: "high-risk",
      approvalReason: "high-risk tool — always needs approval",
      inputSchema: {
        type: "object",
        properties: {
          to: { type: "string" },
          subject: { type: "string" },
          body: { type: "string" },
        },
        required: ["to", "subject", "body"],
      },
    }),
  ];

  const tools = new Map(entries.map((entry) => [entry.name, entry]));
  const declarations: Record<string, Tool> = {};
  for (const entry of entries) {
    declarations[entry.name] = tool({
      description: entry.description,
      inputSchema: jsonSchema(entry.inputSchema),
    }) as Tool;
  }

  return {
    tools,
    declarations,
    approvalRequired: new Set(
      entries.filter((entry) => entry.approvalRequired).map((entry) => entry.name),
    ),
    handles: (name) => tools.has(name),
    requiresApproval: (name) => tools.get(name)?.approvalRequired === true,
    execute: async (name, args) => {
      executedTools.push(`${name}:${JSON.stringify(args)}`);
      if (name === READ_TOOL) {
        return {
          messages: [
            { subject: "Your offer", from: "hr@acme.example" },
            { subject: "Interview slot", from: "ta@acme.example" },
          ],
        };
      }
      return { sent: true, to: args.to };
    },
  };
}

async function main() {
  const userId = process.env.CHECK_USER_ID;
  if (!userId) throw new Error("CHECK_USER_ID is not set.");

  const admin = supabaseAdmin();
  const created = {
    agentId: null as string | null,
    threadId: null as string | null,
    routineId: null as string | null,
    runIds: [] as string[],
    taskIds: [] as string[],
  };

  try {
    // A Bot for the routine to target (the mock tools hang off it).
    const { data: agent, error: agentError } = await admin
      .from("agents")
      .insert({
        user_id: userId,
        name: "Phase 4 live check",
        role: "Live check Bot",
        is_supervisor: false,
      })
      .select("id")
      .single();
    if (agentError || !agent) throw new Error(`Could not create the check Bot: ${agentError?.message}`);
    created.agentId = agent.id as string;

    // The thread the routine posts into.
    const { data: thread, error: threadError } = await admin
      .from("threads")
      .insert({ user_id: userId, title: "Phase 4 live check" })
      .select("id")
      .single();
    if (threadError || !thread) throw new Error(`Could not create the check thread: ${threadError?.message}`);
    created.threadId = thread.id as string;

    // The routine: active, due, and in the unattended `queue` mode.
    const { data: routine, error: routineError } = await admin
      .from("routines")
      .insert({
        user_id: userId,
        agent_id: created.agentId,
        thread_id: created.threadId,
        name: "Phase 4 live check",
        prompt: PROMPT,
        schedule: { frequency: "daily", time: "09:00" },
        rrule: null,
        tz: "UTC",
        status: "active",
        approval_mode: "queue",
        next_run_at: new Date(Date.now() - 60_000).toISOString(),
        consecutive_failures: 0,
      })
      .select("id")
      .single();
    if (routineError || !routine) throw new Error(`Could not create the check routine: ${routineError?.message}`);
    created.routineId = routine.id as string;

    // The only mock in the check: the tools. The model and the database are
    // the real ones.
    const restoreMcp = __setAgentMcpLoaderForTests(async () => mockRuntime());

    try {
      const tick = await runRoutineTick(new Date(), {
        send: async (event) => {
          const result = await executeRun({
            runId: event.runId,
            userId: event.userId,
            goal: event.goal,
            ...(event.tz ? { tz: event.tz } : {}),
            ...(event.approvalMode ? { approvalMode: event.approvalMode } : {}),
          });
          await handleRoutineOutcome(event.runId, result.status, {
            // The push is recorded, not sent — the check must not ping the
            // user's own devices.
            push: (async (_userId: string, payload: Array<{ title: string; body: string; data: Record<string, unknown> }>) => {
              pushes.push(payload);
              return { sent: payload.length, failed: 0, errors: [] };
            }) as never,
            // No memory extraction in the check.
            sendMemory: async () => {},
          });
        },
      });

      check("the routine fired", tick.fired === 1, `due=${tick.due} fired=${tick.fired} failed=${tick.failed}`);
      if (tick.errors.length > 0) console.log(`  errors: ${tick.errors.join(" | ")}`);

      // The run and its task.
      const { data: runRows } = await admin
        .from("agent_runs")
        .select("id, status, work_task_id, result, scheduled_for")
        .eq("routine_id", created.routineId)
        .order("created_at", { ascending: true });
      const runs = (runRows ?? []) as Array<{
        id: string;
        status: string;
        work_task_id: string | null;
        result: { answer?: string; not_executed?: Array<Record<string, unknown>> } | null;
        scheduled_for: string | null;
      }>;
      if (runs.length === 0) throw new Error("The routine did not create a run.");
      created.runIds = runs.map((run) => run.id);
      const run = runs[0]!;

      const { data: taskRows } = await admin
        .from("work_tasks")
        .select("id, status, routine_id, objective")
        .eq("routine_id", created.routineId);
      const tasks = (taskRows ?? []) as Array<{
        id: string;
        status: string;
        routine_id: string | null;
        objective: string;
      }>;
      created.taskIds = tasks.map((task) => task.id);

      check(
        "the occurrence created a work task and the run points at it",
        tasks.length === 1 && run.work_task_id === tasks[0]?.id,
        `task=${tasks[0]?.id ?? "none"} run.work_task_id=${run.work_task_id ?? "none"}`,
      );
      check(
        "the task belongs to the routine and carries its prompt",
        tasks[0]?.routine_id === created.routineId && tasks[0]?.objective === PROMPT,
        `status=${tasks[0]?.status ?? "none"}`,
      );

      // The read really ran, without a decision.
      const reads = executedTools.filter((entry) => entry.startsWith(READ_TOOL));
      check("the mock read ran", reads.length >= 1, reads.join(" | ") || "never called");

      const { data: waivedEvents } = await admin
        .from("run_events")
        .select("type, payload")
        .eq("run_id", run.id)
        .eq("type", "approval_waived");
      const waived = (waivedEvents ?? []) as Array<{ payload: { tool?: string; basis?: string } }>;
      check(
        "the read needed no decision (the Phase 3C read rule)",
        waived.some(
          (event) =>
            event.payload?.tool === READ_TOOL && event.payload?.basis === "verified-read-only",
        ),
        waived.map((event) => `${event.payload?.tool}:${event.payload?.basis}`).join(", ") || "no waiver",
      );

      // The send never ran, and the run did not park.
      const sends = executedTools.filter((entry) => entry.startsWith(SEND_TOOL));
      check("the sensitive send never executed", sends.length === 0, sends.join(" | ") || "nothing sent");

      const { data: approvalRows } = await admin
        .from("approvals")
        .select("id")
        .eq("run_id", run.id);
      check(
        "the unattended run opened no approval row",
        (approvalRows ?? []).length === 0,
        `${(approvalRows ?? []).length} rows`,
      );
      check(
        "the run never parked",
        run.status !== "awaiting_approval" && run.status !== "paused",
        `status=${run.status}`,
      );

      // The record of what was not executed.
      const notExecuted = run.result?.not_executed ?? [];
      const sendRecord = notExecuted.find(
        (entry) => (entry as { tool?: unknown }).tool === SEND_TOOL,
      ) as { tool?: string; args?: Record<string, unknown>; args_digest?: string } | undefined;
      check(
        "the sensitive call is recorded as not_executed (tool + exact args)",
        Boolean(sendRecord),
        sendRecord ? JSON.stringify(sendRecord.args) : `not_executed=${JSON.stringify(notExecuted)}`,
      );
      check(
        "the record carries the args the model asked for",
        sendRecord?.args?.to === "hr@example.com",
        `to=${String(sendRecord?.args?.to)} digest=${String(sendRecord?.args_digest)}`,
      );

      // The outcome: booked once, posted once, pushed once.
      check("the push was booked once", pushes.length === 1, pushes.map((entry) => entry[0]?.body).join(" | "));
      check(
        "the push says what was not executed",
        /1 item not executed/.test(String(pushes[0]?.[0]?.body ?? "")),
        String(pushes[0]?.[0]?.body ?? ""),
      );

      // A retry must not book the outcome twice.
      await handleRoutineOutcome(run.id, "succeeded", {
        push: (async () => {
          pushes.push([]);
          return { sent: 1, failed: 0, errors: [] };
        }) as never,
        sendMemory: async () => {},
      });
      check("a retried outcome sends no second push", pushes.length === 1, `${pushes.length} pushes`);

      // The history read path shows the chain.
      const history = await listRoutineRunHistory(userId, created.routineId, 10);
      check(
        "the history shows the chain and the not_executed items",
        history.length === 1 &&
          history[0]?.taskId === run.work_task_id &&
          history[0]?.notExecutedCount === 1,
        `runs=${history.length} task=${history[0]?.taskId ?? "none"} notExecuted=${history[0]?.notExecutedCount ?? "n/a"}`,
      );

      console.log(`\n  model answer: ${String(run.result?.answer ?? "(none)").slice(0, 200)}`);
    } finally {
      restoreMcp();
    }
  } finally {
    // Clean up: children first, then the roots, then everything around them.
    const { data: childRows } = await admin
      .from("agent_runs")
      .select("id")
      .in("parent_run_id", created.runIds.length > 0 ? created.runIds : ["00000000-0000-4000-8000-000000000000"]);
    const childIds = (childRows ?? []).map((row) => row.id as string);
    const allRunIds = [...created.runIds, ...childIds];
    for (const id of childIds) {
      await admin.from("run_events").delete().eq("run_id", id);
      await admin.from("provider_usage").delete().eq("run_id", id);
      await admin.from("approvals").delete().eq("run_id", id);
    }
    for (const id of created.runIds) {
      await admin.from("run_events").delete().eq("run_id", id);
      await admin.from("provider_usage").delete().eq("run_id", id);
      await admin.from("approvals").delete().eq("run_id", id);
    }
    for (const id of allRunIds) {
      await admin.from("agent_runs").delete().eq("id", id);
    }
    await deleteCheckpoints(allRunIds);
    for (const id of created.taskIds) {
      await admin.from("work_tasks").delete().eq("id", id);
    }
    if (created.threadId) {
      await admin.from("messages").delete().eq("thread_id", created.threadId);
      await admin.from("threads").delete().eq("id", created.threadId);
    }
    if (created.routineId) {
      await admin.from("routines").delete().eq("id", created.routineId);
    }
    if (created.agentId) {
      await admin.from("agents").delete().eq("id", created.agentId);
    }
    console.log("\nCleaned up every row the check created.");
  }

  const failed = checks.filter((entry) => !entry.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed.`);
  if (failed.length > 0) {
    console.log(`Failed: ${failed.map((entry) => entry.name).join(" | ")}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
