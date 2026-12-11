import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { approvalExecutionKey, approvalInputDigest } from "@/lib/approval-digest";
import type { ApprovalGateStore } from "@/lib/approval-gate";
import { inMemoryToolEffectLedger } from "@/lib/approval-exec";
import type { ApprovalRow } from "@/lib/approvals";
import type { RunContextRow } from "@/lib/agent/runs";
import {
  approvedCallsOf,
  type ApprovalBatchStore,
  type BatchApprovalRow,
  type BatchRowView,
} from "@/lib/agent/approval-batch";
import { makeToolNodes } from "@/lib/agent/graph";
import { CREATION_SHAPED_TOOLS } from "@/lib/agent/tools";
import type { McpToolRuntime } from "@/lib/mcp/tools-loader";
import { runApproveActions, type ApproveActionsDeps } from "@/lib/agent/supervisor";

/**
 * Phase 3B, step 5 — the parent executes what the human approved.
 *
 * A decided batch's approved items become the tool round's `pendingCalls`
 * (proposal order, exact stored args) and flow through the **shared**
 * `tool_gate → tool_exec` nodes — the same nodes the agent graph runs. The
 * gate re-reads the approval rows and re-checks the lead's ceiling; the
 * executor runs with the key `K` and consumes the approval *after* the
 * effect. Denied, expired and flagged items are never executed.
 */

const USER = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const ROOT_TASK = "33333333-3333-4333-8333-333333333333";
const BATCH = "66666666-6666-4666-8666-666666666666";

const API_ROOT = join(import.meta.dirname, "..", "..", "..");

function source(relative: string): string {
  return readFileSync(join(API_ROOT, relative), "utf8");
}

const future = new Date(Date.now() + 86_400_000).toISOString();

/** One batch row for the pure/executed-item tests. */
function row(overrides: Partial<BatchRowView> & { id: string }): BatchRowView {
  const args = overrides.args ?? { note: `note for ${overrides.id}` };
  return {
    tool_name: "write_note",
    args,
    args_digest: approvalInputDigest(args),
    status: "pending",
    expires_at: future,
    flagged: false,
    ...overrides,
  };
}

// --- The approved items become the tool round's input (pure) ----------------

describe("the approved items become pending calls (pure)", () => {
  it("takes the approved items in proposal order with their exact args and approval id", () => {
    const approvedFirst = row({ id: "row-a", status: "approved" });
    const denied = row({ id: "row-b", status: "denied" });
    const approvedSecond = row({ id: "row-c", status: "approved" });
    const expired = row({ id: "row-d", status: "expired" });
    const flagged = row({ id: "row-e", status: "approved", flagged: true });

    const calls = approvedCallsOf([approvedFirst, denied, approvedSecond, expired, flagged]);

    assert.deepEqual(
      calls.map((call) => call.id),
      ["row-a", "row-c"],
      "approved only, in proposal order — denied, expired and flagged never run",
    );
    // Executed args = the approved digest: the exact stored args travel on.
    assert.deepEqual(calls[0].args, approvedFirst.args);
    assert.equal(approvalInputDigest(calls[0].args), approvedFirst.args_digest);
    assert.equal(calls[0].approvalId, "row-a");
    assert.equal(calls[0].name, "write_note");
  });

  it("emits one call per args_digest — one approval authorizes one execution", () => {
    const shared = { path: "vault/same.md" };
    const first = row({ id: "row-1", status: "approved", args: shared });
    const duplicate = row({ id: "row-2", status: "approved", args: shared });

    const calls = approvedCallsOf([first, duplicate]);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].approvalId, "row-1", "the first approval wins");
  });

  it("returns nothing when the round had no approval", () => {
    assert.deepEqual(
      approvedCallsOf([row({ id: "row-1", status: "denied" }), row({ id: "row-2", status: "expired" })]),
      [],
    );
  });
});

// --- runApproveActions hands the decided batch to the tool round ------------

/** A batch store that only ever serves one already-decided batch. */
function decidedStore(rows: BatchApprovalRow[]): ApprovalBatchStore {
  return {
    findRunBatch: async () => rows,
    insertBatch: async () => {
      throw new Error("a decided batch is never re-inserted");
    },
    loadScopeProposals: async () => [],
    loadScopeTargets: async () => [],
  };
}

/** Minimal approve-actions deps that fail loudly if the step parks. */
function decidedDeps(store: ApprovalBatchStore) {
  const parked: string[] = [];
  const interrupts: unknown[] = [];
  const nodeEvents: string[] = [];
  const deps: ApproveActionsDeps = {
    runId: RUN,
    userId: USER,
    nodeEvent: async (node, phase, payload) => {
      nodeEvents.push(`${node}:${phase}${payload ? ` ${JSON.stringify(payload)}` : ""}`);
    },
    appendRunEvent: async () => {},
    parkRun: async (runId) => {
      parked.push(runId);
    },
    store,
    interrupt: (value) => {
      interrupts.push(value);
      throw new Error("a decided batch never parks");
    },
  };
  return { deps, parked, interrupts, nodeEvents };
}

function decidedRow(id: string, status: BatchRowView["status"], index: number): BatchApprovalRow {
  const view = row({ id, status });
  return {
    ...view,
    run_id: RUN,
    batch_id: BATCH,
    reason: "Send the outreach email the user asked for",
    created_at: new Date(Date.now() + index).toISOString(),
  };
}

describe("runApproveActions on a decided batch", () => {
  it("hands the approved items to the tool round — 7 approved of 10, nothing parked", async () => {
    // The step-8 shape: 7 approved, 3 denied — the parent executes 7.
    const rows: BatchApprovalRow[] = [
      ...Array.from({ length: 7 }, (_, index) => decidedRow(`row-${index}`, "approved", index)),
      ...Array.from({ length: 3 }, (_, index) => decidedRow(`deny-${index}`, "denied", 7 + index)),
    ];
    const { deps, parked, interrupts, nodeEvents } = decidedDeps(decidedStore(rows));

    const out = await runApproveActions({ rootTaskId: ROOT_TASK }, deps);

    assert.equal(out.approvalBatchId, BATCH);
    assert.equal(out.batchItems?.length, 10);
    assert.equal(
      out.pendingCalls?.length,
      7,
      "only the approved items are executed — denied ones are skipped",
    );
    assert.deepEqual(
      out.pendingCalls?.map((call) => call.approvalId),
      rows.slice(0, 7).map((entry) => entry.id),
      "proposal order, one approval id per call",
    );
    assert.deepEqual(out.pendingCalls?.[0].args, rows[0].args);
    assert.deepEqual(parked, [], "the run is never re-parked once decided");
    assert.deepEqual(interrupts, []);
    assert.ok(nodeEvents.some((line) => line.includes('"executing":7')));
  });

  it("merges directly when every item was denied", async () => {
    const rows = [decidedRow("deny-0", "denied", 0), decidedRow("deny-1", "denied", 1)];
    const { deps, parked } = decidedDeps(decidedStore(rows));

    const out = await runApproveActions({ rootTaskId: ROOT_TASK }, deps);

    assert.deepEqual(out.pendingCalls, [], "nothing to execute");
    assert.equal(out.batchItems?.length, 2);
    assert.deepEqual(parked, []);
  });
});

// --- The supervisor runs the SHARED tool round (source) ---------------------

describe("the lead executes through the shared tool round (source)", () => {
  const supervisor = source("lib/agent/supervisor.ts");
  const graph = source("lib/agent/graph.ts");

  it("the supervisor runs the same gate and executor as the agent graph", () => {
    assert.ok(supervisor.includes("makeToolNodes({"), "it builds the shared nodes");
    assert.ok(supervisor.includes('makeToolNodes,\n  runPolicy') || supervisor.includes("makeToolNodes,"));
    // No second execution path: the supervisor never executes or keys a call itself.
    assert.equal(supervisor.includes("executeApprovedCall"), false);
    assert.equal(supervisor.includes("approvalExecutionKey"), false);
    assert.equal(supervisor.includes("consumeApproval"), false);
  });

  it("wires approve_actions → tool_gate → tool_exec → merge", () => {
    assert.ok(
      supervisor.includes('.addNode("tool_gate", withPause("tool_gate", toolGateNode))'),
    );
    assert.ok(
      supervisor.includes('.addNode("tool_exec", withPause("tool_exec", toolExecNode))'),
    );
    assert.ok(
      supervisor.includes('state.pendingCalls.length > 0 ? "tool_gate" : "merge"'),
      "a decided batch with approved items takes the gate; an empty round merges",
    );
    assert.ok(
      supervisor.includes("state.pendingCalls.length > 0\n        ? \"tool_exec\"\n        : state.reviewPhase"),
      "the gate routes the review round to the executor and the run ends after it",
    );
    assert.ok(
      supervisor.includes('state.reviewPhase ? END : "merge"'),
      "the executor ends the run after the review round",
    );
    assert.ok(supervisor.includes('.addEdge("verify", "approve_actions")'));
  });

  it("the gate checks the ceiling before any approval logic", () => {
    const gate = graph.indexOf("const toolGateNode");
    const partition = graph.indexOf("partitionByPolicy(pending", gate);
    const approval = graph.indexOf("requiresApproval(userId", gate);
    assert.ok(gate > 0, "the shared gate exists");
    assert.ok(partition > gate, "policy runs first");
    assert.ok(approval > partition, "the approval logic only sees permitted calls");
  });

  it("the executor runs with K and consumes after the effect", () => {
    assert.ok(
      graph.includes(
        "approvalExecutionKey(runId, call.name, approvalInputDigest(call.args))",
      ),
      "K is derived from the run, the tool and the argument digest",
    );
    assert.ok(graph.includes("          consume,"), "the shared node consumes via executeApprovedCall");
    // The ordering lives in executeApprovedCall: effect first, consume after.
    const exec = source("lib/approval-exec.ts");
    const effect = exec.indexOf("await input.effect()");
    const consume = exec.indexOf("await input.consume(input.approvalId)", effect);
    assert.ok(effect >= 0 && consume > effect, "consume-after-exec");
  });

  it("the lead's own ceiling and MCP tools reach the shared gate", () => {
    assert.ok(supervisor.includes("ceiling: deps.ceiling"));
    assert.ok(supervisor.includes("forbiddenTools: deps.forbiddenTools"));
    assert.ok(supervisor.includes("mcp: deps.mcp"));
    // Resolved with the same rule the agent graph uses.
    assert.ok(supervisor.includes("const policy = await runPolicy(runId)"));
    assert.ok(supervisor.includes("loadMcpToolsForRun(runId, userId)"));
  });
});

// --- The shared gate decides from the rows (behavioral) ---------------------

const mockLoadContext = async (): Promise<RunContextRow | null> =>
  ({
    id: RUN,
    user_id: USER,
    status: "completed",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    agent_id: "agent-1",
    input: null,
    last_error: null,
  } as unknown as RunContextRow);

type GateFixture = {
  nodes: ReturnType<typeof makeToolNodes>;
  events: Array<{ type: string; payload: Record<string, unknown> }>;
  lookups: number;
  creates: number;
};

/**
 * The shared gate with an injected approval store: `create` throws, so a
 * gate that tries to open a *fresh* approval for a decided batch item fails
 * the test instead of silently parking the lead.
 */
function gateFixture(options: {
  rows?: ApprovalRow[];
  ceiling?: string[] | null;
  forbiddenTools?: readonly string[];
}): GateFixture {
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  let lookups = 0;
  let creates = 0;
  const store: ApprovalGateStore = {
    findByDigest: async ({ runId, toolName, argsDigest }) => {
      lookups += 1;
      return (
        options.rows?.find(
          (entry) =>
            entry.run_id === runId &&
            entry.tool_name === toolName &&
            entry.args_digest === argsDigest,
        ) ?? null
      );
    },
    findLegacy: async () => null,
    create: async () => {
      creates += 1;
      throw new Error("the lead never opens a fresh approval for a decided batch item");
    },
    expire: async () => {},
  };

  const nodes = makeToolNodes({
    runId: RUN,
    userId: USER,
    nodeEvent: async () => {},
    appendRunEvent: async (_runId, type, payload) => {
      events.push({ type, payload: payload ?? {} });
    },
    gateStore: store,
    loadContext: mockLoadContext,
    ...(options.ceiling !== undefined ? { ceiling: options.ceiling } : {}),
    ...(options.forbiddenTools ? { forbiddenTools: options.forbiddenTools } : {}),
  });

  return {
    nodes,
    get events() {
      return events;
    },
    get lookups() {
      return lookups;
    },
    get creates() {
      return creates;
    },
  } as GateFixture;
}

function approvalRow(input: {
  id: string;
  status: ApprovalRow["status"];
  args: Record<string, unknown>;
  consumed?: boolean;
}): ApprovalRow {
  return {
    id: input.id,
    user_id: USER,
    run_id: RUN,
    tool_name: "write_note",
    args: input.args,
    args_digest: approvalInputDigest(input.args),
    reason: "Sensitive tool requested by the agent",
    status: input.status,
    consumed_at: input.consumed ? new Date().toISOString() : null,
    decided_at: input.status === "pending" ? null : new Date().toISOString(),
    created_at: new Date().toISOString(),
    expires_at: future,
    flagged: false,
  };
}

const callArgs = { path: "vault/plan.md", body: "ship it" };

describe("the shared gate decides from the rows (behavioral)", () => {
  it("lets an approved item through with its approval id — no new approval, no park", async () => {
    const approval = approvalRow({ id: "row-a", status: "approved", args: callArgs });
    const fixture = gateFixture({ rows: [approval] });

    const out = await fixture.nodes.toolGateNode({
      pendingCalls: [{ id: "call-1", name: "write_note", args: callArgs }],
      toolLog: [],
    });

    assert.equal(fixture.creates, 0, "the decided row is the source of truth");
    assert.equal(fixture.lookups, 1, "the gate re-reads the row for the exact arguments");
    assert.equal(out.pendingCalls?.length, 1);
    assert.equal(out.pendingCalls?.[0].approvalId, "row-a");
    // Executed args = the approved digest.
    assert.deepEqual(out.pendingCalls?.[0].args, callArgs);
  });

  it("passes a whole approved batch through — one row per item, every approval id kept", async () => {
    // The step-8 shape at the gate: 7 approved rows, 7 calls. The first call
    // resolves through `resolveApprovalForCall`, the rest through
    // `inspectApprovalForCall` (the round is already "waiting") — both must
    // hand the exec node the approval it consumes.
    const argsOf = (index: number) => ({ path: `vault/note-${index}.md`, body: `n${index}` });
    const rows = Array.from({ length: 7 }, (_, index) =>
      approvalRow({ id: `row-${index}`, status: "approved", args: argsOf(index) }),
    );
    const fixture = gateFixture({ rows });

    const out = await fixture.nodes.toolGateNode({
      pendingCalls: rows.map((entry, index) => ({
        id: `call-${index}`,
        name: "write_note",
        args: argsOf(index),
        approvalId: entry.id,
      })),
      toolLog: [],
    });

    assert.equal(fixture.creates, 0, "the lead never opens a fresh approval");
    assert.equal(fixture.lookups, 7, "every item is resolved against its own row");
    assert.deepEqual(
      out.pendingCalls?.map((call) => call.approvalId),
      rows.map((entry) => entry.id),
      "each call keeps the approval the human decided on",
    );
    assert.deepEqual(out.pendingCalls?.[1].args, argsOf(1), "exact stored args, in order");
  });

  it("skips a denied item — it is never executed", async () => {
    const approval = approvalRow({ id: "row-b", status: "denied", args: callArgs });
    const fixture = gateFixture({ rows: [approval] });

    const out = await fixture.nodes.toolGateNode({
      pendingCalls: [{ id: "call-1", name: "write_note", args: callArgs }],
      toolLog: [],
    });

    assert.deepEqual(out.pendingCalls, []);
    assert.equal(fixture.creates, 0);
    assert.ok(fixture.events.some((event) => event.payload.message === "approval denied"));
  });

  it("refuses a call outside the lead's ceiling before the approval logic", async () => {
    const approval = approvalRow({ id: "row-c", status: "approved", args: callArgs });
    const fixture = gateFixture({ rows: [approval], ceiling: ["read_note"] });

    const out = await fixture.nodes.toolGateNode({
      pendingCalls: [{ id: "call-1", name: "write_note", args: callArgs }],
      toolLog: [],
    });

    assert.deepEqual(out.pendingCalls, []);
    assert.equal(fixture.lookups, 0, "policy runs before any approval lookup");
    assert.equal(fixture.creates, 0);
    assert.ok(
      fixture.events.some((event) =>
        String(event.payload.message ?? "").includes("delegation ceiling"),
      ),
    );
  });

  it("refuses a tool this run may never call", async () => {
    const fixture = gateFixture({ ceiling: null, forbiddenTools: ["start_background_run"] });

    const out = await fixture.nodes.toolGateNode({
      pendingCalls: [{ id: "call-1", name: "start_background_run", args: {} }],
      toolLog: [],
    });

    assert.deepEqual(out.pendingCalls, []);
    assert.equal(fixture.lookups, 0, "a forbidden tool never reaches the approval logic");
    assert.ok(
      fixture.events.some(
        (event) => event.payload.message === "refused — not available to this run",
      ),
    );
  });
});

// --- The shared executor: K, consume-after-exec, exactly once ---------------

/** The shared executor with an observable, offline effect (injected MCP + consume). */
function execFixture(
  order: string[],
  ledger = inMemoryToolEffectLedger(),
  execute?: () => Promise<unknown>,
) {
  const consumed: string[] = [];
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const nodes = makeToolNodes({
    runId: RUN,
    userId: USER,
    nodeEvent: async () => {},
    appendRunEvent: async (_runId, type, payload) => {
      events.push({ type, payload: payload ?? {} });
    },
    mcp: {
      handles: (name: string) => name === "create_task",
      execute: async () => {
        if (execute) return execute();
        order.push("effect");
        return { id: "created-1" };
      },
      requiresApproval: () => true,
      tools: new Map(),
      declarations: {},
    } as unknown as McpToolRuntime,
    effectLedger: () => ledger,
    loadContext: mockLoadContext,
    consume: async (approvalId) => {
      order.push(`consume:${approvalId}`);
      consumed.push(approvalId);
      return true;
    },
  });
  return { nodes, consumed, events, ledger };
}

const execArgs = { title: "Ship the report" };

describe("the shared executor (behavioral)", () => {
  it("runs the approved call once and consumes its approval after the effect", async () => {
    const order: string[] = [];
    const { nodes, consumed } = execFixture(order);

    const out = await nodes.toolExecNode({
      pendingCalls: [
        { id: "call-1", name: "create_task", args: execArgs, approvalId: "row-1" },
      ],
      toolLog: [],
    });

    assert.deepEqual(order, ["effect", "consume:row-1"], "consume-after-exec");
    assert.deepEqual(consumed, ["row-1"], "exactly once");
    assert.deepEqual(out.pendingCalls, []);
    assert.ok(out.toolLog?.[0].includes("create_task"));
  });

  it("a retry after a crash replays the recorded effect instead of re-running it", async () => {
    const order: string[] = [];
    const { nodes, consumed, events, ledger } = execFixture(order);
    // The effect already happened before the crash: it is on the ledger.
    await ledger.record({
      key: approvalExecutionKey(RUN, "create_task", approvalInputDigest(execArgs)),
      tool: "create_task",
      output: { id: "created-1" },
    });

    const out = await nodes.toolExecNode({
      pendingCalls: [
        { id: "call-1", name: "create_task", args: execArgs, approvalId: "row-1" },
      ],
      toolLog: [],
    });

    assert.deepEqual(order, ["consume:row-1"], "no second effect — the key K de-duplicates");
    assert.deepEqual(consumed, ["row-1"], "the approval still ends consumed exactly once");
    assert.ok(
      events.some((event) => event.payload.deduplicated === true),
      "the replay is visible on the timeline",
    );
    assert.deepEqual(out.pendingCalls, []);
  });

  it("a failing effect consumes nothing — the decision stays valid for a retry", async () => {
    const order: string[] = [];
    const { nodes, consumed } = execFixture(order, inMemoryToolEffectLedger(), async () => {
      order.push("effect");
      throw new Error("provider unavailable");
    });

    await nodes.toolExecNode({
      pendingCalls: [
        { id: "call-1", name: "create_task", args: execArgs, approvalId: "row-1" },
      ],
      toolLog: [],
    });

    assert.deepEqual(order, ["effect"], "no consume after a failed effect");
    assert.deepEqual(consumed, [], "the approval stays open for a retry");
  });
});

// --- The Review Files keep runs through the same shared round ---------------

const keepArgs = {
  path: "report.md",
  size: 12,
  mime: "text/markdown",
  description: "The report the user asked for",
  content_hash: "abc123",
};

describe("the Review Files keep (Phase 5A, step 4)", () => {
  it("runs the server's own keep through the shared gate, with its approval", async () => {
    const approval: ApprovalRow = {
      ...approvalRow({ id: "file-row", status: "approved", args: keepArgs }),
      tool_name: "workspace_keep_file",
    };
    const fixture = gateFixture({ rows: [approval] });

    const out = await fixture.nodes.toolGateNode({
      pendingCalls: [
        {
          id: "call-1",
          name: "workspace_keep_file",
          args: keepArgs,
          server: true,
        },
      ],
      toolLog: [],
    });

    assert.equal(fixture.creates, 0, "the review row is the source of truth");
    assert.equal(out.pendingCalls?.length, 1);
    assert.equal(out.pendingCalls?.[0].approvalId, "file-row");
    assert.deepEqual(out.pendingCalls?.[0].args, keepArgs, "the exact stored args");
  });

  it("refuses a model's own keep — only the server may keep a file", async () => {
    const approval: ApprovalRow = {
      ...approvalRow({ id: "file-row", status: "approved", args: keepArgs }),
      tool_name: "workspace_keep_file",
    };
    const fixture = gateFixture({ rows: [approval] });

    const out = await fixture.nodes.toolGateNode({
      // No `server: true` — this is a model's call.
      pendingCalls: [{ id: "call-1", name: "workspace_keep_file", args: keepArgs }],
      toolLog: [],
    });

    assert.deepEqual(out.pendingCalls, []);
    assert.equal(fixture.lookups, 0, "the policy runs before any approval lookup");
    assert.ok(
      fixture.events.some((event) => event.payload.message === "refused — server-only tool"),
    );
  });

  it("de-duplicates the keep on the execution key K", () => {
    // The keep moves an object: a retry after a crash must not keep it twice.
    assert.ok(CREATION_SHAPED_TOOLS.has("workspace_keep_file"));
  });
});
