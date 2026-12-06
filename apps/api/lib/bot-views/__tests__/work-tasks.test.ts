import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildWorkTaskNode,
  buildWorkTaskSummary,
  listWorkTasksView,
  getWorkTaskDetailView,
  manifestOf,
  notExecutedOf,
  stagesOf,
  summarizeResult,
  workspaceFilesOf,
} from "@/lib/bot-views/work-tasks";
import {
  USER_A,
  USER_B,
  agentRow,
  approvalRow,
  fakeStore,
  runRow,
  taskRow,
} from "@/lib/bot-views/__tests__/fake-store";

/**
 * The task views (Phase 6A, step 1).
 *
 * The list and the detail of a task — the reads the Bot's task screens use.
 * The rules under test: the caller's rows only, the filters, the bounds, the
 * tree, the attempts (a revision is another attempt), and the result — the
 * answer, the calls the run recorded but did **not** run, the files it wrote
 * and the manifest that travelled.
 */

const TASK = "33333333-3333-4333-8333-333333333333";
const CHILD = "77777777-7777-4777-8777-777777777777";
const RUN = "55555555-5555-4555-8555-555555555555";
const CHILD_RUN = "88888888-8888-4888-8888-888888888888";
const AGENT = "44444444-4444-4444-8444-444444444444";

const QUERY = { limit: 20, offset: 0, root_only: false } as const;

describe("the task list", () => {
  it("shows only the caller's tasks", async () => {
    const { store } = fakeStore({
      tasks: [
        taskRow({ id: TASK, user_id: USER_A }),
        taskRow({ id: "99999999-9999-4999-8999-999999999999", user_id: USER_B }),
      ],
    });

    const page = await listWorkTasksView(USER_A, QUERY, store);

    assert.deepEqual(
      page.tasks.map((task) => task.id),
      [TASK],
      "the task of another account is never listed",
    );
  });

  it("filters by Bot, by status and by root-only", async () => {
    const { store, calls } = fakeStore({
      tasks: [
        taskRow({ id: TASK, agent_id: AGENT, status: "running" }),
        taskRow({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", agent_id: null, status: "completed" }),
        taskRow({
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          agent_id: AGENT,
          root_task_id: TASK,
          parent_task_id: TASK,
        }),
      ],
    });

    const byAgent = await listWorkTasksView(
      USER_A,
      { ...QUERY, agent_id: AGENT },
      store,
    );
    assert.deepEqual(
      byAgent.tasks.map((task) => task.id),
      [TASK, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"],
    );

    const byStatus = await listWorkTasksView(
      USER_A,
      { ...QUERY, status: "completed" },
      store,
    );
    assert.deepEqual(
      byStatus.tasks.map((task) => task.id),
      ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
    );

    const roots = await listWorkTasksView(USER_A, { ...QUERY, root_only: true }, store);
    assert.deepEqual(
      roots.tasks.map((task) => task.id),
      [TASK, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
      "a child task is not a root",
    );

    const listCall = calls.find((call) => call.method === "listTasks");
    assert.ok(listCall, "the store was asked");
    const args = listCall.args[0] as { userId: string; agentId?: string | null };
    assert.equal(args.userId, USER_A, "the read is scoped to the caller");
  });

  it("bounds the page and says whether another one follows", async () => {
    const { store } = fakeStore({
      tasks: [
        taskRow({ id: TASK, created_at: "2026-12-06T12:00:00.000Z" }),
        taskRow({ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", created_at: "2026-12-06T11:00:00.000Z" }),
        taskRow({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", created_at: "2026-12-06T10:00:00.000Z" }),
      ],
    });

    const page = await listWorkTasksView(USER_A, { ...QUERY, limit: 2 }, store);

    assert.equal(page.tasks.length, 2);
    assert.equal(page.hasMore, true, "the third task follows on the next page");
    assert.equal(page.limit, 2);
  });

  it("counts the runs and the pending approvals of each task", async () => {
    const { store } = fakeStore({
      tasks: [taskRow({ id: TASK })],
      runs: [
        runRow({ id: RUN, work_task_id: TASK }),
        runRow({ id: CHILD_RUN, work_task_id: TASK }),
      ],
      approvals: [approvalRow({ id: "11111111-1111-4111-8111-111111111111", run_id: RUN })],
    });

    const page = await listWorkTasksView(USER_A, QUERY, store);

    assert.equal(page.tasks[0]?.runCount, 2);
    assert.equal(page.tasks[0]?.pendingApprovals, 1);
  });

  it("carries the Bot of the task", async () => {
    const { store } = fakeStore({
      tasks: [taskRow({ id: TASK, agent_id: AGENT })],
      agents: [agentRow({ id: AGENT, name: "Researcher" })],
    });

    const page = await listWorkTasksView(USER_A, QUERY, store);

    assert.equal(page.tasks[0]?.agent?.name, "Researcher");
    assert.equal(page.tasks[0]?.agent?.id, AGENT);
  });
});

describe("the task detail", () => {
  it("answers nothing for a task of another account", async () => {
    const { store } = fakeStore({
      tasks: [taskRow({ id: TASK, user_id: USER_B })],
    });

    const detail = await getWorkTaskDetailView(USER_A, TASK, store);

    assert.equal(detail, null, "another account's task is missing, not forbidden");
  });

  it("shows the tree: the root, its children and their stages", async () => {
    const { store } = fakeStore({
      tasks: [
        taskRow({
          id: TASK,
          objective: "Write the report",
          brief: { stages: [{ name: "Research", dependsOnStages: [] }, { name: "Write", dependsOnStages: [0] }] },
        }),
        taskRow({
          id: CHILD,
          parent_task_id: TASK,
          root_task_id: TASK,
          stage: 1,
          status: "completed",
          agent_id: null,
        }),
      ],
    });

    const detail = await getWorkTaskDetailView(USER_A, TASK, store);

    assert.ok(detail);
    assert.equal(detail.task.id, TASK);
    assert.equal(detail.tree.length, 2);
    assert.deepEqual(
      detail.children.map((child) => child.id),
      [CHILD],
    );
    assert.equal(detail.children[0]?.stage, 1);
    assert.deepEqual(
      detail.stages.map((stage) => stage.name),
      ["Research", "Write"],
      "the plan's stages travel with the task",
    );
  });

  it("numbers the attempts: a revision is another attempt of the same task", async () => {
    const { store } = fakeStore({
      tasks: [taskRow({ id: TASK, revision_count: 1 })],
      runs: [
        runRow({ id: RUN, work_task_id: TASK, status: "failed", created_at: "2026-12-06T10:00:00.000Z" }),
        runRow({
          id: CHILD_RUN,
          work_task_id: TASK,
          status: "succeeded",
          created_at: "2026-12-06T11:00:00.000Z",
          result: { answer: "The report is ready" },
        }),
      ],
    });

    const detail = await getWorkTaskDetailView(USER_A, TASK, store);

    assert.ok(detail);
    assert.equal(detail.attempts.length, 2);
    assert.deepEqual(
      detail.attempts.map((attempt) => attempt.attempt),
      [1, 2],
    );
    assert.equal(detail.result.answer, "The report is ready");
  });

  it("reports the calls the run recorded but did not run", async () => {
    const proposal = {
      tool: "mcp_gmail_send_email",
      args: { to: "alice@example.com", subject: "Hi" },
      args_digest: "a".repeat(64),
      rationale: "The user asked for the email",
      child_task_id: null,
      child_run_id: RUN,
    };

    const { store } = fakeStore({
      tasks: [taskRow({ id: TASK })],
      runs: [
        runRow({
          id: RUN,
          work_task_id: TASK,
          result: { answer: "I could not send the email", not_executed: [proposal] },
        }),
      ],
    });

    const detail = await getWorkTaskDetailView(USER_A, TASK, store);

    assert.ok(detail);
    assert.equal(detail.result.notExecuted.length, 1);
    assert.equal(detail.result.notExecuted[0]?.tool, "mcp_gmail_send_email");
    assert.deepEqual(
      detail.result.notExecuted[0]?.args,
      { to: "alice@example.com", subject: "Hi" },
      "the exact args travel — the screen shows what would have run",
    );
  });

  it("reports the files the tree wrote and the manifest that travelled", async () => {
    const { store } = fakeStore({
      tasks: [taskRow({ id: TASK }), taskRow({ id: CHILD, parent_task_id: TASK, root_task_id: TASK })],
      runs: [
        runRow({
          id: RUN,
          work_task_id: TASK,
          result: {
            answer: "done",
            workspace_files: [
              { path: "report.md", size: 120, mime: "text/markdown", description: "The report", author: "Researcher", status: "kept", deliverable: true },
            ],
          },
        }),
        runRow({
          id: CHILD_RUN,
          work_task_id: CHILD,
          result: {
            answer: "notes",
            workspace_manifest: [
              { path: "notes.md", mime: "text/markdown", size: 30, description: "Notes", author: "Researcher", content_hash: "abc" },
            ],
          },
        }),
      ],
    });

    const detail = await getWorkTaskDetailView(USER_A, TASK, store);

    assert.ok(detail);
    assert.equal(detail.result.workspaceFiles.length, 1);
    assert.equal(detail.result.workspaceFiles[0]?.path, "report.md");
    assert.equal(detail.result.workspaceFiles[0]?.status, "kept");
    assert.equal(detail.result.workspaceManifest.length, 1);
    assert.equal(detail.result.workspaceManifest[0]?.path, "notes.md");
  });

  it("summarizes the approvals the task waits for", async () => {
    const { store } = fakeStore({
      tasks: [taskRow({ id: TASK })],
      runs: [runRow({ id: RUN, work_task_id: TASK })],
      approvals: [
        approvalRow({ id: "11111111-1111-4111-8111-111111111111", run_id: RUN, batch_id: "22222222-2222-4222-8222-222222222222" }),
        approvalRow({ id: "33333333-3333-4333-8333-333333333333", run_id: RUN, batch_id: "22222222-2222-4222-8222-222222222222" }),
      ],
    });

    const detail = await getWorkTaskDetailView(USER_A, TASK, store);

    assert.ok(detail);
    assert.equal(detail.approvals.pending, 2);
    assert.equal(detail.approvals.batches.length, 1, "the two rows are one batch");
    assert.equal(detail.approvals.batches[0]?.pending, 2);
  });
});

describe("the pure helpers", () => {
  it("reads a malformed proposal leniently — the user still decides on the args", () => {
    const parsed = notExecutedOf({
      not_executed: [
        { tool: "send_email", args: { to: "a@example.com" }, args_digest: "not-a-hex-digest" },
        { nothing: true },
      ],
    });

    assert.equal(parsed.length, 1, "the malformed row is dropped, the odd digest is kept");
    assert.equal(parsed[0]?.tool, "send_email");
  });

  it("reads no manifest and no files out of a result that has none", () => {
    assert.deepEqual(manifestOf(null), []);
    assert.deepEqual(workspaceFilesOf({ answer: "done" }), []);
    assert.deepEqual(notExecutedOf({ answer: "done" }), []);
  });

  it("merges the result of the whole tree without repeating a file", () => {
    const result = summarizeResult({
      taskId: TASK,
      runs: [
        { work_task_id: TASK, result: { answer: "root", workspace_files: [{ path: "a.md", status: "kept" }] } },
        { work_task_id: CHILD, result: { answer: "child", workspace_files: [{ path: "a.md", status: "kept" }, { path: "b.md", status: "kept" }] } },
      ],
    });

    assert.equal(result.answer, "root", "the answer is the task's own");
    assert.deepEqual(
      result.workspaceFiles.map((file) => file.path),
      ["a.md", "b.md"],
      "one path is one file",
    );
  });

  it("reads the stages of a brief that has none", () => {
    assert.deepEqual(stagesOf(taskRow({ brief: {} })), []);
  });

  it("builds the list row and the tree node from the same row", () => {
    const row = taskRow({ id: TASK });
    const summary = buildWorkTaskSummary({ task: row, agent: null, runCount: 2, pendingApprovals: 1 });
    const node = buildWorkTaskNode({ task: row, agent: null });

    assert.equal(summary.id, node.id);
    assert.equal(summary.runCount, 2);
    assert.equal(summary.pendingApprovals, 1);
    assert.equal(node.dependsOn.length, 0);
  });
});
