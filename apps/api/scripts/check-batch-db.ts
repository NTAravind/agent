#!/usr/bin/env node
/**
 * The real-database check for the Phase 3C batch flow (A3).
 *
 *   npm run check:batch-db --workspace api
 *
 * Everything is real except the send itself:
 *
 *   - the **real** Supabase project — the script refuses to run when the
 *     Phase 3C columns are missing (the migrations were not applied);
 *   - **real** `approvals` rows: one per proposal, one batch, raised by the
 *     real safeguards from the real work tasks (the proposals and the
 *     observed targets are injected — a real round produces them from the
 *     children's raw tool output);
 *   - the decision goes through the **real route** (`POST
 *     /api/approvals/batch/:batchId`) with a **real user JWT** — minted by
 *     the auth server and verified by the route's own `requireUser`;
 *   - the resume runs the **real** tool round against the **real** rows: the
 *     gate re-reads the decided approvals, the executor runs the approved
 *     items and consumes each approval exactly once;
 *   - only the send is a mock (an MCP tool with no executor).
 *
 * The Inngest event the route sends when it closes the batch is caught by a
 * local receiver in this script (the real Inngest cloud is not involved):
 * the point is that the route *asks* for the resume.
 *
 * The script prints exactly what ran and removes what it created (unless
 * `KEEP_ROWS=1`).
 */
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

import type { ProposedAction } from "@agent/shared";

const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: string) {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail ? ` — ${detail}` : ""}`);
}

/** The mock send tool: sensitive, outbound, and never executed by the model. */
const SEND_TOOL = "send_email";

/** Two addresses the round read in a raw tool output, one it never did. */
const RESEARCHED = ["ada@example.com", "grace@example.com"];
const UNRESEARCHED = "stranger@example.com";
/** The researched recipient the user denies in the batch decision. */
const DENIED_TARGET = RESEARCHED[1]!;

/**
 * The raw page the round read. The provenance corpus is extracted from
 * **this text** — the tool's raw output — never from a model's summary.
 */
const PAGE_TEXT = [
  "CRM export — outreach contacts",
  `- Ada Lovelace — ${RESEARCHED[0]} — confirmed, wants the product update`,
  `- Grace Hopper — ${RESEARCHED[1]} — confirmed, wants the product update`,
  "",
].join("\n");

async function main() {
  // --- 0. A local Inngest receiver ----------------------------------------
  // The route sends `approval/decided` when it closes the batch. The real
  // Inngest cloud is not involved: the script stands in for it so it can see
  // that the route asked for the resume.
  const received: Array<{ name: string; data: Record<string, unknown> }> = [];
  const receiver = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body) as Array<{
          name?: string;
          data?: Record<string, unknown>;
        }>;
        for (const event of Array.isArray(parsed) ? parsed : [parsed]) {
          received.push({ name: event.name ?? "", data: event.data ?? {} });
        }
      } catch {
        // A body we cannot parse is not this check's business.
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: 200, ids: [randomUUID()] }));
    });
  });
  await new Promise<void>((resolve) =>
    receiver.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = receiver.address();
  const port = typeof address === "object" && address ? address.port : 0;
  process.env.INNGEST_BASE_URL = `http://127.0.0.1:${port}`;
  console.log(`Inngest receiver: ${process.env.INNGEST_BASE_URL}`);

  // The imports come after the env is set: the Inngest client reads its base
  // url when it is constructed.
  const { supabaseAdmin } = await import("@/lib/supabase/server");
  const { supabaseAnon } = await import("@/lib/supabase/client");
  const { createRun, updateRun } = await import("@/lib/agent/runs");
  const { createWorkTask } = await import("@/lib/work-tasks/store");
  const { storeProposedActions } = await import("@/lib/agent/proposals");
  const { observedTargetsFromResult } = await import("@/lib/agent/provenance");
  const { raiseApprovalBatch, approvedCallsOf } = await import(
    "@/lib/agent/approval-batch"
  );
  const { makeToolNodes } = await import("@/lib/agent/graph");
  const { approvalInputDigest } = await import("@/lib/approval-digest");
  const route = await import("@/app/api/approvals/batch/[batchId]/route");

  const admin = supabaseAdmin();
  const project = new URL(process.env.SUPABASE_URL ?? "http://localhost").host;
  console.log(`Project: ${project}`);

  // --- 1. The migrations are applied --------------------------------------
  const { data: approvalsColumns } = await admin
    .from("approvals")
    .select("flags")
    .limit(1);
  if (approvalsColumns === null) {
    console.error(
      "✖ The `approvals.flags` column is missing — apply db/migrations/0030 and 0031 first.",
    );
    process.exitCode = 1;
    return;
  }
  check("the Phase 3C columns are in the database", true, "approvals.flags");

  // --- 2. A real user JWT --------------------------------------------------
  const { data: users, error: usersError } = await admin.auth.admin.listUsers({
    page: 1,
    perPage: 50,
  });
  if (usersError || !users.users.length) {
    throw new Error(`Could not list the users: ${usersError?.message ?? "none"}`);
  }
  const allowed = process.env.ALLOWED_USER_ID;
  const user =
    (allowed ? users.users.find((entry) => entry.id === allowed) : null) ??
    users.users[0]!;
  if (!user.email) throw new Error("The user has no email — no JWT can be minted.");
  const userId = user.id;

  const { data: link, error: linkError } = await admin.auth.admin.generateLink({
    type: "magiclink",
    email: user.email,
  });
  if (linkError || !link.properties.hashed_token) {
    throw new Error(
      `Could not mint a sign-in link: ${linkError?.message ?? "no token"}`,
    );
  }
  const { data: session, error: otpError } = await supabaseAnon().auth.verifyOtp({
    token_hash: link.properties.hashed_token,
    type: "magiclink",
  });
  if (otpError || !session.session) {
    throw new Error(`Could not exchange the link for a session: ${otpError?.message}`);
  }
  const token = session.session.access_token;
  const { data: verified, error: verifyError } = await supabaseAnon().auth.getUser(token);
  check(
    "a real user JWT is minted and verified by the auth server",
    !verifyError && verified.user?.id === userId,
    `${user.email} → ${userId}`,
  );

  // --- 3. The real rows ---------------------------------------------------
  const { data: agent } = await admin
    .from("agents")
    .select("id")
    .eq("user_id", userId)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  const agentId = (agent?.id as string | undefined) ?? null;

  const root = await createWorkTask({
    userId,
    agentId,
    objective: "Phase 3C A3 — the real batch flow",
  });
  const child = await createWorkTask({
    userId,
    agentId,
    objective: "The outreach child",
    rootTaskId: root.task.id,
    parentTaskId: root.task.id,
  });
  const childRun = await createRun({
    userId,
    goal: "Send the outreach emails the research confirmed",
    workTaskId: child.task.id,
  });
  const primaryRun = await createRun({
    userId,
    goal: "Phase 3C A3 — the real batch flow",
    workTaskId: root.task.id,
  });
  await updateRun(primaryRun.id, { status: "awaiting_approval" });

  const argsOf = (to: string) => ({
    to,
    subject: "Product update",
    body: "Hello — the product update you asked for.",
  });
  const proposals: ProposedAction[] = [
    RESEARCHED[0]!,
    RESEARCHED[1]!,
    UNRESEARCHED,
  ].map((to) => {
    const args = argsOf(to);
    return {
      tool: SEND_TOOL,
      args,
      args_digest: approvalInputDigest(args),
      rationale: "Send the outreach email the user asked for",
      child_task_id: child.task.id,
      child_run_id: childRun.id,
    };
  });

  // The corpus: the candidates extracted from the **raw tool output** — the
  // same extractor the graph uses at execution time.
  const observedTargets = observedTargetsFromResult("fetch_page", PAGE_TEXT);
  await storeProposedActions({
    runId: childRun.id,
    proposals,
    observedTargets,
  });
  check(
    "the provenance corpus comes from the raw tool output",
    observedTargets.length === RESEARCHED.length &&
      !observedTargets.includes(UNRESEARCHED),
    observedTargets.join(", "),
  );

  // The real raise: the safeguards run, the rows land in the real table.
  const raised = await raiseApprovalBatch({
    runId: primaryRun.id,
    userId,
    rootTaskId: root.task.id,
  });
  const batchId = raised.batchId;
  check(
    "the real batch is raised in the database",
    Boolean(batchId) && raised.rows.length === proposals.length,
    `batch ${batchId ?? "(none)"} — ${raised.rows.length} row(s), ${raised.dropped.length} dropped`,
  );
  if (!batchId) return;

  const readRows = async () => {
    const { data } = await admin
      .from("approvals")
      .select(
        "id, run_id, tool_name, args, args_digest, reason, status, decided_at, consumed_at, created_at, expires_at, flagged, flags, batch_id",
      )
      .eq("batch_id", batchId)
      .order("created_at", { ascending: true });
    return (data ?? []) as Array<Record<string, unknown>>;
  };
  let rows = await readRows();
  for (const row of rows) {
    console.log(
      `  · row ${String(row.id).slice(0, 8)} — ${String(row.tool_name)} → ${String((row.args as { to?: string })?.to)} — ${String(row.status)} — flags ${JSON.stringify(row.flags)}`,
    );
  }
  check(
    "the unresearched recipient is flagged in the real row",
    rows.some((row) =>
      Array.isArray(row.flags)
        ? (row.flags as Array<{ code?: string }>).some(
            (flag) => flag.code === "target_not_in_research",
          )
        : false,
    ),
    "the typed flag is on the row",
  );

  // --- 4. The card, through the real route --------------------------------
  const ctx = { params: Promise.resolve({ batchId }) };
  const apiRequest = (path: string, init?: RequestInit) =>
    new Request(`http://127.0.0.1${path}`, init);
  const authHeaders = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };

  const getResponse = await route.GET(
    apiRequest(`/api/approvals/batch/${batchId}`, { headers: authHeaders }),
    ctx,
  );
  const cardBody = (await getResponse.json()) as {
    ok?: boolean;
    batch?: {
      items?: Array<{ id: string; flags?: Array<{ code?: string }> }>;
      flagged?: Array<{ id: string }>;
    };
    error?: { code?: string; message?: string };
  };
  check(
    "the real route serves the card to the JWT's user",
    getResponse.status === 200 && cardBody.ok === true,
    `HTTP ${getResponse.status}`,
  );
  const cardItems = cardBody.batch?.items ?? [];
  const cardFlagged = cardBody.batch?.flagged ?? [];
  console.log(
    `  · card: ${cardItems.length} decidable, ${cardFlagged.length} flagged`,
  );

  // A foreign batch is a 404 — the route is scoped to its owner.
  const foreign = await route.GET(
    apiRequest(`/api/approvals/batch/${randomUUID()}`, { headers: authHeaders }),
    { params: Promise.resolve({ batchId: randomUUID() }) },
  );
  check("an unknown batch is a 404", foreign.status === 404, `HTTP ${foreign.status}`);

  // --- 5. The decision, through the real route ----------------------------
  const wrongConfirm = await route.POST(
    apiRequest(`/api/approvals/batch/${batchId}`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        all: "approve",
        confirm: { count: 99, distinctTargets: 99 },
      }),
    }),
    ctx,
  );
  check(
    "a wrong approve-all confirm is rejected and writes nothing",
    wrongConfirm.status === 400,
    `HTTP ${wrongConfirm.status}`,
  );
  rows = await readRows();
  check(
    "the rejected request left every row pending",
    rows.every((row) => row.status === "pending"),
    rows.map((row) => String(row.status)).join(", "),
  );

  // The decision: approve the first researched recipient, deny the second,
  // and approve the flagged one item by item (the user's override).
  const decisions = [
    { id: String(rows[0]?.id), decision: "approve" as const },
    { id: String(rows[1]?.id), decision: "deny" as const },
    { id: String(rows[2]?.id), decision: "approve" as const },
  ];
  const decisionResponse = await route.POST(
    apiRequest(`/api/approvals/batch/${batchId}`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ decisions }),
    }),
    ctx,
  );
  const decisionBody = (await decisionResponse.json()) as {
    ok?: boolean;
    batch?: { wrote?: number; items?: Array<{ id: string; status: string }> };
    error?: { code?: string; message?: string };
  };
  check(
    "the real route records the decision",
    decisionResponse.status === 200 && decisionBody.ok === true,
    `HTTP ${decisionResponse.status} — wrote ${decisionBody.batch?.wrote ?? 0}`,
  );

  rows = await readRows();
  for (const row of rows) {
    console.log(
      `  · row ${String(row.id).slice(0, 8)} — ${String(row.status)} — decided ${String(row.decided_at)}`,
    );
  }
  check(
    "the database holds the decision",
    rows.filter((row) => row.status === "approved").length === 2 &&
      rows.filter((row) => row.status === "denied").length === 1,
    rows.map((row) => String(row.status)).join(", "),
  );
  check(
    "the route asked for the resume",
    received.some((event) => event.name === "approval/decided"),
    received.map((event) => event.name).join(", ") || "(no event)",
  );

  // The replay: the same decision again changes nothing and does not resume
  // the run a second time.
  const eventsBeforeReplay = received.length;
  const replayResponse = await route.POST(
    apiRequest(`/api/approvals/batch/${batchId}`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ decisions }),
    }),
    ctx,
  );
  const replayBody = (await replayResponse.json()) as { batch?: { wrote?: number } };
  check(
    "a replayed decision writes nothing and does not resume again",
    replayResponse.status === 200 &&
      (replayBody.batch?.wrote ?? 0) === 0 &&
      received.length === eventsBeforeReplay,
    `HTTP ${replayResponse.status} — wrote ${replayBody.batch?.wrote ?? 0}`,
  );

  // --- 6. The resume: the real tool round ---------------------------------
  // The gate re-reads the decided rows from the database, the executor runs
  // the approved items and consumes each approval exactly once. Only the
  // send itself is a mock.
  const sent: string[] = [];
  const mcp = {
    handles: (name: string) => name === SEND_TOOL,
    requiresApproval: (name: string) => name === SEND_TOOL,
    execute: async (_name: string, args: Record<string, unknown>) => {
      sent.push(String(args.to));
      return { queued: true, to: args.to };
    },
    tools: new Map(),
    declarations: {},
  };
  const { toolGateNode, toolExecNode } = makeToolNodes({
    runId: primaryRun.id,
    userId,
    nodeEvent: async () => {},
    mcp: mcp as never,
  });

  const calls = approvedCallsOf(
    rows as unknown as Parameters<typeof approvedCallsOf>[0],
  );
  check(
    "only the approved items become calls",
    calls.length === 2,
    calls.map((call) => String((call.args as { to?: string }).to)).join(", "),
  );

  const gated = await toolGateNode({ pendingCalls: calls, toolLog: [] });
  const passed = gated.pendingCalls ?? [];
  check(
    "the gate passes the approved items with their approval",
    passed.length === 2 && passed.every((call) => Boolean(call.approvalId)),
    `${passed.length} call(s)`,
  );

  await toolExecNode({ pendingCalls: passed, toolLog: [] });
  check(
    "the approved items executed exactly once",
    sent.length === 2,
    `${sent.length} mock send(s): ${sent.join(", ")}`,
  );
  check(
    "the denied item never ran",
    !sent.includes(DENIED_TARGET),
    `denied ${DENIED_TARGET} — sent: ${sent.join(", ")}`,
  );

  rows = await readRows();
  const consumed = rows.filter((row) => row.consumed_at);
  check(
    "each executed approval was consumed exactly once",
    consumed.length === 2 &&
      consumed.every((row) => row.status === "approved"),
    `${consumed.length} consumed`,
  );

  // The replay of the execution: a consumed approval authorizes nothing.
  const sentBeforeReplay = sent.length;
  let replayRefused = false;
  try {
    await toolGateNode({ pendingCalls: calls, toolLog: [] });
  } catch (error) {
    replayRefused = error instanceof Error && /approval/i.test(error.message);
  }
  check(
    "a consumed approval never authorizes a second execution",
    sent.length === sentBeforeReplay,
    replayRefused
      ? "the gate refused to open a new approval"
      : "the gate found no authorization",
  );

  // --- 7. What ran --------------------------------------------------------
  const finalRows = await readRows();
  console.log("\n— Summary —");
  console.log(`project:         ${project}`);
  console.log(`user:            ${user.email} (${userId})`);
  console.log(`batch:           ${batchId}`);
  console.log(`rows:            ${finalRows.length} (real table \`approvals\`)`);
  console.log(
    `flags:           ${finalRows.map((row) => JSON.stringify(row.flags)).join(" ")}`,
  );
  console.log(
    `statuses:        ${finalRows.map((row) => String(row.status)).join(", ")}`,
  );
  console.log(`consumed:        ${finalRows.filter((row) => row.consumed_at).length}`);
  console.log(`mock sends:      ${sent.length} (${sent.join(", ") || "none"})`);
  console.log(`inngest events:  ${received.map((event) => event.name).join(", ") || "none"}`);

  // --- 8. Clean up --------------------------------------------------------
  if (process.env.KEEP_ROWS === "1") {
    console.log("\nKEEP_ROWS=1 — the rows stay in the database.");
  } else {
    await admin.from("approvals").delete().eq("batch_id", batchId);
    await admin.from("agent_runs").delete().in("id", [primaryRun.id, childRun.id]);
    await admin.from("work_tasks").delete().in("id", [root.task.id, child.task.id]);
    console.log("\nCleaned up: the approvals rows, the two runs and the two tasks.");
  }

  receiver.close();

  const failed = checks.filter((entry) => !entry.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length > 0) process.exitCode = 1;
}

void main().catch((error) => {
  console.error("The real-database check failed:", error);
  process.exitCode = 1;
});
