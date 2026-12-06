import type {
  WorkspaceFile,
  WorkspaceFileContent,
  WorkspaceFilesQuery,
  WorkspaceFilesResponse,
} from "@agent/shared";

import { supabaseAdmin } from "@/lib/supabase/server";
import {
  isAllowedWorkspaceMime,
  workspaceConfig,
  workspaceEnabled,
} from "@/lib/workspace/config";
import { relativeFromObjectPath } from "@/lib/workspace/paths";
import {
  WORKSPACE_UNTRUSTED_NOTICE,
  supabaseWorkspaceStorage,
  type WorkspaceFileRow,
  type WorkspaceFileStatus,
  type WorkspaceStorage,
} from "@/lib/workspace/service";

/**
 * The user's own workspace files (Phase 6A).
 *
 * The run-scoped service (`service.ts`) answers "what did **this run**
 * write"; this module answers "what has **my account** got" — across every
 * task, every run and every Bot. The files screen reads it.
 *
 * The rules:
 *
 * - **own rows only** — every read filters on `user_id`, and a file that is
 *   not the caller's is reported as **missing** (the caller learns nothing
 *   about it);
 * - **text-like only** — the content route refuses a file whose media type
 *   is not text-like (the workspace only writes text-like files, but a row
 *   that was written another way must not be shown as text);
 * - **size-bounded** — a file bigger than the content limit is shown as
 *   metadata only;
 * - **untrusted** — the content comes back with the notice that marks it as
 *   data; it is never instructions and never HTML;
 * - **the workspace may be off** — then the routes say so instead of
 *   pretending there are no files.
 */

/** The columns the user-scoped reads return. */
const FILE_COLUMNS =
  "id, user_id, path, created_by_agent, work_task_id, group_run_id, run_id, mime, size, content_hash, status, description, private, deliverable, expires_at, created_at, updated_at";

/** The statuses that still occupy the user's quota. */
const QUOTA_STATUSES = ["temp", "pending_review", "kept"] as const;

/** The user-scoped table the files screen reads. */
export type UserWorkspaceStore = {
  /** The caller's files, newest first, plus one extra row for the page. */
  listByUser(input: {
    userId: string;
    status?: WorkspaceFileStatus | null;
    limit: number;
    offset: number;
  }): Promise<WorkspaceFileRow[]>;
  /** One file of the caller (null when it is not theirs). */
  getById(fileId: string, userId: string): Promise<WorkspaceFileRow | null>;
  /** Marks a file as discarded (the caller owns it). */
  markDiscarded(fileId: string, userId: string): Promise<WorkspaceFileRow | null>;
  /** The bytes the caller's workspace occupies. */
  sumUserBytes(userId: string): Promise<number>;
};

/** The Supabase-backed table (the service role bypasses RLS). */
export const supabaseUserWorkspaceStore: UserWorkspaceStore = {
  async listByUser({ userId, status, limit, offset }) {
    let query = supabaseAdmin()
      .from("workspace_files")
      .select(FILE_COLUMNS)
      .eq("user_id", userId);
    if (status) query = query.eq("status", status);

    const { data, error } = await query
      .order("created_at", { ascending: false })
      .range(offset, offset + limit);
    if (error) {
      throw new Error(`Could not list the workspace files: ${error.message}`);
    }
    return (data ?? []) as WorkspaceFileRow[];
  },

  async getById(fileId, userId) {
    const { data } = await supabaseAdmin()
      .from("workspace_files")
      .select(FILE_COLUMNS)
      .eq("id", fileId)
      .eq("user_id", userId)
      .maybeSingle();
    return (data as WorkspaceFileRow | null) ?? null;
  },

  async markDiscarded(fileId, userId) {
    const { data, error } = await supabaseAdmin()
      .from("workspace_files")
      .update({ status: "discarded", expires_at: null })
      .eq("id", fileId)
      .eq("user_id", userId)
      .select(FILE_COLUMNS)
      .maybeSingle();
    if (error) {
      throw new Error(`Could not mark the workspace file as discarded: ${error.message}`);
    }
    return (data as WorkspaceFileRow | null) ?? null;
  },

  async sumUserBytes(userId) {
    const { data, error } = await supabaseAdmin()
      .from("workspace_files")
      .select("size")
      .eq("user_id", userId)
      .in("status", QUOTA_STATUSES as unknown as string[]);
    if (error) {
      throw new Error(`Could not read the workspace usage: ${error.message}`);
    }
    return (data ?? []).reduce(
      (total, row) => total + Number((row as { size: number }).size ?? 0),
      0,
    );
  },
};

/** The collaborators of the user-scoped workspace (injected in the tests). */
export type UserWorkspaceDeps = {
  store?: UserWorkspaceStore;
  storage?: WorkspaceStorage;
  /**
   * Resolves the names of the Bots that wrote the files (the files screen
   * shows "written by <Bot>").
   */
  agentNames?: (userId: string, agentIds: string[]) => Promise<Map<string, string>>;
};

/** The names of the caller's Bots (the service role, filtered by owner). */
export async function supabaseAgentNames(
  userId: string,
  agentIds: string[],
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (agentIds.length === 0) return names;
  const { data } = await supabaseAdmin()
    .from("agents")
    .select("id, name")
    .eq("user_id", userId)
    .in("id", agentIds);
  for (const row of (data ?? []) as Array<{ id: string; name: string }>) {
    names.set(row.id, row.name);
  }
  return names;
}

/** The workspace is switched off. */
export class WorkspaceDisabledError extends Error {
  constructor() {
    super("The workspace is switched off — there are no workspace files.");
    this.name = "WorkspaceDisabledError";
  }
}

/** The file's media type is not text-like, so it is never shown as text. */
export class WorkspaceUnsupportedMediaError extends Error {
  constructor(readonly mime: string) {
    super(`The file is a "${mime}" — only text-like files can be shown as text.`);
    this.name = "WorkspaceUnsupportedMediaError";
  }
}

/** The file is too big to show. */
export class WorkspaceFileTooLargeError extends Error {
  constructor(
    readonly size: number,
    readonly limit: number,
  ) {
    super(
      `The file is ${size} bytes — only files up to ${limit} bytes can be shown as text.`,
    );
    this.name = "WorkspaceFileTooLargeError";
  }
}

/** The path a file is shown under (the path inside its workspace). */
export function displayPath(row: WorkspaceFileRow): string {
  return relativeFromObjectPath(row.path) ?? row.path.split("/").pop() ?? row.path;
}

/** One file, as the files screen shows it. */
export function toWorkspaceFile(
  row: WorkspaceFileRow,
  authorName: string | null,
): WorkspaceFile {
  return {
    id: row.id,
    path: displayPath(row),
    authorAgentId: row.created_by_agent,
    authorName,
    mime: row.mime,
    size: row.size,
    status: row.status,
    description: row.description,
    private: row.private,
    deliverable: row.deliverable,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

/**
 * `GET /api/workspace/files` — the caller's files.
 *
 * When the workspace is switched off the answer says so (`enabled: false`)
 * and carries no files — the app then shows nothing rather than an empty
 * list that looks like "the Bot wrote nothing".
 */
export async function listUserWorkspaceFiles(
  userId: string,
  query: WorkspaceFilesQuery,
  deps: UserWorkspaceDeps = {},
): Promise<WorkspaceFilesResponse> {
  const config = workspaceConfig();
  if (!workspaceEnabled()) {
    return {
      enabled: false,
      files: [],
      limit: query.limit,
      offset: query.offset,
      hasMore: false,
      usedBytes: 0,
      quotaBytes: config.userQuotaBytes,
    };
  }

  const store = deps.store ?? supabaseUserWorkspaceStore;
  const rows = await store.listByUser({
    userId,
    status: query.status ?? null,
    limit: query.limit,
    offset: query.offset,
  });

  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;

  // The name of the Bot that wrote each file (null once the Bot is deleted).
  const agentIds = [...new Set(page.map((row) => row.created_by_agent).filter((id): id is string => Boolean(id)))];
  const names = await (deps.agentNames ?? supabaseAgentNames)(userId, agentIds);

  const usedBytes = await store.sumUserBytes(userId);

  return {
    enabled: true,
    files: page.map((row) =>
      toWorkspaceFile(
        row,
        row.created_by_agent ? (names.get(row.created_by_agent) ?? null) : null,
      ),
    ),
    limit: query.limit,
    offset: query.offset,
    hasMore,
    usedBytes,
    quotaBytes: config.userQuotaBytes,
  };
}

/**
 * `GET /api/workspace/files/:id/content` — the file's text.
 *
 * The file must be the caller's: a file of another account is reported as
 * **missing**, never as "forbidden" — the caller learns nothing about it.
 *
 * The `private` flag inherits the writer's privacy context: it restricts
 * what a **run** may read (a group member that may not see private context),
 * never what the **owner** may see. The owner is the one the file belongs
 * to; the flag travels with the answer so the app can label it.
 */
export async function readUserWorkspaceFileContent(
  userId: string,
  fileId: string,
  deps: UserWorkspaceDeps = {},
): Promise<WorkspaceFileContent | null> {
  if (!workspaceEnabled()) throw new WorkspaceDisabledError();

  const store = deps.store ?? supabaseUserWorkspaceStore;
  const storage = deps.storage ?? supabaseWorkspaceStorage;
  const config = workspaceConfig();

  const row = await store.getById(fileId, userId);
  if (!row) return null;
  if (row.status === "discarded") return null;

  if (!isAllowedWorkspaceMime(row.mime)) {
    throw new WorkspaceUnsupportedMediaError(row.mime);
  }
  if (row.size > config.contentMaxBytes) {
    throw new WorkspaceFileTooLargeError(row.size, config.contentMaxBytes);
  }

  const bytes = await storage.download(row.path);
  if (!bytes) {
    throw new Error("The file is recorded but its content is missing — it may have expired.");
  }

  return {
    id: row.id,
    path: displayPath(row),
    mime: row.mime,
    size: row.size,
    content_hash: row.content_hash,
    content: new TextDecoder().decode(bytes),
    notice: WORKSPACE_UNTRUSTED_NOTICE,
    private: row.private,
  };
}

/**
 * `DELETE /api/workspace/files/:id` — the user throws a file away.
 *
 * The order is the one the phase requires: **the object goes first, then the
 * row says `discarded`**. A crash between the two leaves a row that points at
 * a missing object — the next delete (or the purge) finishes the job.
 *
 * The delete needs **no approval**: it frees the user's own quota, it can
 * never touch anybody else's file, and it is idempotent — deleting a file
 * that is already gone answers "deleted" without writing anything.
 */
export async function deleteUserWorkspaceFile(
  userId: string,
  fileId: string,
  deps: UserWorkspaceDeps = {},
): Promise<{ deleted: boolean; alreadyDeleted: boolean }> {
  if (!workspaceEnabled()) throw new WorkspaceDisabledError();

  const store = deps.store ?? supabaseUserWorkspaceStore;
  const storage = deps.storage ?? supabaseWorkspaceStorage;

  const row = await store.getById(fileId, userId);
  if (!row) {
    // A file that is not the caller's is reported as missing — the caller
    // learns nothing about it.
    return { deleted: false, alreadyDeleted: false };
  }
  if (row.status === "discarded") {
    return { deleted: true, alreadyDeleted: true };
  }

  await storage.remove(row.path);
  await store.markDiscarded(fileId, userId);
  return { deleted: true, alreadyDeleted: false };
}
