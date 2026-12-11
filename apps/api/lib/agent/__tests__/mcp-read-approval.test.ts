import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ApprovalGateStore } from "@/lib/approval-gate";
import { inMemoryToolEffectLedger } from "@/lib/approval-exec";
import { makeToolNodes } from "@/lib/agent/graph";
import type { RunContextRow } from "@/lib/agent/runs";
import type { ApprovalBasis } from "@/lib/mcp/approval-default";
import type { LoadedMcpTool, McpToolRuntime } from "@/lib/mcp/tools-loader";

/**
 * Phase 3C, Part C — an MCP read that needs no approval actually runs.
 *
 * The whole point of the trusted read-only signal is that an unattended run
 * can do its harmless reading: a routine's `deny` mode auto-denied every
 * MCP call, and a routine's `queue` mode parked the run for a decision
 * nobody was there to make. A read the server can vouch for must run in
 * both — and in an interactive run.
 *
 * The timeline must say why it ran without a decision.
 */

const USER = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";

const READ_TOOL = "mcp_verified_list_messages";
const WRITE_TOOL = "mcp_verified_send_message";

function loadedTool(
  overrides: Partial<LoadedMcpTool> & Pick<LoadedMcpTool, "name" | "externalToolId">,
): LoadedMcpTool {
  return {
    connectionId: "connection-1",
    serverId: "server-1",
    serverSlug: "verified",
    serverName: "Verified server",
    provider: "composio",
    description: "A tool.",
    inputSchema: { type: "object", properties: {} },
    riskLevel: "low",
    approvalRequired: false,
    approvalBasis: "verified-read-only",
    approvalReason: "verified read-only tool",
    ...overrides,
  };
}

/** A runtime with one trusted read and one tool that still needs a human. */
function runtime(): McpToolRuntime {
  const read = loadedTool({
    name: READ_TOOL,
    externalToolId: "list_messages",
  });
  const write = loadedTool({
    name: WRITE_TOOL,
    externalToolId: "send_message",
    riskLevel: "medium",
    approvalRequired: true,
    approvalBasis: "catalog-default" as ApprovalBasis,
    approvalReason: "MCP tools default to approval-required",
  });
  const tools = new Map<string, LoadedMcpTool>([
    [read.name, read],
    [write.name, write],
  ]);
  return {
    tools,
    declarations: {},
    approvalRequired: new Set([write.name]),
    handles: (name) => tools.has(name),
    requiresApproval: (name) => tools.get(name)?.approvalRequired === true,
    execute: async (name, args) => ({ tool: name, args }),
  };
}

const mockLoadContext = async (): Promise<RunContextRow | null> =>
  ({
    id: RUN,
    user_id: USER,
    status: "in_progress",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    agent_id: "agent-1",
    input: null,
    last_error: null,
  } as unknown as RunContextRow);

function fixture(options: { approvalMode: "gate" | "deny" }) {
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  let created = 0;
  const gateStore: ApprovalGateStore = {
    findByDigest: async () => null,
    findLegacy: async () => null,
    create: async () => {
      created += 1;
      throw new Error("the gate would park the run here");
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
    approvalMode: options.approvalMode,
    gateStore,
    mcp: runtime(),
    effectLedger: () => inMemoryToolEffectLedger(),
    loadContext: mockLoadContext,
    consume: async () => true,
  });
  return {
    nodes,
    events,
    get created() {
      return created;
    },
  };
}

describe("a trusted MCP read in an unattended run", () => {
  // `deny` is the routine's auto-deny mode, `gate` is the routine's queue
  // mode (and the interactive mode).
  for (const mode of ["deny", "gate"] as const) {
    const label = mode === "deny" ? "deny" : "queue";

    it(`runs without a decision in the routine's ${label} mode`, async () => {
      const fx = fixture({ approvalMode: mode });

      const gated = await fx.nodes.toolGateNode({
        pendingCalls: [{ id: "call-1", name: READ_TOOL, args: { folder: "inbox" } }],
        toolLog: [],
      });

      assert.equal(
        gated.pendingCalls?.length,
        1,
        "the read passes the gate — nobody is asked",
      );
      assert.equal(
        (gated.proposedActions ?? []).length,
        0,
        "the read is not recorded as a proposal either",
      );
      assert.equal(fx.created, 0, "no approval row is opened");

      const executed = await fx.nodes.toolExecNode({
        pendingCalls: gated.pendingCalls ?? [],
        toolLog: [],
      });

      assert.match(
        (executed.toolLog ?? []).join("\n"),
        new RegExp(READ_TOOL),
        "the read really ran",
      );
    });
  }

  it("still asks about a tool that needs approval", async () => {
    const fx = fixture({ approvalMode: "deny" });

    const gated = await fx.nodes.toolGateNode({
      pendingCalls: [{ id: "call-1", name: WRITE_TOOL, args: { to: "a@example.com" } }],
      toolLog: [],
    });

    assert.equal(gated.pendingCalls?.length, 0, "the call does not run");
    assert.equal(
      (gated.proposedActions ?? []).length,
      1,
      "it is recorded as a proposal instead",
    );
    assert.equal(
      (gated.proposedActions ?? [])[0].tool,
      WRITE_TOOL,
      "the proposal names the tool",
    );
  });
});

describe("the run timeline", () => {
  it("records the read that ran without approval — and why", async () => {
    const fx = fixture({ approvalMode: "gate" });

    const gated = await fx.nodes.toolGateNode({
      pendingCalls: [{ id: "call-1", name: READ_TOOL, args: { folder: "inbox" } }],
      toolLog: [],
    });
    await fx.nodes.toolExecNode({
      pendingCalls: gated.pendingCalls ?? [],
      toolLog: [],
    });

    const waived = fx.events.filter((event) => event.type === "approval_waived");
    assert.equal(waived.length, 1, "the waiver is on the timeline");
    assert.equal(waived[0].payload.tool, READ_TOOL);
    assert.equal(waived[0].payload.basis, "verified-read-only");
    assert.equal(waived[0].payload.server, "verified");
    assert.ok(
      String(waived[0].payload.reason ?? "").length > 0,
      "the timeline says why",
    );
  });

  it("records nothing for a tool that was not approved", async () => {
    // The write tool needs approval: in the deny mode it is recorded as a
    // proposal and never reaches the executor.
    const fx = fixture({ approvalMode: "deny" });

    const gated = await fx.nodes.toolGateNode({
      pendingCalls: [{ id: "call-1", name: WRITE_TOOL, args: { to: "a@example.com" } }],
      toolLog: [],
    });
    assert.equal(gated.pendingCalls?.length, 0);

    assert.equal(
      fx.events.filter((event) => event.type === "approval_waived").length,
      0,
      "no waiver is recorded for a call that was never approved",
    );
  });
});
