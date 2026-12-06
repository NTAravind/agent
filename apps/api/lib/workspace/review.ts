import { randomUUID } from "node:crypto";

import { interrupt } from "@langchain/langgraph";

import { APPROVAL_TTL_MS } from "@/lib/approvals";
import { approvalInputDigest } from "@/lib/approval-digest";
import {
  approvedCallsOf,
  effectiveBatchItemStatus,
  summarizeBatch,
  supabaseApprovalBatchStore,
  type ApprovalBatchStore,
  type BatchApprovalRow,
  type BatchRowInsert,
  type BatchSummary,
} from "@/lib/agent/approval-batch";
import { updateRun } from "@/lib/agent/runs";
import type { ToolCallInfo } from "@/lib/agent/tools";
import { workspaceEnabled } from "@/lib/workspace/config";
import { relativeFromObjectPath } from "@/lib/workspace/paths";
import {
  discardWorkspaceFile,
  listPendingReviewFiles,
  markFilesPendingReview,
  resolveWorkspaceContext,
  type WorkspaceContext,
  type WorkspaceDeps,
  type WorkspaceFileRow,
} from "@/lib/workspace/service";
import {
  WORKSPACE_KEEP_TOOL,
  WorkspaceKeepArgsSchema,
  type WorkspaceKeepArgs,
} from "@/lib/workspace/tools";

/**
 * The Review Files decision (Phase 5A, step 4).
 *
 * At the end of a run the files it wrote are offered to the user on **one**
 * card: one item per file, each item an approval row whose tool is
 * `workspace_keep_file`. The user approves (keep) or denies (discard) each
 * file; the approval machinery of Phase 3B does the rest — the same table,
 * the same batch card, the same digest binding, the same expiry.
 *
 * The rules this module owns:
 *
 * - **one batch per end of run** — the rows share one `batch_id`, and
 *   raising them twice returns the same batch (a retry never duplicates a
 *   card);
 * - **the args are exact** — `{ path, size, mime, description, content_hash }`,
 *   the same values the card shows. The author is **not** in the args: it
 *   rides in the row's server-written reason, so the executed call is the
 *   approved call;
 * - **the keep is a gated sensitive action** — the approved row is what
 *   authorizes the keep, which then runs through the shared
 *   `tool_gate → tool_exec` on the parent;
 * - **deny and expiry are discards** — the object goes, the row says
 *   `discarded`;
 * - **unattended runs never park** — a routine-fired run has nobody to ask,
 *   so its files stay `pending_review` and expire with the TTL.
 */

/** The tool the Review Files decision executes. */
export { WORKSPACE_KEEP_TOOL };

/** One file as the review card shows it. */
export type ReviewFile = {
  /** The relative path inside the workspace. */
  path: string;
  /** The size in bytes. */
  size: number;
  /** The media type. */
  mime: string;
  /** What the file is for. */
  description: string;
  /** The sha256 of the bytes. */
  content_hash: string;
  /** Who wrote it (the server knows — the model never chooses it). */
  author: string;
  /** Whether the file is the result the user asked for. */
  deliverable: boolean;
};

/**
 * The review rows of one batch — one per file.
 *
 * The args are exactly the five fields the card shows. The author rides in
 * the reason (server-written), so the args stay exactly what the user
 * approved.
 */
export function buildReviewRows(input: {
  batchId: string;
  runId: string;
  userId: string;
  files: readonly ReviewFile[];
  now?: Date;
  ttlMs?: number;
}): BatchRowInsert[] {
  const now = input.now ?? new Date();
  const expiresAt = new Date(
    now.getTime() + (input.ttlMs ?? APPROVAL_TTL_MS),
  ).toISOString();
  return input.files.map((file, index) => {
    const args: WorkspaceKeepArgs = {
      path: file.path,
      size: file.size,
      mime: file.mime,
      description: file.description,
      content_hash: file.content_hash,
    };
    return {
      id: randomUUID(),
      user_id: input.userId,
      run_id: input.runId,
      tool_name: WORKSPACE_KEEP_TOOL,
      args,
      args_digest: approvalInputDigest(args),
      reason: file.author ? `Written by ${file.author}` : "Written by an agent",
      status: "pending" as const,
      batch_id: input.batchId,
      expires_at: expiresAt,
      // Stamped in card order: the deliverables come first.
      created_at: new Date(now.getTime() + index).toISOString(),
      flagged: false,
      flags: [],
    };
  });
}

/** The result of raising (or finding) the review batch. */
export type ReviewBatch = {
  batchId: string | null;
  rows: BatchApprovalRow[];
  summary: BatchSummary;
  created: boolean;
};

/**
 * Raises the run's review batch — or finds the one that already exists.
 *
 * Idempotent: the run's review batch is read first, so a re-entered node (a
 * retry, a resume) reuses the existing rows and never raises a second card.
 * Every row is one statement, so a partial batch can never be decided.
 */
export async function raiseReviewBatch(input: {
  runId: string;
  userId: string;
  files: readonly ReviewFile[];
  store?: ApprovalBatchStore;
  now?: Date;
  ttlMs?: number;
}): Promise<ReviewBatch> {
  const store = input.store ?? supabaseApprovalBatchStore;
  const now = input.now ?? new Date();

  const existing = (await store.findRunReviewBatch?.(input.runId)) ?? [];
  if (existing.length > 0) {
    return {
      batchId: existing[0]!.batch_id,
      rows: existing,
      summary: summarizeBatch(existing, now),
      created: false,
    };
  }
  if (input.files.length === 0) {
    return {
      batchId: null,
      rows: [],
      summary: summarizeBatch([], now),
      created: false,
    };
  }

  const batchId = randomUUID();
  const rows = buildReviewRows({
    batchId,
    runId: input.runId,
    userId: input.userId,
    files: input.files,
    now,
    ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
  });
  await store.insertBatch(rows);

  return {
    batchId,
    rows: rows as unknown as BatchApprovalRow[],
    summary: summarizeBatch(rows, now),
    created: true,
  };
}

/**
 * The decisions of a decided review batch: the calls to keep and the paths
 * to discard.
 *
 * The keep calls carry the **exact stored args** — so the digest the gate
 * resolves is the digest the user approved — and the approval id the exec
 * node consumes after the effect. A denied or expired row is a discard.
 */
export function reviewDecisions(
  rows: readonly BatchApprovalRow[],
  now: Date = new Date(),
): {
  keep: ToolCallInfo[];
  discard: string[];
} {
  const keep = approvedCallsOf(rows).map((call) => ({
    ...call,
    // The server raised this call — only the server may call the keep.
    server: true,
  }));
  const discard: string[] = [];
  for (const row of rows) {
    const status = effectiveBatchItemStatus(row, now);
    if (status === "approved") continue;
    if (status === "denied" || status === "expired") {
      const parsed = WorkspaceKeepArgsSchema.safeParse(row.args);
      if (parsed.success) discard.push(parsed.data.path);
    }
  }
  return { keep, discard };
}

/** The files of a workspace as the review card shows them. */
export function reviewFilesOf(
  rows: readonly WorkspaceFileRow[],
  /** The agent id → the agent's name (the card shows names, never ids). */
  names?: ReadonlyMap<string, string>,
): ReviewFile[] {
  return rows.map((row) => {
    const id = row.created_by_agent;
    return {
      path: relativeFromObjectPath(row.path) ?? row.path,
      size: row.size,
      mime: row.mime,
      description: row.description ?? "",
      content_hash: row.content_hash,
      author: (id && names?.get(id)) || id || "",
      deliverable: row.deliverable,
    };
  });
}

/** What the review node reports back to the graph. */
export type ReviewFilesResult = {
  /** The approved keep calls — they run through the shared gate + exec. */
  pendingCalls: ToolCallInfo[];
  /** The files that were discarded (denied or expired). */
  discarded: string[];
  /** The files that are kept (approved). */
  kept: string[];
  /** The files that wait for a review nobody will give (unattended). */
  pending: ReviewFile[];
  /** True when there was nothing to review. */
  empty: boolean;
};

/** The collaborators of the review node (injected in the tests). */
export type ReviewFilesDeps = {
  /** Parks the run (default: the run writer). */
  parkRun?: (runId: string) => Promise<void>;
  /** Graph interrupt (default: LangGraph's). */
  interrupt?: (value: unknown) => unknown;
  /** One "review these files" push for the batch (default: notifications). */
  notify?: (input: {
    userId: string;
    runId: string;
    batchId: string;
    items: number;
  }) => Promise<void>;
  /** The approval batch store (default: Supabase). */
  store?: ApprovalBatchStore;
  /** The workspace service (default: Supabase). */
  workspace?: WorkspaceDeps;
  /** The run was fired by a routine: never park. */
  unattended?: boolean;
  now?: Date;
};

/** The result of a review node that had nothing to do. */
const EMPTY_REVIEW: ReviewFilesResult = {
  pendingCalls: [],
  discarded: [],
  kept: [],
  pending: [],
  empty: true,
};

/**
 * The names of the agents that wrote the files.
 *
 * Best-effort: a failure returns an empty map, and the card then shows the
 * agent id instead of a name — never a broken card.
 */
async function loadAuthorNames(
  ids: readonly (string | null)[],
  userId: string,
): Promise<Map<string, string>> {
  const unique = ids.filter((id): id is string => Boolean(id));
  if (unique.length === 0) return new Map();
  try {
    const { loadAgentSummaries } = await import("@/lib/agents");
    const summaries = await loadAgentSummaries(unique, userId);
    const names = new Map<string, string>();
    for (const [id, summary] of summaries) names.set(id, summary.name);
    return names;
  } catch {
    return new Map();
  }
}

/**
 * The review node: the end of a run's files, offered to the user.
 *
 * - the workspace switched off, or the run is not the top of its own
 *   workspace tree → nothing to do (the root of the tree raises the card);
 * - no files → nothing to do;
 * - an **unattended** run (a routine) never parks: its files stay
 *   `pending_review`, are listed in the run result and expire with the TTL;
 * - otherwise the batch is raised and the run parks. On the resume the rows
 *   are read again: the approved files become the keep calls (they run
 *   through the shared gate and executor on the parent), the denied and the
 *   expired ones are discarded.
 */
export async function runReviewFiles(input: {
  runId: string;
  userId: string;
  deps?: ReviewFilesDeps;
}): Promise<ReviewFilesResult> {
  const deps = input.deps ?? {};
  const workspaceDeps = deps.workspace ?? {};
  const now = deps.now ?? new Date();

  if (!workspaceEnabled()) return EMPTY_REVIEW;

  const context = await resolveWorkspaceContext(input.runId, workspaceDeps);
  if (!context) return EMPTY_REVIEW;
  // Only the top of the tree raises the card: a delegated child writes into
  // the root's workspace, and the root reviews what the whole tree wrote.
  if (context.rootRunId !== context.runId) return EMPTY_REVIEW;

  const files = await listPendingReviewFiles(context, workspaceDeps);
  if (files.length === 0) return EMPTY_REVIEW;

  // The files wait for a decision from here on: they are marked, so the user
  // (and the run result) can tell "waiting for a review" from "merely
  // temporary". A file that is already waiting is left alone.
  await markFilesPendingReview(
    context,
    files.map((row) => relativeFromObjectPath(row.path) ?? row.path),
    workspaceDeps,
  ).catch(() => []);

  if (deps.unattended) {
    // Nobody can answer: the files wait for the TTL and are then purged.
    // They are listed in the run result so the user still finds them.
    return {
      pendingCalls: [],
      discarded: [],
      kept: [],
      pending: reviewFilesOf(files, await loadAuthorNames(
        files.map((row) => row.created_by_agent),
        input.userId,
      )),
      empty: false,
    };
  }

  const store = deps.store ?? supabaseApprovalBatchStore;
  const parkRun =
    deps.parkRun ?? ((runId: string) => updateRun(runId, { status: "awaiting_approval" }));
  const interruptFn = deps.interrupt ?? ((value: unknown) => interrupt(value));

  // The card shows the **names** of the agents that wrote the files, not
  // their ids. Best-effort: an agent that cannot be read keeps its id, and
  // the card is never blocked by a missing name.
  const names = await loadAuthorNames(
    files.map((row) => row.created_by_agent),
    input.userId,
  );

  for (;;) {
    const batch = await raiseReviewBatch({
      runId: input.runId,
      userId: input.userId,
      files: reviewFilesOf(files, names),
      store,
      now,
    });
    if (!batch.batchId) return EMPTY_REVIEW;

    if (batch.summary.decided) {
      const { keep, discard } = reviewDecisions(batch.rows, now);
      // A denied or expired file goes: the object is removed and the row
      // says `discarded`. The keep itself runs through the shared tool round.
      for (const path of discard) {
        await discardWorkspaceFile(context, { path }, workspaceDeps).catch(() => {});
      }
      return {
        pendingCalls: keep,
        discarded: discard,
        kept: keep.map((call) => String((call.args as WorkspaceKeepArgs).path)),
        pending: [],
        empty: false,
      };
    }

    // Undecided: park the run on the batch. Pass 1 throws here (the run
    // parks); a later pass has a resume value, returns, and re-reads the
    // rows at the top of this loop.
    await parkRun(input.runId);
    if (batch.created && deps.notify) {
      try {
        await deps.notify({
          userId: input.userId,
          runId: input.runId,
          batchId: batch.batchId,
          items: batch.summary.total,
        });
      } catch (error) {
        console.warn("[workspace] could not send the review push:", error);
      }
    }
    interruptFn({ batchId: batch.batchId });
  }
}

export type { WorkspaceContext };
