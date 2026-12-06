import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  WorkspaceDisabledError,
  WorkspaceFileTooLargeError,
  WorkspaceUnsupportedMediaError,
  deleteUserWorkspaceFile,
  displayPath,
  listUserWorkspaceFiles,
  readUserWorkspaceFileContent,
  type UserWorkspaceStore,
} from "@/lib/workspace/user-files";
import type { WorkspaceFileRow, WorkspaceStorage } from "@/lib/workspace/service";

/**
 * The user's own workspace files (Phase 6A, step 1).
 *
 * The rules: the caller's rows only, text-like content only, a bounded size,
 * untrusted text, an honest "the workspace is off" answer, and a delete that
 * frees the quota without an approval.
 */

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const FILE = "33333333-3333-4333-8333-333333333333";

const QUERY = { limit: 20, offset: 0 } as const;

/** A workspace row with sane defaults. */
function fileRow(overrides: Partial<WorkspaceFileRow> = {}): WorkspaceFileRow {
  return {
    id: FILE,
    user_id: USER_A,
    path: `${USER_A}/33333333-3333-4333-8333-333333333333/.temp/report.md`,
    created_by_agent: "44444444-4444-4444-8444-444444444444",
    work_task_id: null,
    group_run_id: null,
    run_id: null,
    mime: "text/markdown",
    size: 12,
    content_hash: "abc",
    status: "kept",
    description: "The report",
    private: true,
    deliverable: false,
    expires_at: null,
    created_at: "2026-12-06T10:00:00.000Z",
    updated_at: "2026-12-06T10:00:00.000Z",
    ...overrides,
  };
}

/** An in-memory table that honours the ownership rules. */
function fakeStore(rows: WorkspaceFileRow[] = [fileRow()]) {
  const state = rows.map((row) => ({ ...row }));
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const store: UserWorkspaceStore = {
    async listByUser({ userId, status, limit, offset }) {
      calls.push({ method: "listByUser", args: [{ userId, status, limit, offset }] });
      let found = state.filter((row) => row.user_id === userId);
      if (status) found = found.filter((row) => row.status === status);
      found = [...found].sort((left, right) => right.created_at.localeCompare(left.created_at));
      return found.slice(offset, offset + limit + 1);
    },
    async getById(fileId, userId) {
      calls.push({ method: "getById", args: [fileId, userId] });
      const row = state.find((entry) => entry.id === fileId);
      if (!row || row.user_id !== userId) return null;
      return row;
    },
    async markDiscarded(fileId, userId) {
      calls.push({ method: "markDiscarded", args: [fileId, userId] });
      const row = state.find((entry) => entry.id === fileId);
      if (!row || row.user_id !== userId) return null;
      row.status = "discarded";
      row.expires_at = null;
      return row;
    },
    async sumUserBytes(userId) {
      calls.push({ method: "sumUserBytes", args: [userId] });
      return state
        .filter((row) => row.user_id === userId && ["temp", "pending_review", "kept"].includes(row.status))
        .reduce((total, row) => total + row.size, 0);
    },
  };
  return { store, state, calls };
}

/** An in-memory object store that records every removal. */
function fakeStorage(objects: Record<string, string> = {}) {
  const state = new Map(Object.entries(objects));
  const removed: string[] = [];
  const storage: WorkspaceStorage = {
    async upload() {},
    async download(path) {
      const value = state.get(path);
      if (value === undefined) return null;
      return new TextEncoder().encode(value);
    },
    async remove(path) {
      removed.push(path);
      state.delete(path);
    },
    async copy() {},
  };
  return { storage, removed, state };
}

/** The names of the caller's Bots — the fake never needs a database. */
async function fakeAgentNames(userId: string, agentIds: string[]) {
  const names = new Map<string, string>();
  for (const id of agentIds) names.set(id, `Bot ${id.slice(0, 4)}`);
  void userId;
  return names;
}

const originalBackend = process.env.WORKSPACE_BACKEND;
const originalContentMax = process.env.WORKSPACE_CONTENT_MAX_BYTES;

beforeEach(() => {
  process.env.WORKSPACE_BACKEND = "supabase";
  delete process.env.WORKSPACE_CONTENT_MAX_BYTES;
});

afterEach(() => {
  if (originalBackend === undefined) delete process.env.WORKSPACE_BACKEND;
  else process.env.WORKSPACE_BACKEND = originalBackend;
  if (originalContentMax === undefined) delete process.env.WORKSPACE_CONTENT_MAX_BYTES;
  else process.env.WORKSPACE_CONTENT_MAX_BYTES = originalContentMax;
});

describe("the workspace files list", () => {
  it("shows only the caller's files", async () => {
    const { store } = fakeStore([
      fileRow({ id: FILE }),
      fileRow({ id: "44444444-4444-4444-8444-444444444444", user_id: USER_B }),
    ]);

    const page = await listUserWorkspaceFiles(USER_A, QUERY, { store, agentNames: fakeAgentNames });

    assert.equal(page.enabled, true);
    assert.equal(page.files.length, 1);
    assert.equal(page.files[0]?.id, FILE);
  });

  it("filters by status and bounds the page", async () => {
    const { store } = fakeStore([
      fileRow({ id: FILE, status: "kept" }),
      fileRow({ id: "44444444-4444-4444-8444-444444444444", status: "pending_review" }),
    ]);

    const pending = await listUserWorkspaceFiles(
      USER_A,
      { ...QUERY, status: "pending_review" },
      { store, agentNames: fakeAgentNames },
    );
    assert.deepEqual(
      pending.files.map((file) => file.id),
      ["44444444-4444-4444-8444-444444444444"],
    );

    const page = await listUserWorkspaceFiles(USER_A, { ...QUERY, limit: 1 }, { store, agentNames: fakeAgentNames });
    assert.equal(page.files.length, 1);
    assert.equal(page.hasMore, true);
  });

  it("says so when the workspace is switched off", async () => {
    process.env.WORKSPACE_BACKEND = "";

    const page = await listUserWorkspaceFiles(USER_A, QUERY, {
      store: fakeStore().store,
      agentNames: fakeAgentNames,
    });

    assert.equal(page.enabled, false, "the UI shows nothing rather than an empty list");
    assert.deepEqual(page.files, []);
  });

  it("reports the quota the workspace occupies", async () => {
    const { store } = fakeStore([fileRow({ size: 100 }), fileRow({ id: "55555555-5555-4555-8555-555555555555", size: 50 })]);

    const page = await listUserWorkspaceFiles(USER_A, QUERY, { store, agentNames: fakeAgentNames });

    assert.equal(page.usedBytes, 150);
    assert.ok(page.quotaBytes > 0);
  });
});

describe("the workspace file content", () => {
  it("returns the text as untrusted data", async () => {
    const row = fileRow();
    const { store } = fakeStore([row]);
    const { storage } = fakeStorage({ [row.path]: "# The report\nAll good." });

    const content = await readUserWorkspaceFileContent(USER_A, FILE, { store, storage, agentNames: fakeAgentNames });

    assert.ok(content);
    assert.equal(content.content, "# The report\nAll good.");
    assert.match(content.notice, /Untrusted file content/);
    assert.equal(content.private, true);
  });

  it("answers nothing for a file of another account", async () => {
    const { store } = fakeStore([fileRow({ user_id: USER_B })]);

    const content = await readUserWorkspaceFileContent(USER_A, FILE, {
      store,
      storage: fakeStorage().storage,
    });

    assert.equal(content, null, "another account's file is missing, not forbidden");
  });

  it("refuses a file that is not text-like", async () => {
    const { store } = fakeStore([fileRow({ mime: "application/octet-stream" })]);

    await assert.rejects(
      readUserWorkspaceFileContent(USER_A, FILE, {
        store,
        storage: fakeStorage().storage,
      }),
      WorkspaceUnsupportedMediaError,
    );
  });

  it("refuses a file that is too big to show", async () => {
    process.env.WORKSPACE_CONTENT_MAX_BYTES = "10";
    const { store } = fakeStore([fileRow({ size: 4096 })]);

    await assert.rejects(
      readUserWorkspaceFileContent(USER_A, FILE, {
        store,
        storage: fakeStorage().storage,
      }),
      WorkspaceFileTooLargeError,
    );
  });

  it("refuses everything when the workspace is switched off", async () => {
    process.env.WORKSPACE_BACKEND = "";

    await assert.rejects(
      readUserWorkspaceFileContent(USER_A, FILE, {
        store: fakeStore().store,
        storage: fakeStorage().storage,
      }),
      WorkspaceDisabledError,
    );
  });
});

describe("the workspace file delete", () => {
  it("removes the object and then marks the row discarded", async () => {
    const row = fileRow();
    const { store, state, calls } = fakeStore([row]);
    const { storage, removed } = fakeStorage({ [row.path]: "the report" });

    const result = await deleteUserWorkspaceFile(USER_A, FILE, { store, storage, agentNames: fakeAgentNames });

    assert.equal(result.deleted, true);
    assert.equal(result.alreadyDeleted, false);
    assert.deepEqual(removed, [row.path], "the object goes first");
    assert.equal(state[0]?.status, "discarded");

    const order = calls.map((call) => call.method);
    assert.ok(
      order.indexOf("getById") < order.indexOf("markDiscarded"),
      "the row is only marked after the read",
    );
  });

  it("is idempotent: a file that is already gone answers deleted", async () => {
    const { store, calls } = fakeStore([fileRow({ status: "discarded" })]);
    const { storage, removed } = fakeStorage();

    const result = await deleteUserWorkspaceFile(USER_A, FILE, { store, storage, agentNames: fakeAgentNames });

    assert.equal(result.deleted, true);
    assert.equal(result.alreadyDeleted, true);
    assert.deepEqual(removed, [], "nothing is removed twice");
    assert.equal(
      calls.some((call) => call.method === "markDiscarded"),
      false,
      "the row is not written again",
    );
  });

  it("answers nothing for a file of another account", async () => {
    const { store, calls } = fakeStore([fileRow({ user_id: USER_B })]);
    const { storage, removed } = fakeStorage();

    const result = await deleteUserWorkspaceFile(USER_A, FILE, { store, storage, agentNames: fakeAgentNames });

    assert.equal(result.deleted, false);
    assert.deepEqual(removed, [], "another account's object is never touched");
    assert.equal(
      calls.some((call) => call.method === "markDiscarded"),
      false,
    );
  });

  it("refuses when the workspace is switched off", async () => {
    process.env.WORKSPACE_BACKEND = "";

    await assert.rejects(
      deleteUserWorkspaceFile(USER_A, FILE, {
        store: fakeStore().store,
        storage: fakeStorage().storage,
      }),
      WorkspaceDisabledError,
    );
  });
});

describe("the display path", () => {
  it("shows the path inside the workspace, not the object path", () => {
    assert.equal(displayPath(fileRow()), "report.md");
  });
});
