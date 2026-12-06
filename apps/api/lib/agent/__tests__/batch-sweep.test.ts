import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { APPROVAL_TTL_MS } from "@/lib/approvals";
import {
  approvedCallsOf,
  roundDecisionReport,
  summarizeBatch,
  type ApprovalBatchStore,
  type BatchApprovalRow,
} from "@/lib/agent/approval-batch";
import { runApprovalSweep, type SweepRun } from "@/lib/agent/batch-sweep";

/**
 * Follow-up step 2 — the batch expiry sweep.
 *
 * One cron walks the runs parked in `awaiting_approval`; a batch whose
 * items are all decided or past its 24 h TTL closes (expired = denied) and
 * resumes the parent through the ordinary `approval/decided` path. A batch
 * still open within its TTL is untouched, a second tick is a no-op, and the
 * resumed round executes only what was actually approved.
 */

const USER = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const BATCH = "66666666-6666-4666-8666-666666666666";

const FUTURE = new Date(Date.now() + APPROVAL_TTL_MS).toISOString();
const PAST = new Date(Date.now() - 1000).toISOString();

/** One batch row in a given status/TTL state. */
function row(
  status: BatchApprovalRow["status"],
  options: { expiresAt?: string; index?: number } = {},
): BatchApprovalRow {
  const index = options.index ?? 0;
  const args = { to: `user${index}@example.com`, subject: `Hello ${index}` };
  return {
    id: `row-${index}`,
    run_id: RUN,
    batch_id: BATCH,
    tool_name: "send_email",
    args,
    args_digest: `digest-${index}`,
    reason: "Send the outreach email the user asked for",
    status,
    expires_at: options.expiresAt ?? FUTURE,
    created_at: new Date().toISOString(),
    flagged: false,
  };
}

/**
 * The sweep's world: one parked run, its batch rows, and the three writes
 * it may perform (expire, claim, resume). The fakes behave like the
 * database: expiring mutates the rows, claiming flips the run's status.
 */
function fakeWorld(options: {
  rows?: BatchApprovalRow[];
  runs?: SweepRun[];
}) {
  let rows = options.rows ?? [];
  const runs: Array<SweepRun & { status: string }> = (options.runs ?? [
    { id: RUN, user_id: USER },
  ]).map((run) => ({ ...run, status: "awaiting_approval" }));

  const expiredWrites: string[][] = [];
  const claims: string[] = [];
  const resumes: Array<{
    runId: string;
    userId: string;
    approvalId: string;
    decision: string;
  }> = [];
  let purgedFiles = 0;

  const store: ApprovalBatchStore = {
    findRunBatch: async (runId) =>
      runId === RUN ? rows : [],
    findRunBatches: async (runId) => (runId === RUN ? rows : []),
    insertBatch: async () => {
      throw new Error("the sweep never raises a batch");
    },
    loadScopeProposals: async () => [],
    loadScopeTargets: async () => [],
  };

  const deps = {
    listParkedRuns: async () =>
      runs
        .filter((run) => run.status === "awaiting_approval")
        .map(({ id, user_id }) => ({ id, user_id })),
    store,
    expirePending: async (ids: string[]) => {
      expiredWrites.push(ids);
      rows = rows.map((row) =>
        ids.includes(row.id) && row.status === "pending"
          ? { ...row, status: "expired" as const }
          : row,
      );
    },
    claimRun: async (runId: string) => {
      claims.push(runId);
      const run = runs.find((candidate) => candidate.id === runId);
      if (!run || run.status !== "awaiting_approval") return false;
      run.status = "running";
      return true;
    },
    sendResume: async (input: {
      runId: string;
      userId: string;
      approvalId: string;
      decision: "approve" | "deny";
    }) => {
      resumes.push({ ...input });
    },
    // The workspace purge (Phase 5A, step 4) — the same tick, the same cron.
    purgeFiles: async () => {
      purgedFiles += 1;
      return { scanned: 0, discarded: 0, failed: 0 };
    },
    now: new Date(),
  };

  return {
    deps,
    get rows() {
      return rows;
    },
    setRows(next: BatchApprovalRow[]) {
      rows = next;
    },
    expiredWrites,
    claims,
    resumes,
    get purgedFiles() {
      return purgedFiles;
    },
  };
}

describe("the batch expiry sweep", () => {
  it("resumes the parent of an expired batch exactly once", async () => {
    // Three items nobody decided: all past the 24 h TTL.
    const world = fakeWorld({
      rows: [row("pending", { expiresAt: PAST, index: 0 }), row("pending", { expiresAt: PAST, index: 1 }), row("pending", { expiresAt: PAST, index: 2 })],
    });

    const result = await runApprovalSweep(world.deps);

    // The TTL-past rows were written `expired` (one conditional write)…
    assert.equal(result.expired, 3);
    assert.deepEqual(world.expiredWrites, [["row-0", "row-1", "row-2"]]);
    assert.ok(world.rows.every((row) => row.status === "expired"));
    // …the run was claimed once…
    assert.deepEqual(world.claims, [RUN]);
    // …and resumed once, through the ordinary approval/decided shape.
    assert.equal(result.resumed, 1);
    assert.equal(world.resumes.length, 1);
    assert.equal(world.resumes[0].runId, RUN);
    assert.equal(world.resumes[0].userId, USER);
    assert.equal(world.resumes[0].approvalId, "row-0");
    assert.equal(world.resumes[0].decision, "deny", "expired counts as denied");
  });

  it("a second tick is a no-op — the run was already claimed", async () => {
    const world = fakeWorld({
      rows: [row("pending", { expiresAt: PAST }), row("pending", { expiresAt: PAST, index: 1 })],
    });

    const first = await runApprovalSweep(world.deps);
    const second = await runApprovalSweep(world.deps);

    assert.equal(first.resumed, 1);
    // The claim flipped the run out of awaiting_approval: the second tick
    // does not even list it, so nothing is written, claimed or sent again.
    assert.equal(second.scanned, 0);
    assert.equal(second.resumed, 0);
    assert.equal(world.resumes.length, 1, "exactly one resume for two ticks");
    assert.equal(world.expiredWrites.length, 1, "rows are expired once");
  });

  it("refuses to resume a run anything else already resumed", async () => {
    // Race: a human decision claimed the run between the sweep's read and
    // its claim. The claim fails → no second event is sent.
    const world = fakeWorld({
      rows: [row("pending", { expiresAt: PAST })],
    });
    const originalClaim = world.deps.claimRun;
    world.deps.claimRun = async (runId: string) => {
      await originalClaim(runId); // the human's decision wins the flip
      return false; // …and the sweep loses
    };

    const result = await runApprovalSweep(world.deps);

    assert.equal(result.resumed, 0);
    assert.equal(world.resumes.length, 0, "the loser sends no resume event");
    assert.equal(result.expired, 1, "the durable close still happened");
  });

  it("leaves a partially decided, unexpired batch alone", async () => {
    // 2 approved, 2 still pending with TTL left — a human is deciding.
    const world = fakeWorld({
      rows: [
        row("approved", { index: 0 }),
        row("approved", { index: 1 }),
        row("pending", { index: 2 }),
        row("pending", { index: 3 }),
      ],
    });

    const result = await runApprovalSweep(world.deps);

    assert.equal(result.skipped, 1);
    assert.equal(result.resumed, 0);
    assert.equal(world.expiredWrites.length, 0, "nothing is expired early");
    assert.equal(world.claims.length, 0, "the run stays parked");
    assert.equal(world.resumes.length, 0);
    // The rows are untouched — still decidable by the endpoint.
    assert.ok(world.rows.filter((row) => row.status === "pending").length === 2);
  });

  it("skips a parked run that has no batch", async () => {
    // A Phase 2 single-approval park (or any other await): not this sweep's
    // business — its own TTL rules apply.
    const world = fakeWorld({ rows: [], runs: [{ id: RUN, user_id: USER }] });
    world.deps.store.findRunBatch = async () => [];

    const result = await runApprovalSweep(world.deps);

    assert.equal(result.skipped, 1);
    assert.equal(result.resumed, 0);
    assert.equal(world.resumes.length, 0);
  });

  it("recovers a batch that was decided but whose resume never fired", async () => {
    // The decision endpoint wrote its rows and crashed before sending the
    // event: nothing is pending, the run is still parked. The sweep claims
    // it and resumes — and expires nothing, because nothing was left open.
    const world = fakeWorld({
      rows: [row("approved", { index: 0 }), row("denied", { index: 1 }), row("expired", { index: 2 })],
    });

    const result = await runApprovalSweep(world.deps);

    assert.equal(result.expired, 0);
    assert.equal(result.resumed, 1);
    assert.equal(world.resumes[0].decision, "approve", "an approved item leads");
  });

  it("the resumed round executes only approved items — none if all expired", async () => {
    // What approve_actions does with the sweep's rows on the resume pass:
    // approvedCallsOf picks the executable calls, roundDecisionReport
    // reports the rest. All three expired → nothing executes, all skipped.
    const allExpired = [row("expired", { index: 0 }), row("expired", { index: 1 }), row("expired", { index: 2 })];
    assert.deepEqual(approvedCallsOf(allExpired), []);
    assert.deepEqual(roundDecisionReport(summarizeBatch(allExpired).items), {
      executed: 0,
      denied: 0,
      skipped: 3,
      flagged: 0,
    });

    // A mixed batch executes exactly the approved items, in row order, and
    // reports the expired ones as skipped (denied by TTL).
    const mixed = [
      row("approved", { index: 0 }),
      row("expired", { index: 1 }),
      row("approved", { index: 2 }),
      row("denied", { index: 3 }),
    ];
    const calls = approvedCallsOf(mixed);
    assert.deepEqual(
      calls.map((call) => call.id),
      ["row-0", "row-2"],
      "only approved items become calls, in proposal order",
    );
    assert.deepEqual(calls.map((call) => call.args), [
      { to: "user0@example.com", subject: "Hello 0" },
      { to: "user2@example.com", subject: "Hello 2" },
    ]);
    assert.deepEqual(roundDecisionReport(summarizeBatch(mixed).items), {
      executed: 2,
      denied: 1,
      skipped: 1,
      flagged: 0,
    });
  });
});

describe("the sweep and the Review Files batch (Phase 5A, step 4)", () => {
  /** A row of the review batch — its tool is the keep. */
  function reviewRow(
    status: BatchApprovalRow["status"],
    options: { expiresAt?: string; index?: number } = {},
  ): BatchApprovalRow {
    const index = options.index ?? 0;
    return {
      id: `file-row-${index}`,
      run_id: RUN,
      batch_id: "77777777-7777-4777-8777-777777777777",
      tool_name: "workspace_keep_file",
      args: {
        path: `report-${index}.md`,
        size: 10,
        mime: "text/markdown",
        description: "The report",
        content_hash: `hash-${index}`,
      },
      args_digest: `file-digest-${index}`,
      reason: "Written by agent-1",
      status,
      expires_at: options.expiresAt ?? FUTURE,
      created_at: new Date().toISOString(),
      flagged: false,
    };
  }

  it("leaves the run parked while the review batch waits for a human", async () => {
    // The action batch is closed, the review batch is still open: the run
    // waits for the file decision — it is never resumed early.
    const world = fakeWorld({
      rows: [row("approved", { index: 0 }), reviewRow("pending", { index: 0 })],
    });

    const result = await runApprovalSweep(world.deps);

    assert.equal(result.skipped, 1);
    assert.equal(result.resumed, 0);
    assert.equal(world.claims.length, 0);
    assert.equal(world.resumes.length, 0);
  });

  it("resumes the run once every batch of it is decided", async () => {
    const world = fakeWorld({
      rows: [
        row("approved", { index: 0 }),
        reviewRow("approved", { index: 0 }),
        reviewRow("denied", { index: 1 }),
      ],
    });

    const result = await runApprovalSweep(world.deps);

    assert.equal(result.resumed, 1);
    assert.equal(world.resumes.length, 1);
  });

  it("expires the review rows that nobody decided", async () => {
    const world = fakeWorld({
      rows: [
        row("approved", { index: 0 }),
        reviewRow("pending", { expiresAt: PAST, index: 0 }),
      ],
    });

    const result = await runApprovalSweep(world.deps);

    assert.equal(result.expired, 1);
    assert.deepEqual(world.expiredWrites, [["file-row-0"]]);
    assert.equal(result.resumed, 1);
  });

  it("purges the expired workspace files in the same tick", async () => {
    const world = fakeWorld({
      rows: [row("approved", { index: 0 })],
    });

    const result = await runApprovalSweep(world.deps);

    assert.equal(world.purgedFiles, 1, "the same cron, the same tick");
    assert.equal(result.purgedFiles, 0);
  });

  it("never lets a failed purge stop the approval sweep", async () => {
    const world = fakeWorld({
      rows: [row("pending", { expiresAt: PAST, index: 0 })],
    });
    world.deps.purgeFiles = async () => {
      throw new Error("the storage is unhappy");
    };

    const result = await runApprovalSweep(world.deps);

    assert.equal(result.resumed, 1, "the sweep carried on");
  });
});
