import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";

import { loadAgentMcpTools } from "@/lib/mcp/tools-loader";

/**
 * Phase 3C, Part C — the loader's approval decision, end to end.
 *
 * The loader is the only place that knows an agent's MCP tools, so it is
 * where the approval default is decided. The test harness answers like
 * PostgREST does (the same pattern as the Composio connect tests): five
 * tables, `eq.` and `in.` filters, nothing real.
 *
 * What is asserted:
 *   - a verified server's read-only annotation (and the risk classifier
 *     agreeing low risk) → the tool runs without approval;
 *   - the same annotation on an UNVERIFIED server → approval required;
 *   - a tool whose name merely looks like a read → approval required;
 *   - a high-risk tool → approval required, always;
 *   - the user's own setting wins in both directions;
 *   - a permission row that was merely SEEDED from the catalog default is
 *     not a decision — it must not freeze the server's judgement.
 */

const USER_ID = "11111111-1111-4111-8111-111111111111";
const AGENT_ID = "22222222-2222-4222-8222-222222222222";
const VERIFIED_SERVER = "33333333-3333-4333-8333-333333333333";
const UNVERIFIED_SERVER = "44444444-4444-4444-8444-444444444444";
const VERIFIED_CONNECTION = "55555555-5555-4555-8555-555555555555";
const UNVERIFIED_CONNECTION = "66666666-6666-4666-8666-666666666666";

process.env.SUPABASE_URL = "http://supabase.test";
process.env.SUPABASE_ANON_KEY = "anon-test-key";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test-key";

type Row = Record<string, unknown>;

const db = {
  attachments: [] as Row[],
  connections: [] as Row[],
  servers: [] as Row[],
  tools: [] as Row[],
  permissions: [] as Row[],
};

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Minimal PostgREST filtering: `eq.` and `in.`. */
function filterRows(rows: Row[], params: URLSearchParams): Row[] {
  return rows.filter((row) => {
    for (const [key, value] of params) {
      if (key === "select" || key === "order" || key === "limit") continue;
      if (value.startsWith("eq.")) {
        if (String(row[key]) !== value.slice(3)) return false;
      } else if (value.startsWith("in.")) {
        const list = value
          .slice(3)
          .replace(/^\(/, "")
          .replace(/\)$/, "")
          .split(",");
        if (!list.includes(String(row[key]))) return false;
      }
    }
    return true;
  });
}

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!url.pathname.startsWith("/rest/v1/")) {
    throw new Error(`Unexpected fetch in test: ${url.toString()}`);
  }
  const table = url.pathname.slice("/rest/v1/".length);
  const rows =
    table === "agent_mcp_servers"
      ? db.attachments
      : table === "user_mcp_connections"
        ? db.connections
        : table === "mcp_servers"
          ? db.servers
          : table === "mcp_tools"
            ? db.tools
            : table === "agent_mcp_tool_permissions"
              ? db.permissions
              : undefined;
  if (!rows) throw new Error(`Unexpected table in test: ${table}`);
  return jsonResponse(filterRows(rows, url.searchParams));
}) as typeof fetch;

after(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  db.attachments = [
    { id: "a1", agent_id: AGENT_ID, user_mcp_connection_id: VERIFIED_CONNECTION, enabled: true },
    { id: "a2", agent_id: AGENT_ID, user_mcp_connection_id: UNVERIFIED_CONNECTION, enabled: true },
  ];
  db.connections = [
    {
      id: VERIFIED_CONNECTION,
      user_id: USER_ID,
      mcp_server_id: VERIFIED_SERVER,
      status: "connected",
      auth_type: "provider_managed",
      credentials_ciphertext: null,
      credentials_iv: null,
      credentials_tag: null,
      key_version: null,
      metadata: {},
    },
    {
      id: UNVERIFIED_CONNECTION,
      user_id: USER_ID,
      mcp_server_id: UNVERIFIED_SERVER,
      status: "connected",
      auth_type: "api_key",
      credentials_ciphertext: null,
      credentials_iv: null,
      credentials_tag: null,
      key_version: null,
      metadata: {},
    },
  ];
  db.servers = [
    {
      id: VERIFIED_SERVER,
      slug: "verified",
      name: "Verified server",
      provider: "composio",
      endpoint: null,
      enabled: true,
      is_verified: true,
    },
    {
      id: UNVERIFIED_SERVER,
      slug: "unverified",
      name: "Unverified server",
      provider: "direct",
      endpoint: "https://example.test/mcp",
      enabled: true,
      is_verified: false,
    },
  ];
  db.tools = [
    toolRow("t1", VERIFIED_SERVER, "list_messages", "List the messages in a folder.", "low", {
      readOnlyHint: true,
    }),
    toolRow("t2", VERIFIED_SERVER, "read_messages", "Read the messages in a folder.", "low", null),
    toolRow("t3", UNVERIFIED_SERVER, "list_messages", "List the messages in a folder.", "low", {
      readOnlyHint: true,
    }),
    toolRow("t4", VERIFIED_SERVER, "delete_messages", "Delete every message.", "high", {
      readOnlyHint: true,
    }),
    toolRow("t5", VERIFIED_SERVER, "list_archived", "List the archived messages.", "low", {
      readOnlyHint: true,
    }),
    toolRow("t6", UNVERIFIED_SERVER, "list_drafts", "List the drafts.", "low", {
      readOnlyHint: true,
    }),
    toolRow("t7", VERIFIED_SERVER, "list_folders", "List the folders.", "low", {
      readOnlyHint: true,
    }),
  ];
  db.permissions = [
    // The user explicitly wants to be asked about t5.
    {
      mcp_tool_id: "t5",
      agent_id: AGENT_ID,
      enabled: true,
      approval_required: true,
      approval_override: true,
      risk_level: "low",
    },
    // The user explicitly marked t6 as no-approval.
    {
      mcp_tool_id: "t6",
      agent_id: AGENT_ID,
      enabled: true,
      approval_required: false,
      approval_override: false,
      risk_level: "low",
    },
    // t7's row was SEEDED from the catalog default — not a decision.
    {
      mcp_tool_id: "t7",
      agent_id: AGENT_ID,
      enabled: true,
      approval_required: true,
      approval_override: null,
      risk_level: "low",
    },
  ];
});

function toolRow(
  id: string,
  serverId: string,
  name: string,
  description: string,
  risk: "low" | "medium" | "high",
  annotations: unknown,
): Row {
  return {
    id,
    mcp_server_id: serverId,
    external_tool_id: name,
    name,
    description,
    input_schema: { type: "object", properties: {} },
    risk_level: risk,
    approval_required_default: true,
    annotations,
    enabled: true,
    schema_hash: `hash-${id}`,
  };
}

/** The loaded tool with the given external id. */
async function loaded(externalToolId: string) {
  const runtime = await loadAgentMcpTools(USER_ID, AGENT_ID);
  const entry = [...runtime.tools.values()].find(
    (tool) => tool.externalToolId === externalToolId,
  );
  assert.ok(entry, `${externalToolId} is loaded`);
  return { entry, runtime };
}

describe("the loader's approval decision", () => {
  it("runs a verified read-only tool without approval", async () => {
    const { entry, runtime } = await loaded("list_messages");

    // The verified server's tool (the unverified server's one has the same
    // external id — pick the verified one by its server).
    const verified = [...runtime.tools.values()].find(
      (tool) => tool.externalToolId === "list_messages" && tool.serverSlug === "verified",
    );
    assert.ok(verified);
    assert.equal(verified.approvalRequired, false);
    assert.equal(verified.approvalBasis, "verified-read-only");
    assert.equal(runtime.requiresApproval(verified.name), false);
    assert.ok(entry);
  });

  it("keeps the approval for a tool that only looks like a read", async () => {
    const runtime = await loadAgentMcpTools(USER_ID, AGENT_ID);
    const entry = [...runtime.tools.values()].find(
      (tool) => tool.externalToolId === "read_messages",
    );
    assert.ok(entry);
    assert.equal(entry.approvalRequired, true);
    assert.equal(entry.approvalBasis, "catalog-default");
  });

  it("keeps the approval for an unverified server's read-only tool", async () => {
    const runtime = await loadAgentMcpTools(USER_ID, AGENT_ID);
    const entry = [...runtime.tools.values()].find(
      (tool) => tool.externalToolId === "list_messages" && tool.serverSlug === "unverified",
    );
    assert.ok(entry);
    assert.equal(entry.approvalRequired, true);
    assert.equal(entry.approvalBasis, "catalog-default");
  });

  it("keeps the approval for a high-risk tool", async () => {
    const runtime = await loadAgentMcpTools(USER_ID, AGENT_ID);
    const entry = [...runtime.tools.values()].find(
      (tool) => tool.externalToolId === "delete_messages",
    );
    assert.ok(entry);
    assert.equal(entry.approvalRequired, true);
    assert.equal(entry.approvalBasis, "high-risk");
  });

  it("lets the user's 'approval required' win over the trusted signal", async () => {
    const runtime = await loadAgentMcpTools(USER_ID, AGENT_ID);
    const entry = [...runtime.tools.values()].find(
      (tool) => tool.externalToolId === "list_archived",
    );
    assert.ok(entry);
    assert.equal(entry.approvalRequired, true);
    assert.equal(entry.approvalBasis, "user-setting");
  });

  it("lets the user's 'no approval' win over the catalog default", async () => {
    const runtime = await loadAgentMcpTools(USER_ID, AGENT_ID);
    const entry = [...runtime.tools.values()].find(
      (tool) => tool.externalToolId === "list_drafts",
    );
    assert.ok(entry);
    assert.equal(entry.approvalRequired, false);
    assert.equal(entry.approvalBasis, "user-setting");
  });

  it("does not let a seeded permission row freeze the server's judgement", async () => {
    const runtime = await loadAgentMcpTools(USER_ID, AGENT_ID);
    const entry = [...runtime.tools.values()].find(
      (tool) => tool.externalToolId === "list_folders",
    );
    assert.ok(entry);
    assert.equal(entry.approvalRequired, false);
    assert.equal(entry.approvalBasis, "verified-read-only");
  });

  it("orders the tools with the no-approval ones first (the cap keeps them)", async () => {
    const runtime = await loadAgentMcpTools(USER_ID, AGENT_ID);
    const names = [...runtime.tools.keys()];
    const firstApprovalIndex = names.findIndex((name) => runtime.requiresApproval(name));
    assert.ok(firstApprovalIndex > 0, "the no-approval tools come first");
    assert.equal(runtime.requiresApproval(names[firstApprovalIndex - 1]), false);
  });
});
