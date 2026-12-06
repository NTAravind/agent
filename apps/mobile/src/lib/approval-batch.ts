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
 * (clean, plus deterministically flagged items the user may override one by
 * one), `flagged` holds what the verifier flagged (shown for review, never
 * decidable, never executed).
 *
 * The module is pure on purpose — no API client, no native runtime — so
 * the card and its rules can be exercised in a plain Node test.
 */

import type { ProposalFlag, ProposalFlagCode } from '@agent/shared';

/** The typed flags on an item (Phase 3C, A2). */
export type ApprovalBatchFlag = ProposalFlag;

/**
 * The flags the deterministic safeguards raise — the ones the user may
 * override item by item.
 */
export type ApprovalBatchFlagReason = Extract<
  ProposalFlagCode,
  'target_not_in_research' | 'duplicate_target'
>;

/** The status of one batch item, as the server computed it (TTL included). */
export type ApprovalBatchItemStatus = 'pending' | 'approved' | 'denied' | 'expired';

/**
 * The tool of the **Review Files** decision (Phase 5A, step 4).
 *
 * The server raises it as the batch's item when a run wrote files: the user
 * keeps or discards each one. It is a server-only tool — the model may
 * never call it.
 */
export const WORKSPACE_KEEP_TOOL = 'workspace_keep_file';

/** The args of a keep call — the exact fields the server stored. */
export type WorkspaceKeepArgs = {
  path: string;
  size: number;
  mime: string;
  description: string;
  content_hash: string;
};

/**
 * The file a keep item is about — null when the item is not a keep.
 *
 * The args are the server's, read as they are: the card never re-derives a
 * path or a size from model text.
 */
export function workspaceFileOf(item: ApprovalBatchItem): WorkspaceKeepArgs | null {
  if (item.tool !== WORKSPACE_KEEP_TOOL) return null;
  const args = item.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const record = args as Record<string, unknown>;
  if (typeof record.path !== 'string' || record.path.length === 0) return null;
  if (typeof record.size !== 'number' || !Number.isFinite(record.size)) return null;
  return {
    path: record.path,
    size: record.size,
    mime: typeof record.mime === 'string' ? record.mime : '',
    description: typeof record.description === 'string' ? record.description : '',
    content_hash: typeof record.content_hash === 'string' ? record.content_hash : '',
  };
}

/**
 * A file size in the user's words — bytes, then KB, then MB.
 *
 * The card shows what the file weighs, so the user can decide whether it is
 * worth keeping.
 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * True when the batch is a **Review Files** batch (Phase 5A, step 4): every
 * item is a file the agent wrote.
 *
 * The card then speaks of files, not of actions — and never says "0
 * recipients" for a file, which has no recipient at all.
 */
export function isFileBatch(batch: ApprovalBatchView): boolean {
  return batch.items.length > 0 && batch.items.every((item) => item.tool === WORKSPACE_KEEP_TOOL);
}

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
  /**
   * The typed flags on this item (Phase 3C, A2). Empty for a clean item.
   * The card never parses a flag out of the rationale — the server sends
   * the codes.
   */
  flags: ApprovalBatchFlag[];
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
 * still pending. Deterministically flagged items are excluded (they need the
 * user's explicit per-item override) and so are items that already have a
 * decision. The server recomputes the same two numbers from the stored
 * rows and rejects a mismatch — this is the client's half of that check.
 */
export function approveAllScope(batch: ApprovalBatchView): {
  count: number;
  distinctTargets: number;
  recipients: string[];
} {
  const clean = batch.items.filter((item) => item.flags.length === 0 && item.status === 'pending');
  const recipients: string[] = [];
  for (const item of clean) {
    for (const target of item.targets) {
      if (!recipients.includes(target)) recipients.push(target);
    }
  }
  return { count: clean.length, distinctTargets: recipients.length, recipients };
}

/**
 * The deterministic flag of an item — the one the user may override item by
 * item. `verifier_flagged` is not one: that item is never decidable.
 */
export function overridableFlagOf(item: ApprovalBatchItem): ApprovalBatchFlagReason | null {
  for (const flag of item.flags) {
    if (flag.code === 'target_not_in_research' || flag.code === 'duplicate_target') {
      return flag.code;
    }
  }
  return null;
}
