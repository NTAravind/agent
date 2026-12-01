import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  cancelRun,
  createRun,
  listRuns,
  runInsertRow,
  updateRun,
  updateRunStrict,
  type RunClient,
  type TaskSyncer,
} from "@/lib/agent/runs";
import { reconcileTaskOnResume } from "@/lib/agent/execute";
import type { RunTaskSyncPhase } from "@/lib/work-tasks/run-sync";

/**
 * The run → work-task wiring.
 *
 * A run row carries the task it executes (`agent_runs.work_task_id`), and
 * every run status write syncs that task through the Phase 2 single writer:
 * start, park, resume, success, failure and the user's cancellation.
 *
 * The Supabase client is a stand-in that records the query it is asked to
 * run; the task sync is a fake that records the phase it was asked for.
 */

type Recorded = { op: string; args: unknown[] };
type FakeResult = { data: unknown; error: { message: string } | null };

type FakeChain = {
  select(...args: unknown[]): FakeChain;
  insert(...args: unknown[]): FakeChain;
  update(...args: unknown[]): FakeChain;
  eq(...args: unknown[]): FakeChain;
  is(...args: unknown[]): FakeChain;
  in(...args: unknown[]): FakeChain;
  order(...args: unknown[]): FakeChain;
  limit(...args: unknown[]): FakeChain;
  single(): Promise<FakeResult>;
  maybeSingle(): Promise<FakeResult>;
  then(
    onfulfilled?: ((value: FakeResult) => unknown) | null,
    onrejected?: ((reason: unknown) => unknown) | null,
  ): Promise<unknown>;
};

function fakeClient(options: { result?: FakeResult } = {}) {
  const calls: Recorded[] = [];
  let result: FakeResult = options.result ?? { data: [], error: null };

  const chain: FakeChain = {
    select(...args) {
      calls.push({ op: "select", args });
      return chain;
    },
    insert(...args) {
      calls.push({ op: "insert", args });
      return chain;
    },
    update(...args) {
      calls.push({ op: "update", args });
      return chain;
    },
    eq(...args) {
      calls.push({ op: "eq", args });
      return chain;
    },
    is(...args) {
      calls.push({ op: "is", args });
      return chain;
    },
    in(...args) {
      calls.push({ op: "in", args });
      return chain;
    },
    order(...args) {
      calls.push({ op: "order", args });
      return chain;
    },
    limit(...args) {
      calls.push({ op: "limit", args });
      return chain;
    },
    single() {
      calls.push({ op: "single", args: [] });
      return Promise.resolve(result);
    },
    maybeSingle() {
      calls.push({ op: "maybeSingle", args: [] });
      return Promise.resolve(result);
    },
    then(onfulfilled, onrejected) {
      calls.push({ op: "await", args: [] });
      return Promise.resolve(result).then(onfulfilled, onrejected);
    },
  };

  return {
    calls,
    setResult(next: FakeResult) {
      result = next;
    },
    client: {
      from(table: string) {
        calls.push({ op: "from", args: [table] });
        return chain;
      },
    } as unknown as RunClient,
  };
}

/** Records the phases the run lifecycle asks for. */
function fakeSync(): { sync: TaskSyncer; calls: Array<{ runId: string; phase: RunTaskSyncPhase; userId?: string }> } {
  const calls: Array<{ runId: string; phase: RunTaskSyncPhase; userId?: string }> = [];
  const sync: TaskSyncer = async (input) => {
    calls.push(input);
    return {
      taskId: null,
      target: null,
      applied: false,
      reason: "test",
    };
  };
  return { sync, calls };
}

describe("run → task wiring", () => {
  it("createRun stores the task link on the run row", async () => {
    const row = runInsertRow({
      userId: "user-1",
      goal: "do it",
      workTaskId: "task-1",
    });
    assert.equal(row.work_task_id, "task-1");
  });

  it("createRun leaves the task link empty for a run without a task", () => {
    const row = runInsertRow({ userId: "user-1", goal: "do it" });
    assert.equal(row.work_task_id, undefined);
  });

  it("createRun writes the row with the task link", async () => {
    const fake = fakeClient({
      result: { data: { id: "run-1", status: "queued" }, error: null },
    });
    const created = await createRun(
      { userId: "user-1", goal: "do it", workTaskId: "task-1" },
      { client: fake.client },
    );
    assert.equal(created.id, "run-1");
    const insert = fake.calls.find((call) => call.op === "insert");
    const row = insert?.args[0] as Record<string, unknown>;
    assert.equal(row.work_task_id, "task-1");
  });

  it("listRuns selects the task link and filters by task when asked", async () => {
    const fake = fakeClient();
    await listRuns("user-1", 30, { client: fake.client, taskId: "task-1" });
    const select = fake.calls.find((call) => call.op === "select");
    assert.match(String(select?.args[0]), /work_task_id/);
    const eqs = fake.calls
      .filter((call) => call.op === "eq")
      .map((call) => call.args as [string, unknown]);
    assert.ok(
      eqs.some(([column, value]) => column === "work_task_id" && value === "task-1"),
      "the task filter was not applied",
    );
  });

  it("listRuns without a task does not filter by task", async () => {
    const fake = fakeClient();
    await listRuns("user-1", 30, { client: fake.client });
    const eqs = fake.calls
      .filter((call) => call.op === "eq")
      .map((call) => call.args as [string, unknown]);
    assert.equal(
      eqs.some(([column]) => column === "work_task_id"),
      false,
    );
  });

  it("a run status write syncs the task with the matching phase", async () => {
    const cases: Array<{
      status: Parameters<typeof updateRun>[1] extends { status?: infer S } ? S : never;
      phase: RunTaskSyncPhase | null;
    }> = [
      { status: "running", phase: "start" },
      { status: "awaiting_approval", phase: "park" },
      { status: "paused", phase: "park" },
      { status: "failed", phase: "failure" },
      { status: "queued", phase: null },
      { status: "cancelled", phase: null },
    ];

    for (const row of cases) {
      const fake = fakeClient();
      const { sync, calls } = fakeSync();
      await updateRun(
        "run-1",
        { status: row.status },
        { client: fake.client, sync },
      );
      if (row.phase === null) {
        assert.equal(calls.length, 0, `status ${row.status} synced a task`);
      } else {
        assert.deepEqual(
          calls.map((call) => [call.runId, call.phase]),
          [["run-1", row.phase]],
          `status ${row.status}`,
        );
      }
    }
  });

  it("a successful run syncs the task with the success phase", async () => {
    const fake = fakeClient({
      result: { data: { id: "run-1" }, error: null },
    });
    const { sync, calls } = fakeSync();
    await updateRunStrict(
      "run-1",
      { status: "succeeded", result: { answer: "done" } },
      { client: fake.client, sync },
    );
    assert.deepEqual(
      calls.map((call) => [call.runId, call.phase]),
      [["run-1", "success"]],
    );
  });

  it("a failed run write does not sync the task", async () => {
    const fake = fakeClient({
      result: { data: null, error: { message: "boom" } },
    });
    const { sync, calls } = fakeSync();
    await updateRun("run-1", { status: "running" }, { client: fake.client, sync });
    assert.equal(calls.length, 0);
  });

  it("a task-sync failure never breaks the run write", async () => {
    const fake = fakeClient();
    const sync: TaskSyncer = async () => {
      throw new Error("sync exploded");
    };
    await updateRun(
      "run-1",
      { status: "running" },
      { client: fake.client, sync },
    );
    // The run write itself still happened.
    assert.ok(fake.calls.some((call) => call.op === "update"));
  });

  it("cancelling a run cancels the task of the run and of its children", async () => {
    const fake = fakeClient({
      result: { data: [{ id: "child-1" }], error: null },
    });
    const { sync, calls } = fakeSync();
    await cancelRun("user-1", "run-1", { client: fake.client, sync });
    assert.deepEqual(
      calls.map((call) => [call.runId, call.phase, call.userId]),
      [
        ["run-1", "cancel", "user-1"],
        ["child-1", "cancel", "user-1"],
      ],
    );
  });

  it("cancelling a run expires its pending batch approvals", async () => {
    const fake = fakeClient({
      result: { data: [{ id: "child-1" }], error: null },
    });
    const { sync } = fakeSync();
    await cancelRun("user-1", "run-1", { client: fake.client, sync });

    // The approvals of the run tree — the run's own batch rows first — go
    // to `expired` (a denial) so no card can decide actions for a run that
    // no longer exists.
    const approvals = fake.calls.findIndex(
      (call) => call.op === "from" && call.args[0] === "approvals",
    );
    assert.ok(approvals >= 0, "the run's approvals were not touched");
    const after = fake.calls.slice(approvals + 1);

    const update = after.find((call) => call.op === "update");
    const patch = update?.args[0] as { status?: string; decided_at?: unknown };
    assert.equal(patch?.status, "expired");
    assert.equal(typeof patch?.decided_at, "string");

    const scope = after.find((call) => call.op === "in");
    assert.deepEqual(scope?.args, ["run_id", ["run-1", "child-1"]]);
    const pendingOnly = after.find((call) => call.op === "eq");
    assert.deepEqual(pendingOnly?.args, ["status", "pending"]);
  });

  it("a failing approval expiry never breaks the cancellation", async () => {
    const fake = fakeClient({
      result: { data: null, error: { message: "approvals unreachable" } },
    });
    const { sync, calls } = fakeSync();
    await cancelRun("user-1", "run-1", { client: fake.client, sync });
    // The run and its children still went through, tasks included.
    assert.ok(
      calls.some((call) => call.runId === "run-1" && call.phase === "cancel"),
    );
  });

  it("a resume reconciles the task on entry", async () => {
    const calls: Array<{ runId: string; phase: string }> = [];
    await reconcileTaskOnResume("run-1", async (input) => {
      calls.push(input);
      return {};
    });
    assert.deepEqual(calls, [{ runId: "run-1", phase: "resume" }]);
  });

  it("a failing resume reconciliation does not break the resume", async () => {
    await reconcileTaskOnResume("run-1", async () => {
      throw new Error("sync exploded");
    });
  });
});
