import type {
  ApprovalBatchItemView,
  ApprovalBatchViewContract,
  ApprovalInboxEntry,
} from '@agent/shared';

import type { ApprovalBatchItem, ApprovalBatchView } from '@/lib/approval-batch';

/**
 * The approvals inbox — the pure rules (Phase 6A, step 5).
 *
 * The inbox is a **view over the server's own rows**. It adds no decision
 * logic of its own: a batch entry hands the server's `BatchView` to the
 * existing batch card, and a lone approval hands the stored row to the
 * existing single-approval card. The decisions leave through the **existing**
 * routes only.
 *
 * What lives here is the presentation arithmetic that both the screen and the
 * tests need: the urgency order, the age and the TTL in the user's words, and
 * the adapter that maps the shared contract onto the card's own view.
 *
 * The module is pure on purpose — no API client, no native runtime — so every
 * rule can be exercised in a plain Node test.
 */

/** A minute, in milliseconds. */
const MINUTE_MS = 60_000;
/** An hour, in milliseconds. */
const HOUR_MS = 60 * MINUTE_MS;
/** A day, in milliseconds. */
const DAY_MS = 24 * HOUR_MS;

/**
 * The entries in **urgency order** — the soonest expiry first.
 *
 * A forgotten approval is a denial, so the one that is about to expire must
 * be the one the user sees first. An entry without an expiry never expires,
 * so it waits at the end. The tie-break is the age: the older entry first.
 */
export function sortInboxEntries(entries: ApprovalInboxEntry[]): ApprovalInboxEntry[] {
  return [...entries].sort((left, right) => {
    const leftExpiry = left.expiresAt
      ? new Date(left.expiresAt).getTime()
      : Number.POSITIVE_INFINITY;
    const rightExpiry = right.expiresAt
      ? new Date(right.expiresAt).getTime()
      : Number.POSITIVE_INFINITY;
    if (leftExpiry !== rightExpiry) return leftExpiry - rightExpiry;
    return left.createdAt.localeCompare(right.createdAt);
  });
}

/**
 * The TTL countdown, in the user's words.
 *
 * An approval that has passed its TTL says so — it never counts down to a
 * cheerful "0 seconds left" that hides a denial.
 */
export function formatTtlRemaining(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'Expired — nothing was sent';
  if (ms < MINUTE_MS) return 'Expires in less than a minute';
  if (ms < HOUR_MS) return `Expires in ${Math.ceil(ms / MINUTE_MS)} min`;
  if (ms < DAY_MS) return `Expires in ${Math.ceil(ms / HOUR_MS)} h`;
  return `Expires in ${Math.ceil(ms / DAY_MS)} days`;
}

/** How long ago the entry was raised, in the user's words. */
export function formatInboxAge(createdAt: string, now: Date = new Date()): string {
  const raised = new Date(createdAt).getTime();
  if (!Number.isFinite(raised)) return '';
  const age = now.getTime() - raised;
  if (age < 0) return 'just now';
  if (age < MINUTE_MS) return 'just now';
  if (age < HOUR_MS) return `${Math.floor(age / MINUTE_MS)} min ago`;
  if (age < DAY_MS) return `${Math.floor(age / HOUR_MS)} h ago`;
  return `${Math.floor(age / DAY_MS)} d ago`;
}

/**
 * The title of an entry — what waits for the user.
 *
 * A batch is one entry with many items; a lone approval is one item.
 */
export function inboxEntryTitle(entry: ApprovalInboxEntry): string {
  if (entry.kind === 'batch') {
    const count = entry.pendingCount;
    return count === 1 ? '1 action to review' : `${count} actions to review`;
  }
  return entry.approval?.tool ?? 'One action to review';
}

/**
 * The adapter: the shared contract's batch view → the card's own view.
 *
 * The two shapes are the same, but the adapter writes every field out on
 * purpose: a change in the server's contract then breaks here, where the
 * card is fed, instead of silently rendering a half-empty card.
 */
export function toBatchView(batch: ApprovalBatchViewContract): ApprovalBatchView {
  return {
    batchId: batch.batchId,
    runId: batch.runId,
    decided: batch.decided,
    counts: {
      total: batch.counts.total,
      approved: batch.counts.approved,
      denied: batch.counts.denied,
      expired: batch.counts.expired,
      pending: batch.counts.pending,
      flagged: batch.counts.flagged,
    },
    items: batch.items.map(toBatchItem),
    flagged: batch.flagged.map(toBatchItem),
  };
}

/** One item of a batch, as the card reads it. */
function toBatchItem(item: ApprovalBatchItemView): ApprovalBatchItem {
  return {
    id: item.id,
    tool: item.tool,
    args: item.args,
    args_digest: item.args_digest,
    rationale: item.rationale,
    status: item.status,
    expires_at: item.expires_at,
    targets: [...item.targets],
    flags: item.flags.map((flag) => ({ ...flag })),
  };
}
