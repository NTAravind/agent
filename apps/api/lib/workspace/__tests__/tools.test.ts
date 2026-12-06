import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { declarationTools } from "@/lib/agent/graph";
import { buildCapabilityCard, childBuiltinTools } from "@/lib/agent/capability";
import { declarations } from "@/lib/agent/tools";
import { WORKSPACE_KEEP_TOOL, WORKSPACE_TOOL_NAMES } from "@/lib/workspace/tools";
import { workspaceEnabled } from "@/lib/workspace/config";
import { needsApproval } from "@/lib/approvals";

/**
 * The workspace tools in the offered set (Phase 5A, step 2).
 *
 * The workspace is off unless `WORKSPACE_BACKEND=supabase`. A disabled
 * workspace must leave no trace: the tools are not offered to the model and
 * the capability cards do not name them.
 */

const original = process.env.WORKSPACE_BACKEND;

afterEach(() => {
  if (original === undefined) delete process.env.WORKSPACE_BACKEND;
  else process.env.WORKSPACE_BACKEND = original;
});

describe("the workspace tools", () => {
  it("are offered when the backend is supabase", () => {
    process.env.WORKSPACE_BACKEND = "supabase";
    assert.equal(workspaceEnabled(), true);
    const tools = declarationTools();
    for (const name of WORKSPACE_TOOL_NAMES) {
      assert.ok(name in tools, `${name} is offered`);
    }
    assert.ok(childBuiltinTools().includes("ws_write"));
  });

  it("are not offered when the workspace is switched off", () => {
    delete process.env.WORKSPACE_BACKEND;
    assert.equal(workspaceEnabled(), false);
    const tools = declarationTools();
    for (const name of WORKSPACE_TOOL_NAMES) {
      assert.ok(!(name in tools), `${name} is not offered`);
    }
    assert.ok(!childBuiltinTools().includes("ws_write"));
  });

  it("are not offered when the backend is unknown", () => {
    process.env.WORKSPACE_BACKEND = "s3";
    assert.equal(workspaceEnabled(), false);
    const tools = declarationTools();
    for (const name of WORKSPACE_TOOL_NAMES) {
      assert.ok(!(name in tools), `${name} is not offered`);
    }
  });

  it("do not appear on a capability card while the workspace is off", () => {
    delete process.env.WORKSPACE_BACKEND;
    const card = buildCapabilityCard({
      agentId: "agent-1",
      name: "Writer",
      role: null,
      skills: [],
    });
    assert.ok(!card.tools.includes("ws_write"));
    assert.ok(!card.toolSummary.includes("ws_write"));
  });

  it("appear on a capability card once the workspace is on", () => {
    process.env.WORKSPACE_BACKEND = "supabase";
    const card = buildCapabilityCard({
      agentId: "agent-1",
      name: "Writer",
      role: null,
      skills: [],
    });
    assert.ok(card.tools.includes("ws_write"));
  });
});

describe("the keep tool (the Review Files decision)", () => {
  it("is declared — the gate and the ceiling know it", () => {
    assert.ok(WORKSPACE_KEEP_TOOL in declarations);
  });

  it("is never offered to a model", () => {
    process.env.WORKSPACE_BACKEND = "supabase";
    const tools = declarationTools();
    assert.ok(!(WORKSPACE_KEEP_TOOL in tools));
    assert.ok(!childBuiltinTools().includes(WORKSPACE_KEEP_TOOL));
  });

  it("never appears on a capability card", () => {
    process.env.WORKSPACE_BACKEND = "supabase";
    const card = buildCapabilityCard({
      agentId: "agent-1",
      name: "Writer",
      role: null,
      skills: [],
    });
    assert.ok(!card.tools.includes(WORKSPACE_KEEP_TOOL));
  });

  it("is a sensitive tool: keeping a file always needs a decision", () => {
    assert.equal(
      needsApproval(WORKSPACE_KEEP_TOOL, { path: "a.md" }, null),
      true,
    );
  });
});
