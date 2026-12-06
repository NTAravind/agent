import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { handoffOf } from "@/lib/agent/group";

/**
 * The group handoff (Phase 5A, step 3).
 *
 * A handoff carries the files the previous member wrote — paths and
 * metadata only. The next member reads them itself through `ws_read`.
 */

describe("the group handoff", () => {
  it("keeps the manifest of the handing-off member", () => {
    const handoff = handoffOf({
      answer: "done",
      handoff: {
        from: "agent-a",
        to: "agent-b",
        toName: "Writer",
        task: "write the report",
        manifest: [
          {
            path: "research/summary.md",
            mime: "text/plain",
            size: 9,
            description: "the report",
            author: "agent-a",
            content_hash: "abc123",
          },
        ],
      },
    });
    assert.ok(handoff);
    assert.equal(handoff!.manifest?.length, 1);
    assert.equal(handoff!.manifest?.[0]!.path, "research/summary.md");
  });

  it("drops a malformed manifest entry", () => {
    const handoff = handoffOf({
      handoff: {
        from: "agent-a",
        to: "agent-b",
        toName: "Writer",
        task: "write the report",
        manifest: [
          { path: "good.md", mime: "text/plain", size: 1, description: "", author: "a", content_hash: "x" },
          { path: "bad.md" },
          "not an entry",
        ],
      },
    });
    assert.ok(handoff);
    assert.equal(handoff!.manifest?.length, 1);
    assert.equal(handoff!.manifest?.[0]!.path, "good.md");
  });

  it("has no manifest when the handoff carries none", () => {
    const handoff = handoffOf({
      handoff: {
        from: "agent-a",
        to: "agent-b",
        toName: "Writer",
        task: "write the report",
      },
    });
    assert.ok(handoff);
    assert.equal(handoff!.manifest, undefined);
  });
});
