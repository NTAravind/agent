import { randomUUID } from "node:crypto";

import { ProposalFlagsSchema, type ProposalFlag, type ProposedAction } from "@agent/shared";

import { APPROVAL_TTL_MS } from "@/lib/approvals";
import {
  distinctTargetCount,
  extractTargets,
  filterBatchProposals,
  parseLegacyFlagMarker,
  stripLegacyFlagMarker,
  type DroppedProposal,
  type SchemaFor,
} from "@/lib/agent/batch-safeguards";
import { acceptProposals, supabaseProposalStore } from "@/lib/agent/proposals";
import type { ToolCallInfo } from "@/lib/agent/tools";
import { supabaseAdmin } from "@/lib/supabase/server";
import { WORKSPACE_KEEP_TOOL } from "@/lib/workspace/tools";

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
  /** Verification flagged it: shown, never decidable, never executed. */
  flagged: boolean;
  /**
   * The typed flags (Phase 3C, A2) — the source of truth for *why* a row is
   * flagged. NULL/empty on a row written before the field existed: the
   * legacy marker in its reason is read as a fallback.
   */
  flags?: ProposalFlag[] | null;
};

/**
 * What the batch card renders — the fields every caller already has
 * (`Approval` rows, `BatchApprovalRow` rows). `flagged` is optional because
 * an approval row read without it predates the flag column.
 */
export type BatchRowSource = {
  id: string;
  run_id: string;
  tool_name: string | null;
  args: unknown;
  args_digest?: string | null;
  reason: string | null;
  status: "pending" | "approved" | "denied" | "expired";
  expires_at: string | null;
  flagged?: boolean;
  /** The typed flags (Phase 3C, A2). */
  flags?: ProposalFlag[] | null;
};

/**
 * The flags of one row — the typed field first, the legacy marker only as a
 * fallback for the rows written before the typed field existed (Phase 3C,
 * A2).
 *
 * - a row with a typed flag reads exactly those flags;
 * - a row without one but with the legacy marker in its reason reads the
 *   marker's flag (the old convention);
 * - a row that is flagged and carries neither is the verifier's verdict:
 *   `verifier_flagged`.
 */
export function rowFlags(row: {
  flags?: ProposalFlag[] | null;
  reason?: string | null;
  flagged?: boolean;
}): ProposalFlag[] {
  const parsed = ProposalFlagsSchema.safeParse(row.flags ?? []);
  if (parsed.success && parsed.data.length > 0) return parsed.data;
  const legacy = parseLegacyFlagMarker(row.reason);
  if (legacy) return [{ code: legacy }];
  if (row.flagged) return [{ code: "verifier_flagged" }];
  return [];
}

/** True when the row carries the verifier's verdict — never decidable. */
export function isVerifierFlagged(row: {
  flags?: ProposalFlag[] | null;
  reason?: string | null;
  flagged?: boolean;
}): boolean {
  return rowFlags(row).some((flag) => flag.code === "verifier_flagged");
}

/** True when the row carries any flag at all. */
export function isFlagged(row: {
  flags?: ProposalFlag[] | null;
  reason?: string | null;
  flagged?: boolean;
}): boolean {
  return rowFlags(row).length > 0;
}

/** The fields a decision summary reads — a fresh insert row qualifies too. */
export type BatchRowView = Pick<
  BatchApprovalRow,
  "id" | "tool_name" | "args" | "args_digest" | "status" | "expires_at" | "flagged" | "flags"
> & {
  /** The rationale — optional, and the legacy marker's home (Phase 3C, A2). */
  reason?: string | null;
};

/** A batch item's effective status: TTL expiry counts as a denial. */
export type BatchItemStatus = "approved" | "denied" | "expired" | "pending";

export type BatchItem = {
  tool: string;
  args: unknown;
  args_digest: string | null;
  status: BatchItemStatus;
  /** Verification flagged it: shown separately, never decidable. */
  flagged: boolean;
};

export type BatchSummary = {
  total: number;
  approved: number;
  denied: number;
  expired: number;
  /** Unflagged items still waiting for a decision. */
  pending: number;
  /** Flagged items: never decidable, never executed. */
  flagged: number;
  /** True when every unflagged item has a decision — the batch may proceed. */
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

/**
 * The decisions of a whole batch — what the graph waits for.
 *
 * Flagged items are counted apart: they are not decidable, so they must
 * never hold the batch open (`pending` counts unflagged rows only). The
 * flags are the **typed** ones (Phase 3C, A2) — a legacy row without them
 * is read through its marker.
 */
export function summarizeBatch(
  rows: readonly BatchRowView[],
  now: Date = new Date(),
): BatchSummary {
  const items: BatchItem[] = rows.map((row) => ({
    tool: row.tool_name ?? "",
    args: row.args,
    args_digest: row.args_digest,
    status: effectiveBatchItemStatus(row, now),
    flagged: isFlagged(row),
  }));
  const count = (status: BatchItemStatus) =>
    items.filter((item) => item.status === status).length;
  const pending = items.filter((item) => !item.flagged && item.status === "pending").length;
  return {
    total: items.length,
    approved: count("approved"),
    denied: count("denied"),
    expired: count("expired"),
    pending,
    flagged: items.filter((item) => item.flagged).length,
    decided: items.length > 0 && pending === 0,
    items,
  };
}

/**
 * What merge reports about the round's decisions (Phase 3B, step 6): how
 * many approved items the parent executed through the shared tool round,
 * how many the human denied, how many were skipped (past their 24 h TTL,
 * so never decidable in time), and how many are reported apart as flagged.
 *
 * Buckets (follow-up step 3): `executed` and `denied` count every approved
 * or denied item — an override-approved provenance flag executed, so it is
 * reported as executed, not flagged. `skipped` counts expired **unflagged**
 * items (an expired flag stays a flag: the reason it never ran). `flagged`
 * is everything else — a flagged item left pending or expired by its TTL.
 *
 * Returns `null` when the round raised no batch: merge then reports
 * nothing.
 */
export function roundDecisionReport(
  items: readonly BatchItem[],
): { executed: number; denied: number; skipped: number; flagged: number } | null {
  if (items.length === 0) return null;
  const executed = items.filter((item) => item.status === "approved").length;
  const denied = items.filter((item) => item.status === "denied").length;
  const skipped = items.filter((item) => item.status === "expired" && !item.flagged).length;
  return {
    executed,
    denied,
    skipped,
    flagged: items.length - executed - denied - skipped,
  };
}

/**
 * The approved batch items as the tool round's pending calls (Phase 3B,
 * ADR §7.4): **proposal order**, the **exact stored args** — so the digest
 * the gate resolves is the digest the human approved — and the approval id
 * the exec node consumes after the effect.
 *
 * Denied and expired items are never executed, and one call is emitted per
 * `args_digest` (one approval authorizes one execution). A verify-flagged
 * row can never become `approved` through the endpoint; the extra guard
 * keeps that true even for a hand-written row. A deterministically flagged
 * row (`target_not_in_research`, `duplicate_target`) **does** execute when
 * the human overrides it item by item — `approved` is the gate for it.
 */
export function approvedCallsOf(
  rows: ReadonlyArray<BatchRowView & { reason?: string | null }>,
): ToolCallInfo[] {
  const seen = new Set<string>();
  const calls: ToolCallInfo[] = [];
  for (const row of rows) {
    if (row.status !== "approved") continue;
    if (isVerifierFlagged(row)) continue;
    const digest = row.args_digest ?? row.id;
    if (seen.has(digest)) continue;
    seen.add(digest);
    calls.push({
      id: row.id,
      name: row.tool_name ?? "",
      args: (row.args ?? {}) as Record<string, unknown>,
      approvalId: row.id,
    });
  }
  return calls;
}

/** The insert shape of one batch row. */
export type BatchRowInsert = {
  /** Stamped by the server so a decision and an execution share one id. */
  id: string;
  user_id: string;
  run_id: string;
  tool_name: string;
  args: unknown;
  args_digest: string;
  reason: string | null;
  status: "pending";
  batch_id: string;
  expires_at: string;
  /**
   * Stamped in proposal order: one insert statement shares the database's
   * `now()`, so without an explicit value the card and the execution would
   * read the rows back in an arbitrary order.
   */
  created_at: string;
  flagged: boolean;
  /** The typed flags (Phase 3C, A2) — the source of truth for the card. */
  flags: ProposalFlag[];
};

/**
 * One pending row per proposal, all sharing `batch_id`.
 *
 * The reason is the proposal's rationale — which the *server* wrote when the
 * proposal was recorded, never model text chosen at approval time. The args
 * are the exact stored args: what the card shows is what executes.
 *
 * `flaggedDigests` carries verify's verdict (Step 6): a proposal whose
 * digest is in the set becomes a flagged row — visible, never decidable.
 * `flags` carries the **typed** flags (Phase 3C, A2): the safeguard's
 * verdict for the row (`target_not_in_research`, `duplicate_target`) — such
 * a row is flagged too, but it stays individually decidable (the user's
 * override) while staying out of approve-all. When both apply, verify
 * dominates: the row carries `verifier_flagged` only.
 */
export function buildBatchRows(input: {
  batchId: string;
  runId: string;
  userId: string;
  proposals: readonly ProposedAction[];
  now?: Date;
  ttlMs?: number;
  flaggedDigests?: Iterable<string>;
  /** Digest → the typed flags of that row. */
  flags?: ReadonlyMap<string, readonly ProposalFlag[]>;
}): BatchRowInsert[] {
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + (input.ttlMs ?? APPROVAL_TTL_MS)).toISOString();
  const flagged = input.flaggedDigests ? new Set(input.flaggedDigests) : null;
  return input.proposals.map((proposal, index) => {
    const verifyFlagged = flagged?.has(proposal.args_digest) ?? false;
    const flags: ProposalFlag[] = verifyFlagged
      ? [{ code: "verifier_flagged" }]
      : [...(input.flags?.get(proposal.args_digest) ?? proposal.flags ?? [])];
    const rationale = proposal.rationale || null;
    return {
      id: randomUUID(),
      user_id: input.userId,
      run_id: input.runId,
      tool_name: proposal.tool,
      args: proposal.args,
      args_digest: proposal.args_digest,
      reason: rationale,
      status: "pending" as const,
      batch_id: input.batchId,
      expires_at: expiresAt,
      created_at: new Date(now.getTime() + index).toISOString(),
      flagged: verifyFlagged || flags.length > 0,
      flags,
    };
  });
}

/** The durable side of a batch — injected in tests, Supabase by default. */
export type ApprovalBatchStore = {
  /** The run's batch rows, oldest batch first (one batch per run). */
  findRunBatch(runId: string): Promise<BatchApprovalRow[]>;
  /**
   * **Every** batch row of the run, oldest first.
   *
   * A run may carry more than one batch: the action batch of a delegated
   * round and the Review Files batch of Phase 5A. The sweep needs all of
   * them — it must not decide one while the other still waits for a human.
   */
  findRunBatches?(runId: string): Promise<BatchApprovalRow[]>;
  /**
   * The run's **Review Files** batch (Phase 5A, step 4): the rows whose tool
   * is `workspace_keep_file`, oldest batch first.
   *
   * The lookup is **kind-aware**: the action batch and the review batch are
   * told apart by the tool their rows carry, so neither shadows the other.
   * A run that has no review batch has none — an empty list, never the
   * action batch.
   */
  findRunReviewBatch?(runId: string): Promise<BatchApprovalRow[]>;
  /** Inserts every row in one statement — all of the batch or none of it. */
  insertBatch(rows: BatchRowInsert[]): Promise<void>;
  /** The proposals the root's children stored on their work tasks. */
  loadScopeProposals(rootTaskId: string): Promise<ProposedAction[]>;
  /**
   * The targets the root's children **observed** in raw tool output
   * (Phase 3C, A1) — the provenance corpus.
   */
  loadScopeTargets(rootTaskId: string): Promise<string[]>;
};

const BATCH_COLUMNS =
  "id, run_id, tool_name, args, args_digest, reason, status, expires_at, created_at, batch_id, flagged, flags";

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
  findRunBatches: async (runId) => {
    const { data, error } = await supabaseAdmin()
      .from("approvals")
      .select(BATCH_COLUMNS)
      .eq("run_id", runId)
      .not("batch_id", "is", null)
      .order("created_at", { ascending: true });
    if (error) throw new Error(`Could not read the run's batches: ${error.message}`);
    return (data ?? []) as BatchApprovalRow[];
  },
  findRunReviewBatch: async (runId) => {
    const { data, error } = await supabaseAdmin()
      .from("approvals")
      .select(BATCH_COLUMNS)
      .eq("run_id", runId)
      .eq("tool_name", WORKSPACE_KEEP_TOOL)
      .not("batch_id", "is", null)
      .order("created_at", { ascending: true });
    if (error) throw new Error(`Could not read the review batch: ${error.message}`);
    const rows = (data ?? []) as BatchApprovalRow[];
    // Oldest batch wins: a stray second batch never shadows the one the
    // card showed; its rows drain at their TTL.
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
  loadScopeTargets: (rootTaskId: string) =>
    supabaseProposalStore.loadScopeTargets(rootTaskId, rootTaskId),
};

/**
 * Raises the round's batch approval — or finds the one already raised.
 *
 * Returns `batchId: null` when the round produced no proposals (nothing to
 * decide, nothing to park on) — including when every proposal was dropped
 * by the safeguards (`dropped` then says why). Idempotent: the run's
 * existing batch is returned as-is, so a re-entered `approve_actions` node
 * never duplicates rows, and each row insert is one atomic statement (a
 * partial batch can never be decided).
 *
 * Before anything is raised, the proposals pass the deterministic
 * safeguards (follow-up step 3): schema + size validation, provenance and
 * duplicate flags against the targets the round **observed** (the raw tool
 * outputs — Phase 3C, A1), and
 * the batch cap. Dropped proposals become a run event at the caller; kept
 * proposals carry their flag reason into the row.
 */
export async function raiseApprovalBatch(input: {
  runId: string;
  userId: string;
  rootTaskId: string;
  store?: ApprovalBatchStore;
  now?: Date;
  ttlMs?: number;
  /** Digests verify flagged (Step 6) — those rows are never decidable. */
  flaggedDigests?: Iterable<string>;
  /**
   * The targets the round **observed** — the candidates extracted from the
   * raw outputs of the tools that fetched external data (Phase 3C, A1). The
   * provenance check compares a proposal's targets against this set, by
   * exact normalized equality. Model-written text is never part of it.
   */
  observedTargets?: readonly string[];
  /** The tool schema reader (default: the built-in catalog). */
  schemaFor?: SchemaFor | null;
}): Promise<{
  batchId: string | null;
  rows: BatchRowView[];
  summary: BatchSummary;
  created: boolean;
  /** Proposals the safeguards refused to raise (with the reason). */
  dropped: DroppedProposal[];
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
      dropped: [],
    };
  }

  const { accepted } = acceptProposals(await store.loadScopeProposals(input.rootTaskId));
  if (accepted.length === 0) {
    return {
      batchId: null,
      rows: [],
      summary: summarizeBatch([], now),
      created: false,
      dropped: [],
    };
  }

  // The pre-card safeguards: validate, extract targets, flag against the
  // targets the round observed, flag duplicates, cap the batch. The corpus
  // comes from the children's stored raw tool output (Phase 3C, A1) unless
  // the caller passes one explicitly.
  const observedTargets =
    input.observedTargets ?? (await store.loadScopeTargets(input.rootTaskId));
  const { kept, dropped } = filterBatchProposals({
    proposals: accepted,
    observedTargets,
    ...(input.schemaFor !== undefined ? { schemaFor: input.schemaFor } : {}),
    ...(input.flaggedDigests ? { flaggedDigests: input.flaggedDigests } : {}),
  });
  if (kept.length === 0) {
    return { batchId: null, rows: [], summary: summarizeBatch([], now), created: false, dropped };
  }

  const batchId = randomUUID();
  const rows = buildBatchRows({
    batchId,
    runId: input.runId,
    userId: input.userId,
    proposals: kept.map((entry) => entry.proposal),
    now,
    ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
    ...(input.flaggedDigests ? { flaggedDigests: input.flaggedDigests } : {}),
    // The typed flags the safeguards raised (Phase 3C, A2).
    flags: new Map(
      kept.flatMap((entry) =>
        entry.flags.length > 0
          ? ([[entry.proposal.args_digest, entry.flags]] as const)
          : [],
      ),
    ),
  });
  await store.insertBatch(rows);

  return {
    batchId,
    rows,
    summary: summarizeBatch(rows, now),
    created: true,
    dropped,
  };
}

// --- The batch card (GET) ---------------------------------------------------

/**
 * One item as the batch card shows it: tool, exact stored args, rationale,
 * the extracted outbound target(s) and — when it carries one — its **typed**
 * flag.
 */
export type BatchItemView = {
  id: string;
  tool: string;
  /** The exact stored args — never re-derived from the model's output. */
  args: unknown;
  args_digest: string | null;
  rationale: string | null;
  status: BatchItemStatus;
  expires_at: string | null;
  /** The outbound target(s) extracted from args (recipient, URL, phone). */
  targets: string[];
  /**
   * The typed flags on this item (Phase 3C, A2). Empty for a clean item.
   *
   * - `target_not_in_research` / `duplicate_target` — the deterministic
   *   safeguards' verdict: shown with the reason, individually decidable
   *   (the user's override), never part of "approve all";
   * - `verifier_flagged` — the verifier's verdict: shown in the `flagged`
   *   list, never decidable, never executed.
   */
  flags: ProposalFlag[];
};

/** What `GET /api/approvals/batch/:batchId` returns. */
export type BatchView = {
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
  /**
   * The decidable items, oldest first: clean ones plus deterministically
   * flagged ones (each carrying its typed `flags` and `targets`), so
   * approving one of those is an explicit per-item override.
   */
  items: BatchItemView[];
  /**
   * Verify's flagged items (Step 6): shown for transparency, never
   * decidable, never executed — `POST` refuses their ids.
   */
  flagged: BatchItemView[];
};

/**
 * Renders one batch for the card. The split is by *why* a row is flagged:
 * a verify-flagged row (`verifier_flagged`) goes to `flagged` so a client
 * cannot approve it by accident, while a deterministically flagged row
 * (`target_not_in_research`, `duplicate_target`) stays in `items` with its
 * typed flags — the user may override it item by item, but `approve all`
 * never includes it. Returns null for an empty batch (a batch that does not
 * exist).
 */
export function buildBatchView(input: {
  batchId: string;
  rows: readonly BatchRowSource[];
  now?: Date;
}): BatchView | null {
  if (input.rows.length === 0) return null;
  const now = input.now ?? new Date();

  const summary = summarizeBatch(
    input.rows.map((row) => ({
      id: row.id,
      tool_name: row.tool_name,
      args: row.args,
      args_digest: row.args_digest ?? null,
      status: row.status,
      expires_at: row.expires_at,
      flagged: row.flagged ?? false,
      reason: row.reason,
      flags: row.flags ?? null,
    })),
    now,
  );

  const items: BatchItemView[] = [];
  const flagged: BatchItemView[] = [];
  input.rows.forEach((row, index) => {
    const item = summary.items[index];
    const flags = rowFlags(row);
    const view: BatchItemView = {
      id: row.id,
      tool: item.tool,
      args: row.args,
      args_digest: row.args_digest ?? null,
      // The rationale without the legacy flag marker (Phase 3C, A2).
      rationale: stripLegacyFlagMarker(row.reason),
      status: item.status,
      expires_at: row.expires_at,
      targets: extractTargets(item.tool, row.args),
      flags,
    };
    const verifierFlagged = flags.some((flag) => flag.code === "verifier_flagged");
    (verifierFlagged ? flagged : items).push(view);
  });

  return {
    batchId: input.batchId,
    runId: input.rows[0].run_id,
    decided: summary.decided,
    counts: {
      total: summary.total,
      approved: summary.approved,
      denied: summary.denied,
      expired: summary.expired,
      pending: items.filter((item) => item.status === "pending").length,
      flagged: flagged.length,
    },
    items,
    flagged,
  };
}

// --- Deciding a batch (POST) ------------------------------------------------

export type BatchDecision = "approve" | "deny";

/** The body `POST /api/approvals/batch/:batchId` accepts. */
export type BatchDecisionRequest = {
  /** Per-item decisions; one unknown id rejects the whole request. */
  decisions?: Array<{ id: string; decision: BatchDecision }>;
  /** The "all" shorthand — applies to every decidable (unflagged) item. */
  all?: BatchDecision;
  /**
   * Required with `all: "approve"`: what the client says it saw — the
   * number of unflagged items on the card and how many distinct targets
   * they carry. The server recomputes both from the stored rows and
   * rejects a mismatch, so "approve all" can never mean more (or less)
   * than the confirmation the user was shown.
   *
   * The numbers count what approve-all **will approve**: the unflagged
   * rows still pending (a row already decided, or past its TTL, is not
   * in the set). The card computes the same two numbers from the items
   * it shows, so client and server cannot disagree about what the
   * confirmation meant.
   *
   * The confirm is required only when approve-all would approve
   * something: a request that would write nothing (a replay of an
   * already-decided batch) has nothing to confirm and stays idempotent.
   */
  confirm?: { count: number; distinctTargets: number };
};

/** A rejected decision request: nothing was written. */
export type BatchDecisionRejection = {
  ok: false;
  status: number;
  code: string;
  message: string;
};

export type BatchDecisionPlan = {
  /** The rows to write, each still `pending` when the plan was made. */
  writes: Array<{ id: string; status: "approved" | "denied" | "expired" }>;
  /** The status every row of the batch ends up in, oldest first. */
  resulting: Array<{ id: string; status: "pending" | "approved" | "denied" | "expired" }>;
  /** True when no unflagged item is left pending. */
  decided: boolean;
};

export type BatchPlanResult = { ok: true; plan: BatchDecisionPlan } | BatchDecisionRejection;

const DECISIONS = new Set<string>(["approve", "deny"]);

/**
 * Decides a batch on paper — pure, so every rule is testable without a
 * database:
 *
 * - **ownership** is the caller's: `rows` are already scoped to the user;
 * - an **unknown or foreign item id rejects the whole request** (nothing is
 *   planned) — a partial decision is never written;
 * - a **verify-flagged item is not decidable**, `all` skips it, and naming
 *   it is a rejection. A **deterministically flagged** item
 *   (`target_not_in_research`, `duplicate_target`) *is* decidable item by
 *   item — approving one is the user's override — but `all: "approve"`
 *   never includes it;
 * - **`all: "approve"` requires `confirm`** — the restated item count and
 *   distinct-target count of the card's unflagged items *still pending*
 *   (what approve-all will approve); a missing or mismatched confirm
 *   rejects the request (step 3). A request that would approve nothing
 *   (a replay of an already-decided batch) has nothing to confirm and
 *   stays idempotent;
 * - an item **past its 24 h TTL plans as `expired`** (a denial) — approving
 *   too late never approves;
 * - an item that **already has a decision is left alone** (idempotent
 *   replay: the plan reports the status that already stands);
 * - **closing the batch expires whatever is still pending** (a flagged item
 *   this request did not decide), so no row lingers open after the card is
 *   done — the same close the expiry sweep performs.
 */
export function planBatchDecisions(input: {
  rows: readonly BatchRowSource[];
  request: BatchDecisionRequest;
  now?: Date;
}): BatchPlanResult {
  const now = input.now ?? new Date();
  const rows = input.rows;
  const { decisions, all, confirm } = input.request;

  if (all !== undefined && !DECISIONS.has(all)) {
    return { ok: false, status: 400, code: "bad_request", message: 'all must be "approve" or "deny".' };
  }
  if ((!decisions || decisions.length === 0) && all === undefined) {
    return {
      ok: false,
      status: 400,
      code: "bad_request",
      message: 'Provide decisions: [{ id, decision }] or all: "approve" | "deny".',
    };
  }

  if (all === "approve") {
    // The confirm describes what approve-all will approve: the unflagged
    // rows still pending. A row already decided (or past its TTL) is not
    // in the set — the card counts the same rows from what it shows.
    const unflagged = rows.filter(
      (row) =>
        !isFlagged(row) && effectiveBatchItemStatus(row, now) === "pending",
    );
    if (unflagged.length === 0) {
      // Nothing would be approved: this is a replay of a request that
      // already decided the batch. There is nothing to confirm, and the
      // request stays idempotent (the same statuses, no second resume).
    } else if (
      !confirm ||
      typeof confirm.count !== "number" ||
      !Number.isInteger(confirm.count) ||
      confirm.count < 0 ||
      typeof confirm.distinctTargets !== "number" ||
      !Number.isInteger(confirm.distinctTargets) ||
      confirm.distinctTargets < 0
    ) {
      return {
        ok: false,
        status: 400,
        code: "bad_request",
        message: "Approving all unflagged items requires confirm: { count, distinctTargets }.",
      };
    } else {
      const expected = {
        count: unflagged.length,
        distinctTargets: distinctTargetCount(unflagged),
      };
      if (
        confirm.count !== expected.count ||
        confirm.distinctTargets !== expected.distinctTargets
      ) {
        return {
          ok: false,
          status: 400,
          code: "bad_request",
          message: `confirm does not match this batch: expected { count: ${expected.count}, distinctTargets: ${expected.distinctTargets} }.`,
        };
      }
    }
  }

  const byId = new Map(rows.map((row) => [row.id, row]));
  const targets: Array<{ id: string; decision: BatchDecision }> = [];

  if (all !== undefined) {
    for (const row of rows) {
      if (!isFlagged(row)) targets.push({ id: row.id, decision: all });
    }
  } else {
    const seen = new Set<string>();
    for (const entry of decisions ?? []) {
      if (typeof entry?.id !== "string" || !DECISIONS.has(entry?.decision)) {
        return {
          ok: false,
          status: 400,
          code: "bad_request",
          message: 'Every decision needs { id, decision: "approve" | "deny" }.',
        };
      }
      const row = byId.get(entry.id);
      if (!row) {
        // Unknown, foreign, or from another batch: reject the request whole.
        return {
          ok: false,
          status: 400,
          code: "bad_request",
          message: "One of the items is not part of this batch.",
        };
      }
      // Verify-flagged (`verifier_flagged`) is never decidable. A
      // deterministically flagged row carries `target_not_in_research` or
      // `duplicate_target` — deciding it here is exactly the user's
      // per-item override.
      if (isVerifierFlagged(row)) {
        return {
          ok: false,
          status: 400,
          code: "bad_request",
          message: "Flagged items are shown for review and cannot be decided.",
        };
      }
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      targets.push({ id: entry.id, decision: entry.decision });
    }
  }

  const writes: BatchDecisionPlan["writes"] = [];
  const resulting: BatchDecisionPlan["resulting"] = rows.map((row) => ({
    id: row.id,
    status: effectiveBatchItemStatus(row, now),
  }));
  const statusById = new Map(resulting.map((entry) => [entry.id, entry.status]));

  for (const target of targets) {
    const row = byId.get(target.id)!;
    if (row.status !== "pending") continue; // already decided — replay-safe
    const planned =
      effectiveBatchItemStatus(row, now) === "expired"
        ? ("expired" as const)
        : target.decision === "approve"
          ? ("approved" as const)
          : ("denied" as const);
    writes.push({ id: target.id, status: planned });
    statusById.set(target.id, planned);
  }

  const decided = rows.every(
    (row) => isFlagged(row) || statusById.get(row.id) !== "pending",
  );

  if (decided) {
    // The batch closes with this request: anything still pending (a flagged
    // item `all` skipped, or one this request did not name) is written
    // `expired`, so no row lingers pending once the card is done.
    for (const row of rows) {
      if (statusById.get(row.id) === "pending") {
        statusById.set(row.id, "expired");
        writes.push({ id: row.id, status: "expired" });
      }
    }
  }

  return {
    ok: true,
    plan: {
      writes,
      resulting: rows.map((row) => ({ id: row.id, status: statusById.get(row.id)! })),
      decided: rows.length > 0 && decided,
    },
  };
}

/** The durable side of a decision — injected in tests, Supabase by default. */
export type BatchDecisionStore = {
  /** The batch's rows, oldest first, scoped to the owner (empty = no batch). */
  loadBatch(batchId: string, userId: string): Promise<BatchRowSource[]>;
  /**
   * Applies every planned write. All or nothing: a failure reverts what was
   * already written, so a batch is never left half-decided by one request.
   */
  writeDecisions(
    writes: BatchDecisionPlan["writes"],
    now: Date,
  ): Promise<void>;
};

export type BatchDecisionOutcome =
  | {
      ok: true;
      batchId: string;
      runId: string;
      /** The resulting status of every item, oldest first. */
      items: Array<{ id: string; status: "pending" | "approved" | "denied" | "expired" }>;
      decided: boolean;
      /** What the batch looked like before this call wrote anything. */
      decidedBefore: boolean;
      /**
       * True when this call wrote the decisions that closed the batch —
       * the only case that resumes the parked run.
       */
      resume: boolean;
      wrote: number;
    }
  | BatchDecisionRejection;

/**
 * Records one batch decision request.
 *
 * Validates the whole request before writing (an unknown id writes nothing),
 * applies the plan, and reports `resume` only when this call wrote the
 * decisions that closed the batch — so an idempotent replay, or a partial
 * decision, never resumes the run a second time.
 */
export async function decideBatchApprovals(input: {
  batchId: string;
  userId: string;
  request: BatchDecisionRequest;
  now?: Date;
  store?: BatchDecisionStore;
}): Promise<BatchDecisionOutcome> {
  const store = input.store ?? supabaseBatchDecisionStore;
  const now = input.now ?? new Date();

  const rows = await store.loadBatch(input.batchId, input.userId);
  if (rows.length === 0) {
    return { ok: false, status: 404, code: "not_found", message: "No such batch." };
  }

  const planned = planBatchDecisions({ rows, request: input.request, now });
  if (!planned.ok) return planned;

  const before = buildBatchView({ batchId: input.batchId, rows, now });
  if (planned.plan.writes.length > 0) {
    await store.writeDecisions(planned.plan.writes, now);
  }

  return {
    ok: true,
    batchId: input.batchId,
    runId: rows[0].run_id,
    items: planned.plan.resulting,
    decided: planned.plan.decided,
    // Wake the run only when this call wrote the decisions that closed the
    // batch: a partial decision (or an idempotent replay) writes nothing and
    // leaves the graph parked on the rows. A batch whose TTL ran out is
    // decided on paper already — the user's late decision still has to wake
    // the run, and it writes (expired), so it resumes.
    resume: planned.plan.decided && planned.plan.writes.length > 0,
    wrote: planned.plan.writes.length,
    decidedBefore: before?.decided ?? false,
  };
}

/** The Supabase-backed decision store (service role). */
export const supabaseBatchDecisionStore: BatchDecisionStore = {
  loadBatch: async (batchId, userId) => {
    const { data, error } = await supabaseAdmin()
      .from("approvals")
      .select(BATCH_COLUMNS)
      .eq("batch_id", batchId)
      .eq("user_id", userId)
      .order("created_at", { ascending: true });
    if (error) throw new Error(`Could not read the batch: ${error.message}`);
    return (data ?? []) as BatchApprovalRow[];
  },
  writeDecisions: async (writes, now) => {
    const decidedAt = now.toISOString();
    const groups = new Map<string, string[]>();
    for (const write of writes) {
      groups.set(write.status, [...(groups.get(write.status) ?? []), write.id]);
    }

    const applied: Array<{ status: string; ids: string[] }> = [];
    try {
      for (const [status, ids] of groups) {
        const { error } = await supabaseAdmin()
          .from("approvals")
          .update({ status, decided_at: decidedAt })
          .in("id", ids)
          .eq("status", "pending");
        if (error) throw new Error(`Could not record the batch decision: ${error.message}`);
        applied.push({ status, ids });
      }
    } catch (error) {
      // Compensate: one request decides the whole batch or none of it.
      for (const group of applied) {
        const { error: revertError } = await supabaseAdmin()
          .from("approvals")
          .update({ status: "pending", decided_at: null })
          .in("id", group.ids)
          .eq("status", group.status);
        if (revertError) {
          console.warn(
            "[approval-batch] could not revert a partial decision:",
            revertError.message,
          );
        }
      }
      throw error;
    }
  },
};
