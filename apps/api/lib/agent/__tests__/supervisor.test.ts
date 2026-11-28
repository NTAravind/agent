import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { pickCrossProviderModel, toProposals } from "../supervisor";

/**
 * The supervisor's delegation (Phase 3A).
 *
 * The brief normalization moved into the delegation planner
 * (`lib/agent/delegation.ts` — its own test file); what is left here is the
 * model's output → the planner's proposals, and the cross-provider verifier.
 */

describe("the delegate model's proposals", () => {
  it("keeps the model's briefs and fills the server-owned fields", () => {
    const proposals = toProposals([
      {
        agentId: "agent-a",
        objective: "Find the competitors",
        stage: 1,
        context: ["The user asked for Bangalore competitors."],
        allowedTools: ["web_search"],
        completionCriteria: { sources: 3 },
      },
    ]);

    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].agentId, "agent-a");
    assert.equal(proposals[0].objective, "Find the competitors");
    assert.equal(proposals[0].stage, 1);
    assert.deepEqual(proposals[0].context, ["The user asked for Bangalore competitors."]);
    assert.deepEqual(proposals[0].allowedTools, ["web_search"]);
    assert.deepEqual(proposals[0].completionCriteria, { sources: 3 });
    // The server owns these — the model never fills them.
    assert.deepEqual(proposals[0].memoryRefs, []);
    assert.deepEqual(proposals[0].skills, []);
    assert.deepEqual(proposals[0].items, []);
    assert.equal(proposals[0].expectedOutputSchema, null);
  });

  it("parses the expected output schema the model proposes", () => {
    const proposals = toProposals([
      {
        agentId: "agent-a",
        objective: "Find the competitors",
        expectedOutputSchema: '{"type":"object","properties":{"findings":{}}}',
      },
    ]);
    assert.deepEqual(proposals[0].expectedOutputSchema, {
      type: "object",
      properties: { findings: {} },
    });
  });

  it("ignores a broken expected output schema", () => {
    const proposals = toProposals([
      { agentId: "agent-a", objective: "x", expectedOutputSchema: "not json" },
    ]);
    assert.equal(proposals[0].expectedOutputSchema, null);
  });

  it("defaults the stage to the first one", () => {
    const proposals = toProposals([{ agentId: "agent-a", objective: "x" }]);
    assert.equal(proposals[0].stage, 0);
  });
});

describe("cross-provider verifier", () => {
  const saved: Record<string, string | undefined> = {};

  before(() => {
    // providersWithKeys reads process.env at call time; give every provider a
    // key so the cross-provider pick is exercised deterministically.
    for (const name of [
      "GOOGLE_GENERATIVE_AI_API_KEY",
      "GROQ_API_KEY",
      "OPENROUTER_API_KEY",
      "MISTRAL_API_KEY",
      "DEEPSEEK_API_KEY",
      "HUGGINGFACE_API_KEY",
      "COHERE_API_KEY",
    ]) {
      saved[name] = process.env[name];
      process.env[name] = "test-key";
    }
  });

  after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("never picks a worker's provider", () => {
    const model = pickCrossProviderModel(new Set(["google"]));
    assert.ok(model, "expected a cross-provider model when all keys exist");
    assert.ok(!model.startsWith("google:"), `${model} is a worker provider`);
    assert.ok(model.startsWith("groq:") || model.startsWith("openrouter:"), model);
  });

  it("picks a model when the worker set is empty", () => {
    const model = pickCrossProviderModel(new Set());
    assert.ok(model, "expected a verifier model when no worker provider is known");
  });

  it("stays within the remaining keyed providers", () => {
    const model = pickCrossProviderModel(new Set(["google", "groq"]));
    assert.ok(model, "openrouter key is available");
    assert.ok(model?.startsWith("openrouter:"), model ?? "no model");
  });
});
