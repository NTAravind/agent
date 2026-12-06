import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  isLegalTransition,
  nextWorkTaskStatuses,
  WORK_TASK_TRANSITIONS,
} from "@agent/shared";

import { transitionWorkTask } from "@/lib/work-tasks/status";
import { syncRunTask } from "@/lib/work-tasks/run-sync";
import type {
  TaskRunState,
  WorkTaskRow,
  WorkTaskStatusUpdate,
  WorkTaskStore,
} from "@/lib/work-tasks/types";

/**
 * Step 0 (Phase 5A) — the `pending → failed` transition.
 *
 * A run that fails **before its first node** (a routine occurrence, a
 * delegated child that never got going) used to leave the task `pending`
 * forever: the transition table had no edge for it, the reconciler's derived
 * `failed` could not be written, and the row was left in a state that said
 * "not started yet" for a run that had already died.
 *
 * The edge exists for the **service only** — the run lifecycle observes the
 * failure. A client and a child can never use it.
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

function run(overrides: Partial<FakeRun> = {}): FakeRun {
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

describe("the pending → failed transition", () => {
  it("is in the shared table, for the service only", () => {
    assert.deepEqual(WORK_TASK_TRANSITIONS.pending?.failed, ["service"]);
    assert.equal(isLegalTransition("pending", "failed", "service"), true);
  });

  it("a client may never use it", () => {
    assert.equal(isLegalTransition("pending", "failed", "client"), false);
    assert.equal(nextWorkTaskStatuses("pending", "client").includes("failed"), false);
  });

  it("a child may never use it", () => {
    assert.equal(isLegalTransition("pending", "failed", "child"), false);
    assert.equal(nextWorkTaskStatuses("pending", "child").includes("failed"), false);
  });

  it("the lead may not use it either — the service observes the failure", () => {
    assert.equal(isLegalTransition("pending", "failed", "lead"), false);
    assert.equal(isLegalTransition("pending", "failed", "reconciler"), false);
  });

  it("the writer applies it for the service", async () => {
    const { store, rows, writes } = fakeStore(
      [taskRow({ status: "pending" })],
      [run({ status: "failed" })],
    );
    const result = await transitionWorkTask(
      {
        taskId: "task-1",
        to: "failed",
        expectedFrom: ["pending"],
        actor: "service",
      },
      store,
    );
    assert.equal(result.applied, true);
    assert.equal(result.reason, "applied");
    assert.equal(rows[0].status, "failed");
    assert.ok(rows[0].finished_at, "a terminal status stamps finished_at");
    assert.equal(writes.length, 1);
  });

  it("the writer refuses it for a client", async () => {
    const { store, rows } = fakeStore(
      [taskRow({ status: "pending" })],
      [run({ status: "failed" })],
    );
    await assert.rejects(
      () =>
        transitionWorkTask(
          {
            taskId: "task-1",
            to: "failed",
            expectedFrom: ["pending"],
            actor: "client",
          },
          store,
        ),
      /clients may read work tasks, but never write them/,
    );
    assert.equal(rows[0].status, "pending");
  });

  it("the writer refuses it for a child — even on its own task", async () => {
    const { store, rows } = fakeStore(
      [taskRow({ status: "pending" })],
      [run({ id: "run-child", status: "failed" })],
    );
    await assert.rejects(
      () =>
        transitionWorkTask(
          {
            taskId: "task-1",
            to: "failed",
            expectedFrom: ["pending"],
            actor: "child",
            runId: "run-child",
          },
          store,
        ),
      /A child may not move a work task from pending to failed/,
    );
    assert.equal(rows[0].status, "pending");
  });

  it("a pre-first-node failure ends the task failed", async () => {
    // A routine occurrence: the brief spends its whole revision budget, so
    // there is nothing left to revise.
    const { store, rows } = fakeStore(
      [
        taskRow({
          status: "pending",
          brief: { caps: { max_revisions: 0 } },
        }),
      ],
      [run({ status: "failed" })],
    );
    const result = await syncRunTask({ runId: "run-1", phase: "failure" }, store);
    assert.equal(result.applied, true);
    assert.equal(result.target, "failed");
    assert.equal(rows[0].status, "failed");
    assert.ok(rows[0].finished_at);
  });

  it("is idempotent — the same failure applied twice changes nothing", async () => {
    const { store, rows, writes } = fakeStore(
      [taskRow({ status: "pending", brief: { caps: { max_revisions: 0 } } })],
      [run({ status: "failed" })],
    );
    const first = await syncRunTask(
      { runId: "run-1", phase: "failure" },
      store,
    );
    const second = await syncRunTask(
      { runId: "run-1", phase: "failure" },
      store,
    );
    assert.equal(first.applied, true);
    assert.equal(second.applied, false, "the second failure writes nothing");
    assert.equal(rows[0].status, "failed");
    // One write only: the second call found the task already failed.
    assert.equal(writes.length, 1);
  });

  it("a task that started keeps the lead's decision — it is not failed behind its back", async () => {
    const { store, rows } = fakeStore(
      [taskRow({ status: "running" })],
      [run({ status: "failed" })],
    );
    const result = await syncRunTask({ runId: "run-1", phase: "failure" }, store);
    assert.equal(result.applied, false);
    assert.equal(result.target, null);
    assert.match(result.reason, /lead decides/);
    assert.equal(rows[0].status, "running");
  });

  it("only the task the failed run points at is touched", async () => {
    const { store, rows } = fakeStore(
      [
        taskRow({ id: "task-1", status: "pending", brief: { caps: { max_revisions: 0 } } }),
        taskRow({ id: "task-2", status: "pending", brief: { caps: { max_revisions: 0 } } }),
      ],
      [run({ id: "run-1", task_id: "task-1", status: "failed" })],
    );
    const result = await syncRunTask({ runId: "run-1", phase: "failure" }, store);
    assert.equal(result.taskId, "task-1");
    assert.equal(result.applied, true);
    assert.equal(rows[0].status, "failed");
    assert.equal(rows[1].status, "pending", "the other task is untouched");
  });
});
