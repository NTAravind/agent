/**
 * The approval batch card's contract (Phase 3B follow-up, step 4).
 *
 * One delegated round raises **one batch**: the approvals of that round
 * share a `batch_id` and are decided together. The server owns the truth —
 * the card renders the stored rows and never re-derives an item from the
 * model's output.
 *
 * These types mirror the server's `BatchView`
 * (`apps/api/lib/agent/approval-batch.ts`): `items` are the decidable ones
 * (clean, plus provenance-flagged items the user may override one by one),
 * `flagged` holds what the verifier flagged (shown for review, never
 * decidable, never executed).
 *
 * The module is pure on purpose — no API client, no native runtime — so
 * the card and its rules can be exercised in a plain Node test.
 */

/** Why the deterministic safeguards flagged an item (step 3). */
export type ApprovalBatchFlagReason = 'target_not_in_research' | 'duplicate_target';

/** The status of one batch item, as the server computed it (TTL included). */
export type ApprovalBatchItemStatus = 'pending' | 'approved' | 'denied' | 'expired';

/** One item on the card — the exact stored args, never a re-derivation. */
export type ApprovalBatchItem = {
  id: string;
  tool: string;
  args: unknown;
  args_digest: string | null;
  rationale: string | null;
  status: ApprovalBatchItemStatus;
  expires_at: string | null;
  /** The outbound target(s) the server extracted from the args. */
  targets: string[];
  /** Set when the deterministic safeguards flagged this item. */
  flagReason?: ApprovalBatchFlagReason;
};

/** The card's whole batch. */
export type ApprovalBatchView = {
  batchId: string;
  runId: string;
  /** Every unflagged item has a decision (or its 24 h TTL ran out). */
  decided: boolean;
  counts: {
    total: number;
    approved: number;
    denied: number;
    expired: number;
    /** Decidable items still waiting — clean plus override-decidable. */
    pending: number;
    /** Verify-flagged items: shown, never decidable. */
    flagged: number;
  };
  items: ApprovalBatchItem[];
  flagged: ApprovalBatchItem[];
};

/** The body the batch decision endpoint accepts. */
export type ApprovalBatchDecisionRequest = {
  /** Per-item decisions; one unknown id rejects the whole request. */
  decisions?: { id: string; decision: 'approve' | 'deny' }[];
  /** The shorthand — applies to every unflagged item. */
  all?: 'approve' | 'deny';
  /**
   * Required with `all: "approve"`: the number of items approve-all will
   * approve and how many distinct targets they carry. The server recomputes
   * both and rejects a mismatch — the confirmation can never mean more than
   * the user was shown.
   */
  confirm?: { count: number; distinctTargets: number };
};

/**
 * What "approve all" would approve right now: the clean items that are
 * still pending. Provenance-flagged items are excluded (they need the
 * user's explicit per-item override) and so are items that already have a
 * decision. The server recomputes the same two numbers from the stored
 * rows and rejects a mismatch — this is the client's half of that check.
 */
export function approveAllScope(batch: ApprovalBatchView): {
  count: number;
  distinctTargets: number;
  recipients: string[];
} {
  const clean = batch.items.filter((item) => !item.flagReason && item.status === 'pending');
  const recipients: string[] = [];
  for (const item of clean) {
    for (const target of item.targets) {
      if (!recipients.includes(target)) recipients.push(target);
    }
  }
  return { count: clean.length, distinctTargets: recipients.length, recipients };
}
