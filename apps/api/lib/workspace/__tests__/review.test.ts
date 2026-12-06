import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { approvalInputDigest } from "@/lib/approval-digest";
import {
  buildReviewRows,
  raiseReviewBatch,
  reviewDecisions,
  reviewFilesOf,
  runReviewFiles,
  type ReviewFile,
} from "@/lib/workspace/review";
import { WORKSPACE_KEEP_TOOL } from "@/lib/workspace/tools";
import {
  writeWorkspaceFile,
  type WorkspaceContext,
  type WorkspaceFileRow,
  type WorkspaceStorage,
  type WorkspaceStore,
} from "@/lib/workspace/service";
import type {
  ApprovalBatchStore,
  BatchApprovalRow,
  BatchRowInsert,
} from "@/lib/agent/approval-batch";

/**
 * The Review Files decision (Phase 5A, step 4).
 *
 * The rules this file pins down:
 *
 * - the args of a keep are exactly the five fields the card shows, and the
 *   author rides in the server-written reason — never in the args;
 * - one batch per end of run: raising it twice never duplicates the card;
 * - approve = keep, deny = discard, expiry = discard;
 * - a delegated child never raises the card — the root of the tree does;
 * - an unattended run never parks: its files wait for the TTL;
 * - the keep is the server's own call: a model may never make it.
 */

const USER = "11111111-1111-4111-8111-111111111111";
const ROOT = { userId: USER, rootId: "root-1" };

const original = process.env.WORKSPACE_BACKEND;

afterEach(() => {
  if (original === undefined) delete process.env.WORKSPACE_BACKEND;
  else process.env.WORKSPACE_BACKEND = original;
});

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
function fakeStorage(): WorkspaceStorage & { objects: Map<string, Uint8Array> } {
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

/** An in-memory approvals table with the same rules as the real one. */
function fakeBatchStore(): ApprovalBatchStore & { rows: BatchApprovalRow[] } {
  const rows: BatchApprovalRow[] = [];
  return {
    rows,
    async findRunBatch(runId) {
      const mine = rows.filter((row) => row.run_id === runId);
      const batchId = mine[0]?.batch_id;
      return batchId ? mine.filter((row) => row.batch_id === batchId) : [];
    },
    async findRunBatches(runId) {
      return rows.filter((row) => row.run_id === runId);
    },
    async findRunReviewBatch(runId) {
      const mine = rows.filter(
        (row) => row.run_id === runId && row.tool_name === WORKSPACE_KEEP_TOOL,
      );
      const batchId = mine[0]?.batch_id;
      return batchId ? mine.filter((row) => row.batch_id === batchId) : [];
    },
    async insertBatch(newRows: BatchRowInsert[]) {
      for (const row of newRows) {
        rows.push({ ...row } as unknown as BatchApprovalRow);
      }
    },
    async loadScopeProposals() {
      return [];
    },
    async loadScopeTargets() {
      return [];
    },
  };
}

function file(overrides: Partial<ReviewFile> = {}): ReviewFile {
  return {
    path: "report.md",
    size: 12,
    mime: "text/markdown",
    description: "The report the user asked for",
    content_hash: "abc123",
    author: "agent-1",
    deliverable: false,
    ...overrides,
  };
}

describe("the review rows", () => {
  it("carry exactly the five fields the card shows", () => {
    const rows = buildReviewRows({
      batchId: "batch-1",
      runId: "run-1",
      userId: USER,
      files: [file()],
    });
    assert.equal(rows.length, 1);
    const args = rows[0]!.args as Record<string, unknown>;
    assert.deepEqual(Object.keys(args).sort(), [
      "content_hash",
      "description",
      "mime",
      "path",
      "size",
    ]);
    assert.equal(args.path, "report.md");
    assert.equal(args.size, 12);
  });

  it("keep the author out of the args — it rides in the server-written reason", () => {
    const rows = buildReviewRows({
      batchId: "batch-1",
      runId: "run-1",
      userId: USER,
      files: [file({ author: "Researcher" })],
    });
    assert.equal(rows[0]!.reason, "Written by Researcher");
    assert.ok(!("author" in (rows[0]!.args as object)));
  });

  it("bind the args to the digest the gate will resolve", () => {
    const rows = buildReviewRows({
      batchId: "batch-1",
      runId: "run-1",
      userId: USER,
      files: [file()],
    });
    assert.equal(rows[0]!.args_digest, approvalInputDigest(rows[0]!.args));
    assert.equal(rows[0]!.tool_name, WORKSPACE_KEEP_TOOL);
  });

  it("stamp the deliverables first", () => {
    const rows = buildReviewRows({
      batchId: "batch-1",
      runId: "run-1",
      userId: USER,
      files: [file({ path: "a.md" }), file({ path: "b.md", deliverable: true })],
      now: new Date("2026-01-01T00:00:00.000Z"),
    });
    assert.ok(
      rows[0]!.created_at < rows[1]!.created_at,
      "the card order is the row order",
    );
  });
});

describe("raising the review batch", () => {
  it("is idempotent: a second raise returns the same batch", async () => {
    const store = fakeBatchStore();
    const first = await raiseReviewBatch({
      runId: "run-1",
      userId: USER,
      files: [file()],
      store,
    });
    const second = await raiseReviewBatch({
      runId: "run-1",
      userId: USER,
      files: [file()],
      store,
    });
    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(second.batchId, first.batchId);
    assert.equal(store.rows.length, 1, "one card, one row");
  });

  it("raises nothing when there is no file", async () => {
    const store = fakeBatchStore();
    const batch = await raiseReviewBatch({
      runId: "run-1",
      userId: USER,
      files: [],
      store,
    });
    assert.equal(batch.batchId, null);
    assert.equal(store.rows.length, 0);
  });
});

describe("the decisions of a review batch", () => {
  const now = new Date("2026-01-01T00:00:00.000Z");

  it("turn an approval into a keep the server may execute", () => {
    const rows = buildReviewRows({
      batchId: "batch-1",
      runId: "run-1",
      userId: USER,
      files: [file()],
      now,
    });
    const decided = rows.map((row) => ({
      ...(row as unknown as BatchApprovalRow),
      status: "approved" as const,
    }));
    const { keep, discard } = reviewDecisions(decided, now);
    assert.equal(keep.length, 1);
    assert.equal(keep[0]!.name, WORKSPACE_KEEP_TOOL);
    assert.equal(keep[0]!.server, true, "only the server may call the keep");
    assert.equal((keep[0]!.args as { path: string }).path, "report.md");
    assert.deepEqual(discard, []);
  });

  it("turn a denial into a discard", () => {
    const rows = buildReviewRows({
      batchId: "batch-1",
      runId: "run-1",
      userId: USER,
      files: [file()],
      now,
    });
    const decided = rows.map((row) => ({
      ...(row as unknown as BatchApprovalRow),
      status: "denied" as const,
    }));
    const { keep, discard } = reviewDecisions(decided, now);
    assert.equal(keep.length, 0);
    assert.deepEqual(discard, ["report.md"]);
  });

  it("turn an expiry into a discard", () => {
    const rows = buildReviewRows({
      batchId: "batch-1",
      runId: "run-1",
      userId: USER,
      files: [file()],
      now,
    });
    const decided = rows.map((row) => ({
      ...(row as unknown as BatchApprovalRow),
      status: "pending" as const,
      expires_at: "2025-12-31T00:00:00.000Z",
    }));
    const { keep, discard } = reviewDecisions(decided, now);
    assert.equal(keep.length, 0);
    assert.deepEqual(discard, ["report.md"]);
  });
});

describe("the review node", () => {
  function setup(options: { rootRunId?: string } = {}) {
    const store = fakeStore();
    const storage = fakeStorage();
    const batches = fakeBatchStore();
    const ctx = context(
      options.rootRunId ? { rootRunId: options.rootRunId } : {},
    );
    return {
      store,
      storage,
      batches,
      ctx,
      workspace: {
        store,
        storage,
        now: () => new Date("2026-01-01T00:00:00.000Z"),
        context: async () => ctx,
      },
    };
  }

  it("does nothing when the workspace is switched off", async () => {
    delete process.env.WORKSPACE_BACKEND;
    const d = setup();
    await writeWorkspaceFile(d.ctx, { path: "a.md", content: "a" }, d.workspace);
    const result = await runReviewFiles({
      runId: "run-1",
      userId: USER,
      deps: { workspace: d.workspace, store: d.batches },
    });
    assert.equal(result.empty, true);
    assert.equal(d.batches.rows.length, 0, "no card, no row");
  });

  it("does nothing when the run is not the top of its own tree", async () => {
    process.env.WORKSPACE_BACKEND = "supabase";
    const d = setup({ rootRunId: "root-run" });
    await writeWorkspaceFile(d.ctx, { path: "a.md", content: "a" }, d.workspace);
    const result = await runReviewFiles({
      runId: "run-1",
      userId: USER,
      deps: { workspace: d.workspace, store: d.batches },
    });
    assert.equal(result.empty, true);
    assert.equal(d.batches.rows.length, 0, "a child never raises the card");
  });

  it("does nothing when the run wrote no file", async () => {
    process.env.WORKSPACE_BACKEND = "supabase";
    const d = setup();
    const result = await runReviewFiles({
      runId: "run-1",
      userId: USER,
      deps: { workspace: d.workspace, store: d.batches },
    });
    assert.equal(result.empty, true);
  });

  it("never parks an unattended run: the files wait for the TTL", async () => {
    process.env.WORKSPACE_BACKEND = "supabase";
    const d = setup();
    await writeWorkspaceFile(d.ctx, { path: "a.md", content: "a" }, d.workspace);
    let parked = false;
    const result = await runReviewFiles({
      runId: "run-1",
      userId: USER,
      deps: {
        workspace: d.workspace,
        store: d.batches,
        unattended: true,
        parkRun: async () => {
          parked = true;
        },
        interrupt: () => {
          throw new Error("an unattended run must never interrupt");
        },
      },
    });
    assert.equal(parked, false);
    assert.equal(result.empty, false);
    assert.equal(result.pending.length, 1);
    assert.equal(result.pending[0]!.path, "a.md");
    assert.equal(d.batches.rows.length, 0, "no card, no row");
    assert.equal(d.store.rows[0]!.status, "pending_review");
  });

  it("raises one card and parks the run", async () => {
    process.env.WORKSPACE_BACKEND = "supabase";
    const d = setup();
    await writeWorkspaceFile(d.ctx, { path: "a.md", content: "a" }, d.workspace);
    const parked: string[] = [];
    const notified: string[] = [];
    let interrupted = false;

    // The first pass parks: the interrupt throws, exactly as LangGraph's does.
    await assert.rejects(
      () =>
        runReviewFiles({
          runId: "run-1",
          userId: USER,
          deps: {
            workspace: d.workspace,
            store: d.batches,
            parkRun: async (runId) => {
              parked.push(runId);
            },
            notify: async ({ batchId }) => {
              notified.push(batchId);
            },
            interrupt: () => {
              interrupted = true;
              throw new Error("parked");
            },
          },
        }),
      /parked/,
    );
    assert.equal(interrupted, true);
    assert.deepEqual(parked, ["run-1"]);
    assert.equal(notified.length, 1, "one push for the whole card");
    assert.equal(d.batches.rows.length, 1, "one row for the one file");
    assert.equal(d.batches.rows[0]!.tool_name, WORKSPACE_KEEP_TOOL);
    assert.equal(d.store.rows[0]!.status, "pending_review");
  });

  it("keeps the approved file and discards the denied one on the resume", async () => {
    process.env.WORKSPACE_BACKEND = "supabase";
    const d = setup();
    await writeWorkspaceFile(d.ctx, { path: "a.md", content: "a" }, d.workspace);
    await writeWorkspaceFile(d.ctx, { path: "b.md", content: "b" }, d.workspace);

    // The first pass raises the card and parks.
    await assert.rejects(
      () =>
        runReviewFiles({
          runId: "run-1",
          userId: USER,
          deps: {
            workspace: d.workspace,
            store: d.batches,
            parkRun: async () => {},
            interrupt: () => {
              throw new Error("parked");
            },
          },
        }),
      /parked/,
    );
    assert.equal(d.batches.rows.length, 2);

    // The user decides: the first file is kept, the second is denied.
    d.batches.rows[0]!.status = "approved";
    d.batches.rows[1]!.status = "denied";

    const result = await runReviewFiles({
      runId: "run-1",
      userId: USER,
      deps: {
        workspace: d.workspace,
        store: d.batches,
        parkRun: async () => {
          throw new Error("a decided batch must not park again");
        },
        interrupt: () => {
          throw new Error("a decided batch must not interrupt again");
        },
      },
    });

    assert.equal(result.pendingCalls.length, 1);
    assert.equal(result.pendingCalls[0]!.server, true);
    assert.equal(
      (result.pendingCalls[0]!.args as { path: string }).path,
      "a.md",
      "the approved file is the one to keep",
    );
    assert.deepEqual(result.discarded, ["b.md"]);
    assert.deepEqual(result.kept, ["a.md"]);
    // The denied file is gone: the object and the row.
    const denied = d.store.rows.find((row) => row.path.endsWith("b.md"))!;
    assert.equal(denied.status, "discarded");
    assert.ok(
      !d.storage.objects.has(`${USER}/root-1/.temp/b.md`),
      "the discarded object is removed",
    );
  });

  it("reads the files of the workspace as the card shows them", () => {
    const rows = reviewFilesOf([
      {
        id: "file-1",
        user_id: USER,
        path: `${USER}/root-1/.temp/research/report.md`,
        created_by_agent: "agent-1",
        work_task_id: "root-1",
        group_run_id: "run-1",
        run_id: "run-1",
        mime: "text/markdown",
        size: 42,
        content_hash: "hash",
        status: "temp",
        description: "The report",
        private: true,
        deliverable: true,
        expires_at: null,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      },
    ]);
    assert.equal(rows[0]!.path, "research/report.md");
    assert.equal(rows[0]!.author, "agent-1");
    assert.equal(rows[0]!.description, "The report");
    assert.equal(rows[0]!.deliverable, true);
  });
});
