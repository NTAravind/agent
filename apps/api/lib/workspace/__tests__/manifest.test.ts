import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  checkWorkspaceManifest,
  handoffManifest,
  manifestFromRunResult,
  renderManifestSection,
} from "@/lib/workspace/manifest";
import {
  writeWorkspaceFile,
  type WorkspaceContext,
  type WorkspaceFileRow,
  type WorkspaceStorage,
  type WorkspaceStore,
} from "@/lib/workspace/service";

/**
 * The workspace manifest (Phase 5A, step 3).
 *
 * A manifest is a claim about the workspace, and the workspace is the source
 * of truth: an entry for a file the author did not write, for a file outside
 * the run's root, or for a file that changed under the reader is rejected.
 * The manifest never carries the bytes — the next stage reads the file
 * itself, through `ws_read`.
 */

const USER = "11111111-1111-4111-8111-111111111111";
const ROOT = { userId: USER, rootId: "root-1" };

function context(overrides: Partial<WorkspaceContext> = {}): WorkspaceContext {
  return {
    userId: USER,
    runId: "run-1",
    agentId: "agent-1",
    root: ROOT,
    rootTaskId: "root-1",
    rootRunId: "run-1",
    privateOk: true,
    ...overrides,
  };
}

function fakeStore(): WorkspaceStore & { rows: WorkspaceFileRow[] } {
  const rows: WorkspaceFileRow[] = [];
  let nextId = 1;
  const now = "2026-01-01T00:00:00.000Z";
  return {
    rows,
    async getByPath(userId, path) {
      return rows.find((row) => row.user_id === userId && row.path === path) ?? null;
    },
    async insert(row) {
      const created = {
        ...row,
        id: row.id ?? `file-${nextId++}`,
        created_at: now,
        updated_at: now,
      } as WorkspaceFileRow;
      rows.push(created);
      return created;
    },
    async update(id, patch) {
      const row = rows.find((entry) => entry.id === id);
      if (!row) return null;
      Object.assign(row, patch);
      return row;
    },
    async listByRoot({ userId, rootTaskId, rootRunId, limit }) {
      return rows
        .filter((row) => row.user_id === userId)
        .filter((row) =>
          rootTaskId
            ? row.work_task_id === rootTaskId
            : row.group_run_id === rootRunId,
        )
        .slice(0, limit);
    },
    async listByRun(runId, limit) {
      return rows.filter((row) => row.run_id === runId).slice(0, limit);
    },
    async sumUserBytes() {
      return 0;
    },
    async sumRunBytes() {
      return 0;
    },
    async listExpired() {
      return [];
    },
  };
}

function fakeStorage(): WorkspaceStorage {
  const objects = new Map<string, Uint8Array>();
  return {
    async upload(path, body) {
      objects.set(path, body);
    },
    async download(path) {
      return objects.get(path) ?? null;
    },
    async remove(path) {
      objects.delete(path);
    },
    async copy(from, to) {
      const body = objects.get(from);
      if (!body) throw new Error(`No object at ${from}`);
      objects.set(to, body);
    },
  };
}

function deps() {
  return {
    store: fakeStore(),
    storage: fakeStorage(),
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  };
}

describe("the workspace manifest", () => {
  it("accepts an entry the author really wrote", async () => {
    const d = deps();
    await writeWorkspaceFile(
      context(),
      { path: "research/summary.md", content: "# Summary", description: "the report" },
      d,
    );
    const check = await checkWorkspaceManifest(
      context(),
      [
        {
          path: "research/summary.md",
          mime: "text/plain",
          size: 9,
          description: "the report",
          author: "agent-1",
          content_hash: d.store.rows[0]!.content_hash,
        },
      ],
      d,
    );
    assert.equal(check.accepted.length, 1);
    assert.equal(check.rejected.length, 0);
    assert.equal(check.accepted[0]!.path, "research/summary.md");
  });

  it("rejects an entry for a file the author did not write", async () => {
    const d = deps();
    await writeWorkspaceFile(context(), { path: "a.md", content: "a" }, d);
    const check = await checkWorkspaceManifest(
      context(),
      [
        {
          path: "a.md",
          mime: "text/plain",
          size: 1,
          description: "",
          author: "somebody-else",
          content_hash: d.store.rows[0]!.content_hash,
        },
      ],
      d,
    );
    assert.equal(check.accepted.length, 0);
    assert.match(check.rejected[0]!.reason, /author/);
  });

  it("rejects an entry for a file that does not exist", async () => {
    const d = deps();
    const check = await checkWorkspaceManifest(
      context(),
      [
        {
          path: "ghost.md",
          mime: "text/plain",
          size: 1,
          description: "",
          author: "agent-1",
          content_hash: "x",
        },
      ],
      d,
    );
    assert.equal(check.accepted.length, 0);
    assert.match(check.rejected[0]!.reason, /no such file/);
  });

  it("rejects an entry for a file outside the run's root", async () => {
    const d = deps();
    // The file lives in another root — the reader may not have it.
    d.store.rows.push({
      id: "other",
      user_id: USER,
      path: `${USER}/root-2/.temp/a.md`,
      created_by_agent: "agent-1",
      work_task_id: "root-2",
      group_run_id: "run-2",
      run_id: "run-2",
      mime: "text/plain",
      size: 1,
      content_hash: "x",
      status: "temp",
      description: null,
      private: false,
      deliverable: false,
      expires_at: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    const check = await checkWorkspaceManifest(
      context(),
      [
        {
          path: "a.md",
          mime: "text/plain",
          size: 1,
          description: "",
          author: "agent-1",
          content_hash: "x",
        },
      ],
      d,
    );
    assert.equal(check.accepted.length, 0);
  });

  it("rejects an entry whose file changed under the reader", async () => {
    const d = deps();
    await writeWorkspaceFile(context(), { path: "a.md", content: "a" }, d);
    const check = await checkWorkspaceManifest(
      context(),
      [
        {
          path: "a.md",
          mime: "text/plain",
          size: 1,
          description: "",
          author: "agent-1",
          content_hash: "a-stale-hash",
        },
      ],
      d,
    );
    assert.equal(check.accepted.length, 0);
    assert.match(check.rejected[0]!.reason, /changed/);
  });

  it("rejects an entry that tries to climb out of the workspace", async () => {
    const d = deps();
    const check = await checkWorkspaceManifest(
      context(),
      [
        {
          path: "../other/a.md",
          mime: "text/plain",
          size: 1,
          description: "",
          author: "agent-1",
          content_hash: "x",
        },
      ],
      d,
    );
    assert.equal(check.accepted.length, 0);
    assert.match(check.rejected[0]!.reason, /relative workspace path/);
  });

  it("reads a manifest out of a stored run result", () => {
    const entries = manifestFromRunResult({
      answer: "done",
      workspace_manifest: [
        {
          path: "a.md",
          mime: "text/plain",
          size: 1,
          description: "",
          author: "agent-1",
          content_hash: "x",
        },
      ],
    });
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.path, "a.md");
    assert.equal(manifestFromRunResult({ answer: "done" }).length, 0);
    assert.equal(manifestFromRunResult(null).length, 0);
  });

  it("renders the manifest as paths and metadata only", () => {
    const lines = renderManifestSection([
      {
        path: "research/summary.md",
        mime: "text/plain",
        size: 9,
        description: "the report",
        author: "agent-1",
        content_hash: "x",
      },
    ]);
    const text = lines.join("\n");
    assert.match(text, /research\/summary\.md/);
    assert.match(text, /the report/);
    assert.match(text, /by agent-1/);
    assert.match(text, /ws_read/);
    assert.ok(!text.includes("content_hash"), "the hash is not rendered");
  });

  it("lists a private file for a private-capable target only", async () => {
    const d = deps();
    await writeWorkspaceFile(
      context({ privateOk: true }),
      { path: "secret.md", content: "s" },
      d,
    );
    const privateTarget = await handoffManifest("run-1", true, d);
    assert.equal(privateTarget.length, 1);
    const publicTarget = await handoffManifest("run-1", false, d);
    assert.equal(publicTarget.length, 0);
  });

  it("carries a non-private file to any target", async () => {
    const d = deps();
    await writeWorkspaceFile(
      context({ privateOk: false, agentId: "agent-1" }),
      { path: "open.md", content: "o" },
      d,
    );
    const publicTarget = await handoffManifest("run-1", false, d);
    assert.equal(publicTarget.length, 1);
    assert.equal(publicTarget[0]!.path, "open.md");
  });
});
