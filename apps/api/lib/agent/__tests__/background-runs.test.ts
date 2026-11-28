import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MAX_LIVE_BACKGROUND_TASKS,
  startBackgroundRun,
  type BackgroundRunDeps,
} from "@/lib/agent/background-runs";
import { declarationTools } from "@/lib/agent/graph";
import { executeToolCall, declarations, isCreationShaped } from "@/lib/agent/tools";
import type { RunContextRow } from "@/lib/agent/runs";
import { CHILD_FORBIDDEN_TOOLS } from "@/lib/policy/tools";
import { workTaskIdempotencyKey } from "@/lib/work-tasks/store";
import type { WorkTaskRow } from "@/lib/work-tasks/types";

/**
 * The background-run tool (checklist 3.10).
 *
 * A chat turn may ask for durable work: the model calls
 * `start_background_run`, the server creates the task and the run and hands
 * the run to Inngest. Three rules are proved here:
 *
 * - the identity is the **run's**, never the model's;
 * - the call is **idempotent** — a replay returns the same task;
 * - a **child** may not start background work.
 */

const USER = "user-1";
const CALLER_RUN = "caller-run";

/** A context row of a root run. */
function rootContext(overrides: Partial<RunContextRow> = {}): RunContextRow {
  return {
    user_id: USER,
    agent_id: "agent-a",
    work_task_id: null,
    thread_id: "thread-1",
    model: "google:gemini-2.5-flash",
    tz: "Asia/Kolkata",
    parent_run_id: null,
    ...overrides,
  };
}

/** A work-task row. */
function fakeTask(overrides: Partial<WorkTaskRow> = {}): WorkTaskRow {
  return {
    id: "task-1",
    user_id: USER,
    agent_id: "agent-a",
    root_task_id: null,
    parent_task_id: null,
    stage: 0,
    depends_on: [],
    idempotency_key: "key-1",
    conversation_id: "thread-1",
    routine_id: null,
    objective: "Do the thing",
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

/**
 * An in-memory stand-in for the task + run storage.
 *
 * It reproduces the two unique indexes the real database has: one task per
 * `(user, idempotency key)` and one run per `(user, idempotency key)`.
 */
function fakeStorage() {
  const tasks = new Map<string, WorkTaskRow>();
  const runs = new Map<string, { id: string; status: string }>();
  const calls = { createTask: 0, createRun: 0, send: 0, fail: 0 };

  const deps: BackgroundRunDeps = {
    loadContext: async () => rootContext(),
    countLiveTasks: async () => 0,
    findTask: async (_userId, key) => tasks.get(key) ?? null,
    createTask: async (input) => {
      calls.createTask += 1;
      const key = workTaskIdempotencyKey({
        userId: input.userId,
        agentId: input.agentId ?? null,
        threadId: input.threadId ?? null,
        clientRequestId: input.clientRequestId ?? "",
      });
      const existing = tasks.get(key);
      if (existing) return { task: existing, created: false };
      const task = fakeTask({
        id: `task-${tasks.size + 1}`,
        idempotency_key: key,
        objective: input.objective,
        agent_id: input.agentId ?? null,
        conversation_id: input.conversationId ?? null,
      });
      tasks.set(key, task);
      return { task, created: true };
    },
    createRun: async (input) => {
      calls.createRun += 1;
      const key = input.idempotencyKey ?? "";
      const existing = runs.get(key);
      if (existing) {
        const error = new Error("duplicate key") as Error & { code: string };
        error.code = "23505";
        throw error;
      }
      const run = { id: `run-${runs.size + 1}`, status: "queued" };
      runs.set(key, run);
      return run as { id: string; status: "queued" };
    },
    findRun: async (_userId, key) => (runs.get(key) ?? null) as never,
    send: async () => {
      calls.send += 1;
    },
    failRun: async () => {
      calls.fail += 1;
    },
  };

  return { tasks, runs, calls, deps };
}

describe("the background-run tool", () => {
  it("is declared and de-duplicates like the other creation-shaped tools", () => {
    assert.ok(declarations.start_background_run, "the tool must be declared");
    assert.equal(isCreationShaped("start_background_run"), true);
    assert.equal(declarations.start_background_run.inputSchema.safeParse({ goal: "x" }).success, false);
    assert.equal(
      declarations.start_background_run.inputSchema.safeParse({ goal: "Research the market" }).success,
      true,
    );
  });

  it("calls the service — it never writes a row itself", async () => {
    const seen: unknown[] = [];
    const output = await executeToolCall(
      { id: "call-1", name: "start_background_run", args: { goal: "Research the market" } },
      { userId: USER, runId: CALLER_RUN },
      {
        startBackgroundRun: async (input) => {
          seen.push(input);
          return { ok: true, taskId: "task-9", runId: "run-9", replayed: false };
        },
      },
    );

    assert.deepEqual(seen, [
      {
        userId: USER,
        callerRunId: CALLER_RUN,
        // The tool-call id is the client request id.
        clientRequestId: "call-1",
        goal: "Research the market",
      },
    ]);
    assert.deepEqual(output, {
      started: true,
      taskId: "task-9",
      runId: "run-9",
      replayed: false,
      message:
        "Started in the background — the result will be posted in this conversation when it finishes.",
    });
  });

  it("reports a refusal as a tool error the model can react to", async () => {
    const output = await executeToolCall(
      { id: "call-2", name: "start_background_run", args: { goal: "Research the market" } },
      { userId: USER, runId: CALLER_RUN },
      {
        startBackgroundRun: async () => ({
          ok: false,
          error: "You already have 5 live tasks (the limit is 5).",
        }),
      },
    );
    assert.deepEqual(output, {
      failed: true,
      error: "You already have 5 live tasks (the limit is 5).",
    });
  });

  it("is not offered to a child run", () => {
    assert.ok(
      CHILD_FORBIDDEN_TOOLS.includes("start_background_run"),
      "the background tool must be forbidden to children",
    );
    const offered = Object.keys(
      declarationTools(null, undefined, CHILD_FORBIDDEN_TOOLS),
    );
    assert.equal(offered.includes("start_background_run"), false);
    // A root run still gets it.
    const rootOffered = Object.keys(declarationTools());
    assert.equal(rootOffered.includes("start_background_run"), true);
  });
});

describe("the background-run service", () => {
  it("takes the identity from the run, not from the model", async () => {
    const { deps, tasks } = fakeStorage();
    const result = await startBackgroundRun(
      { userId: USER, callerRunId: CALLER_RUN, clientRequestId: "call-1", goal: "Research the market" },
      deps,
    );

    assert.equal(result.ok, true);
    if (!result.ok) return;
    const task = [...tasks.values()][0];
    assert.equal(task.agent_id, "agent-a");
    assert.equal(task.conversation_id, "thread-1");
  });

  it("creates the task and the run, then dispatches", async () => {
    const { deps, calls } = fakeStorage();
    const result = await startBackgroundRun(
      { userId: USER, callerRunId: CALLER_RUN, clientRequestId: "call-1", goal: "Research the market" },
      deps,
    );

    assert.equal(result.ok, true);
    assert.equal(calls.createTask, 1);
    assert.equal(calls.createRun, 1);
    assert.equal(calls.send, 1);
    assert.equal(calls.fail, 0);
  });

  it("is idempotent: two identical calls return the same task and the same run", async () => {
    const { deps, calls, tasks, runs } = fakeStorage();
    const first = await startBackgroundRun(
      { userId: USER, callerRunId: CALLER_RUN, clientRequestId: "call-1", goal: "Research the market" },
      deps,
    );
    const second = await startBackgroundRun(
      { userId: USER, callerRunId: CALLER_RUN, clientRequestId: "call-1", goal: "Research the market" },
      deps,
    );

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    if (!first.ok || !second.ok) return;
    assert.equal(second.taskId, first.taskId);
    assert.equal(second.runId, first.runId);
    assert.equal(second.replayed, true);
    // One task row, one run row — the replay created nothing.
    assert.equal(tasks.size, 1);
    assert.equal(runs.size, 1);
    assert.equal(calls.createTask, 1);
    assert.equal(calls.createRun, 1);
  });

  it("a different call is a different task", async () => {
    const { deps, tasks } = fakeStorage();
    await startBackgroundRun(
      { userId: USER, callerRunId: CALLER_RUN, clientRequestId: "call-1", goal: "Research the market" },
      deps,
    );
    await startBackgroundRun(
      { userId: USER, callerRunId: CALLER_RUN, clientRequestId: "call-2", goal: "Research the competitors" },
      deps,
    );
    assert.equal(tasks.size, 2);
  });

  it("refuses when the user already has too many live tasks", async () => {
    const { deps, calls } = fakeStorage();
    const result = await startBackgroundRun(
      { userId: USER, callerRunId: CALLER_RUN, clientRequestId: "call-1", goal: "Research the market" },
      { ...deps, countLiveTasks: async () => MAX_LIVE_BACKGROUND_TASKS },
    );

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.error, /live tasks/);
    assert.equal(calls.createTask, 0);
    assert.equal(calls.createRun, 0);
  });

  it("never applies the rate limit to a replay", async () => {
    const { deps } = fakeStorage();
    await startBackgroundRun(
      { userId: USER, callerRunId: CALLER_RUN, clientRequestId: "call-1", goal: "Research the market" },
      deps,
    );
    // The user is now at the limit — the replay must still find its task.
    const replay = await startBackgroundRun(
      { userId: USER, callerRunId: CALLER_RUN, clientRequestId: "call-1", goal: "Research the market" },
      { ...deps, countLiveTasks: async () => MAX_LIVE_BACKGROUND_TASKS },
    );
    assert.equal(replay.ok, true);
  });

  it("refuses a delegated child: only the conversation's own run starts background work", async () => {
    const { deps, calls } = fakeStorage();
    const result = await startBackgroundRun(
      { userId: USER, callerRunId: CALLER_RUN, clientRequestId: "call-1", goal: "Research the market" },
      { ...deps, loadContext: async () => rootContext({ parent_run_id: "lead-run" }) },
    );

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.error, /child/i);
    assert.equal(calls.createTask, 0);
    assert.equal(calls.createRun, 0);
  });

  it("refuses a run that belongs to somebody else", async () => {
    const { deps, calls } = fakeStorage();
    const result = await startBackgroundRun(
      { userId: "other-user", callerRunId: CALLER_RUN, clientRequestId: "call-1", goal: "Research the market" },
      deps,
    );
    assert.equal(result.ok, false);
    assert.equal(calls.createTask, 0);
  });

  it("fails the run when the dispatch fails — nobody is left with a queued ghost", async () => {
    const { deps, calls } = fakeStorage();
    await assert.rejects(
      startBackgroundRun(
        { userId: USER, callerRunId: CALLER_RUN, clientRequestId: "call-1", goal: "Research the market" },
        {
          ...deps,
          send: async () => {
            throw new Error("inngest is down");
          },
        },
      ),
      /Could not start the background task/,
    );
    assert.equal(calls.fail, 1);
  });
});
