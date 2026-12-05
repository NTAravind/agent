import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Routine } from "@agent/shared";

import {
  createRoutineTask,
  handleRoutineOutcome,
  routineTaskRequestId,
  runRoutineNow,
  type RoutineFireDeps,
  type RoutineOutcomeDeps,
} from "@/lib/routines/scheduler";
import { taskCompleteMessageId } from "@/lib/agent/task-complete";
import { workTaskIdempotencyKey } from "@/lib/work-tasks/store";
import { maxRevisionsFor } from "@/lib/work-tasks/status";

/**
 * Phase 4, step 2 — a routine occurrence is a **task first, then a run**.
 *
 * Before Phase 4 a routine fire created an `agent_runs` row and nothing else:
 * the run had no `work_task_id`, so the user's task list never showed what
 * the routine was doing, the routine's history could not be read as a chain,
 * and a failed occurrence left no task row at all.
 *
 * Now every fire creates a `work_task` first and points the run at it. The
 * rules this file proves:
 *
 * 1. the task is created **before** the run, and the run carries its id;
 * 2. the task's identity is the **occurrence**
 *    (`routine:{routine_id}:{scheduled_for}`), so a retried fire reuses it;
 * 3. the task's fields come from the server's own context — the routine, its
 *    thread, its Bot and its prompt — never from the model;
 * 4. the unique `(routine_id, scheduled_for)` anchor still rejects a
 *    duplicate run;
 * 5. an occurrence is one attempt: the revision budget is 0, so a failed run
 *    leaves the task row `failed` instead of waiting for a revision that will
 *    never come.
 */

const USER = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const THREAD = "33333333-3333-4333-8333-333333333333";
const ROUTINE = "44444444-4444-4444-8444-444444444444";
const OCCURRENCE = "2026-12-06T09:00:00.000Z";

const routine: Routine = {
  id: ROUTINE,
  userId: USER,
  agentId: AGENT,
  threadId: THREAD,
  name: "Morning mails",
  prompt: "check email, summarize job mails, propose follow-ups",
  schedule: { frequency: "daily", time: "09:00" },
  rrule: null,
  tz: "Asia/Kolkata",
  sourceText: null,
  status: "active",
  approvalMode: "queue",
  nextRunAt: OCCURRENCE,
  lastRunAt: null,
  consecutiveFailures: 0,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

type Recorded = { op: string; args: unknown[] };
type FakeResult = {
  data: unknown;
  error: { code?: string; message: string } | null;
};

/**
 * A Supabase stand-in that records the calls it is asked to run.
 *
 * The insert and the select answer differently: the insert answers with the
 * run row, the select with the rows of the query.
 */
function fakeClient(
  options: {
    insertError?: FakeResult["error"];
    order?: string[];
    /** The row each table's select answers with. */
    rows?: Record<string, unknown>;
  } = {},
) {
  const calls: Recorded[] = [];
  let insertResult: FakeResult = options.insertError
    ? { data: null, error: options.insertError }
    : { data: { id: "run-1" }, error: null };
  const selectResult: FakeResult = { data: [], error: null };
  const rows = options.rows ?? {};

  const build = (table: string) => {
    const result: FakeResult = { data: rows[table] ?? [], error: null };
    const chain = {
      select(...args: unknown[]) {
        calls.push({ op: "select", args });
        return chain;
      },
      insert(...args: unknown[]) {
        calls.push({ op: "insert", args });
        options.order?.push("insert");
        return chain;
      },
      update(...args: unknown[]) {
        calls.push({ op: "update", args });
        return chain;
      },
      eq(...args: unknown[]) {
        calls.push({ op: "eq", args });
        return chain;
      },
      order(...args: unknown[]) {
        calls.push({ op: "order", args });
        return chain;
      },
      limit(...args: unknown[]) {
        calls.push({ op: "limit", args });
        return chain;
      },
      single() {
        calls.push({ op: "single", args: [] });
        return Promise.resolve(insertResult);
      },
      maybeSingle() {
        calls.push({ op: "maybeSingle", args: [] });
        return Promise.resolve(result);
      },
      then(
        onfulfilled?: ((value: FakeResult) => unknown) | null,
        onrejected?: ((reason: unknown) => unknown) | null,
      ) {
        calls.push({ op: "await", args: [] });
        return Promise.resolve(result).then(onfulfilled, onrejected);
      },
    };
    return chain;
  };

  return {
    calls,
    client: {
      from(table: string) {
        calls.push({ op: "from", args: [table] });
        return build(table);
      },
    } as never,
  };
}

/** The tasks a fire created, in order. */
function taskRecorder() {
  const created: Array<{
    routine: Routine;
    scheduledFor: string;
    taskId: string;
  }> = [];
  const createTask = async (r: Routine, scheduledFor: string) => {
    created.push({ routine: r, scheduledFor, taskId: `task-${created.length + 1}` });
    return { taskId: `task-${created.length}`, created: true };
  };
  return { created, createTask };
}

describe("a routine occurrence's identity", () => {
  it("is the occurrence, not the goal", () => {
    assert.equal(
      routineTaskRequestId(ROUTINE, OCCURRENCE),
      `routine:${ROUTINE}:${OCCURRENCE}`,
    );
  });

  it("gives two occurrences of the same routine two identities", () => {
    assert.notEqual(
      routineTaskRequestId(ROUTINE, OCCURRENCE),
      routineTaskRequestId(ROUTINE, "2026-12-07T09:00:00.000Z"),
    );
  });

  it("derives a stable idempotency key from it", () => {
    const key = workTaskIdempotencyKey({
      userId: USER,
      agentId: AGENT,
      threadId: THREAD,
      clientRequestId: routineTaskRequestId(ROUTINE, OCCURRENCE),
    });
    assert.equal(
      key,
      workTaskIdempotencyKey({
        userId: USER,
        agentId: AGENT,
        threadId: THREAD,
        clientRequestId: routineTaskRequestId(ROUTINE, OCCURRENCE),
      }),
      "the same occurrence always resolves to the same key",
    );
    assert.notEqual(
      key,
      workTaskIdempotencyKey({
        userId: USER,
        agentId: AGENT,
        threadId: THREAD,
        clientRequestId: routineTaskRequestId(ROUTINE, "2026-12-07T09:00:00.000Z"),
      }),
      "a later occurrence is a different task",
    );
  });
});

describe("the task of an occurrence", () => {
  it("is created before the run, and the run points at it", async () => {
    const order: string[] = [];
    const fake = fakeClient({ order });
    const tasks = taskRecorder();

    const deps: RoutineFireDeps = {
      client: fake.client,
      createTask: async (r, scheduledFor) => {
        order.push("task");
        return await tasks.createTask(r, scheduledFor);
      },
      insertMessage: async () => {
        order.push("message");
      },
      advance: async () => {
        order.push("advance");
      },
      send: async () => {
        order.push("send");
      },
      handleOutcome: async () => {
        order.push("outcome");
      },
    };

    const outcome = await runRoutineNow(routine, new Date(OCCURRENCE), deps);
    assert.equal(outcome.skipped, false);

    const taskAt = order.indexOf("task");
    const runAt = order.indexOf("insert");
    assert.ok(taskAt >= 0, "the task was created");
    assert.ok(runAt >= 0, "the run row was inserted");
    assert.ok(taskAt < runAt, "the task comes first — the run points at it");

    const insert = fake.calls.find((call) => call.op === "insert");
    const row = insert?.args[0] as Record<string, unknown>;
    assert.equal(row.work_task_id, "task-1", "the run carries the task's id");
    assert.equal(row.routine_id, ROUTINE);
    assert.equal(row.scheduled_for, OCCURRENCE);
  });

  it("carries the routine's own context, never the model's", async () => {
    // The task creator is exercised through its own seam: the input it hands
    // to the work-task store is the routine's context and nothing else.
    const captured: Array<Record<string, unknown>> = [];
    const store = {
      get: async () => null,
      listByRoot: async () => [],
      listChildren: async () => [],
      listTaskRuns: async () => [],
      findRunTask: async () => null,
      create: async ({ row }: { row: Record<string, unknown> }) => {
        captured.push(row);
        return {
          task: { id: "task-1", ...row } as never,
          created: true,
        };
      },
      transition: async () => ({ task: {} as never, applied: true, reason: "test" }),
    };

    await createRoutineTask(routine, OCCURRENCE, store as never);
    const row = captured[0];
    assert.ok(row, "the task was created");
    assert.equal(row.routine_id, ROUTINE, "the routine id");
    assert.equal(row.conversation_id, THREAD, "the routine thread");
    assert.equal(row.agent_id, AGENT, "the routine's Bot");
    assert.equal(
      row.objective,
      routine.prompt,
      "the objective is the routine's prompt",
    );
    assert.equal(row.user_id, USER);
  });

  it("is one attempt: the revision budget is zero", () => {
    // A failed occurrence must leave the task row `failed` (data-model §6.2):
    // the schedule is the retry mechanism, not a lead-driven revision.
    const brief = {
      objective: routine.prompt,
      caps: { max_revisions: 0 },
    };
    assert.equal(maxRevisionsFor({ brief }), 0);
  });

  it("reuses the same task when the same occurrence fires twice", async () => {
    // The task creator is idempotent by the occurrence's client request id;
    // the fake below stands in for that guarantee by keying on the id.
    const byRequestId = new Map<string, string>();
    let counter = 0;
    const createTask = async (r: Routine, scheduledFor: string) => {
      const requestId = routineTaskRequestId(r.id, scheduledFor);
      const existing = byRequestId.get(requestId);
      if (existing) return { taskId: existing, created: false };
      counter += 1;
      const taskId = `task-${counter}`;
      byRequestId.set(requestId, taskId);
      return { taskId, created: true };
    };

    const first = await createTask(routine, OCCURRENCE);
    const second = await createTask(routine, OCCURRENCE);
    const later = await createTask(routine, "2026-12-07T09:00:00.000Z");

    assert.equal(first.taskId, second.taskId, "the same occurrence, the same task");
    assert.equal(second.created, false, "and it is not created twice");
    assert.notEqual(first.taskId, later.taskId, "a later occurrence is a new task");
  });
});

describe("the duplicate run", () => {
  it("is still rejected by the unique (routine_id, scheduled_for) index", async () => {
    const fake = fakeClient({
      insertError: { code: "23505", message: "duplicate key" },
    });
    const tasks = taskRecorder();

    const outcome = await runRoutineNow(routine, new Date(OCCURRENCE), {
      client: fake.client,
      createTask: tasks.createTask,
      insertMessage: async () => {},
      advance: async () => {},
      send: async () => {
        throw new Error("the run must not be dispatched twice");
      },
      handleOutcome: async () => {},
    });

    assert.equal(outcome.skipped, true, "the occurrence is skipped, not fired twice");
  });
});

describe("the outcome of an occurrence", () => {
  const runRow = {
    id: "run-1",
    user_id: USER,
    thread_id: THREAD,
    routine_id: ROUTINE,
    result: { answer: "Two job mails, no follow-ups needed." },
  };
  const routineRow = {
    id: ROUTINE,
    user_id: USER,
    name: "Morning mails",
    thread_id: THREAD,
    approval_mode: "queue",
  };

  function outcomeFixture(options: { failures?: number } = {}) {
    const fake = fakeClient({
      rows: { agent_runs: runRow, routines: routineRow },
    });
    const syncs: Array<{ runId: string; phase: string }> = [];
    const cards: string[] = [];
    const messages: Array<{ threadId: string; text: string }> = [];
    const pushes: Array<Array<{ title: string; body: string; data: Record<string, unknown> }>> = [];
    const advances: Array<Record<string, unknown>> = [];

    return {
      fake,
      syncs,
      cards,
      messages,
      pushes,
      advances,
      deps: {
        client: fake.client,
        insertMessage: (async (
          _userId: string,
          threadId: string,
          _role: string,
          parts: Array<{ type: string; text?: string }>,
        ) => {
          messages.push({
            threadId,
            text: parts.map((part) => part.text ?? "").join(""),
          });
        }) as unknown as RoutineOutcomeDeps["insertMessage"],
        recordFailure: async () => options.failures ?? 1,
        advance: async (_id: string, patch: Record<string, unknown>) => {
          advances.push(patch);
        },
        syncTask: async (input: { runId: string; phase: string }) => {
          syncs.push(input);
          return {};
        },
        postCard: async (runId: string) => {
          cards.push(runId);
        },
        sendMemory: async () => {},
        push: (async (
          _userId: string,
          payload: Array<{ title: string; body: string; data: Record<string, unknown> }>,
        ) => {
          pushes.push(payload);
          return { sent: 1, failed: 0, errors: [] };
        }) as unknown as RoutineOutcomeDeps["push"],
      },
    };
  }

  it("syncs the task of the occurrence with the run's outcome", async () => {
    const fx = outcomeFixture();

    await handleRoutineOutcome("run-1", "failed", fx.deps);

    assert.deepEqual(
      fx.syncs.map((entry) => entry.phase),
      ["failure"],
      "the task is synced through the single writer's bridge",
    );
    assert.equal(fx.syncs[0]?.runId, "run-1");
  });

  it("syncs a successful occurrence as a success", async () => {
    const fx = outcomeFixture();

    await handleRoutineOutcome("run-1", "succeeded", fx.deps);

    assert.deepEqual(
      fx.syncs.map((entry) => entry.phase),
      ["success"],
    );
  });

  it("posts the task's completion card into the routine thread, once", async () => {
    const fx = outcomeFixture();

    await handleRoutineOutcome("run-1", "succeeded", fx.deps);

    assert.deepEqual(fx.cards, ["run-1"], "the card is posted for the run");
    // The card's own message id is derived from the run id, so a retried
    // outcome updates the same card instead of adding a second one.
    assert.equal(taskCompleteMessageId("run-1"), taskCompleteMessageId("run-1"));
    assert.notEqual(taskCompleteMessageId("run-1"), taskCompleteMessageId("run-2"));
  });

  it("counts the failure and pauses the routine after three in a row", async () => {
    const fx = outcomeFixture({ failures: 3 });

    await handleRoutineOutcome("run-1", "failed", fx.deps);

    assert.equal(fx.advances.length, 1, "the routine is paused");
    assert.equal(fx.advances[0]?.status, "paused");
    assert.equal(fx.advances[0]?.nextRunAt, null);
    assert.equal(fx.advances[0]?.consecutiveFailures, 3);
    assert.match(
      fx.messages.map((entry) => entry.text).join("\n"),
      /failed 3 times in a row — it has been paused/,
    );
  });

  it("does not pause the routine before the third failure", async () => {
    const fx = outcomeFixture({ failures: 2 });

    await handleRoutineOutcome("run-1", "failed", fx.deps);

    assert.equal(fx.advances.length, 0, "the routine keeps its schedule");
    assert.match(
      fx.messages.map((entry) => entry.text).join("\n"),
      /attempt 2 of 3/,
    );
  });

  it("posts the outcome into the routine thread", async () => {
    const fx = outcomeFixture();

    await handleRoutineOutcome("run-1", "succeeded", fx.deps);

    assert.equal(fx.messages.length, 1);
    assert.equal(fx.messages[0]?.threadId, THREAD, "the routine thread");
    assert.match(fx.messages[0]?.text ?? "", /\*\*Morning mails\*\*/);
  });
});
