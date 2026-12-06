import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  currentTaskOf,
  describeEvent,
  getBotOverview,
  recentTerminalTasks,
} from "@/lib/bot-views/overview";
import {
  USER_A,
  USER_B,
  agentRow,
  approvalRow,
  eventRow,
  fakeStore,
  runRow,
  taskRow,
} from "@/lib/bot-views/__tests__/fake-store";

/**
 * The Bot overview (Phase 6A, step 1).
 *
 * Everything the Bot screen shows, in **one** bounded read: the live task and
 * its status, the progress, the specialists that work right now, the bounded
 * activity, the pending approvals, the finished tasks, the file counts and
 * the routine count.
 */

const TASK = "33333333-3333-4333-8333-333333333333";
const CHILD = "77777777-7777-4777-8777-777777777777";
const RUN = "55555555-5555-4555-8555-555555555555";
const CHILD_RUN = "88888888-8888-4888-8888-888888888888";
const AGENT = "44444444-4444-4444-8444-444444444444";

describe("the Bot overview", () => {
  it("answers nothing for a Bot of another account", async () => {
    const { store } = fakeStore({
      agents: [agentRow({ id: AGENT, user_id: USER_B })],
    });

    const overview = await getBotOverview(USER_A, AGENT, store);

    assert.equal(overview, null, "another account's Bot is missing, not forbidden");
  });

  it("shows the live task, its progress and its stage", async () => {
    const { store } = fakeStore({
      agents: [agentRow({ id: AGENT })],
      tasks: [
        taskRow({
          id: TASK,
          agent_id: AGENT,
          status: "running",
          brief: { stages: [{ name: "Research", dependsOnStages: [] }, { name: "Write", dependsOnStages: [0] }] },
        }),
        taskRow({ id: CHILD, parent_task_id: TASK, root_task_id: TASK, status: "completed", agent_id: null }),
        taskRow({ id: "99999999-9999-4999-8999-999999999999", parent_task_id: TASK, root_task_id: TASK, status: "running", agent_id: null }),
      ],
      runs: [runRow({ id: RUN, work_task_id: TASK })],
    });

    const overview = await getBotOverview(USER_A, AGENT, store);

    assert.ok(overview);
    assert.equal(overview.currentTask?.id, TASK);
    assert.equal(overview.currentTask?.status, "running");
    assert.equal(overview.currentTask?.childCount, 2);
    assert.equal(overview.currentTask?.childCompleted, 1);
    assert.equal(overview.currentTask?.stageCount, 2);
  });

  it("shows the specialists that are working right now", async () => {
    const { store } = fakeStore({
      agents: [agentRow({ id: AGENT })],
      tasks: [taskRow({ id: TASK, agent_id: AGENT })],
      runs: [
        runRow({ id: RUN, work_task_id: TASK, status: "running" }),
        runRow({ id: CHILD_RUN, work_task_id: TASK, status: "awaiting_approval", agent_id: null, goal: "Collect the quotes" }),
        runRow({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", work_task_id: TASK, status: "succeeded", agent_id: null }),
      ],
    });

    const overview = await getBotOverview(USER_A, AGENT, store);

    assert.ok(overview);
    assert.deepEqual(
      overview.activeSpecialists.map((specialist) => specialist.runId),
      [RUN, CHILD_RUN],
      "a finished run is not a specialist any more",
    );
    assert.equal(overview.activeSpecialists[1]?.goal, "Collect the quotes");
  });

  it("shows a bounded activity without the raw payload", async () => {
    const { store } = fakeStore({
      agents: [agentRow({ id: AGENT })],
      tasks: [taskRow({ id: TASK, agent_id: AGENT })],
      runs: [runRow({ id: RUN, work_task_id: TASK })],
      events: [
        eventRow({ id: 1, payload: { message: "The lead started the round" } }),
        eventRow({ id: 2, payload: { tool: "web_search" } }),
        eventRow({ id: 3, payload: null }),
      ],
    });

    const overview = await getBotOverview(USER_A, AGENT, store);

    assert.ok(overview);
    assert.equal(overview.activity.length, 3);
    assert.equal(overview.activity[0]?.message, "The lead started the round");
    assert.equal(overview.activity[1]?.message, "Used web_search");
    assert.equal(overview.activity[2]?.message, "node start");
  });

  it("counts the approvals that wait, the files and the routines", async () => {
    const { store } = fakeStore({
      agents: [agentRow({ id: AGENT })],
      tasks: [taskRow({ id: TASK, agent_id: AGENT })],
      runs: [runRow({ id: RUN, work_task_id: TASK })],
      approvals: [approvalRow({ id: "11111111-1111-4111-8111-111111111111", run_id: RUN })],
      fileCounts: { kept: 3, pendingReview: 1 },
      routineCount: 2,
    });

    const overview = await getBotOverview(USER_A, AGENT, store);

    assert.ok(overview);
    assert.equal(overview.pendingApprovals, 1);
    assert.equal(overview.files.kept, 3);
    assert.equal(overview.files.pendingReview, 1);
    assert.equal(overview.routineCount, 2);
  });

  it("is idle — not broken — when the Bot has nothing to do", async () => {
    const { store } = fakeStore({
      agents: [agentRow({ id: AGENT })],
      tasks: [],
    });

    const overview = await getBotOverview(USER_A, AGENT, store);

    assert.ok(overview);
    assert.equal(overview.currentTask, null);
    assert.deepEqual(overview.activeSpecialists, []);
    assert.deepEqual(overview.activity, []);
    assert.equal(overview.pendingApprovals, 0);
    assert.equal(overview.files.kept, 0);
  });

  it("lists the finished tasks with their own status", async () => {
    const { store } = fakeStore({
      agents: [agentRow({ id: AGENT })],
      tasks: [
        taskRow({ id: TASK, agent_id: AGENT, status: "completed", updated_at: "2026-12-06T12:00:00.000Z" }),
        taskRow({ id: CHILD, agent_id: AGENT, status: "failed", updated_at: "2026-12-06T13:00:00.000Z" }),
      ],
    });

    const overview = await getBotOverview(USER_A, AGENT, store);

    assert.ok(overview);
    assert.deepEqual(
      overview.recentTasks.map((task) => task.status),
      ["failed", "completed"],
      "the newest first — and a failure is shown as a failure",
    );
  });
});

describe("the pure helpers", () => {
  it("picks the newest live task", () => {
    const live = currentTaskOf([
      taskRow({ id: TASK, status: "completed" }),
      taskRow({ id: CHILD, status: "running", created_at: "2026-12-06T12:00:00.000Z" }),
      taskRow({ id: RUN, status: "awaiting_approval", created_at: "2026-12-06T13:00:00.000Z" }),
    ]);

    assert.equal(live?.id, RUN);
  });

  it("has no live task when everything is finished", () => {
    assert.equal(
      currentTaskOf([taskRow({ status: "completed" }), taskRow({ id: CHILD, status: "failed" })]),
      null,
    );
  });

  it("sorts the finished tasks by how recently they changed", () => {
    const sorted = recentTerminalTasks([
      taskRow({ id: TASK, status: "completed", updated_at: "2026-12-06T12:00:00.000Z" }),
      taskRow({ id: CHILD, status: "failed", updated_at: "2026-12-06T13:00:00.000Z" }),
    ]);

    assert.deepEqual(sorted.map((task) => task.id), [CHILD, TASK]);
  });

  it("describes an event without leaking its payload", () => {
    assert.equal(describeEvent(eventRow({ payload: { message: "  Done  " } })), "Done");
    assert.equal(describeEvent(eventRow({ payload: { tool: "web_search" } })), "Used web_search");
    assert.equal(describeEvent(eventRow({ payload: { goal: "Find the quotes" } })), "Find the quotes");
    assert.equal(describeEvent(eventRow({ type: "node_end", payload: null })), "node end");
  });
});
