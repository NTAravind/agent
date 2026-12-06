import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MAX_PATH_SEGMENT_LENGTH,
  MAX_RELATIVE_PATH_LENGTH,
  WorkspacePathError,
  extensionOf,
  normalizeRelativePath,
  relativeInWorkspace,
  workspaceArtifactsPath,
  workspacePrefix,
  workspaceTempPath,
} from "@/lib/workspace/paths";

/**
 * The workspace paths (Phase 5A, step 2).
 *
 * The path rules are the boundary between "my workspace" and "everything
 * else": the prefix always comes from the run context, and a relative path
 * may never climb out of its own root.
 */

const ROOT = { userId: "11111111-1111-4111-8111-111111111111", rootId: "root-1" };

describe("the workspace paths", () => {
  it("builds the temp and the artifacts path of a relative path", () => {
    assert.equal(
      workspaceTempPath(ROOT, "research/summary.md"),
      `${ROOT.userId}/${ROOT.rootId}/.temp/research/summary.md`,
    );
    assert.equal(
      workspaceArtifactsPath(ROOT, "research/summary.md"),
      `${ROOT.userId}/${ROOT.rootId}/artifacts/research/summary.md`,
    );
    assert.equal(workspacePrefix(ROOT), `${ROOT.userId}/${ROOT.rootId}`);
  });

  it("refuses a path that climbs out with `..`", () => {
    assert.throws(() => normalizeRelativePath("../other/file.md"), WorkspacePathError);
    assert.throws(() => normalizeRelativePath("a/../../b.md"), WorkspacePathError);
    assert.throws(() => normalizeRelativePath("a/.."), WorkspacePathError);
  });

  it("refuses an absolute path", () => {
    assert.throws(() => normalizeRelativePath("/etc/passwd"), WorkspacePathError);
  });

  it("refuses a backslash", () => {
    assert.throws(() => normalizeRelativePath("a\\b.md"), WorkspacePathError);
    assert.throws(() => normalizeRelativePath("..\\..\\b.md"), WorkspacePathError);
  });

  it("refuses a null byte", () => {
    assert.throws(() => normalizeRelativePath("a\u0000b.md"), WorkspacePathError);
  });

  it("refuses an empty path and an empty segment", () => {
    assert.throws(() => normalizeRelativePath(""), WorkspacePathError);
    assert.throws(() => normalizeRelativePath("   "), WorkspacePathError);
    assert.throws(() => normalizeRelativePath("a//b.md"), WorkspacePathError);
    assert.throws(() => normalizeRelativePath("a/"), WorkspacePathError);
  });

  it("refuses a `.` segment", () => {
    assert.throws(() => normalizeRelativePath("./a.md"), WorkspacePathError);
    assert.throws(() => normalizeRelativePath("a/./b.md"), WorkspacePathError);
  });

  it("refuses the reserved directories", () => {
    assert.throws(() => normalizeRelativePath("artifacts/x.md"), WorkspacePathError);
    assert.throws(() => normalizeRelativePath(".temp/x.md"), WorkspacePathError);
    assert.throws(() => normalizeRelativePath("a/artifacts/x.md"), WorkspacePathError);
  });

  it("refuses an over-long path or segment", () => {
    assert.throws(
      () => normalizeRelativePath(`${"a".repeat(MAX_PATH_SEGMENT_LENGTH + 1)}.md`),
      WorkspacePathError,
    );
    const long = Array.from(
      { length: 10 },
      (_, index) => `${"a".repeat(50)}-${index}`,
    ).join("/");
    assert.ok(long.length > MAX_RELATIVE_PATH_LENGTH);
    assert.throws(() => normalizeRelativePath(long), WorkspacePathError);
  });

  it("normalizes unicode so one name is one file", () => {
    // The composed form and the decomposed form of the same name.
    const composed = "r\u00e9sum\u00e9.md";
    const decomposed = "re\u0301sume\u0301.md";
    assert.notEqual(composed, decomposed);
    assert.equal(normalizeRelativePath(decomposed), normalizeRelativePath(composed));
    assert.equal(normalizeRelativePath(decomposed), composed);
  });

  it("keeps a normal path untouched", () => {
    assert.equal(
      normalizeRelativePath("research/summary-2026.md"),
      "research/summary-2026.md",
    );
  });

  it("refuses a root that is not an id", () => {
    assert.throws(
      () => workspaceTempPath({ userId: "../x", rootId: "root-1" }, "a.md"),
      WorkspacePathError,
    );
    assert.throws(
      () => workspaceTempPath({ userId: ROOT.userId, rootId: "a/b" }, "a.md"),
      WorkspacePathError,
    );
  });

  it("resolves a path back to its relative form — and only inside the root", () => {
    assert.deepEqual(
      relativeInWorkspace(ROOT, workspaceTempPath(ROOT, "research/summary.md")),
      { area: "temp", relative: "research/summary.md" },
    );
    assert.deepEqual(
      relativeInWorkspace(ROOT, workspaceArtifactsPath(ROOT, "summary.md")),
      { area: "artifacts", relative: "summary.md" },
    );
    assert.equal(
      relativeInWorkspace(ROOT, `${ROOT.userId}/other-root/.temp/a.md`),
      null,
    );
    assert.equal(
      relativeInWorkspace(ROOT, `99999999-9999-4999-8999-999999999999/root-1/.temp/a.md`),
      null,
    );
    assert.equal(relativeInWorkspace(ROOT, `${ROOT.userId}/${ROOT.rootId}/other/a.md`), null);
  });

  it("reads the extension of a path", () => {
    assert.equal(extensionOf("a/b/report.MD"), ".md");
    assert.equal(extensionOf("a/b/report"), "");
    assert.equal(extensionOf(".hidden"), "");
  });
});
