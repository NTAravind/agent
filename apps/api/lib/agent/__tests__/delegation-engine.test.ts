import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { runInsertRow } from "@/lib/agent/runs";
import { childTaskRow } from "@/lib/agent/delegation-runtime";
import { TaskBriefSchema } from "@agent/shared";

/**
 * The engine of record (ADR §1, checklist 3.2).
 *
 * **Only the supervisor graph delegates.** Delegation = creating a child work
 * task + a child run, and it happens in the supervisor graph's delegate /
 * fan_out nodes. The group graph hands off between members; the agent graph
 * runs one Bot. Neither may grow a second delegation path with its own
 * idempotency and ceiling semantics.
 *
 * The guard below reads the sources: a delegation call in the group or the
 * agent graph is a regression, not a style question.
 */

const API_ROOT = join(import.meta.dirname, "..", "..", "..");

function source(relative: string): string {
  return readFileSync(join(API_ROOT, relative), "utf8");
}

describe("the delegation engine of record", () => {
  it("the agent graph never creates a child task or a child run", () => {
    const graph = source("lib/agent/graph.ts");
    assert.equal(graph.includes("createWorkTask"), false);
    assert.equal(graph.includes("createRun"), false);
  });

  it("the group graph never creates a work task", () => {
    // A group member turn is a conversational turn (it may have its own
    // run), but it is never a *delegation*: no work task, no task tree.
    const group = source("lib/agent/group.ts");
    assert.equal(group.includes("createWorkTask"), false);
    assert.equal(group.includes("work_task_id"), false);
  });

  it("the supervisor graph is the one that delegates", () => {
    const supervisor = source("lib/agent/supervisor.ts");
    assert.equal(supervisor.includes("createWorkTask"), true);
    assert.equal(supervisor.includes("parentRunId"), true);
  });
});

describe("the four links of a delegated child", () => {
  const brief = TaskBriefSchema.parse({ objective: "Research the market" });

  it("the child task carries the parent, the root, the stage and the brief", () => {
    const row = childTaskRow(
      {
        index: 2,
        stage: 1,
        position: 0,
        agentId: "agent-a",
        name: "Researcher",
        brief,
      },
      {
        userId: "user-1",
        parentTaskId: "root-task",
        rootTaskId: "root-task",
        dependsOn: ["task-1"],
      },
    );

    assert.equal(row.parent_task_id, "root-task");
    assert.equal(row.root_task_id, "root-task");
    assert.equal(row.stage, 1);
    assert.deepEqual(row.depends_on, ["task-1"]);
    assert.deepEqual(row.brief, brief);
  });

  it("the child run carries the parent run and its own task", () => {
    const row = runInsertRow({
      userId: "user-1",
      goal: "Research the market",
      parentRunId: "lead-run",
      workTaskId: "child-task",
    });

    assert.equal(row.parent_run_id, "lead-run");
    assert.equal(row.work_task_id, "child-task");
  });
});
