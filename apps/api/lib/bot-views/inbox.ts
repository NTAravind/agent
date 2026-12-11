import {
  type ApprovalInboxEntry,
  type ApprovalsInbox,
  type ApprovalsInboxQuery,
  type BotRef,
} from "@agent/shared";

import { buildBatchView } from "@/lib/agent/approval-batch";
import { supabaseBotViewStore } from "@/lib/bot-views/store";
import type { BotViewApproval, BotViewStore } from "@/lib/bot-views/types";
import { loadBotRefs } from "@/lib/bot-views/work-tasks";

/**
 * The global approvals inbox (Phase 6A, Q16).
 *
 * One place where **every** pending approval of the user waits — across all
 * Bots, all runs and all batches. The inbox adds **no** decision logic of its
 * own: a batch entry carries the very `BatchView` the existing batch card
 * renders, and a single entry carries the stored row. The decisions leave
 * through the **existing** routes (`POST /api/approvals/:id` and
 * `POST /api/approvals/batch/:batchId`).
 *
 * The entries are sorted by **urgency**: the soonest expiry first. A forgotten
 * approval is a denial, so the one that is about to expire must be the one the
 * user sees first.
 */

/**
 * How many pending rows the inbox reads.
 *
 * A batch is one entry with many rows, so the row bound has to be generous
 * enough not to cut a batch in half — but it stays bounded.
 */
export const INBOX_MAX_ROWS = 500;

/** The milliseconds left before an approval expires (0 when it has passed). */
export function ttlRemaining(expiresAt: string | null, now: Date): number {
  if (!expiresAt) return 0;
  const remaining = new Date(expiresAt).getTime() - now.getTime();
  return remaining > 0 ? remaining : 0;
}

/**
 * The expiry an entry is sorted by: the soonest one of its rows.
 *
 * An entry without an expiry sorts **last** — it never expires, so it can
 * wait.
 */
export function soonestExpiry(rows: BotViewApproval[]): string | null {
  const expiries = rows
    .map((row) => row.expires_at)
    .filter((value): value is string => Boolean(value))
    .sort();
  return expiries[0] ?? null;
}

/**
 * Sorts the entries by urgency — the soonest expiry first.
 *
 * The tie-break is the age: the older entry first. The order is stable for
 * two entries that expire at the same instant.
 */
export function sortByUrgency(entries: ApprovalInboxEntry[]): ApprovalInboxEntry[] {
  return [...entries].sort((left, right) => {
    const leftExpiry = left.expiresAt ? new Date(left.expiresAt).getTime() : Number.POSITIVE_INFINITY;
    const rightExpiry = right.expiresAt
      ? new Date(right.expiresAt).getTime()
      : Number.POSITIVE_INFINITY;
    if (leftExpiry !== rightExpiry) return leftExpiry - rightExpiry;
    return left.createdAt.localeCompare(right.createdAt);
  });
}

/**
 * Groups the pending approvals into the entries the inbox shows.
 *
 * The rows of one batch become **one** entry (the card decides them
 * together); a row without a batch becomes an entry of its own.
 */
export function groupApprovals(rows: BotViewApproval[]): {
  batches: Map<string, BotViewApproval[]>;
  singles: BotViewApproval[];
} {
  const batches = new Map<string, BotViewApproval[]>();
  const singles: BotViewApproval[] = [];
  for (const row of rows) {
    if (!row.batch_id) {
      singles.push(row);
      continue;
    }
    const group = batches.get(row.batch_id) ?? [];
    group.push(row);
    batches.set(row.batch_id, group);
  }
  return { batches, singles };
}

/**
 * `GET /api/approvals/inbox` — the caller's pending approvals, grouped.
 *
 * The Bot filter (`agent_id`) narrows the entries to the approvals one Bot
 * raised — that is what the Bot screen's "pending approvals" link uses.
 */
export async function getApprovalsInbox(
  userId: string,
  query: ApprovalsInboxQuery,
  store: BotViewStore = supabaseBotViewStore,
  now: Date = new Date(),
): Promise<ApprovalsInbox> {
  const rows = await store.listUserPendingApprovals(userId, INBOX_MAX_ROWS);

  // The runs behind the approvals — they carry the Bot and the task.
  const runIds = [...new Set(rows.map((row) => row.run_id))];
  const runs = await store.listRuns({ userId, runIds });
  const runById = new Map(runs.map((run) => [run.id, run]));

  // The tasks behind the runs.
  const taskIds = [...new Set(runs.map((run) => run.work_task_id).filter((id): id is string => Boolean(id)))];
  const tasks = await store.listTasksByIds(taskIds, userId);
  const taskById = new Map(tasks.map((task) => [task.id, task]));

  const refs = await loadBotRefs(
    userId,
    runs.map((run) => run.agent_id),
    store,
  );

  // The Bot filter: only the approvals the Bot raised.
  const belongsToAgent = (runId: string): boolean => {
    if (!query.agent_id) return true;
    const run = runById.get(runId);
    return run?.agent_id === query.agent_id;
  };

  const { batches, singles } = groupApprovals(
    rows.filter((row) => belongsToAgent(row.run_id)),
  );

  const entries: ApprovalInboxEntry[] = [];

  for (const [batchId, batchRows] of batches) {
    const first = batchRows[0]!;
    const run = runById.get(first.run_id);
    const task = run?.work_task_id ? taskById.get(run.work_task_id) : undefined;
    const expiresAt = soonestExpiry(batchRows);
    entries.push({
      kind: "batch",
      id: batchId,
      runId: first.run_id,
      bot: botRefOf(run?.agent_id ?? null, refs),
      task: task ? { id: task.id, objective: task.objective } : null,
      createdAt: batchRows[0]?.created_at ?? first.created_at,
      expiresAt,
      ttlRemainingMs: ttlRemaining(expiresAt, now),
      pendingCount: batchRows.length,
      // The very view the existing batch card renders — never a fork of it.
      batch: buildBatchView({ batchId, rows: batchRows, now }),
      approval: null,
    });
  }

  for (const row of singles) {
    const run = runById.get(row.run_id);
    const task = run?.work_task_id ? taskById.get(run.work_task_id) : undefined;
    const expiresAt = soonestExpiry([row]);
    entries.push({
      kind: "single",
      id: row.id,
      runId: row.run_id,
      bot: botRefOf(run?.agent_id ?? null, refs),
      task: task ? { id: task.id, objective: task.objective } : null,
      createdAt: row.created_at,
      expiresAt,
      ttlRemainingMs: ttlRemaining(expiresAt, now),
      pendingCount: 1,
      batch: null,
      approval: {
        id: row.id,
        runId: row.run_id,
        tool: row.tool_name,
        args: row.args,
        args_digest: row.args_digest,
        reason: row.reason,
        status: row.status,
        flagged: row.flagged,
        created_at: row.created_at,
        expires_at: row.expires_at,
      },
    });
  }

  const sorted = sortByUrgency(entries).slice(0, query.limit);

  return {
    entries: sorted,
    pendingCount: entries.reduce((total, entry) => total + entry.pendingCount, 0),
    singleCount: singles.length,
    batchCount: batches.size,
  };
}

/** The Bot reference of a run (null when the run has no Bot). */
function botRefOf(
  agentId: string | null | undefined,
  refs: Map<string, BotRef>,
): BotRef | null {
  if (!agentId) return null;
  return refs.get(agentId) ?? null;
}
