import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  childTaskRow,
  renderBriefPrompt,
  runDelegation,
  type ChildOutcome,
  type DelegationRuntimeDeps,
  type RuntimeChild,
} from "@/lib/agent/delegation-runtime";
import type { DelegationPlan } from "@/lib/agent/delegation";
import { TaskBriefSchema } from "@agent/shared";

/**
 * The delegation runtime (ADR §2, checklist 3.2/3.5/3.6/3.7).
 *
 * Every side effect is injected, so the rules — stages, waves, revisions,
 * skips, the caps — are provable without a database, a model or a network.
 */

const BRIEF = TaskBriefSchema.parse({
  objective: "Research the market",
  allowed_tools: ["web_search"],
});

function child(
  index: number,
  stage: number,
  position: number,
  agentId: string,
): RuntimeChild {
  return {
    index,
    stage,
    position,
    agentId,
    name: agentId,
    brief: BRIEF,
  };
}

function plan(children: RuntimeChild[], stageCount = 2): DelegationPlan {
  return {
    stages: Array.from({ length: stageCount }, (_, index) => ({
      name: `Stage ${index}`,
      dependsOnStages: index === 0 ? [] : [index - 1],
    })),
    children,
    stageCounts: Array.from({ length: stageCount }, (_, index) =>
      children.filter((entry) => entry.stage === index).length,
    ),
    width: Math.max(1, ...children.map((entry) => entry.position + 1)),
  };
}

/** The fake collaborators of one delegation. */
function fakeDeps(
  options: {
    /** What each child attempt returns: `status` per `index|attempt`. */
    results?: Record<string, { status: string; result?: string }>;
    /** The revision budget the fake writer enforces. */
    maxRevisions?: number;
  } = {},
) {
  const calls = {
    tasks: [] as Array<{ child: RuntimeChild; dependsOn: string[] }>,
    runs: [] as Array<{ index: number; attempt: number }>,
    executions: [] as Array<{ index: number; attempt: number; resume: boolean }>,
    moves: [] as Array<{ taskId: string; to: string }>,
    events: [] as Array<Record<string, unknown>>,
  };
  const revisions = new Map<string, number>();
  const maxRevisions = options.maxRevisions ?? 2;

  const deps: DelegationRuntimeDeps = {
    depth: 0,
    parentTaskId: "parent-task",
    rootTaskId: "root-task",
    ensureChildTask: async (child, context) => {
      calls.tasks.push({ child, dependsOn: context.dependsOn });
      return { taskId: `task-${child.index}`, created: true };
    },
    ensureChildRun: async ({ child, attempt }) => {
      calls.runs.push({ index: child.index, attempt });
      return { runId: `run-${child.index}-${attempt}`, created: true, status: "queued" };
    },
    runChild: async ({ child, attempt, resume }) => {
      calls.executions.push({ index: child.index, attempt, resume });
      const result = options.results?.[`${child.index}|${attempt}`] ?? {
        status: "succeeded",
        result: `answer ${child.index}`,
      };
      return result;
    },
    moveTask: async ({ taskId, to }) => {
      calls.moves.push({ taskId, to });
      if (to === "running") {
        // The fake writer enforces the revision budget like the real one:
        // every `failed → running` move consumes one revision.
        const used = revisions.get(taskId) ?? 0;
        if (used >= maxRevisions) return { applied: false, limited: true };
        revisions.set(taskId, used + 1);
      }
      return { applied: true, limited: false };
    },
    event: async (payload) => {
      calls.events.push(payload);
    },
  };

  return { deps, calls };
}

describe("delegation runtime", () => {
  it("runs the stages one after another", async () => {
    const { deps, calls } = fakeDeps();
    const result = await runDelegation(
      plan([child(0, 0, 0, "a"), child(1, 0, 1, "b"), child(2, 1, 0, "c")]),
      deps,
    );

    // Stage 0 ran before stage 1.
    const order = calls.executions.map((execution) => execution.index);
    assert.deepEqual(order, [0, 1, 2]);
    assert.equal(result.succeeded, 3);
    assert.equal(result.paused, false);
  });

  it("runs at most four children at the same time", async () => {
    const { deps } = fakeDeps();
    let live = 0;
    let peak = 0;
    const slowDeps: DelegationRuntimeDeps = {
      ...deps,
      runChild: async (input) => {
        live += 1;
        peak = Math.max(peak, live);
        await new Promise((resolve) => setTimeout(resolve, 5));
        live -= 1;
        return { status: "succeeded", result: "ok" };
      },
    };

    const children = Array.from({ length: 9 }, (_, index) =>
      child(index, 0, index, `agent-${index}`),
    );
    await runDelegation(plan(children, 1), slowDeps);
    assert.equal(peak, 4);
  });

  it("creates every child task before the first wave runs", async () => {
    const { deps, calls } = fakeDeps();
    await runDelegation(
      plan([child(0, 0, 0, "a"), child(1, 1, 0, "b")]),
      deps,
    );
    assert.equal(calls.tasks.length, 2);
    assert.deepEqual(
      calls.tasks.map((entry) => entry.child.index),
      [0, 1],
    );
  });

  it("records the stage dependency of a child task", async () => {
    const { deps, calls } = fakeDeps();
    await runDelegation(
      plan([child(0, 0, 0, "a"), child(1, 1, 0, "b")]),
      deps,
    );
    assert.deepEqual(calls.tasks[0].dependsOn, []);
    assert.deepEqual(calls.tasks[1].dependsOn, ["task-0"]);
  });

  it("skips a stage whose prerequisite did not succeed", async () => {
    const { deps, calls } = fakeDeps({
      results: {
        "0|0": { status: "failed" },
        "0|1": { status: "failed" },
        "0|2": { status: "failed" },
      },
    });
    const result = await runDelegation(
      plan([child(0, 0, 0, "a"), child(1, 1, 0, "b")]),
      deps,
    );

    // The dependent child never ran.
    assert.equal(
      calls.executions.some((execution) => execution.index === 1),
      false,
    );
    assert.equal(result.skipped, 1);
    assert.deepEqual(result.skippedStages, [1]);
    // The skipped child is written as skipped on its task.
    assert.ok(
      calls.moves.some(
        (move) => move.taskId === "task-1" && move.to === "skipped",
      ),
    );
    // The skip is visible on the timeline.
    assert.ok(calls.events.some((event) => event.skipped === true));
  });

  it("revises a failed child while the budget allows", async () => {
    const { deps, calls } = fakeDeps({
      results: {
        "0|0": { status: "failed" },
        "0|1": { status: "failed" },
        "0|2": { status: "succeeded", result: "second try" },
      },
    });
    const result = await runDelegation(plan([child(0, 0, 0, "a")], 1), deps);

    // Three attempts: the first one and two revisions.
    assert.deepEqual(
      calls.executions.map((execution) => execution.attempt),
      [0, 1, 2],
    );
    // Every attempt is a new run on the same task.
    assert.deepEqual(
      calls.runs.map((entry) => `${entry.index}|${entry.attempt}`),
      ["0|0", "0|1", "0|2"],
    );
    assert.equal(result.succeeded, 1);
    assert.equal(result.children[0].revisions, 2);
  });

  it("fails a child when the revision budget is spent", async () => {
    const { deps, calls } = fakeDeps({
      maxRevisions: 1,
      results: { "0|0": { status: "failed" }, "0|1": { status: "failed" } },
    });
    const result = await runDelegation(plan([child(0, 0, 0, "a")], 1), {
      ...deps,
      maxRevisions: 1,
    });

    assert.equal(result.failed, 1);
    assert.equal(result.children[0].status, "failed");
    // One revision only — the budget stopped the second one.
    assert.deepEqual(
      calls.executions.map((execution) => execution.attempt),
      [0, 1],
    );
    // The task ends failed.
    assert.ok(calls.moves.some((move) => move.to === "failed"));
  });

  it("pauses the lead when a child parks", async () => {
    const { deps } = fakeDeps({
      results: { "0|0": { status: "paused" } },
    });
    const result = await runDelegation(plan([child(0, 0, 0, "a")], 1), deps);
    assert.equal(result.paused, true);
    assert.equal(result.children[0].status, "paused");
  });

  it("resumes a parked child instead of starting a new one", async () => {
    const { deps, calls } = fakeDeps();
    const resumeDeps: DelegationRuntimeDeps = {
      ...deps,
      ensureChildRun: async ({ child, attempt }) => ({
        runId: `run-${child.index}-${attempt}`,
        created: false,
        status: "paused",
      }),
    };
    await runDelegation(plan([child(0, 0, 0, "a")], 1), resumeDeps);
    assert.equal(calls.executions[0].resume, true);
  });

  it("never runs a child twice when its run already finished", async () => {
    const { deps, calls } = fakeDeps();
    const doneDeps: DelegationRuntimeDeps = {
      ...deps,
      ensureChildRun: async ({ child, attempt }) => ({
        runId: `run-${child.index}-${attempt}`,
        created: false,
        status: "succeeded",
        answer: "already done",
      }),
    };
    const result = await runDelegation(plan([child(0, 0, 0, "a")], 1), doneDeps);
    assert.equal(calls.executions.length, 0);
    assert.equal(result.succeeded, 1);
    assert.equal(result.children[0].answer, "already done");
  });

  it("refuses a delegation that is too deep, with a run event", async () => {
    const { deps, calls } = fakeDeps();
    const deepDeps: DelegationRuntimeDeps = { ...deps, depth: 2 };
    const result = await runDelegation(plan([child(0, 0, 0, "a")], 1), deepDeps);

    assert.equal(result.children.length, 0);
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0].cap, "max_delegation_depth");
    assert.equal(calls.tasks.length, 0);
    assert.equal(calls.events.length, 1);
  });

  it("records a child that threw as failed", async () => {
    const { deps } = fakeDeps();
    const throwingDeps: DelegationRuntimeDeps = {
      ...deps,
      runChild: async () => {
        throw new Error("boom");
      },
    };
    const result = await runDelegation(plan([child(0, 0, 0, "a")], 1), throwingDeps);
    assert.equal(result.failed, 1);
    assert.match(result.children[0].error ?? "", /boom/);
  });
});

describe("the child task row", () => {
  it("carries the four links of a delegated child", () => {
    const row = childTaskRow(child(3, 1, 0, "agent-a"), {
      userId: "user-1",
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      dependsOn: ["task-1"],
    });

    assert.equal(row.parent_task_id, "parent-task");
    assert.equal(row.root_task_id, "root-task");
    assert.equal(row.stage, 1);
    assert.deepEqual(row.depends_on, ["task-1"]);
    assert.equal(row.agent_id, "agent-a");
    assert.equal(row.objective, BRIEF.objective);
    // The plan keeps the child's index, so a retry finds it again.
    assert.deepEqual(row.plan, {
      index: 3,
      stage: 1,
      position: 0,
      agentId: "agent-a",
    });
  });
});

describe("the child's goal", () => {
  it("renders the brief and never a transcript", () => {
    const prompt = renderBriefPrompt(
      TaskBriefSchema.parse({
        objective: "Find the competitors",
        context: ["The user asked for Bangalore competitors."],
        items: ["ACME"],
        skills: ["research-brief"],
        completion_criteria: { sources: "at least 3" },
      }),
    );

    assert.match(prompt, /Objective: Find the competitors/);
    assert.match(prompt, /Bangalore competitors/);
    assert.match(prompt, /ACME/);
    assert.match(prompt, /research-brief/);
    assert.match(prompt, /at least 3/);
  });
});
