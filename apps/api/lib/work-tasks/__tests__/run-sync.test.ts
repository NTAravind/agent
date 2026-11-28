import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { syncRunTask, type RunTaskSyncPhase } from "@/lib/work-tasks/run-sync";
import type {
  TaskRunState,
  WorkTaskRow,
  WorkTaskStatusUpdate,
  WorkTaskStore,
} from "@/lib/work-tasks/types";

/**
 * The run → task sync: every run lifecycle moment (start, park, resume,
 * success, failure, cancel) goes through the Phase 2 single writer, and a run
 * without a task is never touched.
 *
 * The store is an in-memory stand-in with the same conditional-update
 * semantics as the table (`WHERE status = ANY(expectedFrom)`).
 */

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

function taskRow(overrides: Partial<WorkTaskRow> = {}): WorkTaskRow {
  return {
    id: "task-1",
    user_id: USER_A,
    agent_id: null,
    root_task_id: null,
    parent_task_id: null,
    stage: 0,
    depends_on: [],
    idempotency_key: null,
    conversation_id: null,
    routine_id: null,
    objective: "do the thing",
    brief: {},
    plan: [],
    status: "pending",
    result: null,
    completion_criteria: {},
    revision_count: 0,
    started_at: null,
    finished_at: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

type FakeRun = TaskRunState & { task_id: string | null; user_id: string };

function fakeStore(
  rows: WorkTaskRow[],
  runs: FakeRun[],
): { store: WorkTaskStore; rows: WorkTaskRow[]; writes: WorkTaskStatusUpdate[] } {
  const state = { rows: [...rows], writes: [] as WorkTaskStatusUpdate[] };
  const store: WorkTaskStore = {
    async get(taskId, userId) {
      const row = state.rows.find((entry) => entry.id === taskId);
      if (!row) return null;
      if (userId && row.user_id !== userId) return null;
      return { ...row };
    },
    async listByRoot(rootTaskId, userId) {
      return state.rows
        .filter(
          (row) =>
            row.user_id === userId &&
            (row.root_task_id === rootTaskId || row.id === rootTaskId),
        )
        .map((row) => ({ ...row }));
    },
    async listChildren(parentTaskId, userId) {
      return state.rows
        .filter(
          (row) => row.user_id === userId && row.parent_task_id === parentTaskId,
        )
        .map((row) => ({ ...row }));
    },
    async create() {
      throw new Error("create is not used by the sync");
    },
    async updateStatus(update) {
      state.writes.push(update);
      const row = state.rows.find((entry) => entry.id === update.taskId);
      if (!row) return null;
      if (!update.expectedFrom.includes(row.status)) return null;
      row.status = update.to;
      if (update.revisionCount !== undefined) {
        row.revision_count = update.revisionCount;
      }
      if (update.startedAt !== undefined) row.started_at = update.startedAt;
      if (update.finishedAt !== undefined) row.finished_at = update.finishedAt;
      row.updated_at = "2026-01-02T00:00:00.000Z";
      return { ...row };
    },
    async findRunTask(runId) {
      const run = runs.find((entry) => entry.id === runId);
      if (!run) return null;
      return { taskId: run.task_id, userId: run.user_id };
    },
    async findParentTaskId(taskId) {
      return (
        state.rows.find((entry) => entry.id === taskId)?.parent_task_id ?? null
      );
    },
    async listTaskRuns(taskId) {
      return runs
        .filter((run) => run.task_id === taskId)
        .map((run) => ({
          id: run.id,
          status: run.status,
          pending_approvals: run.pending_approvals,
          created_at: run.created_at,
        }));
    },
  };
  return { store, ...state };
}

function run(
  overrides: Partial<FakeRun> = {},
): FakeRun {
  return {
    id: "run-1",
    task_id: "task-1",
    user_id: USER_A,
    status: "running",
    pending_approvals: 0,
    created_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const ALL_PHASES: RunTaskSyncPhase[] = [
  "start",
  "park",
  "resume",
  "success",
  "failure",
  "cancel",
];

describe("run → task sync", () => {
  it("leaves a run without a task untouched, in every phase", async () => {
    for (const phase of ALL_PHASES) {
      const { store, rows, writes } = fakeStore(
        [taskRow()],
        [run({ task_id: null })],
      );
      const result = await syncRunTask(
        { runId: "run-1", phase, userId: USER_A },
        store,
      );
      assert.equal(result.taskId, null, `phase ${phase}`);
      assert.equal(result.applied, false, `phase ${phase}`);
      assert.equal(rows[0].status, "pending", `phase ${phase} wrote the task`);
      assert.equal(writes.length, 0, `phase ${phase} issued a write`);
    }
  });

  it("start: a running run lifts the task out of pending", async () => {
    const { store, rows } = fakeStore(
      [taskRow()],
      [run({ status: "running" })],
    );
    const result = await syncRunTask({ runId: "run-1", phase: "start" }, store);
    assert.equal(result.applied, true);
    assert.equal(result.target, "running");
    assert.equal(rows[0].status, "running");
    // The writer stamps the real clock on the first `→ running`.
    assert.ok(rows[0].started_at);
    assert.equal(Number.isNaN(Date.parse(rows[0].started_at)), false);
  });

  it("park: a run waiting for an approval lifts the task to awaiting_approval", async () => {
    const { store, rows } = fakeStore(
      [taskRow({ status: "running" })],
      [run({ status: "awaiting_approval" })],
    );
    const result = await syncRunTask({ runId: "run-1", phase: "park" }, store);
    assert.equal(result.applied, true);
    assert.equal(rows[0].status, "awaiting_approval");
  });

  it("resume: a paused run without pending approvals derives running", async () => {
    const { store, rows } = fakeStore(
      [taskRow({ status: "awaiting_approval" })],
      [run({ status: "paused", pending_approvals: 0 })],
    );
    const result = await syncRunTask(
      { runId: "run-1", phase: "resume" },
      store,
    );
    assert.equal(result.applied, true);
    assert.equal(result.target, "running");
    assert.equal(rows[0].status, "running");
  });

  it("resume: a paused run with a pending approval derives awaiting_approval", async () => {
    const { store, rows } = fakeStore(
      [taskRow({ status: "running" })],
      [run({ status: "paused", pending_approvals: 1 })],
    );
    const result = await syncRunTask(
      { runId: "run-1", phase: "resume" },
      store,
    );
    assert.equal(result.applied, true);
    assert.equal(rows[0].status, "awaiting_approval");
  });

  it("failure: with revisions left the reconciler leaves the decision to the lead", async () => {
    const { store, rows, writes } = fakeStore(
      [taskRow({ status: "running" })],
      [run({ status: "failed" })],
    );
    const result = await syncRunTask(
      { runId: "run-1", phase: "failure" },
      store,
    );
    assert.equal(result.applied, false);
    assert.equal(result.target, null);
    assert.match(result.reason, /lead decides/);
    assert.equal(rows[0].status, "running");
    assert.equal(writes.length, 0);
  });

  it("failure: with the revision budget exhausted the task fails", async () => {
    const { store, rows } = fakeStore(
      [taskRow({ status: "running", revision_count: 2 })],
      [run({ status: "failed" })],
    );
    const result = await syncRunTask(
      { runId: "run-1", phase: "failure" },
      store,
    );
    assert.equal(result.applied, true);
    assert.equal(rows[0].status, "failed");
    assert.ok(rows[0].finished_at);
  });

  it("success: a succeeded run completes the task", async () => {
    const { store, rows } = fakeStore(
      [taskRow({ status: "running" })],
      [run({ status: "succeeded" })],
    );
    const result = await syncRunTask(
      { runId: "run-1", phase: "success" },
      store,
    );
    assert.equal(result.applied, true);
    assert.equal(result.target, "completed");
    assert.equal(rows[0].status, "completed");
  });

  it("success: a brief that requires review lands in awaiting_review", async () => {
    const { store, rows } = fakeStore(
      [
        taskRow({
          status: "running",
          brief: { completion_criteria: { review_required: true } },
        }),
      ],
      [run({ status: "succeeded" })],
    );
    const result = await syncRunTask(
      { runId: "run-1", phase: "success" },
      store,
    );
    assert.equal(result.applied, true);
    assert.equal(rows[0].status, "awaiting_review");
  });

  it("success: never overwrites a lead decision taken while the run finished", async () => {
    // The supervisor's merge put the task in awaiting_review (verify found
    // gaps) before the run row flipped to succeeded.
    const { store, rows } = fakeStore(
      [taskRow({ status: "awaiting_review" })],
      [run({ status: "succeeded" })],
    );
    const result = await syncRunTask(
      { runId: "run-1", phase: "success" },
      store,
    );
    assert.equal(result.applied, false);
    assert.equal(rows[0].status, "awaiting_review");
  });

  it("success: never revives a task the lead already failed", async () => {
    const { store, rows } = fakeStore(
      [taskRow({ status: "failed" })],
      [run({ status: "succeeded" })],
    );
    const result = await syncRunTask(
      { runId: "run-1", phase: "success" },
      store,
    );
    assert.equal(result.applied, false);
    assert.equal(rows[0].status, "failed");
  });

  it("cancel: the user's cancellation cancels a live task", async () => {
    const { store, rows } = fakeStore(
      [taskRow({ status: "running" })],
      [run({ status: "cancelled" })],
    );
    const result = await syncRunTask(
      { runId: "run-1", phase: "cancel", userId: USER_A },
      store,
    );
    assert.equal(result.applied, true);
    assert.equal(rows[0].status, "cancelled");
    assert.ok(rows[0].finished_at);
  });

  it("cancel: an already-terminal task is a no-op, not an error", async () => {
    const { store, rows } = fakeStore(
      [taskRow({ status: "completed" })],
      [run({ status: "cancelled" })],
    );
    const result = await syncRunTask(
      { runId: "run-1", phase: "cancel", userId: USER_A },
      store,
    );
    assert.equal(result.applied, false);
    assert.equal(rows[0].status, "completed");
  });

  it("cancel: another user's task cannot be cancelled", async () => {
    const { store, rows } = fakeStore(
      [taskRow({ status: "running" })],
      [run({ status: "cancelled" })],
    );
    const result = await syncRunTask(
      { runId: "run-1", phase: "cancel", userId: USER_B },
      store,
    );
    assert.equal(result.applied, false);
    assert.equal(rows[0].status, "running");
  });

  it("cancel: without an acting user it fails loudly", async () => {
    const { store } = fakeStore([taskRow()], [run({ status: "cancelled" })]);
    await assert.rejects(
      syncRunTask({ runId: "run-1", phase: "cancel" }, store),
      /requires the acting user/,
    );
  });

  it("is idempotent: the same sync twice changes the task once", async () => {
    const { store, rows, writes } = fakeStore(
      [taskRow()],
      [run({ status: "running" })],
    );
    const first = await syncRunTask(
      { runId: "run-1", phase: "start" },
      store,
    );
    const second = await syncRunTask(
      { runId: "run-1", phase: "start" },
      store,
    );
    assert.equal(first.applied, true);
    assert.equal(second.applied, false);
    assert.equal(rows[0].status, "running");
    assert.equal(writes.length, 1);
  });
});
