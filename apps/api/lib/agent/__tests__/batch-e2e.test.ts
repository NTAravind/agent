import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ProposedActionsSchema, type ProposedAction } from "@agent/shared";

import type { RunContextRow } from "@/lib/agent/runs";
import { approvalExecutionKey, approvalInputDigest } from "@/lib/approval-digest";
import type { ApprovalGateStore } from "@/lib/approval-gate";
import {
  inMemoryToolEffectLedger,
  type ToolEffectLedger,
} from "@/lib/approval-exec";
import type { ApprovalRow } from "@/lib/approvals";
import {
  buildBatchView,
  decideBatchApprovals,
  planBatchDecisions,
  type ApprovalBatchStore,
  type BatchApprovalRow,
  type BatchDecisionStore,
  type BatchRowInsert,
  type BatchRowSource,
} from "@/lib/agent/approval-batch";
import { makeToolNodes } from "@/lib/agent/graph";
import { storeProposedActions, targetsOfResult, type ProposalStore } from "@/lib/agent/proposals";
import { runApproveActions, type ApproveActionsDeps } from "@/lib/agent/supervisor";
import type { McpToolRuntime } from "@/lib/mcp/tools-loader";

/**
 * Phase 3B, step 8 — the whole round, end to end and fully deterministic.
 *
 * primary (the lead) delegates to Research and Outreach; the children store
 * 10 mock sends as proposals; the lead raises **one** batch card; the human
 * approves 7 and denies 3 in one request; the parent executes exactly those
 * 7 — proposal order, exact stored args, through the shared gate → exec
 * with the key `K` and consume-after-exec, once per approval. No live web,
 * no model calls: there is no real send tool, so the mock is a
 * creation-shaped, sensitive stand-in whose effect only records the send
 * (ADR §8 — a future external send tool passes `K` to its provider).
 */

const USER = "11111111-1111-4111-8111-111111111111";
const PRIMARY_RUN = "22222222-2222-4222-8222-222222222222";
const ROOT_TASK = "33333333-3333-4333-8333-333333333333";
const RESEARCH_RUN = "44444444-4444-4444-8444-444444444444";
const RESEARCH_TASK = "55555555-5555-4555-8555-555555555555";
const OUTREACH_RUN = "66666666-6666-4666-8666-666666666666";
const OUTREACH_TASK = "77777777-7777-4777-8777-777777777777";

/** The mock send: creation-shaped (so the round derives `K`) and sensitive. */
const SEND_TOOL = "create_task";

/** Thrown by the fake interrupt exactly like LangGraph parks a graph. */
class Parked extends Error {}

/** One batch row as the gate reads it (the DB row is the source of truth). */
type Row = ApprovalRow & { batch_id: string };

const toBatchRow = (row: Row): BatchApprovalRow => ({
  id: row.id,
  run_id: row.run_id,
  batch_id: row.batch_id,
  tool_name: row.tool_name,
  args: row.args,
  args_digest: row.args_digest,
  reason: row.reason,
  status: row.status,
  expires_at: row.expires_at,
  created_at: row.created_at,
  flagged: row.flagged,
});

const toSource = (row: Row): BatchRowSource => ({
  id: row.id,
  run_id: row.run_id,
  tool_name: row.tool_name,
  args: row.args,
  args_digest: row.args_digest,
  reason: row.reason,
  status: row.status,
  expires_at: row.expires_at,
  flagged: row.flagged,
});

/** `count` distinct mock sends attributed to one child. */
function sends(
  count: number,
  childTaskId: string,
  childRunId: string,
  firstIndex: number,
): ProposedAction[] {
  return Array.from({ length: count }, (_, offset) => {
    const index = firstIndex + offset;
    // The mock send stands in as a creation-shaped `create_task`, so the
    // args must satisfy the real schema — the safeguards drop what the
    // gate's proposal builder would also have refused (step 3).
    const args = { listId: "99999999-9999-4999-8999-999999999999", title: `Outreach email ${index}` };
    return {
      tool: SEND_TOOL,
      args,
      args_digest: approvalInputDigest(args),
      rationale: `Send outreach email ${index} to the user's list`,
      child_task_id: childTaskId,
      child_run_id: childRunId,
    };
  });
}

/**
 * One round's offline plumbing: the children's work tasks, the batch rows
 * and every store view over them (batch, decision, gate, consume).
 */
function fakeRound() {
  const tasks = new Map<string, { rootTaskId: string | null; result: unknown }>([
    [RESEARCH_TASK, { rootTaskId: ROOT_TASK, result: null }],
    [OUTREACH_TASK, { rootTaskId: ROOT_TASK, result: null }],
  ]);
  const runTask = new Map<string, string>([
    [RESEARCH_RUN, RESEARCH_TASK],
    [OUTREACH_RUN, OUTREACH_TASK],
  ]);

  const proposalsOf = (result: unknown): ProposedAction[] => {
    const parsed = ProposedActionsSchema.safeParse(
      (result as { proposed_actions?: unknown } | null)?.proposed_actions,
    );
    return parsed.success ? parsed.data : [];
  };

  const proposalStore: ProposalStore = {
    findRunTask: async (runId) => {
      const taskId = runTask.get(runId);
      return taskId ? { taskId } : null;
    },
    loadTask: async (taskId) => {
      const task = tasks.get(taskId);
      return task ? { result: task.result, rootTaskId: task.rootTaskId } : null;
    },
    loadScopeProposals: async (scopeTaskId, excludeTaskId) =>
      [...tasks.entries()]
        .filter(([taskId, task]) => task.rootTaskId === scopeTaskId && taskId !== excludeTaskId)
        .flatMap(([, task]) => proposalsOf(task.result)),
    loadScopeTargets: async (scopeTaskId, excludeTaskId) =>
      [...tasks.entries()]
        .filter(([taskId, task]) => task.rootTaskId === scopeTaskId && taskId !== excludeTaskId)
        .flatMap(([, task]) => targetsOfResult(task.result)),
    saveResult: async (taskId, result) => {
      const task = tasks.get(taskId);
      if (task) task.result = result;
    },
  };

  let rows: Row[] = [];

  const batchStore: ApprovalBatchStore = {
    findRunBatch: async (runId) => rows.filter((row) => row.run_id === runId).map(toBatchRow),
    insertBatch: async (batch: BatchRowInsert[]) => {
      rows = batch.map((insert) => ({
        id: insert.id,
        user_id: insert.user_id,
        run_id: insert.run_id,
        tool_name: insert.tool_name,
        args: insert.args,
        args_digest: insert.args_digest,
        reason: insert.reason,
        status: insert.status,
        batch_id: insert.batch_id,
        expires_at: insert.expires_at,
        created_at: insert.created_at,
        flagged: insert.flagged,
        consumed_at: null,
        decided_at: null,
      }));
    },
    loadScopeProposals: (rootTaskId) =>
      proposalStore.loadScopeProposals(rootTaskId, rootTaskId),
    loadScopeTargets: (rootTaskId) =>
      proposalStore.loadScopeTargets(rootTaskId, rootTaskId),
  };

  const decisionStore: BatchDecisionStore = {
    loadBatch: async (batchId, userId) =>
      rows
        .filter((row) => row.batch_id === batchId && row.user_id === userId)
        .map(toSource),
    writeDecisions: async (writes) => {
      rows = rows.map((row) => {
        const write = writes.find((entry) => entry.id === row.id);
        return write
          ? { ...row, status: write.status, decided_at: new Date().toISOString() }
          : row;
      });
    },
  };

  const gateStore: ApprovalGateStore = {
    findByDigest: async ({ runId, toolName, argsDigest }) =>
      rows.find(
        (row) =>
          row.run_id === runId &&
          row.tool_name === toolName &&
          row.args_digest === argsDigest,
      ) ?? null,
    findLegacy: async () => null,
    create: async () => {
      throw new Error("the round never opens a fresh approval for a decided row");
    },
    expire: async () => {
      throw new Error("nothing expires mid-round");
    },
  };

  /** Conditional like the DB write: one approval, one execution. */
  const consumeCalls: string[] = [];
  const consume = async (approvalId: string): Promise<boolean> => {
    consumeCalls.push(approvalId);
    const row = rows.find((entry) => entry.id === approvalId);
    if (!row || row.consumed_at) return false;
    rows = rows.map((entry) =>
      entry.id === approvalId
        ? { ...entry, consumed_at: new Date().toISOString() }
        : entry,
    );
    return true;
  };

  const parks: string[] = [];
  const interrupts: unknown[] = [];
  const notifications: Array<{ items: number; flagged?: number }> = [];
  const nodeEvents: string[] = [];

  const deps = (): ApproveActionsDeps => ({
    runId: PRIMARY_RUN,
    userId: USER,
    nodeEvent: async (node, phase, payload) => {
      nodeEvents.push(`${node}:${phase}${payload ? ` ${JSON.stringify(payload)}` : ""}`);
    },
    appendRunEvent: async () => {},
    store: batchStore,
    parkRun: async (runId) => {
      parks.push(runId);
    },
    interrupt: (value) => {
      interrupts.push(value);
      throw new Parked();
    },
    notify: async (input) => {
      notifications.push({
        items: input.items,
        ...(input.flagged !== undefined ? { flagged: input.flagged } : {}),
      });
    },
  });

  return {
    proposalStore,
    batchStore,
    decisionStore,
    gateStore,
    consume,
    consumeCalls,
    parks,
    interrupts,
    notifications,
    nodeEvents,
    deps,
    rows: () => rows,
  };
}

/** The children finish: each stores its proposals on its own work task. */
async function stageRound() {
  const round = fakeRound();
  const research = sends(5, RESEARCH_TASK, RESEARCH_RUN, 1);
  const outreach = sends(5, OUTREACH_TASK, OUTREACH_RUN, 6);

  const storedResearch = await storeProposedActions({
    runId: RESEARCH_RUN,
    proposals: research,
    store: round.proposalStore,
  });
  const storedOutreach = await storeProposedActions({
    runId: OUTREACH_RUN,
    proposals: outreach,
    store: round.proposalStore,
  });

  return { round, research, outreach, storedResearch, storedOutreach };
}

/** Pass 1 of `approve_actions`: raise the batch and park on it once. */
async function raiseAndPark(round: ReturnType<typeof fakeRound>): Promise<void> {
  await assert.rejects(
    () => runApproveActions({ rootTaskId: ROOT_TASK }, round.deps()),
    (error) => error instanceof Parked,
  );
}

describe("the round end to end (step 8)", () => {
  it("stores Research's and Outreach's 10 sends as ONE batch card", async () => {
    const { round, research, outreach, storedResearch, storedOutreach } = await stageRound();

    // Both children stored their proposals (only accepted ones count).
    assert.equal(storedResearch.stored.length, 5);
    assert.equal(storedOutreach.stored.length, 5);
    const stored = await round.proposalStore.loadScopeProposals(ROOT_TASK, ROOT_TASK);
    assert.equal(stored.length, 10);
    assert.equal(stored.slice(0, 5).every((p) => p.child_task_id === RESEARCH_TASK), true);
    assert.equal(stored.slice(5).every((p) => p.child_task_id === OUTREACH_TASK), true);

    // One park for the whole batch, one push for the whole batch.
    await raiseAndPark(round);
    assert.deepEqual(round.parks, [PRIMARY_RUN]);
    assert.equal(round.interrupts.length, 1);
    assert.equal(round.notifications.length, 1);
    assert.equal(round.notifications[0].items, 10);

    // One card: ten rows, one shared batch id, the exact stored args.
    const rows = round.rows();
    assert.equal(rows.length, 10);
    assert.equal(new Set(rows.map((row) => row.batch_id)).size, 1);
    assert.equal(rows.every((row) => row.status === "pending"), true);

    const batchId = rows[0].batch_id;
    const card = buildBatchView({ batchId, rows: await round.decisionStore.loadBatch(batchId, USER) });
    assert.ok(card);
    assert.equal(card.items.length, 10, "every proposal is on the one card");
    assert.equal(card.flagged.length, 0);
    assert.equal(card.decided, false);
    assert.deepEqual(card.items[0].args, research[0].args);
    assert.equal(card.items[0].rationale, research[0].rationale);
    assert.deepEqual(card.items[9].args, outreach[4].args);
  });

  it("the human approves 7 and denies 3 in one request", async () => {
    const { round } = await stageRound();
    await raiseAndPark(round);

    const batchId = round.rows()[0].batch_id;
    const before = await round.decisionStore.loadBatch(batchId, USER);
    // The inbox shows the card; the human decides per item: 7 approve, 3 deny.
    const request = {
      decisions: before.map((row, index) => ({
        id: row.id,
        decision: (index < 7 ? "approve" : "deny") as "approve" | "deny",
      })),
    };
    const planned = planBatchDecisions({ rows: before, request });
    assert.ok(planned.ok);
    assert.equal(planned.plan.writes.length, 10, "one atomic request covers the card");

    const outcome = await decideBatchApprovals({ batchId, userId: USER, request, store: round.decisionStore });
    assert.ok(outcome.ok);
    assert.equal(outcome.wrote, 10);
    assert.equal(outcome.decided, true);
    assert.equal(outcome.resume, true, "the first full decision wakes the run");

    const card = buildBatchView({ batchId, rows: await round.decisionStore.loadBatch(batchId, USER) });
    assert.ok(card);
    assert.equal(card.counts.approved, 7);
    assert.equal(card.counts.denied, 3);
    assert.equal(card.counts.pending, 0);
    assert.equal(card.decided, true);
  });

  it("the parent executes exactly the 7 approved — order, args, K, once", async () => {
    const { round, research, outreach } = await stageRound();
    // The card is Research's 5 sends then Outreach's 5; the human approves
    // the first 7 and denies the last 3.
    const approvedProposals = [...research, ...outreach.slice(0, 2)];
    await raiseAndPark(round);

    // The human decides; the resumed step re-reads the rows.
    const batchId = round.rows()[0].batch_id;
    const before = await round.decisionStore.loadBatch(batchId, USER);
    const request = {
      decisions: before.map((row, index) => ({
        id: row.id,
        decision: (index < 7 ? "approve" : "deny") as "approve" | "deny",
      })),
    };
    const outcome = await decideBatchApprovals({ batchId, userId: USER, request, store: round.decisionStore });
    assert.ok(outcome.ok);

    // The resume: the decided batch becomes the tool round's pending calls —
    // proposal order, exact stored args, approved only.
    const out = await runApproveActions({ rootTaskId: ROOT_TASK }, round.deps());
    assert.equal(out.approvalBatchId, batchId);
    assert.deepEqual(round.parks, [PRIMARY_RUN], "a decided batch never parks again");
    assert.equal(out.pendingCalls?.length, 7, "the 3 denied items are left out");
    out.pendingCalls?.forEach((call, index) => {
      assert.equal(call.name, SEND_TOOL);
      assert.deepEqual(call.args, approvedProposals[index].args, "executed args = approved digest");
      assert.ok(call.approvalId, "every call carries the approval it runs under");
    });
    const deniedRows = round.rows().filter((row) => row.status === "denied");
    assert.equal(deniedRows.length, 3);

    // The shared gate re-reads the rows: approved items pass, nothing new opens.
    const sent: string[] = [];
    const mcp = {
      handles: (name: string) => name === SEND_TOOL,
      requiresApproval: (name: string) => name === SEND_TOOL,
      execute: async (_name: string, args: Record<string, unknown>) => {
        sent.push(String(args.title));
        return { queued: true, title: args.title };
      },
      tools: new Map(),
      declarations: {},
    } as unknown as McpToolRuntime;
    const ledger = inMemoryToolEffectLedger();
    const recordedKeys: string[] = [];
    const watchedLedger: ToolEffectLedger = {
      find: (key) => ledger.find(key),
      record: async (effect) => {
        recordedKeys.push(effect.key);
        await ledger.record(effect);
      },
    };
    const mockLoadContext = async (): Promise<RunContextRow | null> => ({
      user_id: USER,
      agent_id: null,
      work_task_id: null,
      thread_id: null,
      model: null,
      tz: null,
      parent_run_id: null,
      routine_id: null,
    });
    const { toolGateNode, toolExecNode } = makeToolNodes({
      runId: PRIMARY_RUN,
      userId: USER,
      nodeEvent: async () => {},
      appendRunEvent: async () => {},
      gateStore: round.gateStore,
      mcp,
      effectLedger: () => watchedLedger,
      consume: round.consume,
      loadContext: mockLoadContext,
    });

    const gated = await toolGateNode({ pendingCalls: out.pendingCalls ?? [], toolLog: [] });
    assert.equal(gated.pendingCalls?.length, 7, "the gate passes the approved items");

    await toolExecNode({ pendingCalls: gated.pendingCalls ?? [], toolLog: [] });

    // Exactly the 7 approved sends, in proposal order; the denied 3 never ran.
    assert.deepEqual(
      sent,
      approvedProposals.map((proposal) => proposal.args.title),
    );
    const consumed = round.consumeCalls;
    assert.equal(consumed.length, 7, "one consume per executed approval");
    assert.equal(
      consumed.some((id) => deniedRows.some((row) => row.id === id)),
      false,
      "a denied item is never consumed",
    );
    // Each effect ran under its own K — the run, the tool and the arg digest.
    assert.deepEqual(
      recordedKeys,
      approvedProposals.map((proposal) =>
        approvalExecutionKey(PRIMARY_RUN, SEND_TOOL, proposal.args_digest),
      ),
    );
    assert.equal(round.rows().filter((row) => row.consumed_at).length, 7);

    // A retry of the same step (crash before the checkpoint) sends nothing
    // new: K replays the recorded effects and the consume stays conditional.
    await toolExecNode({ pendingCalls: gated.pendingCalls ?? [], toolLog: [] });
    assert.equal(sent.length, 7, "no second send — K de-duplicates");
    assert.equal(round.consumeCalls.length, 14, "the retry still tries to consume…");
    assert.equal(
      round.rows().filter((row) => row.consumed_at).length,
      7,
      "…but each approval ends consumed exactly once",
    );
  });
});
