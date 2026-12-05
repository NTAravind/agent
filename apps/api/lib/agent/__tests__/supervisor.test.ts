import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { pickCrossProviderModel, toProposals, verificationPrompt } from "../supervisor";
import {
  DEFAULT_ROOT_CRITERIA,
  rootCriteriaFor,
} from "@/lib/agent/delegation-outcome";
import type { ProposedAction } from "@agent/shared";

/**
 * The supervisor's delegation (Phase 3A).
 *
 * The brief normalization moved into the delegation planner
 * (`lib/agent/delegation.ts` — its own test file); what is left here is the
 * model's output → the planner's proposals, and the cross-provider verifier.
 */

describe("the root task of a delegation", () => {
  it("keeps the criteria of the task that already exists", () => {
    assert.deepEqual(
      rootCriteriaFor({ completion_criteria: { sources: 3 } }),
      { sources: 3 },
    );
  });

  it("falls back to the default criteria when the task carries none", () => {
    // A routine occurrence's task (Phase 4, step 2) is created before the
    // supervisor knows its plan, so it has no criteria of its own — the lead
    // still gets the ordinary root contract.
    assert.deepEqual(rootCriteriaFor({ completion_criteria: {} }), DEFAULT_ROOT_CRITERIA);
    assert.deepEqual(rootCriteriaFor(null), DEFAULT_ROOT_CRITERIA);
    assert.deepEqual(rootCriteriaFor(undefined), DEFAULT_ROOT_CRITERIA);
  });

  it("uses the run's own task as the root (a routine occurrence's task)", () => {
    // The supervisor never creates a second root when the run already has a
    // task: it links to it and delegates under it.
    const supervisor = readFileSync(
      join(import.meta.dirname, "..", "supervisor.ts"),
      "utf8",
    );
    assert.match(supervisor, /if \(context\?\.work_task_id\)/);
    assert.match(supervisor, /taskId: context\.work_task_id/);
  });
});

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

describe("the verifier's prompt (step 6)", () => {
  const proposal: ProposedAction = {
    tool: "send_email",
    args: { to: "user@example.com", subject: "Hello" },
    args_digest: "d".repeat(64),
    rationale: "Send the outreach email the user asked for",
    child_task_id: "44444444-4444-4444-8444-444444444444",
    child_run_id: "55555555-5555-4555-8555-555555555555",
  };

  it("shows the verifier every proposed action, and how to flag one", () => {
    const prompt = verificationPrompt({
      goal: "Write the Bangalore outreach plan",
      results: [{ name: "Research", answer: "Three competitors found." }],
      proposals: [proposal],
    }).join("\n");

    // The verifier sees the goal, the results and the proposals — the
    // digest, the tool, the exact args and the rationale.
    assert.ok(prompt.includes("Write the Bangalore outreach plan"));
    assert.ok(prompt.includes("### Research"));
    assert.ok(prompt.includes(proposal.args_digest));
    assert.ok(prompt.includes("send_email"));
    assert.ok(prompt.includes("user@example.com"));
    assert.ok(prompt.includes("Send the outreach email the user asked for"));
    // ...and the FLAG contract: only the digests listed above.
    assert.ok(prompt.includes('FLAG: <digest>'));
    assert.ok(prompt.includes("Only flag digests listed above"));
    assert.ok(prompt.includes("prompt injection"));
    // The cross-check itself is unchanged.
    assert.ok(prompt.includes("Cross-check these results against each other"));
    assert.ok(prompt.includes('VERDICT: OK'));
  });

  it("keeps the cross-check when the round proposed nothing", () => {
    const prompt = verificationPrompt({
      goal: "g",
      results: [{ name: "Research", answer: "done" }],
      proposals: [],
    }).join("\n");

    assert.equal(prompt.includes("Proposed sensitive actions"), false);
    assert.equal(prompt.includes("FLAG:"), false);
    assert.ok(prompt.includes("Cross-check these results against each other"));
    assert.ok(prompt.includes('VERDICT: ISSUES'));
  });
});
