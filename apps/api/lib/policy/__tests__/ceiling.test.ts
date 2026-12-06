import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { tool } from "ai";
import { z } from "zod";

import { toolsForStep } from "@/lib/agent/graph";
import {
  ceilingAllows,
  filterByCeiling,
  isServerOnlyTool,
  partitionByCeiling,
  partitionByPolicy,
  SERVER_ONLY_TOOLS,
} from "@/lib/policy/tools";

/**
 * The delegation ceiling (ADR §1, checklist 3.4).
 *
 * A child whose parent lacks a tool cannot call it — not even when its own
 * configuration offers it. The offered set never contains the tool, and the
 * gate refuses a forced call.
 */

const TOOLS = {
  web_search: tool({
    description: "search",
    inputSchema: z.object({ query: z.string() }),
  }),
  fetch_page: tool({
    description: "fetch",
    inputSchema: z.object({ url: z.string() }),
  }),
  write_note: tool({
    description: "write",
    inputSchema: z.object({ path: z.string(), content: z.string() }),
  }),
};

describe("the offered tool set", () => {
  it("never offers a tool outside the ceiling", () => {
    const offered = toolsForStep(TOOLS, 0, 4, null, [], ["web_search"]);
    assert.deepEqual(Object.keys(offered ?? {}), ["web_search"]);
  });

  it("keeps the ceiling in the late rounds too", () => {
    const offered = toolsForStep(TOOLS, 2, 4, null, [], ["fetch_page"]);
    // Round 2 offers the core tools only — and the ceiling still applies.
    assert.deepEqual(Object.keys(offered ?? {}), ["fetch_page"]);
  });

  it("offers everything when there is no ceiling", () => {
    const offered = toolsForStep(TOOLS, 0, 4, null, []);
    assert.deepEqual(Object.keys(offered ?? {}).sort(), [
      "fetch_page",
      "web_search",
      "write_note",
    ]);
  });

  it("keeps the group tools even under a narrow ceiling", () => {
    const withGroup = {
      ...TOOLS,
      handoff_to: tool({
        description: "handoff",
        inputSchema: z.object({ agent: z.string() }),
      }),
    };
    const offered = toolsForStep(withGroup, 0, 4, null, ["handoff_to"], [
      "web_search",
    ]);
    assert.deepEqual(Object.keys(offered ?? {}).sort(), ["handoff_to", "web_search"]);
  });

  it("offers nothing when the ceiling excludes everything", () => {
    const offered = toolsForStep(TOOLS, 0, 4, null, [], ["not_a_tool"]);
    assert.equal(offered, undefined);
  });
});

describe("the gate's ceiling check", () => {
  it("refuses a call outside the ceiling", () => {
    const { permitted, refused } = partitionByCeiling(
      [
        { id: "1", name: "web_search" },
        { id: "2", name: "write_note" },
      ],
      ["web_search"],
    );
    assert.deepEqual(permitted.map((call) => call.name), ["web_search"]);
    assert.deepEqual(refused.map((call) => call.name), ["write_note"]);
  });

  it("permits everything without a ceiling", () => {
    const { permitted, refused } = partitionByCeiling(
      [{ id: "1", name: "write_note" }],
      null,
    );
    assert.equal(permitted.length, 1);
    assert.equal(refused.length, 0);
  });

  it("answers the single-tool question", () => {
    assert.equal(ceilingAllows(["web_search"], "web_search"), true);
    assert.equal(ceilingAllows(["web_search"], "write_note"), false);
    assert.equal(ceilingAllows(null, "write_note"), true);
    assert.equal(ceilingAllows([], "write_note"), true);
  });

  it("filters a tool list by the ceiling", () => {
    assert.deepEqual(
      filterByCeiling(["a", "b", "c"], ["a", "c"]),
      ["a", "c"],
    );
    assert.deepEqual(filterByCeiling(["a"], null), ["a"]);
  });
});

describe("the server-only tools (Phase 5A, step 4)", () => {
  it("knows the keep tool is the server's own", () => {
    assert.ok(SERVER_ONLY_TOOLS.includes("workspace_keep_file"));
    assert.equal(isServerOnlyTool("workspace_keep_file"), true);
    assert.equal(isServerOnlyTool("ws_write"), false);
  });

  it("refuses a model's call to the keep tool", () => {
    const { permitted, refused } = partitionByPolicy(
      [
        { id: "1", name: "workspace_keep_file" },
        { id: "2", name: "ws_write" },
      ],
      { ceiling: null },
    );
    assert.deepEqual(permitted.map((call) => call.name), ["ws_write"]);
    assert.equal(refused.length, 1);
    assert.equal(refused[0]!.reason, "server_only");
  });

  it("lets the server's own call through — even outside the ceiling", () => {
    const { permitted, refused } = partitionByPolicy(
      [{ id: "1", name: "workspace_keep_file", server: true }],
      { ceiling: ["ws_write"] },
    );
    assert.equal(permitted.length, 1);
    assert.equal(refused.length, 0);
  });

  it("still refuses a server call to a forbidden tool", () => {
    const { permitted, refused } = partitionByPolicy(
      [{ id: "1", name: "start_background_run", server: true }],
      { ceiling: null, forbidden: ["start_background_run"] },
    );
    assert.equal(permitted.length, 0);
    assert.equal(refused[0]!.reason, "forbidden");
  });
});
