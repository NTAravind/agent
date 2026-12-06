import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

/**
 * The Review Files round in the graphs (Phase 5A, step 4).
 *
 * The round is wired into **both** graphs — the single-agent one and the
 * supervisor's — and it reuses the shared `tool_gate → tool_exec` round: the
 * keep is a gated sensitive action, never a second execution path.
 *
 * These are source-level assertions: the wiring is a contract between the
 * graph, the review module and the shared tool round, and a contract worth
 * pinning down.
 */

const API_ROOT = join(import.meta.dirname, "..", "..", "..");

function source(relative: string): string {
  return readFileSync(join(API_ROOT, relative), "utf8");
}

const graph = source("lib/agent/graph.ts");
const supervisor = source("lib/agent/supervisor.ts");

describe("the single-agent graph", () => {
  it("reviews the files after the answer is written", () => {
    assert.ok(
      graph.includes('.addNode("review_files", withPause("review_files", reviewFilesNode))'),
    );
    assert.ok(graph.includes('.addEdge("finalize", "review_files")'));
  });

  it("sends the approved keeps through the shared gate", () => {
    assert.ok(
      graph.includes('.addConditionalEdges("review_files", (state: AgentStateType) =>'),
    );
    assert.ok(
      graph.includes('state.pendingCalls.length > 0 ? "tool_gate" : END'),
      "the approved keeps take the normal tool round; nothing to keep ends the run",
    );
  });

  it("ends the run after the review round instead of starting another turn", () => {
    assert.ok(
      graph.includes(": state.reviewPhase\n        ? END\n        : \"act_llm\""),
      "the gate ends the run when the review round is over",
    );
    assert.ok(
      graph.includes("state.reviewPhase\n      ? END\n      : state.groupHandoff"),
      "the executor ends the run when the review round is over",
    );
  });

  it("never offers the keep tool to the model", () => {
    assert.ok(graph.includes(".filter((name) => !SERVER_ONLY_TOOLS.includes(name))"));
  });
});

describe("the supervisor graph", () => {
  it("reviews the files after the merge", () => {
    assert.ok(
      supervisor.includes(
        '.addNode("review_files", withPause("review_files", reviewFilesNode))',
      ),
    );
    assert.ok(supervisor.includes('.addEdge("merge", "review_files")'));
  });

  it("sends the approved keeps through the shared gate", () => {
    assert.ok(
      supervisor.includes(
        '.addConditionalEdges("review_files", (state: SupervisorStateType) =>',
      ),
    );
    assert.ok(
      supervisor.includes('state.pendingCalls.length > 0 ? "tool_gate" : END'),
    );
  });

  it("ends the lead's run after the review round", () => {
    assert.ok(
      supervisor.includes('state.reviewPhase ? END : "merge"'),
      "the executor ends the run after the review round",
    );
  });

  it("never names a server-only tool in a child's ceiling", () => {
    assert.ok(
      supervisor.includes(
        "parentCeiling: Object.keys(declarations).filter(",
      ),
    );
    assert.ok(supervisor.includes("(name) => !SERVER_ONLY_TOOLS.includes(name)"));
  });
});

describe("the review round's own rules", () => {
  const review = source("lib/workspace/review.ts");

  it("is the only place that raises a file card", () => {
    assert.ok(review.includes("raiseReviewBatch"));
    assert.ok(review.includes("WORKSPACE_KEEP_TOOL"));
  });

  it("never lets a model make the keep call", () => {
    // The call the server raises is marked as the server's own; the gate
    // refuses the same call when a model forces it.
    assert.ok(review.includes("server: true"));
    const policy = source("lib/policy/tools.ts");
    assert.ok(policy.includes("isServerOnlyTool(call.name) && call.server !== true"));
  });
});
