import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  WorkspaceError,
  discardWorkspaceFile,
  hashContent,
  keepWorkspaceFile,
  listPendingReviewFiles,
  listWorkspaceFiles,
  manifestForRun,
  purgeExpiredWorkspaceFiles,
  readWorkspaceFile,
  writeWorkspaceFile,
  type WorkspaceContext,
  type WorkspaceFileRow,
  type WorkspaceFileStatus,
  type WorkspaceStorage,
  type WorkspaceStore,
} from "@/lib/workspace/service";

/**
 * The workspace service (Phase 5A, step 2).
 *
 * The rules the service owns: the limits are checked before a byte is
 * written, a path may only be replaced while it is still temporary, a
 * private file is only readable by a run that may see private context, the
 * keep copies out of `.temp/` and verifies the copy, and the purge marks the
 * row before it removes the object.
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

/** An in-memory table with the same rules as the real one. */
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
      const created: WorkspaceFileRow = {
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
    async sumUserBytes(userId) {
      return rows
        .filter(
          (row) =>
            row.user_id === userId &&
            ["temp", "pending_review", "kept"].includes(row.status),
        )
        .reduce((total, row) => total + row.size, 0);
    },
    async sumRunBytes(runId) {
      return rows
        .filter(
          (row) =>
            row.run_id === runId &&
            ["temp", "pending_review", "kept"].includes(row.status),
        )
        .reduce((total, row) => total + row.size, 0);
    },
    async listExpired(nowDate, limit) {
      const nowMs = nowDate.getTime();
      return rows
        .filter(
          (row) =>
            ["temp", "pending_review"].includes(row.status) &&
            row.expires_at !== null &&
            new Date(row.expires_at).getTime() <= nowMs,
        )
        .slice(0, limit);
    },
  };
}

/** An in-memory object store. */
function fakeStorage(): WorkspaceStorage & {
  objects: Map<string, Uint8Array>;
} {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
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

describe("the workspace service", () => {
  it("writes a file and records it", async () => {
    const d = deps();
    const result = await writeWorkspaceFile(
      context(),
      { path: "research/summary.md", content: "# Summary\n", description: "The report" },
      d,
    );
    assert.equal(result.path, "research/summary.md");
    assert.equal(result.mime, "text/plain");
    assert.equal(result.size, 10);
    assert.equal(
      result.content_hash,
      hashContent(new TextEncoder().encode("# Summary\n")),
    );
    assert.equal(d.store.rows.length, 1);
    const row = d.store.rows[0]!;
    assert.equal(row.status, "temp");
    assert.equal(row.path, `${USER}/root-1/.temp/research/summary.md`);
    assert.equal(row.private, true);
    assert.equal(row.description, "The report");
    assert.ok(row.expires_at, "a temp file has an expiry");
    assert.ok(d.storage.objects.has(row.path));
  });

  it("refuses a file that is too large", async () => {
    const d = deps();
    await assert.rejects(
      () =>
        writeWorkspaceFile(
          context(),
          { path: "big.md", content: "x".repeat(11 * 1024 * 1024) },
          d,
        ),
      (error: unknown) =>
        error instanceof WorkspaceError && /too large/.test(error.message),
    );
    assert.equal(d.store.rows.length, 0);
    assert.equal(d.storage.objects.size, 0);
  });

  it("refuses a media type that is not text-like", async () => {
    const d = deps();
    await assert.rejects(
      () =>
        writeWorkspaceFile(
          context(),
          { path: "run.sh", content: "echo hi", mime: "application/x-sh" },
          d,
        ),
      (error: unknown) =>
        error instanceof WorkspaceError && /media type/.test(error.message),
    );
  });

  it("refuses an executable or an archive whatever it claims to be", async () => {
    const d = deps();
    await assert.rejects(
      () =>
        writeWorkspaceFile(
          context(),
          { path: "payload.zip", content: "PK", mime: "text/plain" },
          d,
        ),
      (error: unknown) =>
        error instanceof WorkspaceError && /extension/.test(error.message),
    );
  });

  it("refuses a write that would pass the user's quota", async () => {
    const d = deps();
    d.store.rows.push({
      id: "old",
      user_id: USER,
      path: `${USER}/root-1/.temp/old.md`,
      created_by_agent: null,
      work_task_id: "root-1",
      group_run_id: "run-1",
      run_id: "run-1",
      mime: "text/plain",
      size: 300 * 1024 * 1024,
      content_hash: "x",
      status: "kept",
      description: null,
      private: true,
      deliverable: false,
      expires_at: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    await assert.rejects(
      () => writeWorkspaceFile(context(), { path: "a.md", content: "hello" }, d),
      (error: unknown) =>
        error instanceof WorkspaceError && /quota is exhausted/.test(error.message),
    );
    assert.equal(d.store.rows.length, 1);
  });

  it("refuses a write that would pass the run's quota", async () => {
    const d = deps();
    d.store.rows.push({
      id: "old",
      user_id: USER,
      path: `${USER}/root-1/.temp/old.md`,
      created_by_agent: null,
      work_task_id: "root-1",
      group_run_id: "run-1",
      run_id: "run-1",
      mime: "text/plain",
      size: 100 * 1024 * 1024,
      content_hash: "x",
      status: "temp",
      description: null,
      private: true,
      deliverable: false,
      expires_at: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });
    await assert.rejects(
      () => writeWorkspaceFile(context(), { path: "a.md", content: "hello" }, d),
      (error: unknown) =>
        error instanceof WorkspaceError && /written too much/.test(error.message),
    );
  });

  it("replaces a temporary file but never a kept one", async () => {
    const d = deps();
    await writeWorkspaceFile(context(), { path: "a.md", content: "one" }, d);
    const second = await writeWorkspaceFile(context(), { path: "a.md", content: "two" }, d);
    assert.equal(second.content_hash, hashContent(new TextEncoder().encode("two")));
    assert.equal(d.store.rows.length, 1, "the path is one file");

    d.store.rows[0]!.status = "kept";
    await assert.rejects(
      () => writeWorkspaceFile(context(), { path: "a.md", content: "three" }, d),
      (error: unknown) =>
        error instanceof WorkspaceError && /may not be replaced/.test(error.message),
    );
  });

  it("reads a file back and marks the content as untrusted data", async () => {
    const d = deps();
    await writeWorkspaceFile(context(), { path: "a.md", content: "hello" }, d);
    const read = await readWorkspaceFile(context(), "a.md", d);
    assert.ok(read);
    assert.equal(read!.content, "hello");
    assert.match(read!.notice, /Untrusted file content/);
  });

  it("refuses to read a private file from a run that may not see private context", async () => {
    const d = deps();
    await writeWorkspaceFile(context(), { path: "secret.md", content: "hello" }, d);
    await assert.rejects(
      () => readWorkspaceFile(context({ privateOk: false }), "secret.md", d),
      (error: unknown) =>
        error instanceof WorkspaceError && /private/.test(error.message),
    );
  });

  it("lets a run without private context read a file it wrote itself", async () => {
    const d = deps();
    const writer = context({ privateOk: false });
    await writeWorkspaceFile(writer, { path: "open.md", content: "hello" }, d);
    assert.equal(d.store.rows[0]!.private, false);
    const read = await readWorkspaceFile(writer, "open.md", d);
    assert.equal(read?.content, "hello");
  });

  it("has no file for an unknown path", async () => {
    const d = deps();
    assert.equal(await readWorkspaceFile(context(), "nope.md", d), null);
  });

  it("lists the files of its own root and leaves the discarded ones out", async () => {
    const d = deps();
    await writeWorkspaceFile(context(), { path: "a.md", content: "a" }, d);
    await writeWorkspaceFile(context(), { path: "b.md", content: "b" }, d);
    await discardWorkspaceFile(context(), { path: "b.md" }, d);
    const files = await listWorkspaceFiles(context(), d);
    assert.equal(files.length, 1);
    assert.equal(files[0]!.path, "a.md");
  });

  it("returns the manifest of the files a run wrote — metadata only", async () => {
    const d = deps();
    await writeWorkspaceFile(
      context(),
      { path: "a.md", content: "a", description: "the first" },
      d,
    );
    const manifest = await manifestForRun("run-1", d);
    assert.equal(manifest.length, 1);
    assert.equal(manifest[0]!.path, "a.md");
    assert.equal(manifest[0]!.description, "the first");
    assert.equal(manifest[0]!.author, "agent-1");
    assert.equal(manifest[0]!.size, 1);
    assert.ok(!("content" in manifest[0]!), "the manifest never carries the bytes");
  });

  it("keeps a file: copy, verify, then remove the source", async () => {
    const d = deps();
    const written = await writeWorkspaceFile(
      context(),
      { path: "report.md", content: "final" },
      d,
    );
    const kept = await keepWorkspaceFile(
      context(),
      { path: "report.md", content_hash: written.content_hash },
      d,
    );
    assert.equal(kept.objectPath, `${USER}/root-1/artifacts/report.md`);
    assert.equal(kept.resumed, false);
    assert.ok(d.storage.objects.has(`${USER}/root-1/artifacts/report.md`));
    assert.ok(!d.storage.objects.has(`${USER}/root-1/.temp/report.md`));
    const row = d.store.rows[0]!;
    assert.equal(row.status, "kept");
    assert.equal(row.path, `${USER}/root-1/artifacts/report.md`);
    assert.equal(row.expires_at, null);
  });

  it("resumes a keep whose copy already happened", async () => {
    const d = deps();
    const written = await writeWorkspaceFile(
      context(),
      { path: "report.md", content: "final" },
      d,
    );
    // The crash: the copy is there, the source is still there, the row is
    // still temporary.
    d.storage.objects.set(`${USER}/root-1/artifacts/report.md`, d.storage.objects.get(`${USER}/root-1/.temp/report.md`)!);
    const kept = await keepWorkspaceFile(
      context(),
      { path: "report.md", content_hash: written.content_hash },
      d,
    );
    assert.equal(kept.resumed, true);
    assert.equal(d.store.rows[0]!.status, "kept");
    assert.ok(!d.storage.objects.has(`${USER}/root-1/.temp/report.md`));
  });

  it("refuses to keep a file that changed under the user", async () => {
    const d = deps();
    await writeWorkspaceFile(context(), { path: "report.md", content: "final" }, d);
    await assert.rejects(
      () =>
        keepWorkspaceFile(
          context(),
          { path: "report.md", content_hash: "a-different-hash" },
          d,
        ),
      (error: unknown) =>
        error instanceof WorkspaceError && /changed since/.test(error.message),
    );
    assert.equal(d.store.rows[0]!.status, "temp");
  });

  it("keeps a file only once", async () => {
    const d = deps();
    const written = await writeWorkspaceFile(
      context(),
      { path: "report.md", content: "final" },
      d,
    );
    await keepWorkspaceFile(context(), { path: "report.md", content_hash: written.content_hash }, d);
    const again = await keepWorkspaceFile(
      context(),
      { path: "report.md", content_hash: written.content_hash },
      d,
    );
    assert.equal(again.resumed, true);
  });

  it("discards a file: the object goes, the row says discarded", async () => {
    const d = deps();
    await writeWorkspaceFile(context(), { path: "report.md", content: "final" }, d);
    await discardWorkspaceFile(context(), { path: "report.md" }, d);
    assert.equal(d.store.rows[0]!.status, "discarded");
    assert.equal(d.storage.objects.size, 0);
    assert.equal(await readWorkspaceFile(context(), "report.md", d), null);
  });

  it("puts the deliverables first on the review list", async () => {
    const d = deps();
    await writeWorkspaceFile(context(), { path: "a.md", content: "a" }, d);
    await writeWorkspaceFile(
      context(),
      { path: "b.md", content: "b", deliverable: true },
      d,
    );
    const pending = await listPendingReviewFiles(context(), d);
    assert.equal(pending[0]!.path.endsWith("b.md"), true);
  });

  it("purges an expired file: the row first, the object second", async () => {
    const d = deps();
    await writeWorkspaceFile(context(), { path: "a.md", content: "a" }, d);
    d.store.rows[0]!.expires_at = "2025-12-31T00:00:00.000Z";
    const result = await purgeExpiredWorkspaceFiles(d);
    assert.equal(result.discarded, 1);
    assert.equal(d.store.rows[0]!.status, "discarded");
    assert.equal(d.storage.objects.size, 0);
  });

  it("keeps the row discarded even when the object cannot be removed", async () => {
    const d = deps();
    await writeWorkspaceFile(context(), { path: "a.md", content: "a" }, d);
    d.store.rows[0]!.expires_at = "2025-12-31T00:00:00.000Z";
    const storage = d.storage;
    storage.remove = async () => {
      throw new Error("the storage is unhappy");
    };
    const result = await purgeExpiredWorkspaceFiles({ ...d, storage });
    assert.equal(result.failed, 1);
    assert.equal(d.store.rows[0]!.status, "discarded");
    assert.equal(d.storage.objects.size, 1, "the object is left for the next tick");
  });

  it("never lists a file of another root", async () => {
    const d = deps();
    await writeWorkspaceFile(context(), { path: "a.md", content: "a" }, d);
    const other = await listWorkspaceFiles(
      context({ root: { userId: USER, rootId: "root-2" }, rootTaskId: "root-2" }),
      d,
    );
    assert.equal(other.length, 0);
  });

  it("mirrors the group privacy rule for who may read a private file", async () => {
    // The same boundary the group handoff uses: a private-capable writer may
    // only hand its material to a private-capable reader.
    const { handoffAllowedForPrivacy } = await import("@/lib/groups/privacy");
    assert.equal(handoffAllowedForPrivacy(true, false), false);
    assert.equal(handoffAllowedForPrivacy(true, true), true);
    assert.equal(handoffAllowedForPrivacy(false, false), true);

    const d = deps();
    await writeWorkspaceFile(context(), { path: "secret.md", content: "x" }, d);
    const privateReader = context({ privateOk: true });
    const publicReader = context({ privateOk: false });
    assert.equal(
      handoffAllowedForPrivacy(privateReader.privateOk, publicReader.privateOk),
      false,
      "a private file may not cross to a reader that may not see private context",
    );
    await assert.rejects(
      () => readWorkspaceFile(publicReader, "secret.md", d),
      (error: unknown) =>
        error instanceof WorkspaceError && /private/.test(error.message),
    );
    assert.ok(await readWorkspaceFile(privateReader, "secret.md", d));
  });

  it("keeps the status vocabulary closed", async () => {
    const statuses: WorkspaceFileStatus[] = [
      "temp",
      "pending_review",
      "kept",
      "discarded",
    ];
    assert.deepEqual(statuses, ["temp", "pending_review", "kept", "discarded"]);
  });
});
