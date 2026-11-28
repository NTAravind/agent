import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createWorkTask,
  workTaskIdempotencyKey,
} from "@/lib/work-tasks/store";
import type { WorkTaskRow, WorkTaskStore } from "@/lib/work-tasks/types";

/**
 * The creation path of a work task.
 *
 * The idempotency key is derived from the caller's request id (never from
 * the goal text), so a retried request returns the task that was created the
 * first time — and two different requests create two tasks.
 */

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

/** An in-memory stand-in for the table (the unique index included). */
function fakeStore(): { store: WorkTaskStore; rows: WorkTaskRow[] } {
  const rows: WorkTaskRow[] = [];
  let counter = 0;

  const store: WorkTaskStore = {
    async get(taskId, userId) {
      const row = rows.find((entry) => entry.id === taskId);
      if (!row) return null;
      if (userId && row.user_id !== userId) return null;
      return { ...row };
    },
    async listByRoot(rootTaskId, userId) {
      return rows
        .filter(
          (row) =>
            row.user_id === userId &&
            (row.root_task_id === rootTaskId || row.id === rootTaskId),
        )
        .map((row) => ({ ...row }));
    },
    async listChildren(parentTaskId, userId) {
      return rows
        .filter(
          (row) =>
            row.user_id === userId && row.parent_task_id === parentTaskId,
        )
        .map((row) => ({ ...row }));
    },
    async create({ row, idempotencyKey }) {
      // The unique index: one task per (user, idempotency key).
      const existing = rows.find(
        (entry) =>
          entry.user_id === row.user_id &&
          entry.idempotency_key === idempotencyKey,
      );
      if (existing) return { task: { ...existing }, created: false };

      counter += 1;
      const created: WorkTaskRow = {
        ...(row as Omit<WorkTaskRow, "id" | "status" | "revision_count">),
        id: `task-${counter}`,
        status: "pending",
        revision_count: 0,
        started_at: null,
        finished_at: null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      };
      rows.push(created);
      return { task: { ...created }, created: true };
    },
    async updateStatus() {
      return null;
    },
    async findRunTask() {
      return null;
    },
    async findParentTaskId() {
      return null;
    },
    async listTaskRuns() {
      return [];
    },
  };

  return { store, rows };
}

describe("the work-task idempotency key", () => {
  it("is derived from the user, the agent, the thread and the request id", () => {
    const key = workTaskIdempotencyKey({
      userId: USER_A,
      agentId: "agent-1",
      threadId: "thread-1",
      clientRequestId: "request-1",
    });

    assert.match(key, /^[0-9a-f]{64}$/);
    assert.equal(
      key,
      workTaskIdempotencyKey({
        userId: USER_A,
        agentId: "agent-1",
        threadId: "thread-1",
        clientRequestId: "request-1",
      }),
    );
    assert.notEqual(
      key,
      workTaskIdempotencyKey({
        userId: USER_B,
        agentId: "agent-1",
        threadId: "thread-1",
        clientRequestId: "request-1",
      }),
    );
    assert.notEqual(
      key,
      workTaskIdempotencyKey({
        userId: USER_A,
        agentId: "agent-2",
        threadId: "thread-1",
        clientRequestId: "request-1",
      }),
    );
    assert.notEqual(
      key,
      workTaskIdempotencyKey({
        userId: USER_A,
        agentId: "agent-1",
        threadId: "thread-2",
        clientRequestId: "request-1",
      }),
    );
    assert.notEqual(
      key,
      workTaskIdempotencyKey({
        userId: USER_A,
        agentId: "agent-1",
        threadId: "thread-1",
        clientRequestId: "request-2",
      }),
    );
  });
});

describe("createWorkTask", () => {
  it("returns the same task for the same client request id", async () => {
    const { store, rows } = fakeStore();

    const first = await createWorkTask(
      {
        userId: USER_A,
        objective: "buy milk",
        clientRequestId: "request-1",
      },
      store,
    );
    const second = await createWorkTask(
      {
        userId: USER_A,
        objective: "buy milk",
        clientRequestId: "request-1",
      },
      store,
    );

    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(second.task.id, first.task.id);
    assert.equal(rows.length, 1);
  });

  it("creates two tasks for two different request ids", async () => {
    const { store, rows } = fakeStore();

    await createWorkTask(
      { userId: USER_A, objective: "buy milk", clientRequestId: "request-1" },
      store,
    );
    await createWorkTask(
      { userId: USER_A, objective: "buy milk", clientRequestId: "request-2" },
      store,
    );

    assert.equal(rows.length, 2);
  });

  it("does not derive the key from the goal text", async () => {
    const { store, rows } = fakeStore();

    await createWorkTask(
      { userId: USER_A, objective: "buy milk", clientRequestId: "request-1" },
      store,
    );
    await createWorkTask(
      { userId: USER_A, objective: "buy bread", clientRequestId: "request-1" },
      store,
    );

    // The same request id is the same request, whatever it says.
    assert.equal(rows.length, 1);
  });

  it("gives every request without an id its own task", async () => {
    const { store, rows } = fakeStore();

    await createWorkTask({ userId: USER_A, objective: "buy milk" }, store);
    await createWorkTask({ userId: USER_A, objective: "buy milk" }, store);

    assert.equal(rows.length, 2);
  });

  it("keeps two users apart", async () => {
    const { store, rows } = fakeStore();

    await createWorkTask(
      { userId: USER_A, objective: "buy milk", clientRequestId: "request-1" },
      store,
    );
    await createWorkTask(
      { userId: USER_B, objective: "buy milk", clientRequestId: "request-1" },
      store,
    );

    assert.equal(rows.length, 2);
    const first = await store.get(rows[0].id, USER_B);
    assert.equal(first, null);
  });

  it("starts in pending with no revision", async () => {
    const { store } = fakeStore();
    const { task } = await createWorkTask(
      { userId: USER_A, objective: "buy milk", clientRequestId: "request-1" },
      store,
    );

    assert.equal(task.status, "pending");
    assert.equal(task.revision_count, 0);
    assert.equal(task.started_at, null);
    assert.equal(task.finished_at, null);
  });
});
