import { randomUUID } from "node:crypto";

import type { ProposedAction } from "@agent/shared";

import { APPROVAL_TTL_MS } from "@/lib/approvals";
import { acceptProposals, supabaseProposalStore } from "@/lib/agent/proposals";
import { supabaseAdmin } from "@/lib/supabase/server";

/**
 * Batch approvals (Phase 3B, ADR §7 amended): the parent raises **one**
 * approval row per proposal of the round, all sharing a `batch_id`, and
 * parks **once** for the whole batch. The mobile inbox renders the batch as
 * one card; every item is individually decidable.
 *
 * The rules this module owns (pure unless stated):
 *
 * - **one row per proposal** — `buildBatchRows` maps each accepted proposal
 *   to a digest-bound pending row (the Phase 2 binding, unchanged) under one
 *   shared `batch_id`, with a server-written reason and the 24 h TTL;
 * - **acceptance** — proposals are deduped by `(tool, args_digest)` and
 *   capped by the root cap before they become rows (`acceptProposals`);
 * - **idempotence** — `raiseApprovalBatch` reads the run's batch before it
 *   writes: a re-entered node (Inngest retry, resume) reuses the existing
 *   rows and never raises a second batch;
 * - **decisions** — `summarizeBatch` is the only decider: an item past its
 *   TTL counts as `expired` (a denial, Phase 2), and the batch is `decided`
 *   exactly when no item is still pending. The graph parks until then and
 *   never merges an undecided batch.
 *
 * The rows are the source of truth — never the interrupt's resume value.
 */

/** One approval row of a batch, as the server reads it. */
export type BatchApprovalRow = {
  id: string;
  run_id: string;
  batch_id: string | null;
  tool_name: string | null;
  args: unknown;
  args_digest: string | null;
  reason: string | null;
  status: "pending" | "approved" | "denied" | "expired";
  expires_at: string | null;
  created_at: string;
};

/** The fields a decision summary reads — a fresh insert row qualifies too. */
export type BatchRowView = Pick<
  BatchApprovalRow,
  "tool_name" | "args" | "args_digest" | "status" | "expires_at"
>;

/** A batch item's effective status: TTL expiry counts as a denial. */
export type BatchItemStatus = "approved" | "denied" | "expired" | "pending";

export type BatchItem = {
  tool: string;
  args: unknown;
  args_digest: string | null;
  status: BatchItemStatus;
};

export type BatchSummary = {
  total: number;
  approved: number;
  denied: number;
  expired: number;
  pending: number;
  /** True when every item has a decision — the batch may proceed. */
  decided: boolean;
  items: BatchItem[];
};

/** The effective status of one row: pending past its TTL is expired. */
export function effectiveBatchItemStatus(
  row: Pick<BatchRowView, "status" | "expires_at">,
  now: Date = new Date(),
): BatchItemStatus {
  if (row.status !== "pending") return row.status;
  if (row.expires_at && new Date(row.expires_at).getTime() <= now.getTime()) {
    return "expired";
  }
  return "pending";
}

/** The decisions of a whole batch — what the graph waits for. */
export function summarizeBatch(
  rows: readonly BatchRowView[],
  now: Date = new Date(),
): BatchSummary {
  const items: BatchItem[] = rows.map((row) => ({
    tool: row.tool_name ?? "",
    args: row.args,
    args_digest: row.args_digest,
    status: effectiveBatchItemStatus(row, now),
  }));
  const count = (status: BatchItemStatus) =>
    items.filter((item) => item.status === status).length;
  const pending = count("pending");
  return {
    total: items.length,
    approved: count("approved"),
    denied: count("denied"),
    expired: count("expired"),
    pending,
    decided: items.length > 0 && pending === 0,
    items,
  };
}

/** The insert shape of one batch row. */
export type BatchRowInsert = {
  user_id: string;
  run_id: string;
  tool_name: string;
  args: unknown;
  args_digest: string;
  reason: string | null;
  status: "pending";
  batch_id: string;
  expires_at: string;
};

/**
 * One pending row per proposal, all sharing `batch_id`.
 *
 * The reason is the proposal's rationale — which the *server* wrote when the
 * proposal was recorded, never model text chosen at approval time. The args
 * are the exact stored args: what the card shows is what executes.
 */
export function buildBatchRows(input: {
  batchId: string;
  runId: string;
  userId: string;
  proposals: readonly ProposedAction[];
  now?: Date;
  ttlMs?: number;
}): BatchRowInsert[] {
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + (input.ttlMs ?? APPROVAL_TTL_MS)).toISOString();
  return input.proposals.map((proposal) => ({
    user_id: input.userId,
    run_id: input.runId,
    tool_name: proposal.tool,
    args: proposal.args,
    args_digest: proposal.args_digest,
    reason: proposal.rationale || null,
    status: "pending" as const,
    batch_id: input.batchId,
    expires_at: expiresAt,
  }));
}

/** The durable side of a batch — injected in tests, Supabase by default. */
export type ApprovalBatchStore = {
  /** The run's batch rows, oldest batch first (one batch per run). */
  findRunBatch(runId: string): Promise<BatchApprovalRow[]>;
  /** Inserts every row in one statement — all of the batch or none of it. */
  insertBatch(rows: BatchRowInsert[]): Promise<void>;
  /** The proposals the root's children stored on their work tasks. */
  loadScopeProposals(rootTaskId: string): Promise<ProposedAction[]>;
};

const BATCH_COLUMNS =
  "id, run_id, tool_name, args, args_digest, reason, status, expires_at, created_at, batch_id";

/** The Supabase-backed store (service role). */
export const supabaseApprovalBatchStore: ApprovalBatchStore = {
  findRunBatch: async (runId) => {
    const { data, error } = await supabaseAdmin()
      .from("approvals")
      .select(BATCH_COLUMNS)
      .eq("run_id", runId)
      .not("batch_id", "is", null)
      .order("created_at", { ascending: true });
    if (error) throw new Error(`Could not read the run's batch: ${error.message}`);
    const rows = (data ?? []) as BatchApprovalRow[];
    // Oldest batch wins: a stray second batch (a concurrent first raise)
    // never shadows the one the card showed; its rows drain at their TTL.
    const batchId = rows[0]?.batch_id;
    if (!batchId) return [];
    return rows.filter((row) => row.batch_id === batchId);
  },
  insertBatch: async (rows) => {
    const { error } = await supabaseAdmin().from("approvals").insert(rows);
    if (error) throw new Error(`Could not raise the batch: ${error.message}`);
  },
  loadScopeProposals: (rootTaskId) =>
    supabaseProposalStore.loadScopeProposals(rootTaskId, rootTaskId),
};

/**
 * Raises the round's batch approval — or finds the one already raised.
 *
 * Returns `batchId: null` when the round produced no proposals (nothing to
 * decide, nothing to park on). Idempotent: the run's existing batch is
 * returned as-is, so a re-entered `approve_actions` node never duplicates
 * rows, and each row insert is one atomic statement (a partial batch can
 * never be decided).
 */
export async function raiseApprovalBatch(input: {
  runId: string;
  userId: string;
  rootTaskId: string;
  store?: ApprovalBatchStore;
  now?: Date;
  ttlMs?: number;
}): Promise<{
  batchId: string | null;
  rows: BatchRowView[];
  summary: BatchSummary;
  created: boolean;
}> {
  const store = input.store ?? supabaseApprovalBatchStore;
  const now = input.now ?? new Date();

  const existing = await store.findRunBatch(input.runId);
  if (existing.length > 0) {
    return {
      batchId: existing[0].batch_id,
      rows: existing,
      summary: summarizeBatch(existing, now),
      created: false,
    };
  }

  const { accepted } = acceptProposals(await store.loadScopeProposals(input.rootTaskId));
  if (accepted.length === 0) {
    return { batchId: null, rows: [], summary: summarizeBatch([], now), created: false };
  }

  const batchId = randomUUID();
  const rows = buildBatchRows({
    batchId,
    runId: input.runId,
    userId: input.userId,
    proposals: accepted,
    now,
    ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
  });
  await store.insertBatch(rows);

  return {
    batchId,
    rows,
    summary: summarizeBatch(rows, now),
    created: true,
  };
}
