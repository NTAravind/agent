import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { tool } from "ai";
import { z } from "zod";

import type { ApprovalGateStore } from "@/lib/approval-gate";
import type { RunContextRow } from "@/lib/agent/runs";
import { inMemoryToolEffectLedger } from "@/lib/approval-exec";
import { declarationTools, makeToolNodes, toolsForStep } from "@/lib/agent/graph";
import {
  DEFAULT_LATE_MCP_CAP,
  HARD_MAX_LATE_MCP_CAP,
  lateMcpCap,
  lateMcpTools,
} from "@/lib/agent/late-tools";
import type { McpToolRuntime } from "@/lib/mcp/tools-loader";

/**
 * Phase 3C, Part B — Q7: the MCP tools stay available in the late rounds.
 *
 * The graph's default is a shrinking tool set: rounds 0–1 see everything,
 * later rounds see the core tools only. That silently threw away the MCP
 * tools of an agent that had them.
 *
 * The rule now: a late round keeps the MCP tools that are **named** (the
 * brief's `allowed_tools` for a delegated child, the agent's own enabled set
 * otherwise), **enabled**, **inside the delegation ceiling** and **capped**
 * (default 8, hard max 12). The cap truncates in the MCP runtime's own
 * order. A skill may only narrow the result.
 */

const READ_TOOL = "mcp_demo_read_mail";
const OTHER_TOOL = "mcp_demo_search_mail";
const THIRD_TOOL = "mcp_demo_read_calendar";

/** The built-in tools plus the mock MCP ones, in the runtime's order. */
function allTools() {
  return {
    web_search: tool({
      description: "search",
      inputSchema: z.object({ query: z.string() }),
    }),
    fetch_page: tool({
      description: "fetch",
      inputSchema: z.object({ url: z.string() }),
    }),
    search_notes: tool({
      description: "notes",
      inputSchema: z.object({ query: z.string() }),
    }),
    read_note: tool({
      description: "read",
      inputSchema: z.object({ path: z.string() }),
    }),
    load_skill: tool({
      description: "skill",
      inputSchema: z.object({ slug: z.string() }),
    }),
    write_note: tool({
      description: "write",
      inputSchema: z.object({ path: z.string(), content: z.string() }),
    }),
    [READ_TOOL]: tool({
      description: "read mail",
      inputSchema: z.object({ folder: z.string() }),
    }),
    [OTHER_TOOL]: tool({
      description: "search mail",
      inputSchema: z.object({ query: z.string() }),
    }),
    [THIRD_TOOL]: tool({
      description: "read calendar",
      inputSchema: z.object({ day: z.string() }),
    }),
  };
}

/** The MCP tools' names in the runtime's order (as the loader sorts them). */
const RUNTIME_ORDER = [READ_TOOL, OTHER_TOOL, THIRD_TOOL];

describe("the late-round MCP cap", () => {
  it("defaults to 8", () => {
    assert.equal(lateMcpCap({}), DEFAULT_LATE_MCP_CAP);
    assert.equal(DEFAULT_LATE_MCP_CAP, 8);
  });

  it("reads MCP_LATE_ROUND_CAP and clamps it to the hard max", () => {
    assert.equal(lateMcpCap({ MCP_LATE_ROUND_CAP: "3" }), 3);
    assert.equal(lateMcpCap({ MCP_LATE_ROUND_CAP: "0" }), 0);
    assert.equal(lateMcpCap({ MCP_LATE_ROUND_CAP: "99" }), HARD_MAX_LATE_MCP_CAP);
    assert.equal(HARD_MAX_LATE_MCP_CAP, 12);
    // A garbage value falls back to the default.
    assert.equal(lateMcpCap({ MCP_LATE_ROUND_CAP: "many" }), DEFAULT_LATE_MCP_CAP);
    assert.equal(lateMcpCap({ MCP_LATE_ROUND_CAP: "-2" }), DEFAULT_LATE_MCP_CAP);
  });
});

describe("the late-round MCP tools", () => {
  it("keeps the named, enabled, in-ceiling tools up to the cap", () => {
    const kept = lateMcpTools({
      runtimeNames: RUNTIME_ORDER,
      named: RUNTIME_ORDER,
      ceiling: null,
    });

    assert.deepEqual(kept, RUNTIME_ORDER);
  });

  it("leaves an unnamed tool out", () => {
    const kept = lateMcpTools({
      runtimeNames: RUNTIME_ORDER,
      named: [READ_TOOL],
      ceiling: null,
    });

    assert.deepEqual(kept, [READ_TOOL]);
  });

  it("leaves a tool outside the ceiling out", () => {
    const kept = lateMcpTools({
      runtimeNames: RUNTIME_ORDER,
      named: RUNTIME_ORDER,
      ceiling: [READ_TOOL, OTHER_TOOL],
    });

    assert.deepEqual(kept, [READ_TOOL, OTHER_TOOL]);
  });

  it("truncates in the runtime's order — the first ones stay", () => {
    const kept = lateMcpTools({
      runtimeNames: RUNTIME_ORDER,
      named: RUNTIME_ORDER,
      ceiling: null,
      cap: 2,
    });

    assert.deepEqual(kept, [READ_TOOL, OTHER_TOOL]);
  });

  it("is deterministic: the same inputs always give the same list", () => {
    const first = lateMcpTools({ runtimeNames: RUNTIME_ORDER, named: RUNTIME_ORDER });
    const second = lateMcpTools({ runtimeNames: RUNTIME_ORDER, named: RUNTIME_ORDER });
    assert.deepEqual(first, second);
  });
});

describe("the offered set", () => {
  it("offers the late MCP tools in a late round", () => {
    const offered = toolsForStep(
      allTools(),
      2,
      4,
      null,
      [],
      null,
      [READ_TOOL],
    );

    assert.deepEqual(Object.keys(offered ?? {}).sort(), [
      "fetch_page",
      "load_skill",
      READ_TOOL,
      "read_note",
      "search_notes",
      "web_search",
    ]);
  });

  it("offers nothing in the final round", () => {
    assert.equal(toolsForStep(allTools(), 4, 4, null, [], null, [READ_TOOL]), undefined);
  });

  it("ends the rounds at the brief's own limit (Phase 3C)", () => {
    // A brief that allows two tool rounds: the third round is the final
    // one — no tools, the model writes prose.
    assert.ok(toolsForStep(allTools(), 1, 2, null, [], null, [READ_TOOL]));
    assert.equal(toolsForStep(allTools(), 2, 2, null, [], null, [READ_TOOL]), undefined);
  });

  it("keeps today's behaviour when no MCP tool is named", () => {
    const offered = toolsForStep(allTools(), 2, 4, null, [], null, []);

    assert.deepEqual(Object.keys(offered ?? {}).sort(), [
      "fetch_page",
      "load_skill",
      "read_note",
      "search_notes",
      "web_search",
    ]);
  });

  it("never offers a late MCP tool outside the ceiling", () => {
    const offered = toolsForStep(
      allTools(),
      2,
      4,
      null,
      [],
      [READ_TOOL],
      [READ_TOOL, OTHER_TOOL],
    );

    assert.equal(Object.keys(offered ?? {}).includes(OTHER_TOOL), false);
    assert.equal(Object.keys(offered ?? {}).includes(READ_TOOL), true);
  });

  it("lets a skill narrow the late MCP tools away", () => {
    const offered = toolsForStep(
      allTools(),
      2,
      4,
      ["web_search", READ_TOOL],
      [],
      null,
      [READ_TOOL],
    );

    assert.deepEqual(Object.keys(offered ?? {}).sort(), [READ_TOOL, "web_search"]);
  });

  it("does not let a skill add a late MCP tool the server did not offer", () => {
    const offered = toolsForStep(
      allTools(),
      2,
      4,
      ["web_search", OTHER_TOOL],
      [],
      null,
      [READ_TOOL],
    );

    assert.deepEqual(
      Object.keys(offered ?? {}).sort(),
      ["web_search"],
      "the skill may only narrow — the unnamed MCP tool stays out",
    );
  });
});

describe("a multi-round fixture with a mock MCP read", () => {
  it("reads through the MCP tool in round 3 and executes it through the gate", async () => {
    const executed: string[] = [];
    const mcp = {
      handles: (name: string) => name === READ_TOOL,
      requiresApproval: () => false,
      execute: async (name: string, args: Record<string, unknown>) => {
        executed.push(name);
        return { messages: ["hello from the mock inbox"], folder: args.folder };
      },
      tools: new Map(),
      declarations: {},
    } as unknown as McpToolRuntime;
    const gateStore: ApprovalGateStore = {
      findByDigest: async () => null,
      findLegacy: async () => null,
      create: async () => {
        throw new Error("a read needs no approval");
      },
      expire: async () => {},
    };

    const mockLoadContext = async (): Promise<RunContextRow | null> =>
      ({
        id: "run-1",
        user_id: "user-1",
        status: "completed",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        agent_id: "agent-1",
        input: null,
        last_error: null,
      } as unknown as RunContextRow);

    const { toolGateNode, toolExecNode } = makeToolNodes({
      runId: "run-1",
      userId: "user-1",
      nodeEvent: async () => {},
      appendRunEvent: async () => {},
      gateStore,
      mcp,
      effectLedger: () => inMemoryToolEffectLedger(),
      consume: async () => true,
      loadContext: mockLoadContext,
    });

    const tools = allTools();
    const late = lateMcpTools({ runtimeNames: RUNTIME_ORDER, named: RUNTIME_ORDER });

    // Rounds 0 and 1: everything is on the table.
    assert.equal(Object.keys(toolsForStep(tools, 0, 4, null, [], null, late) ?? {}).length, 9);
    assert.equal(Object.keys(toolsForStep(tools, 1, 4, null, [], null, late) ?? {}).length, 9);

    // Round 2 (late): the core tools plus the named MCP tool.
    const round2 = toolsForStep(tools, 2, 4, null, [], null, late);
    assert.equal(Object.keys(round2 ?? {}).includes(READ_TOOL), true);

    // Round 3: the model calls the MCP read — the gate passes it (no
    // approval needed) and the executor runs it.
    const offered = toolsForStep(tools, 2, 4, null, [], null, late);
    assert.ok(offered?.[READ_TOOL], "the MCP read is on the table in the late round");

    const gated = await toolGateNode({
      pendingCalls: [{ id: "call-1", name: READ_TOOL, args: { folder: "inbox" } }],
      toolLog: [],
    });
    assert.equal(gated.pendingCalls?.length, 1, "the gate passes the read");

    const executedRound = await toolExecNode({
      pendingCalls: gated.pendingCalls ?? [],
      toolLog: [],
    });
    assert.deepEqual(executed, [READ_TOOL], "the mock MCP tool really ran");
    assert.match(
      (executedRound.toolLog ?? []).join("\n"),
      /hello from the mock inbox/,
      "its output came back to the model",
    );

    // The final round offers nothing at all.
    assert.equal(toolsForStep(tools, 4, 4, null, [], null, late), undefined);
  });
});

describe("the declarations the graph builds", () => {
  it("keeps the MCP tools out of the built-in set and in the runtime's order", () => {
    const built = declarationTools({
      handles: () => false,
      requiresApproval: () => false,
      execute: async () => ({}),
      tools: new Map(),
      declarations: {},
      approvalRequired: new Set(),
    } as unknown as McpToolRuntime);

    assert.equal(Object.keys(built).includes(READ_TOOL), false);
  });
});
