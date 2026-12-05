import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  briefAllowedTools,
  briefToolRounds,
  buildChildBrief,
  ceilingFromBrief,
  stageContextFromResults,
  validateStepLimit,
  ProposedBriefSchema,
  type ProposedBrief,
} from "@/lib/agent/brief";

/**
 * The structured brief (checklist 3.3).
 *
 * The brief is the whole contract between the lead and a child. The golden
 * snapshot pins it; the other cases pin the three server-owned parts: the
 * delegation ceiling, the caps and the memory references.
 */

const STAGES = [
  { name: "Research", dependsOnStages: [] },
  { name: "Outreach", dependsOnStages: [0] },
];

function proposal(overrides: Partial<ProposedBrief> = {}): ProposedBrief {
  return ProposedBriefSchema.parse({
    agentId: "agent-1",
    objective: "Research the market for ACME",
    ...overrides,
  });
}

describe("structured brief", () => {
  it("builds the golden brief", () => {
    const brief = buildChildBrief({
      proposal: proposal({
        expectedOutputSchema: { type: "object", properties: { findings: {} } },
        context: ["The user asked for Bangalore competitors."],
        memoryRefs: ["memory-1"],
        skills: ["research-brief"],
        allowedTools: ["web_search", "fetch_page"],
        completionCriteria: { sources: "at least 3" },
      }),
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      stages: STAGES,
      parentCeiling: ["web_search", "fetch_page", "read_note"],
      availableMemoryRefs: ["memory-1", "memory-2"],
    });

    assert.deepEqual(brief, {
      objective: "Research the market for ACME",
      expected_output_schema: {
        type: "object",
        properties: { findings: {} },
      },
      context: ["The user asked for Bangalore competitors."],
      memory_refs: ["memory-1"],
      skills: ["research-brief"],
      items: [],
      allowed_tools: ["fetch_page", "web_search"],
      completion_criteria: { sources: "at least 3" },
      workspace_manifest: [],
      stages: STAGES,
      caps: {
        max_depth: 2,
        max_children: 25,
        max_parallel: 4,
        max_revisions: 2,
        max_plan_bytes: 65_536,
      },
      max_steps: 10,
      max_tool_rounds: 4,
    });
  });

  it("keeps the stage order and the stage dependencies", () => {
    const brief = buildChildBrief({
      proposal: proposal({ stage: 1 }),
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      stages: STAGES,
      parentCeiling: null,
    });
    assert.deepEqual(
      brief.stages.map((stage) => stage.name),
      ["Research", "Outreach"],
    );
    assert.deepEqual(brief.stages[1].dependsOnStages, [0]);
  });

  it("stores the ceiling, not the model's wish list", () => {
    const brief = buildChildBrief({
      proposal: proposal({
        // The model asks for a tool the parent does not have.
        allowedTools: ["web_search", "delete_everything"],
      }),
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      stages: STAGES,
      parentCeiling: ["web_search", "fetch_page"],
    });
    assert.deepEqual(brief.allowed_tools, ["web_search"]);
  });

  it("keeps the parent's ceiling when the model names no tools", () => {
    const brief = buildChildBrief({
      proposal: proposal(),
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      stages: STAGES,
      parentCeiling: ["web_search", "fetch_page"],
    });
    assert.deepEqual(brief.allowed_tools, ["fetch_page", "web_search"]);
  });

  it("an unrestricted parent stores no restriction", () => {
    const brief = buildChildBrief({
      proposal: proposal(),
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      stages: STAGES,
      parentCeiling: null,
    });
    assert.deepEqual(brief.allowed_tools, []);
  });

  it("never carries memory the parent could not read", () => {
    const brief = buildChildBrief({
      proposal: proposal({
        memoryRefs: ["memory-1", "foreign-memory", "memory-2"],
      }),
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      stages: STAGES,
      parentCeiling: null,
      availableMemoryRefs: ["memory-1", "memory-2"],
    });
    assert.deepEqual(brief.memory_refs, ["memory-1", "memory-2"]);
    assert.equal(brief.memory_refs.includes("foreign-memory"), false);
  });

  it("carries summaries, never a transcript", () => {
    // The proposal schema accepts up to 4000 characters per entry; the brief
    // keeps only a 2000-character summary of each, and at most ten of them.
    const long = "x".repeat(4000);
    const brief = buildChildBrief({
      proposal: proposal({ context: Array.from({ length: 12 }, () => long) }),
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      stages: STAGES,
      parentCeiling: null,
    });
    assert.equal(brief.context.length, 10);
    assert.equal(brief.context[0].length, 2000);
  });

  it("validates the step limits", () => {
    const withLimits = (maxSteps?: number, maxToolRounds?: number) =>
      buildChildBrief({
        proposal: proposal({ maxSteps, maxToolRounds }),
        parentTaskId: "parent-task",
        rootTaskId: "root-task",
        stages: STAGES,
        parentCeiling: null,
      });

    // Defaults.
    assert.equal(withLimits().max_steps, 10);
    assert.equal(withLimits().max_tool_rounds, 4);

    // A lower limit is honoured.
    assert.equal(withLimits(3, 2).max_steps, 3);
    assert.equal(withLimits(3, 2).max_tool_rounds, 2);

    // Garbage falls back to the default.
    assert.equal(withLimits(0, -1).max_steps, 10);
    assert.equal(withLimits(0, -1).max_tool_rounds, 4);
    assert.equal(withLimits(1.5, 2.5).max_steps, 10);
    assert.equal(withLimits(1.5, 2.5).max_tool_rounds, 4);

    // Beyond the server's bound it is clamped, never raised.
    assert.equal(withLimits(9999, 9999).max_steps, 50);
    assert.equal(withLimits(9999, 9999).max_tool_rounds, 10);
  });

  it("validateStepLimit keeps a valid value and rejects nonsense", () => {
    assert.equal(validateStepLimit(7, 10, 50), 7);
    assert.equal(validateStepLimit(7, 10, 5), 5);
    assert.equal(validateStepLimit(undefined, 10, 50), 10);
    assert.equal(validateStepLimit(Number.NaN, 10, 50), 10);
    assert.equal(validateStepLimit(2.2, 10, 50), 10);
  });

  it("restores the brief's tool-round limit (Phase 3C)", () => {
    assert.equal(briefToolRounds({ max_tool_rounds: 2 }), 2);
    assert.equal(briefToolRounds({ max_tool_rounds: 10 }), 10);
    // Beyond the server's bound it is clamped, never raised.
    assert.equal(briefToolRounds({ max_tool_rounds: 99 }), 10);
    // A brief that carries none leaves the graph's own bound in place.
    assert.equal(briefToolRounds({}), null);
    assert.equal(briefToolRounds(null), null);
    assert.equal(briefToolRounds({ max_tool_rounds: 0 }), null);
    assert.equal(briefToolRounds({ max_tool_rounds: "4" }), null);
  });

  it("restores the tool names a brief names (Phase 3C, Part B)", () => {
    assert.deepEqual(
      briefAllowedTools({ allowed_tools: ["web_search", "mcp_demo_read_mail"] }),
      ["web_search", "mcp_demo_read_mail"],
    );
    // An empty list means the brief names no tool — not "no restriction".
    assert.deepEqual(briefAllowedTools({ allowed_tools: [] }), []);
    assert.deepEqual(briefAllowedTools({}), []);
    assert.deepEqual(briefAllowedTools(null), []);
    // The ceiling keeps its own convention: an empty list = unrestricted.
    assert.equal(ceilingFromBrief({ allowed_tools: [] }), null);
    assert.deepEqual(ceilingFromBrief({ allowed_tools: ["web_search"] }), ["web_search"]);
  });

  it("writes the server's caps into the brief", () => {
    const brief = buildChildBrief({
      proposal: proposal(),
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      stages: STAGES,
      parentCeiling: null,
      caps: { max_parallel: 2 },
    });
    assert.equal(brief.caps.max_parallel, 2);
    assert.equal(brief.caps.max_depth, 2);
    assert.equal(brief.caps.max_children, 25);
  });

  it("carries the items a batch-child covers", () => {
    const brief = buildChildBrief({
      proposal: proposal(),
      parentTaskId: "parent-task",
      rootTaskId: "root-task",
      stages: STAGES,
      parentCeiling: null,
      items: ["ACME", "Globex"],
    });
    assert.deepEqual(brief.items, ["ACME", "Globex"]);
  });

  it("turns earlier stage results into short summaries", () => {
    const context = stageContextFromResults([
      { name: "Research", answer: "a".repeat(3000) },
      { name: "Website", answer: "site looks fine" },
      { name: "Empty", answer: "   " },
    ]);
    assert.equal(context.length, 2);
    assert.match(context[0], /^Research: a+$/);
    assert.equal(context[0].length, "Research: ".length + 2000);
    assert.equal(context[1], "Website: site looks fine");
  });
});
