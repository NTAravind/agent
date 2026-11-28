import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  WORK_TASK_TRANSITIONS,
  type WorkTaskActor,
  type WorkTaskStatus,
} from "@agent/shared";

import {
  deriveTaskStatus,
  maxRevisionsFor,
  reconcileWorkTask,
  transitionWorkTask,
} from "@/lib/work-tasks/status";
import {
  IllegalTransitionError,
  RevisionLimitError,
  WorkTaskAccessError,
  WorkTaskNotFoundError,
  type TaskRunState,
  type WorkTaskRow,
  type WorkTaskStore,
} from "@/lib/work-tasks/types";

/**
 * The work-task status writer — the single writer of `work_tasks.status`.
 *
 * The store is an in-memory stand-in for the table: the conditional update
 * behaves like the database's (`WHERE id = ? AND status = ANY(expectedFrom)`),
 * so the rules can be exercised without a database.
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

type FakeStore = {
  store: WorkTaskStore;
  rows: WorkTaskRow[];
  runs: Array<TaskRunState & { task_id: string | null; user_id: string }>;
};

function fakeStore(rows: WorkTaskRow[] = []): FakeStore {
  const state: FakeStore = {
    rows: [...rows],
    // A run that owns `task-1` — the acting run of the lead/child tests.
    runs: [
      {
        id: "run-1",
        task_id: "task-1",
        user_id: USER_A,
        status: "running",
        pending_approvals: 0,
        created_at: "2026-01-01T00:00:00.000Z",
      },
    ],
    store: {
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
            (row) =>
              row.user_id === userId && row.parent_task_id === parentTaskId,
          )
          .map((row) => ({ ...row }));
      },
      async create({ row, idempotencyKey }) {
        const existing = state.rows.find(
          (entry) =>
            entry.user_id === row.user_id &&
            entry.idempotency_key === idempotencyKey,
        );
        if (existing) return { task: { ...existing }, created: false };

        const created: WorkTaskRow = {
          ...(row as Omit<WorkTaskRow, "id" | "status" | "revision_count">),
          id: `task-${state.rows.length + 1}`,
          status: "pending",
          revision_count: 0,
          started_at: null,
          finished_at: null,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
        };
        state.rows.push(created);
        return { task: { ...created }, created: true };
      },
      async updateStatus(update) {
        if (update.expectedFrom.length === 0) return null;
        const row = state.rows.find((entry) => entry.id === update.taskId);
        if (!row) return null;
        // The conditional update: only a row in an expected status is written.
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
        const run = state.runs.find((entry) => entry.id === runId);
        if (!run) return null;
        return { taskId: run.task_id, userId: run.user_id };
      },
      async findParentTaskId(taskId) {
        return state.rows.find((entry) => entry.id === taskId)?.parent_task_id ?? null;
      },
      async listTaskRuns(taskId) {
        return state.runs
          .filter((run) => run.task_id === taskId)
          .map((run) => ({
            id: run.id,
            status: run.status,
            pending_approvals: run.pending_approvals,
            created_at: run.created_at,
          }));
      },
    },
  };
  return state;
}

/** A run of a task. */
function run(
  overrides: Partial<TaskRunState & { task_id: string | null; user_id: string }> = {},
): TaskRunState & { task_id: string | null; user_id: string } {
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

/** Every (from, to) pair the table knows. */
function legalPairs(): Array<{ from: WorkTaskStatus; to: WorkTaskStatus; actor: WorkTaskActor }> {
  const pairs: Array<{
    from: WorkTaskStatus;
    to: WorkTaskStatus;
    actor: WorkTaskActor;
  }> = [];
  for (const [from, targets] of Object.entries(
    WORK_TASK_TRANSITIONS,
  ) as Array<[WorkTaskStatus, Partial<Record<WorkTaskStatus, readonly WorkTaskActor[]>>]>) {
    for (const [to, actors] of Object.entries(targets) as Array<
      [WorkTaskStatus, readonly WorkTaskActor[]]
    >) {
      for (const actor of actors) {
        pairs.push({ from, to, actor });
      }
    }
  }
  return pairs;
}

describe("the work-task transition table", () => {
  it("knows every status of the database CHECK", () => {
    const statuses = Object.keys(WORK_TASK_TRANSITIONS).sort();
    assert.deepEqual(statuses, [
      "awaiting_approval",
      "awaiting_review",
      "cancelled",
      "completed",
      "failed",
      "pending",
      "running",
      "skipped",
    ]);
  });

  it("keeps completed, cancelled and skipped terminal", () => {
    for (const status of ["completed", "cancelled", "skipped"] as WorkTaskStatus[]) {
      assert.deepEqual(WORK_TASK_TRANSITIONS[status], {});
    }
  });
});

describe("transitionWorkTask", () => {
  it("applies every legal transition", async () => {
    for (const pair of legalPairs()) {
      const { store } = fakeStore([taskRow({ status: pair.from })]);
      const result = await transitionWorkTask(
        {
          taskId: "task-1",
          to: pair.to,
          expectedFrom: [pair.from],
          actor: pair.actor,
          // The run actors need a run that owns the task.
          runId: pair.actor === "lead" || pair.actor === "child" ? "run-1" : undefined,
          userId: pair.actor === "user" ? USER_A : undefined,
        },
        store,
      );

      assert.equal(result.applied, true, `${pair.actor}: ${pair.from} → ${pair.to}`);
      assert.equal(result.task.status, pair.to);
    }
  });

  it("rejects every illegal transition with a typed error", async () => {
    const legal = new Set(
      legalPairs().map((pair) => `${pair.from}->${pair.to}`),
    );

    const statuses = Object.keys(WORK_TASK_TRANSITIONS) as WorkTaskStatus[];
    const actors: WorkTaskActor[] = [
      "service",
      "reconciler",
      "lead",
      "child",
      "user",
    ];

    for (const from of statuses) {
      for (const to of statuses) {
        if (legal.has(`${from}->${to}`)) continue;
        // The same status is a no-op, not an error (checked below).
        if (from === to) continue;
        const { store } = fakeStore([taskRow({ status: from })]);
        await assert.rejects(
          transitionWorkTask(
            {
              taskId: "task-1",
              to,
              expectedFrom: [from],
              actor: "lead",
              runId: "run-1",
            },
            store,
          ),
          (error: unknown) => {
            assert.ok(error instanceof IllegalTransitionError);
            assert.equal(error.from, from);
            assert.equal(error.to, to);
            return true;
          },
          `${from} → ${to} must be illegal`,
        );
      }
    }

    // The same-status case is a no-op, not an error.
    const { store } = fakeStore([taskRow({ status: "running" })]);
    const same = await transitionWorkTask(
      {
        taskId: "task-1",
        to: "running",
        expectedFrom: ["running"],
        actor: "lead",
        runId: "run-1",
      },
      store,
    );
    assert.equal(same.applied, false);
    assert.equal(same.reason, "already");
    assert.ok(actors.length > 0);
  });

  it("is idempotent: the same call twice changes nothing the second time", async () => {
    const { store } = fakeStore([taskRow({ status: "pending" })]);
    const call = {
      taskId: "task-1",
      to: "running" as WorkTaskStatus,
      expectedFrom: ["pending" as WorkTaskStatus],
      actor: "service" as WorkTaskActor,
    };

    const first = await transitionWorkTask(call, store);
    assert.equal(first.applied, true);
    assert.ok(first.task.started_at);

    const second = await transitionWorkTask(call, store);
    assert.equal(second.applied, false);
    assert.equal(second.reason, "already");
    // The timestamp never moved.
    assert.equal(second.task.started_at, first.task.started_at);
  });

  it("lets exactly one of two concurrent updates win", async () => {
    const { store } = fakeStore([taskRow({ status: "pending" })]);

    const [first, second] = await Promise.all([
      transitionWorkTask(
        {
          taskId: "task-1",
          to: "running",
          expectedFrom: ["pending"],
          actor: "service",
        },
        store,
      ),
      transitionWorkTask(
        {
          taskId: "task-1",
          to: "running",
          expectedFrom: ["pending"],
          actor: "service",
        },
        store,
      ),
    ]);

    const applied = [first, second].filter((result) => result.applied);
    assert.equal(applied.length, 1);
    // The loser is a no-op, never an error.
    const loser = [first, second].find((result) => !result.applied);
    assert.ok(loser);
    assert.equal(loser.reason, "already");
  });

  it("treats a stale source status as a no-op", async () => {
    const { store } = fakeStore([taskRow({ status: "running" })]);

    // The caller expected `pending`, but the task is already running.
    const result = await transitionWorkTask(
      {
        taskId: "task-1",
        to: "completed",
        expectedFrom: ["pending"],
        actor: "lead",
        runId: "run-1",
      },
      store,
    );

    assert.equal(result.applied, false);
    assert.equal(result.reason, "stale");
    assert.equal(result.task.status, "running");
  });

  it("sets started_at on the first run and finished_at on the first terminal status", async () => {
    const { store } = fakeStore([taskRow({ status: "pending" })]);

    const started = await transitionWorkTask(
      {
        taskId: "task-1",
        to: "running",
        expectedFrom: ["pending"],
        actor: "service",
      },
      store,
    );
    assert.ok(started.task.started_at);
    assert.equal(started.task.finished_at, null);

    const finished = await transitionWorkTask(
      {
        taskId: "task-1",
        to: "completed",
        expectedFrom: ["running"],
        actor: "lead",
        runId: "run-1",
      },
      store,
    );
    assert.ok(finished.task.finished_at);
  });

  it("rejects a revision when the budget is used up", async () => {
    const { store } = fakeStore([
      taskRow({ status: "failed", revision_count: 2 }),
    ]);

    await assert.rejects(
      transitionWorkTask(
        {
          taskId: "task-1",
          to: "running",
          expectedFrom: ["failed"],
          actor: "lead",
          runId: "run-1",
        },
        store,
      ),
      (error: unknown) => {
        assert.ok(error instanceof RevisionLimitError);
        assert.equal(error.revisionCount, 2);
        assert.equal(error.maxRevisions, 2);
        return true;
      },
    );
  });

  it("counts a revision and allows it while the budget lasts", async () => {
    const { store } = fakeStore([
      taskRow({ status: "failed", revision_count: 1 }),
    ]);

    const result = await transitionWorkTask(
      {
        taskId: "task-1",
        to: "running",
        expectedFrom: ["failed"],
        actor: "lead",
        runId: "run-1",
      },
      store,
    );

    assert.equal(result.applied, true);
    assert.equal(result.task.revision_count, 2);
    assert.equal(result.task.status, "running");
  });

  it("reads the revision budget from the brief", () => {
    assert.equal(maxRevisionsFor({}), 2);
    assert.equal(
      maxRevisionsFor({ brief: { caps: { max_revisions: 1 } } }),
      1,
    );
  });
});

describe("the actor matrix", () => {
  it("never lets a client write", async () => {
    const { store } = fakeStore([taskRow({ status: "pending" })]);
    await assert.rejects(
      transitionWorkTask(
        {
          taskId: "task-1",
          to: "running",
          expectedFrom: ["pending"],
          actor: "client",
          userId: USER_A,
        },
        store,
      ),
      WorkTaskAccessError,
    );
  });

  it("lets the user cancel a live task and nothing else", async () => {
    const { store } = fakeStore([taskRow({ status: "running" })]);

    const cancelled = await transitionWorkTask(
      {
        taskId: "task-1",
        to: "cancelled",
        expectedFrom: ["running"],
        actor: "user",
        userId: USER_A,
      },
      store,
    );
    assert.equal(cancelled.applied, true);

    // The user may not complete a task.
    const { store: other } = fakeStore([taskRow({ status: "running" })]);
    await assert.rejects(
      transitionWorkTask(
        {
          taskId: "task-1",
          to: "completed",
          expectedFrom: ["running"],
          actor: "user",
          userId: USER_A,
        },
        other,
      ),
      IllegalTransitionError,
    );
  });

  it("keeps one user out of another user's task", async () => {
    const { store } = fakeStore([taskRow({ status: "running" })]);

    await assert.rejects(
      transitionWorkTask(
        {
          taskId: "task-1",
          to: "cancelled",
          expectedFrom: ["running"],
          actor: "user",
          userId: USER_B,
        },
        store,
      ),
      WorkTaskNotFoundError,
    );
  });

  it("lets a child finish its own task only", async () => {
    const parent = taskRow({ id: "parent", status: "running" });
    const child = taskRow({
      id: "child",
      parent_task_id: "parent",
      root_task_id: "parent",
      status: "running",
    });
    const sibling = taskRow({
      id: "sibling",
      parent_task_id: "parent",
      root_task_id: "parent",
      status: "running",
    });

    const { store, runs } = fakeStore([parent, child, sibling]);
    runs.push(run({ id: "child-run", task_id: "child" }));

    // Its own task: allowed.
    const own = await transitionWorkTask(
      {
        taskId: "child",
        to: "completed",
        expectedFrom: ["running"],
        actor: "child",
        runId: "child-run",
      },
      store,
    );
    assert.equal(own.applied, true);

    // The parent: refused.
    await assert.rejects(
      transitionWorkTask(
        {
          taskId: "parent",
          to: "completed",
          expectedFrom: ["running"],
          actor: "child",
          runId: "child-run",
        },
        store,
      ),
      WorkTaskAccessError,
    );

    // A sibling: refused.
    await assert.rejects(
      transitionWorkTask(
        {
          taskId: "sibling",
          to: "completed",
          expectedFrom: ["running"],
          actor: "child",
          runId: "child-run",
        },
        store,
      ),
      WorkTaskAccessError,
    );
  });

  it("lets the lead finish the tasks it delegated", async () => {
    const parent = taskRow({ id: "parent", status: "running" });
    const child = taskRow({
      id: "child",
      parent_task_id: "parent",
      root_task_id: "parent",
      status: "running",
    });
    const other = taskRow({ id: "other", status: "running" });

    const { store, runs } = fakeStore([parent, child, other]);
    runs.push(run({ id: "lead-run", task_id: "parent" }));

    const delegated = await transitionWorkTask(
      {
        taskId: "child",
        to: "completed",
        expectedFrom: ["running"],
        actor: "lead",
        runId: "lead-run",
      },
      store,
    );
    assert.equal(delegated.applied, true);

    // A task of another tree: refused.
    await assert.rejects(
      transitionWorkTask(
        {
          taskId: "other",
          to: "completed",
          expectedFrom: ["running"],
          actor: "lead",
          runId: "lead-run",
        },
        store,
      ),
      WorkTaskAccessError,
    );
  });

  it("lets the service actor observe, but not decide", async () => {
    const { store } = fakeStore([taskRow({ status: "running" })]);

    await assert.rejects(
      transitionWorkTask(
        {
          taskId: "task-1",
          to: "completed",
          expectedFrom: ["running"],
          actor: "service",
        },
        store,
      ),
      IllegalTransitionError,
    );
  });
});

describe("the derived status", () => {
  it("waits for the first run", () => {
    const derived = deriveTaskStatus({
      task: taskRow({ status: "pending" }),
      runs: [],
    });
    assert.equal(derived.target, null);
  });

  it("follows a run that is working", () => {
    const derived = deriveTaskStatus({
      task: taskRow({ status: "pending" }),
      runs: [run({ status: "running" })],
    });
    assert.equal(derived.target, "running");
  });

  it("follows a run that waits for an approval", () => {
    const derived = deriveTaskStatus({
      task: taskRow({ status: "running" }),
      runs: [run({ status: "awaiting_approval" })],
    });
    assert.equal(derived.target, "awaiting_approval");
  });

  it("reads a paused run as an approval park only when it has approvals", () => {
    const parked = deriveTaskStatus({
      task: taskRow({ status: "running" }),
      runs: [run({ status: "paused", pending_approvals: 2 })],
    });
    assert.equal(parked.target, "awaiting_approval");

    const sleeping = deriveTaskStatus({
      task: taskRow({ status: "running" }),
      runs: [run({ status: "paused", pending_approvals: 0 })],
    });
    assert.equal(sleeping.target, "running");
  });

  it("completes a succeeded task", () => {
    const derived = deriveTaskStatus({
      task: taskRow({ status: "running" }),
      runs: [run({ status: "succeeded" })],
    });
    assert.equal(derived.target, "completed");
  });

  it("waits for a review when the criteria ask for one", () => {
    const derived = deriveTaskStatus({
      task: taskRow({
        status: "running",
        brief: { completion_criteria: { review_required: true } },
      }),
      runs: [run({ status: "succeeded" })],
    });
    assert.equal(derived.target, "awaiting_review");
  });

  it("fails a task whose revisions are used up", () => {
    const derived = deriveTaskStatus({
      task: taskRow({ status: "running", revision_count: 2 }),
      runs: [run({ status: "failed" })],
    });
    assert.equal(derived.target, "failed");
  });

  it("leaves the revision decision to the lead", () => {
    const derived = deriveTaskStatus({
      task: taskRow({ status: "running", revision_count: 0 }),
      runs: [run({ status: "failed" })],
    });
    assert.equal(derived.target, null);
    assert.match(derived.reason, /lead decides/);
  });
});

describe("reconcileWorkTask", () => {
  it("writes the derived status", async () => {
    const { store, runs } = fakeStore([taskRow({ status: "pending" })]);
    runs.push(run({ status: "running" }));

    const result = await reconcileWorkTask("task-1", store);
    assert.equal(result.applied, true);
    assert.equal(result.task.status, "running");
  });

  it("is a no-op when the status already matches", async () => {
    const { store, runs } = fakeStore([taskRow({ status: "running" })]);
    runs.push(run({ status: "running" }));

    const result = await reconcileWorkTask("task-1", store);
    assert.equal(result.applied, false);
    assert.equal(result.target, "running");
    assert.equal(result.task.status, "running");
  });

  it("does not revive a failed task", async () => {
    const { store, runs } = fakeStore([taskRow({ status: "failed" })]);
    runs.push(run({ status: "failed" }));

    const result = await reconcileWorkTask("task-1", store);
    assert.equal(result.applied, false);
    assert.equal(result.task.status, "failed");
  });
});
