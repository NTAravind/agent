import { approvalInputDigest } from "@/lib/approval-digest";
import type { ApprovalRow } from "@/lib/approvals";

/**
 * The tool gate's decision for one exact call.
 *
 * The gate asks: "is there a decision that authorizes *this* call?" The answer
 * is derived from the approval rows alone — the database row is the source of
 * truth, never an in-memory flag and never the interrupt's resume value.
 *
 * The rules (one approval authorizes one execution):
 *
 * - An approval is bound to `(run, tool, args_digest)`. Approving
 *   `write_note(path=a)` never authorizes `write_note(path=b)`.
 * - A pending row parks the run until the user decides.
 * - An approved row authorizes exactly one execution. After that execution
 *   `consumed_at` is set and the row authorizes nothing further — the next
 *   identical call needs a new decision.
 * - A denied row stays denied: the user said no, and a retry does not ask
 *   again.
 * - An expired row (nobody answered inside the TTL) is not an authorization;
 *   a later call may open a fresh request.
 * - A legacy row (no digest — created before the binding existed) keeps the
 *   old `(run, tool)` lookup until its TTL drains it, but once it is decided
 *   it may only authorize the call it was created for: the stored arguments
 *   are compared with the call's arguments.
 */

/** The approval storage the gate needs (Supabase-backed in production). */
export type ApprovalGateStore = {
  /** The newest approval bound to exactly these arguments. */
  findByDigest(input: {
    runId: string;
    toolName: string;
    argsDigest: string;
  }): Promise<ApprovalRow | null>;
  /** The newest approval without a digest (created before the binding). */
  findLegacy(input: { runId: string; toolName: string }): Promise<ApprovalRow | null>;
  /** Opens a new pending approval bound to these arguments. */
  create(input: {
    userId: string;
    runId: string;
    toolName: string;
    args: unknown;
    argsDigest: string;
    reason?: string;
  }): Promise<ApprovalRow>;
  /** Closes a pending row whose TTL passed. */
  expire(id: string): Promise<void>;
};

/** What the gate decided for one call. */
export type GateOutcome =
  /** The call may run now (`approval` is null when it needed no approval). */
  | { kind: "allow"; approval: ApprovalRow | null }
  /** The call must not run; the model has to re-plan without it. */
  | { kind: "deny"; status: "denied" | "expired"; approval: ApprovalRow | null }
  /** The run must park until the user decides on `approval`. */
  | { kind: "park"; approval: ApprovalRow; created: boolean };

/** The state of a call's approval, before any row is created. */
export type ApprovalInspection =
  | { state: "allow"; approval: ApprovalRow }
  | { state: "deny"; status: "denied"; approval: ApprovalRow }
  /** A pending row whose TTL passed — it never became a decision. */
  | { state: "ttl_expired"; approval: ApprovalRow }
  /** An already expired row: a later call may open a fresh request. */
  | { state: "expired"; approval: ApprovalRow }
  /** No decision exists (or the old one may not authorize this call). */
  | { state: "needs_approval"; approval: ApprovalRow | null };

/** True when the pending row is past its TTL. */
function isPastTtl(row: ApprovalRow, now: number): boolean {
  return Boolean(row.expires_at) && new Date(row.expires_at as string).getTime() <= now;
}

/**
 * Reads the approval state for one exact call without creating anything.
 *
 * The newest row for `(run, tool, args_digest)` wins; when there is none the
 * legacy `(run, tool)` row is consulted.
 */
export async function inspectApprovalForCall(
  input: { runId: string; toolName: string; args: unknown },
  store: ApprovalGateStore,
  now: number = Date.now(),
): Promise<ApprovalInspection> {
  const argsDigest = approvalInputDigest(input.args);
  const bound = await store.findByDigest({
    runId: input.runId,
    toolName: input.toolName,
    argsDigest,
  });

  if (bound) return inspectRow(bound, argsDigest, now);

  const legacy = await store.findLegacy({ runId: input.runId, toolName: input.toolName });
  if (!legacy) return { state: "needs_approval", approval: null };

  // A legacy row keeps the old lookup while it is pending: the run that was
  // parked before the deploy must still find its card.
  if (legacy.status === "pending") {
    if (isPastTtl(legacy, now)) return { state: "ttl_expired", approval: legacy };
    return { state: "needs_approval", approval: legacy };
  }

  // A decided legacy row may only authorize the call it was created for.
  if (approvalInputDigest(legacy.args ?? {}) === argsDigest) {
    return inspectRow(legacy, argsDigest, now);
  }

  return { state: "needs_approval", approval: null };
}

/** The state of one row that is bound to (or matches) the call's arguments. */
function inspectRow(row: ApprovalRow, argsDigest: string, now: number): ApprovalInspection {
  if (row.status === "pending") {
    if (isPastTtl(row, now)) return { state: "ttl_expired", approval: row };
    return { state: "needs_approval", approval: row };
  }
  if (row.status === "approved") {
    // Already used for its one execution → this call needs a new decision.
    if (row.consumed_at) return { state: "needs_approval", approval: null };
    return { state: "allow", approval: row };
  }
  if (row.status === "denied") return { state: "deny", status: "denied", approval: row };
  // Expired without a decision: it never authorized anything, and a later
  // call may open a fresh request.
  return { state: "expired", approval: row };
}

/**
 * Resolves the gate decision for one exact call, opening an approval when
 * there is none.
 *
 * The store is injected so the rules can be exercised without a database.
 */
export async function resolveApprovalForCall(
  input: {
    userId: string;
    runId: string;
    toolName: string;
    args: unknown;
    reason?: string;
  },
  store: ApprovalGateStore,
  now: number = Date.now(),
): Promise<GateOutcome> {
  const argsDigest = approvalInputDigest(input.args);
  const inspected = await inspectApprovalForCall(input, store, now);

  if (inspected.state === "allow") {
    return { kind: "allow", approval: inspected.approval };
  }
  if (inspected.state === "deny") {
    return { kind: "deny", status: "denied", approval: inspected.approval };
  }
  if (inspected.state === "ttl_expired") {
    // The card was abandoned: close it and refuse this call. A forgotten
    // card can never act silently. A later call may open a fresh request.
    await store.expire(inspected.approval.id);
    return { kind: "deny", status: "expired", approval: inspected.approval };
  }
  if (inspected.state === "expired") {
    // The old row is closed: open a fresh request for this call.
    const fresh = await store.create({
      userId: input.userId,
      runId: input.runId,
      toolName: input.toolName,
      args: input.args,
      argsDigest,
      reason: input.reason,
    });
    return { kind: "park", approval: fresh, created: true };
  }

  // A pending row exists: park on it (it may be the row this run created
  // before it was interrupted).
  if (inspected.approval) {
    return { kind: "park", approval: inspected.approval, created: false };
  }

  const fresh = await store.create({
    userId: input.userId,
    runId: input.runId,
    toolName: input.toolName,
    args: input.args,
    argsDigest,
    reason: input.reason,
  });
  return { kind: "park", approval: fresh, created: true };
}
