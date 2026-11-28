import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  Annotation,
  Command,
  END,
  MemorySaver,
  START,
  StateGraph,
  interrupt,
} from "@langchain/langgraph";

/**
 * Where a retry re-enters the graph.
 *
 * The agent graph is `plan → act_llm → tool_gate → tool_exec → …` with two
 * separate nodes for the gate and the execution (`lib/agent/graph.ts`). The
 * approval is consumed *after* a successful execution, so the crash window
 * is: the side effect happened, the approval is still open, and the run is
 * retried. The retry must re-enter at `tool_exec` — if it re-entered at the
 * gate, the gate would look for a fresh decision and park the run for a
 * human, punishing the user for infrastructure flakiness.
 *
 * This test mirrors that shape (gate → exec, with the gate parking through
 * `interrupt()`) and proves the re-entry point for the approval-resume path
 * (`Command({ resume: true })` — what `resumeAgentRun` sends after the user
 * decides). The crash is simulated the way a real crash behaves: the node
 * runs, its side effect happens, and it never returns — so its writes never
 * reach the checkpointer.
 */

const State = Annotation.Root({
  /** The calls the model wants to run. */
  pendingCalls: Annotation<string[]>({
    reducer: (_prev, next) => next ?? _prev,
    default: () => [],
  }),
  /** The calls the gate approved (the gate's output). */
  approvedCalls: Annotation<string[]>({
    reducer: (_prev, next) => next ?? _prev,
    default: () => [],
  }),
  /** The calls the exec node ran (its output). */
  executedCalls: Annotation<string[]>({
    reducer: (prev, next) => [...(prev ?? []), ...(next ?? [])],
    default: () => [],
  }),
});

/** A crash inside the exec node: the side effect happened, the node threw. */
class CrashInExec extends Error {}

describe("checkpointed retry", () => {
  it("re-enters at the exec node, not at the gate", async () => {
    const saver = new MemorySaver();
    const calls: string[] = [];
    let sideEffects = 0;
    let crash = true;

    const graph = new StateGraph(State)
      .addNode("act_llm", async () => {
        calls.push("act_llm");
        return { pendingCalls: ["create_task"] };
      })
      .addNode("tool_gate", async (state) => {
        calls.push("tool_gate");
        // Mirrors the real gate: park until the decision arrives.
        if (state.approvedCalls.length === 0) {
          const decision = interrupt({ approvalId: "a-1", tool: "create_task" });
          calls.push(`gate_resume:${String(decision)}`);
        }
        return { approvedCalls: ["create_task"] };
      })
      .addNode("tool_exec", async (state) => {
        calls.push("tool_exec");
        sideEffects += 1;
        if (crash) {
          crash = false;
          // The process dies here: the effect happened, the node never
          // returns, so its writes never reach the checkpointer.
          throw new CrashInExec("crash after the side effect");
        }
        return { executedCalls: state.approvedCalls };
      })
      .addEdge(START, "act_llm")
      .addConditionalEdges("act_llm", (state) =>
        state.pendingCalls.length > 0 ? "tool_gate" : END,
      )
      .addConditionalEdges("tool_gate", (state) =>
        state.pendingCalls.length > 0 ? "tool_exec" : END,
      )
      .addConditionalEdges("tool_exec", () => END)
      .compile({ checkpointer: saver });

    const config = { configurable: { thread_id: "run-1" } };

    // First run: the gate parks on the approval.
    const parked = await graph.invoke({ pendingCalls: [] }, config);
    assert.deepEqual(calls, ["act_llm", "tool_gate"]);
    assert.ok((parked as { __interrupt__?: unknown[] }).__interrupt__);

    // The user decides: the approval resume re-runs the gate, which now
    // lets the call through — and the exec node crashes after the effect.
    await assert.rejects(
      graph.invoke(new Command({ resume: true }) as never, config),
      /crash after the side effect/,
    );
    assert.deepEqual(calls, [
      "act_llm",
      "tool_gate",
      "tool_gate",
      "gate_resume:true",
      "tool_exec",
    ]);
    assert.equal(sideEffects, 1);

    // The checkpoint holds the gate's output, so the retry knows what to run.
    const saved = await saver.getTuple(config);
    const state = saved?.checkpoint?.channel_values as
      | { approvedCalls?: string[]; executedCalls?: string[] }
      | undefined;
    assert.deepEqual(state?.approvedCalls, ["create_task"]);
    assert.deepEqual(state?.executedCalls ?? [], []);

    // Retry (an Inngest retry of the approval-resume step): the exec node
    // runs again — the gate does not, so no new decision is asked for.
    const retried = await graph.invoke(new Command({ resume: true }) as never, config);
    assert.deepEqual(calls, [
      "act_llm",
      "tool_gate",
      "tool_gate",
      "gate_resume:true",
      "tool_exec",
      "tool_exec",
    ]);
    assert.equal(sideEffects, 2);
    assert.deepEqual((retried as { executedCalls?: string[] }).executedCalls, [
      "create_task",
    ]);
  });

  it("keeps the gate's output in the checkpoint when the exec node fails", async () => {
    const saver = new MemorySaver();
    const calls: string[] = [];

    const graph = new StateGraph(State)
      .addNode("tool_gate", async () => {
        calls.push("tool_gate");
        return { approvedCalls: ["write_note"] };
      })
      .addNode("tool_exec", async () => {
        calls.push("tool_exec");
        // The tool threw: the effect did not happen.
        throw new Error("tool failed");
      })
      .addEdge(START, "tool_gate")
      .addEdge("tool_gate", "tool_exec")
      .addEdge("tool_exec", END)
      .compile({ checkpointer: saver });

    const config = { configurable: { thread_id: "run-2" } };

    await assert.rejects(
      graph.invoke({ approvedCalls: [] }, config),
      /tool failed/,
    );
    assert.deepEqual(calls, ["tool_gate", "tool_exec"]);

    const saved = await saver.getTuple(config);
    const state = saved?.checkpoint?.channel_values as
      | { approvedCalls?: string[] }
      | undefined;
    assert.deepEqual(state?.approvedCalls, ["write_note"]);
  });
});
