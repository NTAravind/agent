import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Approval, ProposedAction } from "@agent/shared";

import { approvalInputDigest } from "@/lib/approval-digest";
import { normalizeTarget } from "@/lib/agent/targets";
import { APPROVAL_TTL_MS } from "@/lib/approvals";
import type {
  ApprovalBatchStore,
  BatchApprovalRow,
  BatchRowInsert,
} from "@/lib/agent/approval-batch";
import { restoreParkedApprovalStatus } from "@/lib/agent/execute";
import { runApproveActions, type ApproveActionsDeps } from "@/lib/agent/supervisor";

/**
 * Phase 3B, Step 3 — the parent's park.
 *
 * After `verify`, the supervisor raises **one** approval row per proposal of
 * the round under a single `batch_id` and parks **once** for the whole
 * batch: a decision resumes it, a fully decided batch flows on to merge, and
 * a batch that is still open when a resume arrives parks again instead of
 * merging undecided items. A run paused while parked restores
 * `awaiting_approval` rather than being resumed with a null value, and
 * cancelling the run expires the batch with it.
 */

const USER = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const ROOT_TASK = "33333333-3333-4333-8333-333333333333";
const CHILD_TASK = "44444444-4444-4444-8444-444444444444";
const CHILD_RUN = "55555555-5555-4555-8555-555555555555";
const BATCH = "66666666-6666-4666-8666-666666666666";

const API_ROOT = join(import.meta.dirname, "..", "..", "..");

function source(relative: string): string {
  return readFileSync(join(API_ROOT, relative), "utf8");
}

/** The round's proposals — distinct args, so distinct digests. */
function makeProposals(count: number): ProposedAction[] {
  return Array.from({ length: count }, (_, index) => {
    const args = { to: `user${index}@example.com`, subject: `Hello ${index}` };
    return {
      tool: "send_email",
      args,
      args_digest: approvalInputDigest(args),
      rationale: "Send the outreach email the user asked for",
      child_task_id: CHILD_TASK,
      child_run_id: CHILD_RUN,
    };
  });
}

/** A fake batch store: proposals in, one inserted batch, rows afterwards. */
function fakeStore(
  options: {
    proposals?: ProposedAction[];
    rows?: BatchApprovalRow[];
    observedTargets?: string[];
  } = {},
) {
  const inserts: BatchRowInsert[][] = [];
  let rows: BatchApprovalRow[] = options.rows ?? [];
  const store: ApprovalBatchStore = {
    findRunBatch: async () => rows,
    insertBatch: async (batch) => {
      inserts.push(batch);
      rows = batch.map((row, index) => ({
        ...row,
        id: `row-${index}`,
        created_at: new Date().toISOString(),
      })) as BatchApprovalRow[];
    },
    loadScopeProposals: async () => options.proposals ?? [],
    loadScopeTargets: async () => options.observedTargets ?? [],
  };
  return {
    store,
    inserts,
    setRows(next: BatchApprovalRow[]) {
      rows = next;
    },
  };
}

/** The run's batch rows in a given decision state. */
function batchRows(
  statuses: ReadonlyArray<"approved" | "denied" | "pending" | "expired">,
  options: { batchId?: string; expiresAt?: string } = {},
): BatchApprovalRow[] {
  const expiresAt =
    options.expiresAt ?? new Date(Date.now() + APPROVAL_TTL_MS).toISOString();
  return statuses.map((status, index) => ({
    id: `row-${index}`,
    run_id: RUN,
    batch_id: options.batchId ?? BATCH,
    tool_name: "send_email",
    args: { to: `user${index}@example.com`, subject: `Hello ${index}` },
    args_digest: `digest-${index}`,
    reason: "Send the outreach email the user asked for",
    status,
    expires_at: expiresAt,
    created_at: new Date().toISOString(),
    flagged: false,
  }));
}

/**
 * The targets the round **observed** in raw tool output (Phase 3C, A1) —
 * what the provenance check reads. Model-written text is never evidence, so
 * the observed targets come from the store, not from a child's answer.
 */
function observedTargetsOf(proposals: ProposedAction[]): string[] {
  return proposals
    .map((proposal) => String((proposal.args as { to?: unknown }).to ?? ""))
    .filter(Boolean)
    .map((target) => normalizeTarget(target))
    .filter((target): target is string => Boolean(target));
}

/** Thrown by the fake interrupt exactly like LangGraph parks a graph. */
class Parked extends Error {
  readonly value: unknown;
  constructor(value: unknown) {
    super("graph parked");
    this.value = value;
  }
}

/**
 * The step's side effects, recorded. The fake interrupt behaves like
 * LangGraph's: it throws while there is no resume value (the park) and
 * returns one while a resume value is on offer.
 */
function fakeDeps(store: ApprovalBatchStore, options: { resumes?: number } = {}) {
  const parked: string[] = [];
  const interrupts: unknown[] = [];
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const nodeEvents: string[] = [];
  const notifications: Array<{ batchId: string; items: number; flagged?: number }> = [];
  let resumes = options.resumes ?? 0;

  const deps: ApproveActionsDeps = {
    runId: RUN,
    userId: USER,
    nodeEvent: async (node, phase, payload) => {
      nodeEvents.push(`${node}:${phase}${payload ? ` ${JSON.stringify(payload)}` : ""}`);
    },
    appendRunEvent: async (_runId, type, payload) => {
      events.push({ type, payload: payload ?? {} });
    },
    parkRun: async (runId) => {
      parked.push(runId);
    },
    store,
    notify: async (input) => {
      notifications.push({ batchId: input.batchId, items: input.items, ...(input.flagged ? { flagged: input.flagged } : {}) });
    },
    interrupt: (value) => {
      interrupts.push(value);
      if (resumes > 0) {
        resumes -= 1;
        return true;
      }
      throw new Parked(value);
    },
  };

  return { deps, parked, interrupts, events, nodeEvents, notifications };
}

describe("the approve-actions step", () => {
  it("raises one row per proposal on one batch and parks exactly once", async () => {
    const proposals = makeProposals(10);
    const { store, inserts } = fakeStore({ proposals, observedTargets: observedTargetsOf(proposals) });
    const { deps, parked, interrupts, events, notifications } = fakeDeps(store);

    await assert.rejects(
      () => runApproveActions({ rootTaskId: ROOT_TASK }, deps),
      (error) => error instanceof Parked,
    );

    // One push for the whole batch — never one per item.
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].items, 10);

    // One insert statement, ten rows, one shared batch id.
    assert.equal(inserts.length, 1);
    const rows = inserts[0];
    assert.equal(rows.length, 10);
    const batchIds = new Set(rows.map((row) => row.batch_id));
    assert.equal(batchIds.size, 1);
    assert.ok(batchIds.values().next().value);

    // The rows carry the exact stored args — what the card shows executes.
    rows.forEach((row, index) => {
      assert.equal(row.tool_name, proposals[index].tool);
      assert.deepEqual(row.args, proposals[index].args);
      assert.equal(row.args_digest, proposals[index].args_digest);
      assert.equal(row.reason, proposals[index].rationale);
      assert.equal(row.status, "pending");
      assert.equal(row.run_id, RUN);
      assert.equal(row.user_id, USER);
      assert.equal(row.batch_id, rows[0].batch_id);
      assert.ok(new Date(row.expires_at).getTime() > Date.now());
    });

    // One park for the whole batch — never one park per item.
    assert.deepEqual(parked, [RUN]);
    assert.equal(interrupts.length, 1);
    assert.deepEqual(interrupts[0], { batchId: rows[0].batch_id });

    // One inbox message, carrying the batch and its size.
    const messages = events.filter((event) => event.type === "message");
    assert.equal(messages.length, 1);
    assert.equal(messages[0].payload.batchId, rows[0].batch_id);
    assert.equal(messages[0].payload.items, 10);
  });

  it("raises verify's flagged proposals as flagged rows (step 6)", async () => {
    const proposals = makeProposals(3);
    const { store, inserts } = fakeStore({ proposals, observedTargets: observedTargetsOf(proposals) });
    const { deps, parked, notifications } = fakeDeps(store);

    // verify parses its FLAG lines into digests and passes them on state.
    await assert.rejects(
      () =>
        runApproveActions(
          {
            rootTaskId: ROOT_TASK,
            flaggedDigests: [proposals[1].args_digest],
          },
          deps,
        ),
      (error) => error instanceof Parked,
    );

    const rows = inserts[0];
    assert.equal(rows.length, 3, "every proposal still gets a row — the card shows it");
    assert.equal(rows[0].flagged, false);
    assert.equal(rows[1].flagged, true, "the verifier's flag marks the row");
    assert.equal(rows[2].flagged, false);
    assert.equal(
      rows[1].args_digest,
      proposals[1].args_digest,
      "the flag binds to the proposal's own digest",
    );

    // The flagged item is not decidable: the push counts 2 items + 1 flagged.
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].items, 2);
    assert.equal(notifications[0].flagged, 1);

    // An undecided batch still parks exactly once, flagged or not.
    assert.deepEqual(parked, [RUN]);
  });

  it("drops a schema-invalid proposal with one run event, not a row (step 3)", async () => {
    const valid = makeProposals(2);
    const invalid: ProposedAction = {
      tool: "create_task",
      args: { title: "Missing list" },
      args_digest: approvalInputDigest({ title: "Missing list" }),
      rationale: "Create the follow-up task",
      child_task_id: CHILD_TASK,
      child_run_id: CHILD_RUN,
    };
    const { store, inserts } = fakeStore({
      proposals: [...valid, invalid],
      observedTargets: observedTargetsOf(valid),
    });
    const { deps, parked, events } = fakeDeps(store);

    await assert.rejects(
      () => runApproveActions({ rootTaskId: ROOT_TASK }, deps),
      (error) => error instanceof Parked,
    );

    // The invalid proposal never becomes a row; the valid ones do.
    assert.equal(inserts.length, 1);
    assert.equal(inserts[0].length, 2);
    assert.deepEqual(
      inserts[0].map((row) => row.args_digest),
      valid.map((entry) => entry.args_digest),
    );

    // One run event says what was dropped and why — never silently lost.
    const dropped = events.find(
      (event) => event.payload.message === "proposals dropped by the batch safeguards",
    );
    assert.ok(dropped, "the drop is reported as a run event");
    assert.equal(dropped.payload.dropped, 1);
    assert.match(
      String(dropped.payload.reasons),
      /create_task: args fail the create_task schema/,
    );

    // The run still parks on the survivors.
    assert.deepEqual(parked, [RUN]);
  });

  it("returns a decided batch's items to merge without parking", async () => {
    const approved: Array<"approved"> = Array.from({ length: 7 }, () => "approved");
    const denied: Array<"denied"> = Array.from({ length: 3 }, () => "denied");
    const rows = batchRows([...approved, ...denied]);
    const { store, inserts } = fakeStore({ rows });
    const { deps, parked, interrupts } = fakeDeps(store);

    const out = await runApproveActions({ rootTaskId: ROOT_TASK }, deps);

    assert.equal(out.approvalBatchId, BATCH);
    assert.equal(out.batchItems?.length, 10);
    assert.equal(
      out.batchItems?.filter((item) => item.status === "approved").length,
      7,
    );
    assert.equal(
      out.batchItems?.filter((item) => item.status === "denied").length,
      3,
    );
    assert.equal(inserts.length, 0, "an existing batch is never re-raised");
    assert.deepEqual(parked, []);
    assert.deepEqual(interrupts, []);
  });

  it("parks again when a resume arrives with items still open", async () => {
    const proposals = makeProposals(10);
    const { store, inserts, setRows } = fakeStore({
      proposals,
      observedTargets: observedTargetsOf(proposals),
    });

    // Pass 1: the batch is raised and the run parks.
    const first = fakeDeps(store);
    await assert.rejects(
      () => runApproveActions({ rootTaskId: ROOT_TASK }, first.deps),
      (error) => error instanceof Parked,
    );
    assert.equal(first.parked.length, 1);

    // The user decides 6 of the 10 — the batch is still undecided.
    setRows(
      inserts[0].map((row, index) => ({
        ...row,
        id: `row-${index}`,
        created_at: new Date().toISOString(),
        status: (index < 6 ? "approved" : "pending") as BatchApprovalRow["status"],
      })),
    );

    // The resume supplies a value; the step must re-park, not merge.
    const second = fakeDeps(store, { resumes: 1 });
    await assert.rejects(
      () => runApproveActions({ rootTaskId: ROOT_TASK }, second.deps),
      (error) => error instanceof Parked,
    );
    assert.ok(second.parked.length >= 2, "the run parks again instead of merging");
    assert.ok(
      second.events.some(
        (event) =>
          event.type === "error" &&
          event.payload.message === "batch still undecided after resume",
      ),
    );
    assert.equal(inserts.length, 1, "a resume never raises a second batch");
  });

  it("skips when the round proposed nothing", async () => {
    const { store, inserts } = fakeStore({ proposals: [] });
    const { deps, parked, nodeEvents } = fakeDeps(store);

    const out = await runApproveActions({ rootTaskId: ROOT_TASK }, deps);

    assert.deepEqual(out, {});
    assert.equal(inserts.length, 0);
    assert.deepEqual(parked, []);
    assert.ok(nodeEvents.some((line) => line.includes("no proposals")));
  });

  it("skips without a root task", async () => {
    const { store, inserts } = fakeStore({ proposals: makeProposals(3) });
    const { deps, parked, nodeEvents } = fakeDeps(store);

    const out = await runApproveActions({ rootTaskId: null }, deps);

    assert.deepEqual(out, {});
    assert.equal(inserts.length, 0);
    assert.deepEqual(parked, []);
    assert.ok(nodeEvents.some((line) => line.includes("no root task")));
  });
});

describe("the supervisor graph's approval wiring", () => {
  const graph = source("lib/agent/supervisor.ts");

  it("raises the batch between verify and merge", () => {
    assert.ok(
      graph.includes(
        '.addNode("approve_actions", withPause("approve_actions", approveActionsNode))',
      ),
    );
    assert.ok(graph.includes('.addEdge("verify", "approve_actions")'));
    // A decided batch's approved items go through the tool round first;
    // nothing to execute merges directly (Phase 3B, step 5).
    assert.ok(
      graph.includes(
        '.addConditionalEdges("approve_actions", (state: SupervisorStateType) =>',
      ),
    );
    assert.ok(graph.includes('state.pendingCalls.length > 0 ? "tool_gate" : "merge"'));
    // The merge is followed by the Review Files round (Phase 5A, step 4):
    // the files the tree wrote are offered to the user before the run ends.
    assert.ok(graph.includes('.addEdge("merge", "review_files")'));
    assert.ok(
      graph.includes(
        '.addConditionalEdges("review_files", (state: SupervisorStateType) =>',
      ),
    );
  });

  it("runs the tested step, with one interrupt call site for the whole batch", () => {
    // The node forwards the run's unattended flag (follow-up step 1); the
    // step itself stays the only place a batch park can originate.
    assert.ok(graph.includes("runApproveActions(state, {"));
    assert.ok(graph.includes("...(deps.unattended ? { unattended: true } : {})"));
    assert.equal((graph.match(/interruptFn\(/g) ?? []).length, 1);
  });

  it("verify sees the proposals, flags them, and merge reports the decisions (step 6)", () => {
    // verify loads the round's proposals and builds its prompt from them.
    assert.ok(graph.includes("acceptProposals(await loadProposals("));
    assert.ok(graph.includes("verificationPrompt({"));
    // It parses the verifier's FLAG lines against the digests it holds.
    assert.ok(graph.includes("parseFlaggedDigests("));
    assert.ok(graph.includes("verificationRan: true,\n      flaggedDigests,"));
    // The flags travel on state into the batch rows: verify writes the
    // channel (graph edge: verify → approve_actions), approve_actions
    // reads it when it raises the rows.
    assert.ok(graph.includes("flaggedDigests: Annotation<string[]>"));
    assert.ok(graph.includes("flaggedDigests: state.flaggedDigests"));
    assert.ok(graph.includes('.addEdge("verify", "approve_actions")'));
    // merge reports executed / denied / skipped / flagged with counts.
    assert.ok(graph.includes("roundDecisionReport(state.batchItems)"));
  });
});

describe("a run paused while parked on its batch", () => {
  const future = new Date(Date.now() + APPROVAL_TTL_MS).toISOString();
  const past = new Date(Date.now() - 1000).toISOString();

  function pendingApproval(expiresAt: string | null): Approval {
    return {
      id: "77777777-7777-4777-8777-777777777777",
      run_id: RUN,
      tool_name: "send_email",
      args: { to: "user@example.com" },
      args_digest: "digest-1",
      reason: "Send the outreach email the user asked for",
      status: "pending",
      consumed_at: null,
      batch_id: BATCH,
      decided_at: null,
      created_at: past,
      expires_at: expiresAt,
    };
  }

  /** Records the status write instead of touching the database. */
  function recorder(pending: Approval[]) {
    const writes: Array<{ runId: string; status: string }> = [];
    return {
      writes,
      listPending: async () => pending,
      writeStatus: async (runId: string, status: "awaiting_approval") => {
        writes.push({ runId, status });
      },
    };
  }

  it("restores awaiting_approval while a batch item is still pending", async () => {
    const { writes, listPending, writeStatus } = recorder([pendingApproval(future)]);

    const status = await restoreParkedApprovalStatus({
      runId: RUN,
      userId: USER,
      listPending,
      writeStatus,
    });

    assert.equal(status, "awaiting_approval");
    assert.deepEqual(writes, [{ runId: RUN, status: "awaiting_approval" }]);
  });

  it("lets the run resume when every item is decided", async () => {
    const decided: Approval = { ...pendingApproval(future), status: "approved" };
    const { writes, listPending, writeStatus } = recorder([decided]);

    const status = await restoreParkedApprovalStatus({
      runId: RUN,
      userId: USER,
      listPending,
      writeStatus,
    });

    assert.equal(status, null);
    assert.deepEqual(writes, []);
  });

  it("lets the run resume when a pending item is past its 24h TTL", async () => {
    const { writes, listPending, writeStatus } = recorder([pendingApproval(past)]);

    const status = await restoreParkedApprovalStatus({
      runId: RUN,
      userId: USER,
      listPending,
      writeStatus,
    });

    assert.equal(status, null);
    assert.deepEqual(writes, []);
  });

  it("lets the run resume when the tree has no pending approval", async () => {
    const { writes, listPending, writeStatus } = recorder([]);

    const status = await restoreParkedApprovalStatus({
      runId: RUN,
      userId: USER,
      listPending,
      writeStatus,
    });

    assert.equal(status, null);
    assert.deepEqual(writes, []);
  });
});
