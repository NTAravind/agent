import { createHash } from "node:crypto";

/**
 * Canonical JSON and the argument digests derived from it.
 *
 * Two approvals must never be interchangeable, so every approval is bound to
 * the exact arguments it approves. The binding uses one canonical digest:
 * the same one the ordinary-chat approval grants already use
 * (`lib/chat/approval-grant.ts`), extracted here so both paths agree.
 *
 * The digest is canonical, not textual: object keys are sorted recursively,
 * so `{a: 1, b: 2}` and `{b: 2, a: 1}` produce the same digest. Arrays keep
 * their order (their order is meaningful).
 */

/**
 * Canonical JSON: object keys are sorted recursively so two structurally equal
 * inputs always produce the same digest regardless of key order.
 */
export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      out[key] = canonicalize(source[key]);
    }
    return out;
  }
  return value;
}

/** Stable digest of a tool input. */
export function approvalInputDigest(input: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(canonicalize(input ?? {})) ?? "{}";
  } catch {
    serialized = String(input);
  }
  return createHash("sha256").update(serialized).digest("hex");
}

/**
 * The execution idempotency key `K` (ADR "Approval consumption point").
 *
 * `K = sha256(run_id | tool_name | args_digest)` — derived at runtime from the
 * approval row, never stored: the row already carries all three parts, so K
 * is reproducible from it. The model never supplies it.
 *
 * K is what makes a retry safe. The approval is consumed *after* a successful
 * execution, so a crash between the side effect and the consume write would
 * re-run the tool. Internal creation-shaped tools therefore de-duplicate on K:
 * the second attempt sees the recorded effect instead of creating a second
 * row. External send tools would pass K to the provider as its idempotency
 * key (there is no external send tool today).
 */
export function approvalExecutionKey(
  runId: string,
  toolName: string,
  argsDigest: string,
): string {
  return createHash("sha256")
    .update(`${runId}|${toolName}|${argsDigest}`)
    .digest("hex");
}
