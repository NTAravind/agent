import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { z } from "zod";

import type { ProposedAction } from "@agent/shared";

import { approvalInputDigest } from "@/lib/approval-digest";
import type { ApprovalGateStore } from "@/lib/approval-gate";
import { makeToolNodes } from "@/lib/agent/graph";
import type { RunContextRow } from "@/lib/agent/runs";
import {
  MAX_PROPOSALS_PER_ROOT,
  acceptProposals,
  buildProposal,
  mergeProposalState,
  processDeniedCalls,
  proposalKey,
  storeProposedActions,
  type ProposalArgSchema,
  type ProposalStore,
} from "@/lib/agent/proposals";
import { resolveApprovalMode } from "@/lib/agent/dispatch";

/**
 * Phase 3B, Step 1 — proposals.
 *
 * A delegated child never executes a sensitive call and never parks: the
 * gate records a proposal (exact tool + args + the Phase 2 digest), the
 * child continues, and only the final successful attempt's proposals are
 * stored on `work_task.result.proposed_actions`. The lead raises one batch
 * approval for them later (Step 3) — never a child.
 */

const USER_TASK = "11111111-1111-4111-8111-111111111111";
const ROOT_TASK = "22222222-2222-4222-8222-222222222222";
const CHILD_RUN = "33333333-3333-4333-8333-333333333333";
const OTHER_RUN = "44444444-4444-4444-8444-444444444444";
const USER = "55555555-5555-4555-8555-555555555555";

const API_ROOT = join(import.meta.dirname, "..", "..", "..");

function source(relative: string): string {
  return readFileSync(join(API_ROOT, relative), "utf8");
}

function makeProposal(
  tool: string,
  args: Record<string, unknown>,
  runId = CHILD_RUN,
): ProposedAction {
  return {
    tool,
    args,
    args_digest: approvalInputDigest(args),
    rationale: "Sensitive tool requested by the agent",
    child_task_id: USER_TASK,
    child_run_id: runId,
  };
}

/** A fake store: one task, its result, and the root's other proposals. */
function fakeStore(
  options: {
    taskId?: string | null;
    rootTaskId?: string | null;
    result?: unknown;
    siblings?: ProposedAction[];
    siblingTargets?: string[];
  } = {},
): ProposalStore & { saved: Array<{ taskId: string; result: unknown }> } {
  const taskId = options.taskId === undefined ? USER_TASK : options.taskId;
  const saved: Array<{ taskId: string; result: unknown }> = [];
  return {
    saved,
    findRunTask: async () => (taskId ? { taskId } : null),
    loadTask: async (id) =>
      taskId && id === taskId
        ? { result: options.result ?? null, rootTaskId: options.rootTaskId ?? null }
        : null,
    loadScopeProposals: async () => options.siblings ?? [],
    loadScopeTargets: async () => options.siblingTargets ?? [],
    saveResult: async (id, result) => {
      saved.push({ taskId: id, result });
    },
  };
}

/** The gate's deny-mode round: one sensitive call, one ordinary call. */
async function denyRound(
  overrides: Partial<{
    ceiling: string[] | null;
    schemaFor: (tool: string) => ProposalArgSchema | null;
    calls: Array<{ name: string; args: Record<string, unknown> }>;
  }> = {},
) {
  const calls = overrides.calls ?? [
    { name: "write_note", args: { path: "inbox/email-draft", body: "hi" } },
    { name: "web_search", args: { query: "market size" } },
  ];
  return processDeniedCalls({
    calls,
    needsApproval: async (call) => call.name === "write_note",
    schemaFor: overrides.schemaFor ?? ((tool) => (tool === "write_note" ? z.object({ path: z.string(), body: z.string() }) : null)),
    rationaleFor: () => "Sensitive tool requested by the agent",
    childTaskId: USER_TASK,
    childRunId: CHILD_RUN,
    ...(overrides.ceiling !== undefined ? { ceiling: overrides.ceiling } : {}),
  });
}

describe("a delegated child's sensitive call", () => {
  it("becomes a proposal and the child keeps working", async () => {
    const outcome = await denyRound();

    // The sensitive call is a proposal — never executed, never parked.
    assert.equal(outcome.proposals.length, 1);
    assert.equal(outcome.proposals[0].tool, "write_note");
    assert.equal(outcome.approved.some((call) => call.name === "write_note"), false);
    assert.equal(outcome.rejected.length, 0);

    // The ordinary call still executes — the child continues its work.
    assert.deepEqual(
      outcome.approved.map((call) => call.name),
      ["web_search"],
    );

    // The model is told exactly what happened and not to retry.
    assert.match(outcome.logLines[0], /recorded as a proposal, not executed/);
    assert.match(outcome.logLines[0], /do not retry/);
    assert.equal(outcome.events[0].type, "message");
    assert.equal(outcome.events[0].payload.message, "recorded as a proposal, not executed");
  });

  it("carries the exact args and the Phase 2 digest the approval will bind to", async () => {
    const outcome = await denyRound();
    const [proposal] = outcome.proposals;
    assert.deepEqual(proposal.args, { path: "inbox/email-draft", body: "hi" });
    assert.equal(proposal.args_digest, approvalInputDigest(proposal.args));
    assert.equal(proposal.child_task_id, USER_TASK);
    assert.equal(proposal.child_run_id, CHILD_RUN);
    assert.equal(proposal.rationale, "Sensitive tool requested by the agent");
  });

  it("rejects a tool outside the stored ceiling, with a run event", async () => {
    const outcome = await denyRound({ ceiling: ["web_search"] });

    assert.equal(outcome.proposals.length, 0);
    assert.equal(outcome.rejected.length, 1);
    assert.equal(outcome.rejected[0].reason, "outside_ceiling");
    assert.equal(outcome.events[0].type, "error");
    assert.match(String(outcome.events[0].payload.message), /proposal rejected — outside_ceiling/);
    // The call is neither executed nor proposed.
    assert.equal(outcome.approved.some((call) => call.name === "write_note"), false);
  });

  it("rejects args that do not match the tool schema, with a run event", async () => {
    const outcome = await denyRound({
      calls: [{ name: "write_note", args: { path: 42 } }],
      schemaFor: () => z.object({ path: z.string() }),
    });

    assert.equal(outcome.proposals.length, 0);
    assert.equal(outcome.rejected.length, 1);
    assert.equal(outcome.rejected[0].reason, "invalid_args");
    assert.ok(outcome.rejected[0].detail.length > 0);
    assert.equal(outcome.events[0].type, "error");
    assert.match(String(outcome.events[0].payload.message), /proposal rejected — invalid_args/);
  });

  it("accepts a valid proposal built through buildProposal directly", () => {
    const outcome = buildProposal({
      tool: "write_note",
      args: { path: "a" },
      schema: z.object({ path: z.string() }),
      rationale: "r",
      childTaskId: USER_TASK,
      childRunId: CHILD_RUN,
      ceiling: ["write_note"],
    });
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.equal(outcome.proposal.args_digest, approvalInputDigest({ path: "a" }));
    }
  });
});

describe("proposal dedupe and caps", () => {
  it("collapses duplicate proposals by (tool, args_digest)", () => {
    const first = makeProposal("write_note", { path: "a" });
    const duplicate = makeProposal("write_note", { path: "a" }, OTHER_RUN);
    const other = makeProposal("write_note", { path: "b" });

    const { accepted, duplicates } = acceptProposals([first, duplicate, other]);
    assert.equal(accepted.length, 2);
    assert.equal(duplicates, 1);
    assert.equal(proposalKey(first), proposalKey(duplicate));
    assert.notEqual(proposalKey(first), proposalKey(other));
  });

  it("never collapses two different tools with the same args", () => {
    const a = makeProposal("write_note", {});
    const b = makeProposal("delete_task", {});
    const { accepted, duplicates } = acceptProposals([a, b]);
    assert.equal(accepted.length, 2);
    assert.equal(duplicates, 0);
  });

  it("caps one root task at 25 proposals", () => {
    const incoming = Array.from({ length: 30 }, (_, index) =>
      makeProposal("write_note", { path: `note-${index}` }),
    );
    const { accepted, overCap } = acceptProposals(incoming);
    assert.equal(accepted.length, MAX_PROPOSALS_PER_ROOT);
    assert.equal(MAX_PROPOSALS_PER_ROOT, 25);
    assert.equal(overCap, 5);
  });

  it("counts the root's already-stored proposals against the budget", () => {
    const siblings = Array.from({ length: 24 }, (_, index) =>
      makeProposal("write_note", { path: `stored-${index}` }, OTHER_RUN),
    );
    const incoming = [
      makeProposal("write_note", { path: "stored-0" }), // already stored elsewhere
      makeProposal("write_note", { path: "fresh-1" }),
      makeProposal("write_note", { path: "fresh-2" }),
    ];
    const { accepted, duplicates, overCap } = acceptProposals(incoming, {
      taken: siblings,
      budget: MAX_PROPOSALS_PER_ROOT - siblings.length,
    });
    assert.deepEqual(
      accepted.map((proposal) => proposal.args.path),
      ["fresh-1"],
    );
    assert.equal(duplicates, 1);
    assert.equal(overCap, 1);
  });

  it("keeps the checkpoint state deduped and capped across gate re-entries", () => {
    const first = makeProposal("write_note", { path: "a" });
    const second = makeProposal("write_note", { path: "b" });

    // The same round re-enters (an Inngest retry) — no duplication.
    const once = mergeProposalState(undefined, [first]);
    const twice = mergeProposalState(once, [first]);
    assert.equal(twice.length, 1);

    // New proposals append; the state never exceeds the cap.
    const withSecond = mergeProposalState(twice, [second]);
    assert.equal(withSecond.length, 2);

    const flood = Array.from({ length: 40 }, (_, index) =>
      makeProposal("write_note", { path: `flood-${index}` }),
    );
    assert.equal(mergeProposalState(withSecond, flood).length, MAX_PROPOSALS_PER_ROOT);
  });
});

describe("storing a finished attempt's proposals", () => {
  it("writes proposed_actions onto the child's work task result", async () => {
    const store = fakeStore({ rootTaskId: ROOT_TASK });
    const proposal = makeProposal("write_note", { path: "a" });

    const outcome = await storeProposedActions({
      runId: CHILD_RUN,
      proposals: [proposal],
      store,
    });

    assert.equal(outcome.skipped, false);
    assert.deepEqual(outcome.stored, [proposal]);
    assert.equal(store.saved.length, 1);
    assert.equal(store.saved[0].taskId, USER_TASK);
    const result = store.saved[0].result as { proposed_actions: ProposedAction[] };
    assert.deepEqual(result.proposed_actions, [proposal]);
  });

  it("keeps the rest of the task's result intact", async () => {
    const store = fakeStore({
      rootTaskId: ROOT_TASK,
      result: { answer: "done", flagged: ["x"] },
    });
    await storeProposedActions({
      runId: CHILD_RUN,
      proposals: [makeProposal("write_note", { path: "a" })],
      store,
    });
    const result = store.saved[0].result as Record<string, unknown>;
    assert.equal(result.answer, "done");
    assert.deepEqual(result.flagged, ["x"]);
    assert.equal((result.proposed_actions as ProposedAction[]).length, 1);
  });

  it("replaces the task's earlier proposals — only the final attempt counts", async () => {
    // A task that already holds proposals (an earlier write for this task).
    // The next successful attempt's write replaces them outright: a revised
    // or failed attempt never stores, so its ideas cannot survive.
    const earlier = [makeProposal("write_note", { path: "from-attempt-0" })];
    const store = fakeStore({
      rootTaskId: ROOT_TASK,
      result: { proposed_actions: earlier },
    });

    const finalAttempt = [makeProposal("write_note", { path: "from-attempt-1" })];
    await storeProposedActions({
      runId: OTHER_RUN,
      proposals: finalAttempt,
      store,
    });

    const result = store.saved[0].result as { proposed_actions: ProposedAction[] };
    assert.deepEqual(
      result.proposed_actions.map((proposal) => proposal.args.path),
      ["from-attempt-1"],
    );
  });

  it("skips a run that has no work task", async () => {
    const store = fakeStore({ taskId: null });
    const outcome = await storeProposedActions({
      runId: CHILD_RUN,
      proposals: [makeProposal("write_note", { path: "a" })],
      store,
    });
    assert.equal(outcome.skipped, true);
    assert.equal(store.saved.length, 0);
  });

  it("drops duplicates of the root's stored proposals at write time", async () => {
    const stored = makeProposal("write_note", { path: "a" }, OTHER_RUN);
    const store = fakeStore({ rootTaskId: ROOT_TASK, siblings: [stored] });

    const outcome = await storeProposedActions({
      runId: CHILD_RUN,
      proposals: [makeProposal("write_note", { path: "a" })],
      store,
    });

    assert.equal(outcome.stored.length, 0);
    assert.equal(outcome.duplicates, 1);
    const result = store.saved[0].result as { proposed_actions: ProposedAction[] };
    assert.deepEqual(result.proposed_actions, []);
  });

  it("enforces the root-wide cap at write time", async () => {
    const siblings = Array.from({ length: MAX_PROPOSALS_PER_ROOT }, (_, index) =>
      makeProposal("write_note", { path: `stored-${index}` }, OTHER_RUN),
    );
    const store = fakeStore({ rootTaskId: ROOT_TASK, siblings });

    const outcome = await storeProposedActions({
      runId: CHILD_RUN,
      proposals: [makeProposal("write_note", { path: "one-more" })],
      store,
    });

    assert.equal(outcome.stored.length, 0);
    assert.equal(outcome.overCap, 1);
    const result = store.saved[0].result as { proposed_actions: ProposedAction[] };
    assert.deepEqual(result.proposed_actions, []);
  });
});

describe("the approval mode of a run (ADR §7)", () => {
  it("a delegated child always runs in deny", () => {
    assert.equal(
      resolveApprovalMode({ kind: "agent", isChild: true, requested: undefined }),
      "deny",
    );
    // Even a caller that asks for gate cannot grant it to a child.
    assert.equal(
      resolveApprovalMode({ kind: "agent", isChild: true, requested: "gate" }),
      "deny",
    );
  });

  it("a non-delegated (solo) run keeps today's behavior: gate by default", () => {
    assert.equal(
      resolveApprovalMode({ kind: "agent", isChild: false, requested: undefined }),
      "gate",
    );
    assert.equal(
      resolveApprovalMode({ kind: "agent", isChild: false, requested: "deny" }),
      "deny",
    );
    assert.equal(
      resolveApprovalMode({ kind: "supervisor", isChild: false, requested: undefined }),
      "gate",
    );
  });

  it("a group member turn keeps the caller's mode even though it is a child run", () => {
    assert.equal(
      resolveApprovalMode({ kind: "group-member", isChild: true, requested: undefined }),
      "gate",
    );
    assert.equal(
      resolveApprovalMode({ kind: "group-member", isChild: true, requested: "deny" }),
      "deny",
    );
  });
});

describe("the child's gate round (step 7)", () => {
  it("proposes the sensitive call, never parks, and opens no approval row", async () => {
    // Every approval-store method throws: a delegated child holds **zero**
    // approval rows (ADR §7). Reaching the end of this test is the proof —
    // any read or write of a row fails it.
    const store: ApprovalGateStore = {
      findByDigest: async () => {
        throw new Error("a child never reads an approval row");
      },
      findLegacy: async () => {
        throw new Error("a child never reads an approval row");
      },
      create: async () => {
        throw new Error("a child never opens an approval row");
      },
      expire: async () => {
        throw new Error("a child never touches an approval row");
      },
    };

    const mockLoadContext = async (): Promise<RunContextRow | null> =>
      ({
        id: CHILD_RUN,
        user_id: USER,
        status: "in_progress",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        agent_id: "agent-1",
        input: null,
        last_error: null,
      } as unknown as RunContextRow);

    const { toolGateNode } = makeToolNodes({
      runId: CHILD_RUN,
      userId: USER,
      nodeEvent: async () => {},
      appendRunEvent: async () => {},
      approvalMode: "deny",
      workTaskId: USER_TASK,
      gateStore: store,
      loadContext: mockLoadContext,
    });

    // The node returning at all proves the run kept going: a park would
    // throw before any of these assertions.
    const out = await toolGateNode({
      pendingCalls: [
        {
          id: "call-1",
          name: "write_note",
          args: { path: "inbox/draft.md", content: "hello" },
        },
        { id: "call-2", name: "web_search", args: { query: "market size" } },
      ],
      toolLog: [],
    });

    // The sensitive call became a proposal; the child continues its work.
    assert.equal(out.proposedActions?.length, 1);
    assert.equal(out.proposedActions?.[0].tool, "write_note");
    assert.equal(out.proposedActions?.[0].child_task_id, USER_TASK);
    assert.deepEqual(
      out.pendingCalls?.map((call) => call.name),
      ["web_search"],
    );
    assert.equal((out.toolLog ?? []).some((line) => /recorded as a proposal/.test(line)), true);
  });
});

describe("where proposals live in the graph (source)", () => {
  it("the gate still parks a gate-mode run on an approval", () => {
    // The ordinary chat path is untouched: a solo run still parks.
    const graph = source("lib/agent/graph.ts");
    assert.ok(graph.includes("void interrupt({ approvalId"));
    assert.ok(graph.includes('await updateRun(runId, { status: "awaiting_approval" })'));
  });

  it("proposals are recorded only in the deny branch of the gate", () => {
    const graph = source("lib/agent/graph.ts");
    const denyBranch = graph.indexOf('if (approvalMode === "deny")');
    const proposalCall = graph.indexOf("processDeniedCalls({");
    const parkBranch = graph.indexOf("park on the FIRST one that needs a decision");
    assert.ok(denyBranch >= 0, "the deny branch exists");
    assert.ok(proposalCall > denyBranch, "the proposal path is inside the deny branch");
    assert.ok(parkBranch > proposalCall, "the park path (gate mode) follows, untouched");
    // The proposal path itself never parks.
    assert.equal(graph.slice(denyBranch, parkBranch).includes("interrupt("), false);
  });

  it("the deny branch opens no approval row and writes no awaiting_approval (step 7)", () => {
    const graph = source("lib/agent/graph.ts");
    const denyBranch = graph.indexOf('if (approvalMode === "deny")');
    const parkBranch = graph.indexOf("park on the FIRST one that needs a decision");
    const denySlice = graph.slice(denyBranch, parkBranch);
    // Zero child approval rows: the row is only opened on the gate path,
    // which a deny-mode run never reaches — so the child's run can only
    // end terminal, never `awaiting_approval`.
    assert.equal(denySlice.includes("resolveApprovalForCall("), false);
    assert.equal(denySlice.includes("inspectApprovalForCall("), false);
    assert.equal(denySlice.includes('status: "awaiting_approval"'), false);
  });

  it("proposals are stored only on a run's success path", () => {
    // A failed or revised attempt never reaches the store, so only a child's
    // final successful attempt counts.
    const graph = source("lib/agent/graph.ts");
    const success = graph.indexOf("if (finalState.done && finalState.result)");
    const store = graph.indexOf("await storeProposedActions({");
    const failure = graph.indexOf("The agent could not complete the goal");
    assert.ok(success >= 0, "the success branch exists");
    assert.ok(store > success, "the store happens inside the success branch");
    assert.ok(failure > store, "the failure branch follows the store");
    assert.equal(
      graph.split("await storeProposedActions(").length - 1,
      1,
      "exactly one store call site",
    );
  });
});
