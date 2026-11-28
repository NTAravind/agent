import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildDelegationPlan,
  normalizeStages,
  stageWaves,
} from "@/lib/agent/delegation";
import { ProposedBriefSchema, type ProposedBrief } from "@/lib/agent/brief";
import type { SpecialistPool } from "@/lib/agent/roster";
import { DELEGATION_CAPS } from "@/lib/policy/caps";

/**
 * The delegation plan (ADR §2/§4, checklist 3.5).
 *
 * The plan is what the supervisor runs: the ordered stages, the children of
 * each stage, and the index (`stage * B + position`) that makes a retry reuse
 * the same children.
 */

const RESEARCHER = { id: "agent-research", name: "Researcher", role: "facts" };
const ANALYST = { id: "agent-analyst", name: "Analyst", role: "ux" };
const OUTREACH = { id: "agent-outreach", name: "Outreach", role: "email" };

function pool(...ids: string[]): SpecialistPool {
  const all = [RESEARCHER, ANALYST, OUTREACH];
  return {
    source: "roster",
    specialists: all.filter((agent) => ids.includes(agent.id)),
  };
}

function proposal(overrides: Partial<ProposedBrief> = {}): ProposedBrief {
  return ProposedBriefSchema.parse({
    agentId: "agent-research",
    objective: "Research the market",
    ...overrides,
  });
}

const STAGES = [
  { name: "Research", dependsOnStages: [] },
  { name: "Outreach", dependsOnStages: [0] },
];

describe("delegation plan", () => {
  it("keeps the stages and assigns the child index (stage * B + position)", () => {
    const result = buildDelegationPlan({
      proposals: [
        proposal({ agentId: "agent-research", stage: 0 }),
        proposal({ agentId: "agent-analyst", stage: 0 }),
        proposal({ agentId: "agent-outreach", stage: 1 }),
      ],
      stages: STAGES,
      pool: pool("agent-research", "agent-analyst", "agent-outreach"),
      goal: "Grow the business",
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      parentCeiling: null,
    });

    assert.equal(result.plan.stages.length, 2);
    assert.deepEqual(result.plan.stageCounts, [2, 1]);
    // B = the widest stage (2) → stage 1 starts at index 2.
    assert.deepEqual(
      result.plan.children.map((child) => [child.index, child.stage, child.position]),
      [
        [0, 0, 0],
        [1, 0, 1],
        [2, 1, 0],
      ],
    );
    assert.deepEqual(result.refusals, []);
  });

  it("refuses a Bot that is not in the pool", () => {
    const result = buildDelegationPlan({
      proposals: [proposal({ agentId: "agent-outsider" })],
      stages: STAGES,
      pool: pool("agent-research", "agent-analyst"),
      goal: "goal",
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      parentCeiling: null,
    });

    assert.equal(result.refusals.length, 1);
    assert.equal(result.refusals[0].reason, "not_in_pool");
    assert.equal(result.refusals[0].agentId, "agent-outsider");
    // The refused delegation never became a child.
    assert.equal(
      result.plan.children.some((child) => child.agentId === "agent-outsider"),
      false,
    );
  });

  it("refuses a delegation to a stage that does not exist", () => {
    const result = buildDelegationPlan({
      proposals: [proposal({ agentId: "agent-research", stage: 7 })],
      stages: STAGES,
      pool: pool("agent-research", "agent-analyst"),
      goal: "goal",
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      parentCeiling: null,
    });

    assert.equal(result.refusals[0].reason, "unknown_stage");
  });

  it("drops a duplicate delegation to the same Bot in the same stage", () => {
    const result = buildDelegationPlan({
      proposals: [
        proposal({ agentId: "agent-research", stage: 0, objective: "one" }),
        proposal({ agentId: "agent-research", stage: 0, objective: "one" }),
      ],
      stages: STAGES,
      pool: pool("agent-research", "agent-analyst"),
      goal: "goal",
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      parentCeiling: null,
    });

    assert.equal(result.refusals.length, 1);
    assert.equal(result.refusals[0].reason, "duplicate");
  });

  it("truncates the plan at the children cap and reports the violation", () => {
    const many = Array.from({ length: 30 }, (_, index) =>
      proposal({ agentId: "agent-research", stage: 0, objective: `task ${index}` }),
    );
    const result = buildDelegationPlan({
      proposals: many,
      stages: STAGES,
      pool: pool("agent-research", "agent-analyst"),
      goal: "goal",
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      parentCeiling: null,
      maxChildren: 5,
    });

    assert.equal(result.plan.children.length, 5);
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0].cap, "max_children_per_task");
    assert.equal(result.violations[0].limit, 5);
    assert.equal(result.violations[0].actual, 30);
  });

  it("pads the plan to two specialists so the cross-check has two views", () => {
    const result = buildDelegationPlan({
      proposals: [proposal({ agentId: "agent-research" })],
      stages: STAGES,
      pool: pool("agent-research", "agent-analyst"),
      goal: "Grow the business",
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      parentCeiling: null,
    });

    assert.equal(result.plan.children.length, 2);
    assert.deepEqual(
      result.plan.children.map((child) => child.agentId),
      ["agent-research", "agent-analyst"],
    );
    // The padded brief carries the goal.
    assert.match(result.plan.children[1].brief.objective, /Grow the business/);
  });

  it("never pads beyond the children cap", () => {
    const result = buildDelegationPlan({
      proposals: [proposal({ agentId: "agent-research" })],
      stages: STAGES,
      pool: pool("agent-research", "agent-analyst"),
      goal: "goal",
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      parentCeiling: null,
      maxChildren: 1,
    });

    assert.equal(result.plan.children.length, 1);
  });

  it("stores the ceiling in the child's brief", () => {
    const result = buildDelegationPlan({
      proposals: [
        proposal({ agentId: "agent-research", allowedTools: ["web_search", "delete_everything"] }),
      ],
      stages: STAGES,
      pool: pool("agent-research", "agent-analyst"),
      goal: "goal",
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      parentCeiling: ["web_search", "fetch_page"],
    });

    assert.deepEqual(result.plan.children[0].brief.allowed_tools, ["web_search"]);
  });

  it("writes the server's caps into every brief", () => {
    const result = buildDelegationPlan({
      proposals: [proposal({ agentId: "agent-research" })],
      stages: STAGES,
      pool: pool("agent-research", "agent-analyst"),
      goal: "goal",
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      parentCeiling: null,
    });

    const caps = result.plan.children[0].brief.caps;
    assert.equal(caps.max_depth, DELEGATION_CAPS.maxDelegationDepth);
    assert.equal(caps.max_children, DELEGATION_CAPS.maxChildrenPerTask);
    assert.equal(caps.max_parallel, DELEGATION_CAPS.maxParallelChildren);
    assert.equal(caps.max_revisions, DELEGATION_CAPS.maxRevisionsPerTask);
    assert.equal(caps.max_plan_bytes, DELEGATION_CAPS.maxPlanBytes);
  });
});

describe("stage normalization", () => {
  it("gives a plan without stages one default stage", () => {
    const stages = normalizeStages([]);
    assert.equal(stages.length, 1);
    assert.deepEqual(stages[0].dependsOnStages, []);
  });

  it("drops a forward or self dependency (a cycle)", () => {
    const stages = normalizeStages([
      { name: "A", dependsOnStages: [1] },
      { name: "B", dependsOnStages: [0, 1] },
    ]);
    assert.deepEqual(stages[0].dependsOnStages, []);
    assert.deepEqual(stages[1].dependsOnStages, [0]);
  });
});

describe("stage waves", () => {
  it("splits a stage into waves of at most four", () => {
    const children = Array.from({ length: 9 }, (_, index) => ({
      index,
      stage: 0,
      position: index,
      agentId: "agent-research",
      name: "Researcher",
      brief: {} as never,
    }));
    const waves = stageWaves(children);
    assert.deepEqual(
      waves.map((wave) => wave.length),
      [4, 4, 1],
    );
    // The waves keep the delegation order.
    assert.deepEqual(
      waves.flat().map((child) => child.index),
      [0, 1, 2, 3, 4, 5, 6, 7, 8],
    );
  });

  it("keeps every wave at the parallel cap", () => {
    const children = Array.from({ length: 20 }, (_, index) => ({
      index,
      stage: 0,
      position: index,
      agentId: "agent-research",
      name: "Researcher",
      brief: {} as never,
    }));
    const waves = stageWaves(children);
    assert.equal(waves.length, 5);
    for (const wave of waves) {
      assert.ok(wave.length <= DELEGATION_CAPS.maxParallelChildren);
    }
  });
});
