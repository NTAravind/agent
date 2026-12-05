import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { ApprovalGateStore } from "@/lib/approval-gate";
import { approvalInputDigest } from "@/lib/approval-digest";
import { resolveApprovalMode, routineApprovalMode } from "@/lib/agent/dispatch";
import { agentResultPayload, makeToolNodes } from "@/lib/agent/graph";
import { hasLiveRun, LIVE_RUN_STATUSES } from "@/lib/routines/scheduler";

/**
 * Phase 4, step 1 — Q3: an unattended run never parks.
 *
 * A routine-fired run has nobody to ask. Before Phase 4, a routine in
 * `queue` mode mapped to `gate`, so a sensitive call **parked** the run as
 * `awaiting_approval` — and because a parked run counts as live, every later
 * occurrence of that routine was skipped until a human decided or the 24 h
 * TTL expired. A cron has no inbox.
 *
 * Now `queue` is its own mode: a sensitive call is **skipped**, recorded as
 * `not_executed` (the exact tool, args, digest and reason) on the run result
 * and in the timeline, the model is told what happened, and the run
 * continues. No approval row, no `awaiting_approval`, no park.
 *
 * `deny` is untouched (the call becomes a proposal — the delegated path
 * depends on it) and an interactive run still parks.
 */

const USER = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const TASK = "33333333-3333-4333-8333-333333333333";

const API_ROOT = join(import.meta.dirname, "..", "..", "..");

function source(relative: string): string {
  return readFileSync(join(API_ROOT, relative), "utf8");
}

/** A sensitive call the gate must never run unattended. */
const SENSITIVE_CALL = {
  id: "call-1",
  name: "write_note",
  args: { path: "inbox/draft.md", content: "hello" },
};

/** A harmless call — it always runs. */
const SAFE_CALL = { id: "call-2", name: "web_search", args: { query: "market size" } };

/**
 * A gate store that refuses to open a row — the test's proof that the
 * unattended path never reaches the approval logic.
 */
function refusingGateStore(): ApprovalGateStore & { created: number } {
  const store = {
    created: 0,
    findByDigest: async () => null,
    findLegacy: async () => null,
    create: async () => {
      store.created += 1;
      throw new Error("the gate would park the run here");
    },
    expire: async () => {},
  };
  return store as ApprovalGateStore & { created: number };
}

function fixture(approvalMode: "gate" | "deny" | "queue") {
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const gateStore = refusingGateStore();
  const nodes = makeToolNodes({
    runId: RUN,
    userId: USER,
    nodeEvent: async () => {},
    appendRunEvent: async (_runId, type, payload) => {
      events.push({ type, payload: payload ?? {} });
    },
    approvalMode,
    gateStore,
    consume: async () => true,
  });
  return { nodes, events, gateStore };
}

describe("an unattended routine run in queue mode", () => {
  it("skips a sensitive call, opens no approval row and never parks", async () => {
    const fx = fixture("queue");

    // The node returning at all proves the run kept going: a park would
    // have thrown before it could return.
    const out = await fx.nodes.toolGateNode({
      pendingCalls: [SENSITIVE_CALL, SAFE_CALL],
      toolLog: [],
    });

    assert.equal(fx.gateStore.created, 0, "no approval row is opened");
    assert.deepEqual(
      out.pendingCalls?.map((call) => call.name),
      ["web_search"],
      "only the harmless call is left to run",
    );
    assert.equal(out.proposedActions, undefined, "it is not a proposal either");
  });

  it("records the skipped call as not_executed — tool, exact args, digest, reason", async () => {
    const fx = fixture("queue");

    const out = await fx.nodes.toolGateNode({
      pendingCalls: [SENSITIVE_CALL],
      toolLog: [],
    });

    assert.equal(out.notExecuted?.length, 1);
    const entry = out.notExecuted?.[0];
    assert.equal(entry?.tool, "write_note");
    assert.deepEqual(entry?.args, SENSITIVE_CALL.args, "the exact stored args");
    assert.equal(
      entry?.args_digest,
      approvalInputDigest(SENSITIVE_CALL.args),
      "the canonical digest",
    );
    assert.match(String(entry?.rationale), /not executed/i, "the reason is recorded");
    assert.match(String(entry?.rationale), /nobody to ask/i);
  });

  it("tells the model the call was recorded and not executed", async () => {
    const fx = fixture("queue");

    const out = await fx.nodes.toolGateNode({
      pendingCalls: [SENSITIVE_CALL],
      toolLog: [],
    });

    const line = (out.toolLog ?? []).find((entry) => entry.includes("write_note"));
    assert.ok(line, "the model is told about the skipped call");
    assert.match(line, /recorded as NOT EXECUTED/i);
    assert.match(line, /did not run/i);
    assert.match(line, /do not retry/i, "the model re-plans instead of retrying");
  });

  it("records the skipped call in the run timeline", async () => {
    const fx = fixture("queue");

    await fx.nodes.toolGateNode({
      pendingCalls: [SENSITIVE_CALL],
      toolLog: [],
    });

    const event = fx.events.find(
      (entry) =>
        entry.type === "message" &&
        entry.payload.message ===
          "unattended run — a sensitive call was recorded as not_executed",
    );
    assert.ok(event, "a run event records the skipped call");
    assert.equal(event?.payload.tool, "write_note");
    assert.equal(
      event?.payload.args_digest,
      approvalInputDigest(SENSITIVE_CALL.args),
      "the event names the digest",
    );
    assert.ok(String(event?.payload.reason ?? "").length > 0, "the event says why");
  });

  it("never writes awaiting_approval and never interrupts (source)", async () => {
    const graph = source("lib/agent/graph.ts");
    const queueBranch = graph.indexOf('if (approvalMode === "queue")');
    const denyBranch = graph.indexOf('if (approvalMode === "deny")');
    assert.ok(queueBranch >= 0, "the queue branch exists");
    assert.ok(denyBranch > queueBranch, "the queue branch comes before the deny branch");
    const slice = graph.slice(queueBranch, denyBranch);
    assert.equal(slice.includes("interrupt("), false, "the queue branch never parks");
    assert.equal(
      slice.includes('status: "awaiting_approval"'),
      false,
      "it never writes that status",
    );
    assert.equal(slice.includes("gateStore.create"), false, "it opens no approval row");
  });
});

describe("the run result", () => {
  it("carries the skipped calls as not_executed", async () => {
    const fx = fixture("queue");
    const out = await fx.nodes.toolGateNode({
      pendingCalls: [SENSITIVE_CALL],
      toolLog: [],
    });

    const payload = agentResultPayload({
      answer: "done",
      notExecuted: out.notExecuted,
    });

    assert.equal(payload.answer, "done");
    const notExecuted = payload.not_executed as Array<Record<string, unknown>>;
    assert.equal(notExecuted.length, 1);
    assert.equal(notExecuted[0]?.tool, "write_note");
    assert.equal(
      notExecuted[0]?.args_digest,
      approvalInputDigest(SENSITIVE_CALL.args),
      "the durable record names the digest",
    );
  });

  it("has no not_executed key when nothing was skipped", () => {
    const payload = agentResultPayload({ answer: "done" });
    assert.equal("not_executed" in payload, false);
    assert.equal(payload.answer, "done");
  });
});

describe("the modes around it are unchanged", () => {
  it("deny still records the call as a proposal, not as not_executed", async () => {
    const fx = fixture("deny");

    const out = await fx.nodes.toolGateNode({
      pendingCalls: [SENSITIVE_CALL],
      toolLog: [],
    });

    assert.equal(fx.gateStore.created, 0, "deny opens no approval row either");
    assert.equal(out.proposedActions?.length, 1, "the call is still a proposal");
    assert.equal(out.notExecuted, undefined, "deny does not use the not_executed list");
    assert.match(
      (out.toolLog ?? []).join("\n"),
      /recorded as a proposal/,
      "the model's message is unchanged",
    );
  });

  it("an interactive run still parks on the approval", async () => {
    const fx = fixture("gate");

    // The gate store refuses to open a row — the throw is the proof that
    // the interactive path still reaches the approval logic.
    await assert.rejects(
      () =>
        fx.nodes.toolGateNode({
          pendingCalls: [SENSITIVE_CALL],
          toolLog: [],
        }),
      /the gate would park the run here/,
    );
    assert.equal(fx.gateStore.created, 1, "the interactive run opens its approval row");
  });

  it("a delegated child still runs in deny, whatever the caller asked for", () => {
    assert.equal(
      resolveApprovalMode({ kind: "agent", isChild: true, requested: "queue" }),
      "deny",
    );
    assert.equal(
      resolveApprovalMode({ kind: "supervisor", isChild: true, requested: "gate" }),
      "deny",
    );
    // A routine's own run keeps the routine's mode.
    assert.equal(
      resolveApprovalMode({ kind: "agent", isChild: false, requested: "queue" }),
      "queue",
    );
  });
});

describe("the routine's own mode", () => {
  it("maps the routine's approval_mode to the run's mode", () => {
    assert.equal(routineApprovalMode("queue"), "queue");
    assert.equal(routineApprovalMode("deny"), "deny");
    // An unattended run must never park, whatever the mode says.
    assert.equal(routineApprovalMode(null), "queue");
    assert.equal(routineApprovalMode(undefined), "queue");
    assert.equal(routineApprovalMode("something-else"), "queue");
  });

  it("the fire path and the resume path use the same mapping", () => {
    // The fire path...
    assert.match(
      source("lib/routines/scheduler.ts"),
      /approvalMode: routineApprovalMode\(routine\.approvalMode\)/,
    );
    // ...and the resume path, so a resumed routine run behaves the same.
    assert.match(
      source("lib/agent/execute.ts"),
      /approvalMode = routineApprovalMode\(mode\)/,
    );
    // The queue mode reaches the graph through the Inngest event.
    assert.match(source("lib/inngest/events.ts"), /"gate" \| "deny" \| "queue"/);
  });
});

describe("the routine's next occurrence", () => {
  it("is not skipped as live once the unattended run finished", async () => {
    // The scheduler skips an occurrence only while a run is queued, running
    // or awaiting_approval. The unattended round above never writes
    // awaiting_approval, so the run ends `succeeded` and the next
    // occurrence fires.
    assert.deepEqual(LIVE_RUN_STATUSES, ["queued", "running", "awaiting_approval"]);
    assert.equal(LIVE_RUN_STATUSES.includes("succeeded"), false);

    const clientFor = (rows: Array<{ id: string; status: string }>) =>
      ({
        from: () => ({
          select: () => ({
            eq: () => ({
              in: () => ({
                limit: async () => ({ data: rows }),
              }),
            }),
          }),
        }),
      }) as never;

    assert.equal(await hasLiveRun("routine-1", clientFor([])), false);
    // A parked run does block the occurrence — the very state an unattended
    // round can no longer enter.
    assert.equal(
      await hasLiveRun("routine-1", clientFor([{ id: "run-1", status: "awaiting_approval" }])),
      true,
    );
  });
});
