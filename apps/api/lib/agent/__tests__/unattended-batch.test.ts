import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { ProposedAction } from "@agent/shared";

import { approvalInputDigest } from "@/lib/approval-digest";
import { normalizeTarget } from "@/lib/agent/targets";
import { APPROVAL_TTL_MS } from "@/lib/approvals";
import type {
  ApprovalBatchStore,
  BatchApprovalRow,
  BatchRowInsert,
} from "@/lib/agent/approval-batch";
import { resolveApprovalMode } from "@/lib/agent/dispatch";
import {
  notExecutedLine,
  runApproveActions,
  runResultPayload,
  type ApproveActionsDeps,
} from "@/lib/agent/supervisor";
import { hasLiveRun, LIVE_RUN_STATUSES } from "@/lib/routines/scheduler";

/**
 * Follow-up step 1 — a routine-fired run never parks on a batch.
 *
 * An unattended (routine) run whose children proposed sensitive actions
 * records them as `not_executed` on the run result: zero approval rows, no
 * `awaiting_approval`, no push, no interrupt — the round finishes normally,
 * so the routine's next occurrence is not skipped as live. Interactive runs
 * keep the Phase 3B parking behaviour unchanged.
 *
 * Awaiting the human is a user-initiated run's job; a cron has no inbox.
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

/** The mock send tool's proposals — the shape the batch card renders. */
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

/** A fake batch store: proposals in, rows only if something inserts them. */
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
      rows = batch as unknown as BatchApprovalRow[];
    },
    loadScopeProposals: async () => options.proposals ?? [],
    loadScopeTargets: async () => options.observedTargets ?? [],
  };
  return { store, inserts };
}

/** The step's side effects, recorded — same fakes as approval-park. */
function fakeDeps(store: ApprovalBatchStore, options: { unattended?: boolean } = {}) {
  const parked: string[] = [];
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const nodeEvents: string[] = [];
  const notifications: unknown[] = [];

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
    notify: async () => {
      notifications.push(true);
    },
    interrupt: (value) => {
      // An interactive run parks: LangGraph throws while there is no resume.
      throw new Error(`graph parked on ${JSON.stringify(value)}`);
    },
    ...(options.unattended ? { unattended: true as const } : {}),
  };

  return { deps, parked, events, nodeEvents, notifications };
}

describe("an unattended (routine) run's round", () => {
  // Both routine approval modes take this path: for a supervisor run the
  // mode never reaches approve_actions (children always run `deny`, the
  // lead's gate is fixed) — the run row's routine_id is what marks it
  // unattended. `resolveApprovalMode` shows dispatch passes both through.
  for (const mode of ["deny", "gate"] as const) {
    const label = mode === "deny" ? "deny" : "queue";

    it(`a routine (${label}) run with proposals never parks and opens zero approval rows`, async () => {
      // What executeRun resolves for a routine-fired supervisor run:
      const resolved = resolveApprovalMode({
        kind: "supervisor",
        isChild: false,
        requested: mode,
      });
      assert.equal(resolved, mode);

      const proposals = makeProposals(3);
      const { store, inserts } = fakeStore({ proposals });
      const { deps, parked, events, nodeEvents, notifications } = fakeDeps(store, {
        unattended: true,
      });

      const out = await runApproveActions({ rootTaskId: ROOT_TASK }, deps);

      // No rows, no park, no push, no interrupt — the round just finishes.
      assert.equal(inserts.length, 0, "an unattended run raises no batch");
      assert.deepEqual(parked, [], "an unattended run never parks");
      assert.equal(notifications.length, 0, "there is no card to notify about");
      assert.ok(
        nodeEvents.some((entry) => entry.startsWith("approve_actions:node_end")),
        "the node completes instead of interrupting",
      );
      assert.ok(
        nodeEvents.some((entry) => entry.includes("unattended")),
        "the node_end payload says the round was unattended",
      );

      // The proposals are kept, on the state that lands in the run result.
      assert.equal(out.notExecuted?.length, 3);
      assert.deepEqual(
        out.notExecuted?.map((proposal) => proposal.args_digest),
        proposals.map((proposal) => proposal.args_digest),
      );

      // ...and discoverable in the run timeline as one event.
      const record = events.find(
        (event) => event.payload.message === "unattended round — proposals recorded as not_executed",
      );
      assert.ok(record, "a run event records the not_executed proposals");
      assert.equal(record?.payload.notExecuted, 3);
      assert.equal(
        (record?.payload.digests as string[]).length,
        3,
        "the event names every digest it recorded",
      );
    });
  }

  it("finishes a round that proposed nothing with no event and no state", async () => {
    const { store } = fakeStore({ proposals: [] });
    const { deps, events } = fakeDeps(store, { unattended: true });

    const out = await runApproveActions({ rootTaskId: ROOT_TASK }, deps);

    assert.deepEqual(out, {});
    assert.equal(events.length, 0);
  });

  it("still honours a batch that was already raised before the run was unattended", async () => {
    // Legacy case: a routine run parked under the old rules — its batch was
    // raised, the human may already have approved. A resume must follow the
    // batch's rows exactly as interactive runs do, not drop the decision.
    const rows: BatchApprovalRow[] = Array.from({ length: 2 }, (_, index) => ({
      id: `row-${index}`,
      run_id: RUN,
      batch_id: BATCH,
      tool_name: "send_email",
      args: { to: `user${index}@example.com` },
      args_digest: `digest-${index}`,
      reason: "Send it",
      status: "approved" as const,
      expires_at: new Date(Date.now() + APPROVAL_TTL_MS).toISOString(),
      created_at: new Date().toISOString(),
      flagged: false,
    }));
    const { store, inserts } = fakeStore({ rows });
    const { deps, parked } = fakeDeps(store, { unattended: true });

    const out = await runApproveActions({ rootTaskId: ROOT_TASK }, deps);

    assert.equal(inserts.length, 0, "an existing batch is never re-raised");
    assert.deepEqual(parked, []);
    assert.equal(out.pendingCalls?.length, 2, "the approved items still execute");
    assert.equal(out.approvalBatchId, BATCH);
  });

  it("an interactive run still parks on its batch", async () => {
    const proposals = makeProposals(2);
    // Both targets were observed in raw tool output, so neither is
    // provenance-flagged and the batch stays open.
    const { store, inserts } = fakeStore({
      proposals,
      observedTargets: proposals
        .map((proposal) =>
          normalizeTarget(String((proposal.args as { to: string }).to)),
        )
        .filter((target): target is string => Boolean(target)),
    });
    const { deps, parked } = fakeDeps(store); // no unattended flag

    await assert.rejects(
      () => runApproveActions({ rootTaskId: ROOT_TASK }, deps),
      (error) => /graph parked/.test(String(error)),
    );

    assert.equal(inserts.length, 1, "the interactive run raises its batch");
    assert.equal(inserts[0].every((row) => row.flagged === false), true);
    assert.deepEqual(parked, [RUN], "and parks on it");
  });

  it("the run result lists the proposals as not_executed", () => {
    const proposals = makeProposals(2);

    const payload = runResultPayload({ result: "Done.", notExecuted: proposals });
    assert.equal(payload.answer, "Done.");
    assert.deepEqual(payload.not_executed, proposals);

    // An interactive round's result is unchanged — no new key appears.
    const interactive = runResultPayload({ result: "Done.", notExecuted: [] });
    assert.deepEqual(interactive, { answer: "Done." });
    assert.equal("not_executed" in interactive, false);
  });

  it('merge reports them as "not executed, needs approval"', () => {
    const line = notExecutedLine(3);
    assert.match(line, /NOT executed: 3/);
    assert.match(line, /not executed, needs approval/);
    assert.match(line, /routine/);
  });

  it("wires the run row's routine_id through to the approve-actions step", () => {
    // runSupervisorInternal derives unattended from the run row, and the
    // node forwards it — a routine-fired run can therefore never park.
    const supervisor = source("lib/agent/supervisor.ts");
    assert.match(supervisor, /const unattended = Boolean\(context\?\.routine_id\)/);
    assert.match(supervisor, /\.\.\.\(deps\.unattended \? \{ unattended: true \} : \{\}\)/);
    // loadRunContext actually reads the column:
    assert.match(
      source("lib/agent/runs.ts"),
      /parent_run_id, routine_id/,
      "the run context selects routine_id",
    );
    // ...and merge hands the count to the model:
    assert.match(supervisor, /notExecutedLine\(state\.notExecuted\.length\)/);
    assert.match(supervisor, /result: runResultPayload\(finalState\)/);
  });
});

describe("the routine's next occurrence", () => {
  it("is not skipped as live once the run finished", async () => {
    // The scheduler skips an occurrence only while a run is queued, running
    // or awaiting_approval. A finished run is in none of those — and the
    // unattended round above never writes awaiting_approval — so the next
    // occurrence fires.
    assert.deepEqual(LIVE_RUN_STATUSES, ["queued", "running", "awaiting_approval"]);
    assert.equal(LIVE_RUN_STATUSES.includes("succeeded"), false);
    assert.equal(LIVE_RUN_STATUSES.includes("failed"), false);

    const clientFor = (rows: Array<{ id: string; status: string }>) =>
      ({
        from: () => ({
          select: () => ({
            eq: () => ({
              in: () => ({
                limit: async () => ({ data: rows }),
              }),
            }),
          }),
        }),
      }) as never;

    // What the real query returns for a routine whose run succeeded: no live row.
    assert.equal(await hasLiveRun("routine-1", clientFor([])), false);
    // A parked (or still running) run does block the occurrence — the very
    // state an unattended round can no longer enter.
    assert.equal(
      await hasLiveRun("routine-1", clientFor([{ id: "run-1", status: "awaiting_approval" }])),
      true,
    );
  });
});
