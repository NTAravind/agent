import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildTaskCompletePart,
  postTaskCompleteCard,
  taskCompleteMessageId,
  type TaskCompleteDeps,
} from "@/lib/agent/task-complete";

/**
 * The `task-complete` message part (checklist 3.9).
 *
 * The card carries the four ids the app needs ("*<Bot> completed your task*"
 * + **Open chat**), and it is written **once**: the message id is derived
 * from the run id, so a retried transcript write updates the same row.
 */

const RUN_ID = "3f0c2a8e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
const TASK_ID = "9b1c2d3e-4f50-4a6b-8c9d-0e1f2a3b4c5d";

/** The messages a run wrote. */
function fakeWriter() {
  const written: Array<{
    messageId: string;
    parts: Array<Record<string, unknown>>;
    threadId: string;
    userId: string;
  }> = [];
  const deps: TaskCompleteDeps = {
    loadRun: async () => ({
      user_id: "user-1",
      thread_id: "thread-1",
      agent_id: "agent-a",
      status: "succeeded",
      work_task_id: TASK_ID,
    }),
    loadTask: async () => ({
      id: TASK_ID,
      parent_task_id: null,
      status: "completed",
    }),
    writeMessage: async (input) => {
      written.push(input);
    },
  };
  return { written, deps };
}

describe("the task-complete part", () => {
  it("carries the four ids the app needs", () => {
    const part = buildTaskCompletePart({
      workTaskId: TASK_ID,
      runId: RUN_ID,
      agentId: "agent-a",
      conversationId: "thread-1",
      status: "completed",
    });
    assert.equal(part.type, "task-complete");
    assert.equal(part.work_task_id, TASK_ID);
    assert.equal(part.run_id, RUN_ID);
    assert.equal(part.agent_id, "agent-a");
    assert.equal(part.conversation_id, "thread-1");
  });

  it("keeps the honest status of a failed task", () => {
    const part = buildTaskCompletePart({
      workTaskId: TASK_ID,
      runId: RUN_ID,
      agentId: "agent-a",
      conversationId: "thread-1",
      status: "failed",
    });
    assert.equal(part.status, "failed");
  });

  it("uses a stable message id that is not the answer's message id", () => {
    const id = taskCompleteMessageId(RUN_ID);
    assert.equal(id, taskCompleteMessageId(RUN_ID));
    assert.notEqual(id, RUN_ID);
    // A valid UUID — the message table's id.
    assert.match(
      id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    assert.notEqual(id, taskCompleteMessageId("another-run"));
  });
});

describe("posting the card", () => {
  it("writes the card into the run's conversation", async () => {
    const { written, deps } = fakeWriter();
    await postTaskCompleteCard(RUN_ID, deps);

    assert.equal(written.length, 1);
    const message = written[0];
    assert.equal(message.threadId, "thread-1");
    assert.equal(message.userId, "user-1");
    assert.equal(message.messageId, taskCompleteMessageId(RUN_ID));
    assert.deepEqual(message.parts, [
      {
        type: "task-complete",
        work_task_id: TASK_ID,
        run_id: RUN_ID,
        agent_id: "agent-a",
        conversation_id: "thread-1",
        status: "completed",
      },
    ]);
  });

  it("writes the same row twice — the card appears once", async () => {
    const { written, deps } = fakeWriter();
    await postTaskCompleteCard(RUN_ID, deps);
    await postTaskCompleteCard(RUN_ID, deps);

    assert.equal(written.length, 2);
    assert.equal(written[0].messageId, written[1].messageId);
  });

  it("stays quiet for a delegated child — the lead reports for it", async () => {
    const { written, deps } = fakeWriter();
    await postTaskCompleteCard(RUN_ID, {
      ...deps,
      loadTask: async () => ({
        id: TASK_ID,
        parent_task_id: "root-task",
        status: "completed",
      }),
    });
    assert.equal(written.length, 0);
  });

  it("stays quiet for a run without a task", async () => {
    const { written, deps } = fakeWriter();
    await postTaskCompleteCard(RUN_ID, {
      ...deps,
      loadRun: async () => ({
        user_id: "user-1",
        thread_id: "thread-1",
        agent_id: "agent-a",
        status: "succeeded",
        work_task_id: null,
      }),
    });
    assert.equal(written.length, 0);
  });

  it("stays quiet while the run is still going", async () => {
    const { written, deps } = fakeWriter();
    await postTaskCompleteCard(RUN_ID, {
      ...deps,
      loadRun: async () => ({
        user_id: "user-1",
        thread_id: "thread-1",
        agent_id: "agent-a",
        status: "running",
        work_task_id: TASK_ID,
      }),
    });
    assert.equal(written.length, 0);
  });

  it("stays quiet without a conversation to post into", async () => {
    const { written, deps } = fakeWriter();
    await postTaskCompleteCard(RUN_ID, {
      ...deps,
      loadRun: async () => ({
        user_id: "user-1",
        thread_id: null,
        agent_id: "agent-a",
        status: "succeeded",
        work_task_id: TASK_ID,
      }),
    });
    assert.equal(written.length, 0);
  });

  it("never breaks the run that already succeeded", async () => {
    const { written, deps } = fakeWriter();
    await postTaskCompleteCard(RUN_ID, {
      ...deps,
      writeMessage: async () => {
        throw new Error("the database is down");
      },
    });
    assert.equal(written.length, 0);
  });
});
