import { step } from "inngest";

import { resumeAfterApproval, executeRun, resumeExecution } from "@/lib/agent/execute";
import { runApprovalSweep } from "@/lib/agent/batch-sweep";
import { persistRunTranscript } from "@/lib/agent/run-persistence";
import { postTaskCompleteCard } from "@/lib/agent/task-complete";
import { notifyFailedRun, notifyRunOutcome } from "@/lib/agent/notifications";
import { resumeGroupParentForChild } from "@/lib/agent/group";
import { appendPerfRunEvent, failRun } from "@/lib/agent/runs";
import { inngest } from "@/lib/inngest/client";
import { agentRunRequested, approvalDecided, canvasRefreshRequested, chatCompleted, runResumed, vaultChanged } from "@/lib/inngest/events";
import { extractMemories } from "@/lib/memory/extract";
import { runReminderTick } from "@/lib/reminders";
import { handleRoutineOutcome, runRoutineTick } from "@/lib/routines/scheduler";
import { supabaseAdmin } from "@/lib/supabase/server";
import { syncVault } from "@/lib/vault/sync";
import { refreshCanvas } from "@/lib/canvases";
import { measurePerf, withPerfScope } from "@/lib/perf";

/**
 * Times a durable Inngest step without changing its name or retry semantics.
 * Run-associated steps are also persisted as `perf` run events; background
 * steps remain structured console traces.
 */
function tracedStep<T>(
  name: string,
  runId: string | null | undefined,
  operation: () => Promise<T> | T,
): Promise<T> {
  return measurePerf(
    "inngest_step",
    name,
    () => withPerfScope({ kind: "inngest_step", runId: runId ?? null, step: name }, operation),
    {
      runId: runId ?? null,
      onComplete: runId ? (event) => appendPerfRunEvent(runId, event) : undefined,
    },
  );
}

/**
 * Optional belt-and-braces keepalive. The primary Supabase keepalive is the
 * GitHub Actions cron in .github/workflows/keepalive.yml (free, does not
 * consume Inngest quota). This one also verifies the service-role key.
 */
export const keepalive = inngest.createFunction(
  {
    id: "system-keepalive",
    retries: 2,
    triggers: { cron: "0 6 * * *" },
  },
  async () => {
    const { error } = await supabaseAdmin().from("threads").select("id").limit(1);
    if (error) {
      throw new Error(`Supabase keepalive failed: ${error.message}`);
    }
    return { ok: true, at: new Date().toISOString() };
  },
);

/**
 * Runs after a conversation finishes: extracts durable memories.
 */
export const chatCompletedFunction = inngest.createFunction(
  {
    id: "chat-completed-memory",
    retries: 2,
    triggers: { event: chatCompleted },
  },
  async ({ event }) => {
    const { userId, threadId } = event.data;

    return await step.run("extract-memories", () =>
      tracedStep("extract-memories", null, () => extractMemories(userId, threadId)),
    );
  },
);

/**
 * Re-indexes the GitHub vault after a push.
 */
export const vaultChangedFunction = inngest.createFunction(
  {
    id: "vault-changed-sync",
    retries: 2,
    // One vault sync at a time (the whole index is rebuilt in one pass).
    concurrency: { limit: 1, key: "'vault-sync'" },
    triggers: { event: vaultChanged },
  },
  async ({ event }) => {
    const { userId } = event.data;

    return await step.run("sync-vault", () => tracedStep("sync-vault", null, () => syncVault(userId)));
  },
);

/**
 * Executes an agent run in durable steps. The graph itself is checkpointed to
 * Postgres after every node, so if the serverless invocation dies mid-run the
 * Inngest retry resumes from the last checkpoint instead of restarting.
 */
export const agentRunFunction = inngest.createFunction(
  {
    id: "agent-run",
    retries: 3,
    triggers: { event: agentRunRequested },
    onFailure: async ({ event, error }) => {
      const data = (event as { data?: { runId?: string } }).data;
      if (data?.runId) {
        await failRun(data.runId, error instanceof Error ? error.message : String(error));
        await notifyFailedRun(data.runId);
      }
    },
  },
  async ({ event }) => {
    const { runId, userId, goal, preferredModel, tz, routineId, groupId, approvalMode } = event.data;

    const result = await step.run("execute-agent-graph", () =>
      tracedStep("execute-agent-graph", runId, () =>
        executeRun({
          runId,
          userId,
          goal,
          preferredModel,
          tz,
          approvalMode,
          ...(groupId ? { groupId } : {}),
        }),
      ),
    );

    // The answer is already stored on the run row. This separate, idempotent
    // step writes the visible transcript row and retries on a database
    // failure — retrying the graph instead would repeat its external side
    // effects. Group, child and routine runs own their own transcript rows,
    // so this step is a no-op for them.
    if (result.status === "succeeded") {
      await step.run("persist-run-transcript", () =>
        tracedStep("persist-run-transcript", runId, () => persistRunTranscript(runId)),
      );
    }

    // The completion card of a finished work task (Phase 3A). A no-op for a
    // run without a task, and idempotent — the card's message id is derived
    // from the run id.
    if (result.status === "succeeded" || result.status === "failed") {
      await step.run("post-task-complete", () =>
        tracedStep("post-task-complete", runId, () => postTaskCompleteCard(runId)),
      );
    }

    // A routine run books its own outcome (result posted in the thread,
    // failure streak, auto-pause after three failures).
    if (routineId) {
      await step.run("record-routine-outcome", () =>
        tracedStep("record-routine-outcome", runId, () =>
          handleRoutineOutcome(runId, result.status),
        ),
      );
    } else if (result.status === "succeeded" || result.status === "failed") {
      await step.run("notify-run-outcome", () =>
        tracedStep("notify-run-outcome", runId, () =>
          notifyRunOutcome({
            runId,
            userId,
            status: result.status as "succeeded" | "failed",
            result: result.result,
          }),
        ),
      );
    }

    return result;
  },
);

/**
 * Resumes a run parked on an approval decision (LangGraph interrupt →
 * Command({ resume })). The graph continues from the tool gate.
 */
export const approvalResumeFunction = inngest.createFunction(
  {
    id: "approval-resume",
    retries: 3,
    triggers: { event: approvalDecided },
    onFailure: async ({ event, error }) => {
      const data = (event as { data?: { runId?: string } }).data;
      if (data?.runId) {
        await failRun(data.runId, error instanceof Error ? error.message : String(error));
        await notifyFailedRun(data.runId);
      }
    },
  },
  async ({ event }) => {
    const { runId, userId } = event.data;

    const result = await step.run("resume-agent-graph", () =>
      tracedStep("resume-agent-graph", runId, () => resumeAfterApproval({ runId, userId })),
    );

    // Same contract as the initial run: the answer lives on the run row and
    // the visible transcript row is written by an idempotent, retryable step.
    if (result.status === "succeeded") {
      await step.run("persist-run-transcript", () =>
        tracedStep("persist-run-transcript", runId, () => persistRunTranscript(runId)),
      );
    }

    // The completion card of a finished work task (Phase 3A) — a run that
    // only finishes after an approval decision still gets its card.
    if (result.status === "succeeded" || result.status === "failed") {
      await step.run("post-task-complete", () =>
        tracedStep("post-task-complete", runId, () => postTaskCompleteCard(runId)),
      );
    }

    if (result.status === "succeeded" || result.status === "failed") {
      await step.run("notify-run-outcome", () =>
        tracedStep("notify-run-outcome", runId, () =>
          notifyRunOutcome({ runId, userId, status: result.status as "succeeded" | "failed", result: result.result }),
        ),
      );
    }

    // A group member's approval belongs to the child run. Once that child
    // finishes, resume the parked parent group graph so it can route or
    // finalize with the member's result.
    if (result.status !== "awaiting_approval" && result.status !== "paused") {
      const parentResult = await step.run("resume-group-parent", () =>
        tracedStep("resume-group-parent", runId, () =>
          resumeGroupParentForChild(runId, userId),
        ),
      );
      if (parentResult?.status === "succeeded" || parentResult?.status === "failed") {
        const { data: child } = await supabaseAdmin()
          .from("agent_runs")
          .select("parent_run_id")
          .eq("id", runId)
          .eq("user_id", userId)
          .maybeSingle();
        if (child?.parent_run_id) {
          await step.run("notify-group-parent-outcome", () =>
            tracedStep("notify-group-parent-outcome", child.parent_run_id, () =>
              notifyRunOutcome({
                runId: child.parent_run_id,
                userId,
                status: parentResult.status as "succeeded" | "failed",
                result: parentResult.result,
              }),
            ),
          );
        }
      }
    }

    return result;
  },
);

/**
 * Resumes a paused run (POST /api/runs/:id/resume, agent wake): the graph
 * continues from its checkpoint via `invoke(null)` — the node that hit the
 * pause boundary re-runs, everything before it is replayed from the
 * checkpointer. Idempotent when the run is no longer paused.
 */
export const runResumeFunction = inngest.createFunction(
  {
    id: "run-resume",
    retries: 3,
    triggers: { event: runResumed },
    onFailure: async ({ event, error }) => {
      const data = (event as { data?: { runId?: string } }).data;
      if (data?.runId) {
        await failRun(data.runId, error instanceof Error ? error.message : String(error));
        await notifyFailedRun(data.runId);
      }
    },
  },
  async ({ event }) => {
    const { runId, userId } = event.data;

    const result = await step.run("resume-paused-graph", () =>
      tracedStep("resume-paused-graph", runId, () => resumeExecution({ runId, userId })),
    );
    if (result.status === "succeeded") {
      await step.run("persist-run-transcript", () =>
        tracedStep("persist-run-transcript", runId, () => persistRunTranscript(runId)),
      );
    }
    if (result.status === "succeeded" || result.status === "failed") {
      await step.run("notify-run-outcome", () =>
        tracedStep("notify-run-outcome", runId, () =>
          notifyRunOutcome({ runId, userId, status: result.status as "succeeded" | "failed", result: result.result }),
        ),
      );
    }
    return result;
  },
);

/**
 * Re-runs the data sources of every data-bound canvas (no LLM) so the
 * dashboards stay current. Daily cron per API_SPEC.md section 7.
 */
export const canvasRefreshFunction = inngest.createFunction(
  {
    id: "canvas-refresh",
    retries: 2,
    triggers: { cron: "10 6 * * *" },
  },
  async () => {
    const { data, error } = await supabaseAdmin()
      .from("canvases")
      .select("id, user_id, title, spec, data_sources, version, created_by_run, created_at, updated_at")
      .not("data_sources", "eq", "[]")
      .limit(200);

    if (error || !data) {
      return { refreshed: 0, failed: 0 };
    }

    let refreshed = 0;
    let failed = 0;
    for (const canvas of data) {
      try {
        await step.run(`refresh-canvas-${canvas.id}`, async () =>
          tracedStep(`refresh-canvas-${canvas.id}`, null, () =>
            refreshCanvas(canvas.user_id, canvas as Parameters<typeof refreshCanvas>[1]),
          ),
        );
        refreshed += 1;
      } catch {
        failed += 1;
      }
    }

    return { refreshed, failed };
  },
);

/**
 * Daily MCP marketplace sync: health-checks every connected integration,
 * re-runs the handshake (which also lazily refreshes expiring OAuth tokens
 * via getFreshAccessToken → auth()), and re-discovers tools so schema drift
 * is picked up. Batched at 25 connections per run (single-user product).
 *
 * Approval resume for MCP tools needs NO separate function: they reuse the
 * shared `approvals` table + approval/decided → approval-resume path.
 */
export const mcpSyncFunction = inngest.createFunction(
  {
    id: "mcp-sync",
    retries: 2,
    triggers: { cron: "30 4 * * *" },
    // Never overlap syncs (they write the same tool catalog rows).
    concurrency: { limit: 1 },
  },
  async () => {
    const { data: connections, error } = await supabaseAdmin()
      .from("user_mcp_connections")
      .select("id, user_id, mcp_server_id, status, metadata")
      .eq("status", "connected")
      .limit(25);

    if (error || !connections?.length) {
      return { checked: 0, ok: 0, failed: 0 };
    }

    let ok = 0;
    let failed = 0;

    for (const connection of connections) {
      try {
        await step.run(`mcp-sync-${connection.id}`, async () =>
          tracedStep(`mcp-sync-${connection.id}`, null, async () => {
            const { refreshProvider } = await import("@/lib/mcp/providers");
            await refreshProvider({
              userId: connection.user_id as string,
              connectionId: connection.id as string,
            });
          }),
        );
        ok += 1;
      } catch (syncError) {
        failed += 1;
        const { redactSecrets } = await import("@/lib/mcp/security/redact-secrets");
        const message = redactSecrets(
          syncError instanceof Error ? syncError.message : String(syncError),
        );
        const needsReconnect = /\b(401|403|unauthorized|invalid_grant|expired|reconnect)\b/i.test(
          message,
        );
        await supabaseAdmin()
          .from("user_mcp_connections")
          .update({
            status: needsReconnect ? "expired" : "error",
            last_checked_at: new Date().toISOString(),
            metadata: {
              ...((connection.metadata as Record<string, unknown>) ?? {}),
              lastError: message.slice(0, 300),
              lastErrorAt: new Date().toISOString(),
            },
          })
          .eq("id", connection.id);
      }
    }

    return { checked: connections.length, ok, failed };
  },
);

/**
 * Fires due task/event reminders (Phase 9). Runs every minute; the
 * reminder_log's unique key makes a repeated tick a no-op, so a reminder
 * is never pushed twice.
 */
export const reminderTickFunction = inngest.createFunction(
  {
    id: "reminder-tick",
    retries: 2,
    triggers: { cron: "* * * * *" },
  },
  async () => {
    const result = await step.run("send-reminders", () =>
      tracedStep("send-reminders", null, () => runReminderTick()),
    );
    return result;
  },
);

/**
 * Fires due routines (Phase 10). One cron for every routine — never one cron
 * per routine. The unique (routine_id, scheduled_for) index on agent_runs
 * makes a repeated tick a no-op for an occurrence that already fired.
 */
export const routineTickFunction = inngest.createFunction(
  {
    id: "routine-tick",
    retries: 2,
    triggers: { cron: "* * * * *" },
  },
  async () => {
    const result = await step.run("fire-routines", () =>
      tracedStep("fire-routines", null, () => runRoutineTick()),
    );
    return result;
  },
);

/**
 * The batch expiry sweep (follow-up step 2). One cron for every batch —
 * never one per item: a batch nobody decided within its 24 h TTL closes
 * (expired = denied) and its parked parent resumes through the ordinary
 * `approval/decided` path, so a forgotten card can never park a run forever.
 * Idempotent: the run claim lets exactly one tick (or one human decision)
 * resume a given run.
 */
export const approvalSweepFunction = inngest.createFunction(
  {
    id: "approval-sweep",
    retries: 2,
    triggers: { cron: "*/5 * * * *" },
    // Never two sweeps at once — the run claim makes overlap safe anyway.
    concurrency: { limit: 1 },
  },
  async () => {
    const result = await step.run("sweep-batches", () =>
      tracedStep("sweep-batches", null, () => runApprovalSweep()),
    );
    return result;
  },
);

export const functions = [
  keepalive,
  chatCompletedFunction,
  vaultChangedFunction,
  agentRunFunction,
  approvalResumeFunction,
  runResumeFunction,
  canvasRefreshFunction,
  mcpSyncFunction,
  reminderTickFunction,
  routineTickFunction,
  approvalSweepFunction,
];
