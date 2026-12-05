import type { ProposalFlag, ProposalFlagCode, ProposedAction } from "@agent/shared";

import type { ProposalArgSchema } from "@/lib/agent/proposals";
import {
  normalizeTarget,
  targetFieldsFor,
} from "@/lib/agent/targets";
import { declarations } from "@/lib/agent/tools";

/**
 * Deterministic batch safeguards (Phase 3B follow-up, step 3).
 *
 * The verifier is a model, so it cannot be the security boundary: these are
 * the checks that run in `approve_actions` **before the card is built**,
 * in code, never in a prompt — schema and size validation, target
 * extraction, the provenance and duplicate flags, and the numbers the
 * approve-all endpoint re-checks against the batch.
 *
 * Everything here is pure: the inputs are the proposals, the round's
 * **observed** targets (the candidates extracted from the raw output of the
 * tools that fetched external data — Phase 3C, A1) and the tool catalog —
 * no database, no model.
 *
 * The flags are **typed** (Phase 3C, A2): a proposal that the safeguards
 * flag carries `{ code: "target_not_in_research" }` or
 * `{ code: "duplicate_target" }` in its `flags` array — the source of
 * truth, read by the approval row, the batch GET and the mobile card. The
 * old convention (a marker in the row's free-text `reason`) is only *read*
 * now, for the rows written before the typed field existed.
 */

/** The cap on one argument field (16 KiB). Larger proposals are dropped. */
export const MAX_TARGET_FIELD_BYTES = 16 * 1024;

/** The cap on a proposal's whole args object (64 KiB). */
export const MAX_TARGET_ARGS_BYTES = 64 * 1024;

/** The cap on one batch (25 items). The root proposal cap is also 25. */
export const MAX_BATCH_ITEMS = 25;

/**
 * The flags the deterministic safeguards can raise — the subset of the
 * shared flag codes that is not the verifier's.
 */
export type FlagReason = Extract<
  ProposalFlagCode,
  "target_not_in_research" | "duplicate_target"
>;

/** The typed flag of one safeguard verdict. */
export function flagOf(reason: FlagReason): ProposalFlag {
  return { code: reason };
}

/**
 * The legacy marker the old convention wrote into the row's `reason`
 * (` [flag:target_not_in_research]`). **Read-only**: the typed `flags`
 * field is the source of truth, and a row that carries a typed flag never
 * needs this. It exists so a row written before the typed field still
 * renders its flag.
 */
export function parseLegacyFlagMarker(reason: string | null | undefined): FlagReason | null {
  if (!reason) return null;
  const match = /\s\[flag:(target_not_in_research|duplicate_target)\]\s*$/.exec(reason);
  return match ? (match[1] as FlagReason) : null;
}

/**
 * The row's rationale without the legacy marker — what the card shows as
 * the reason for the action.
 */
export function stripLegacyFlagMarker(reason: string | null | undefined): string | null {
  if (!reason) return reason ?? null;
  const stripped = reason.replace(/\s\[flag:(target_not_in_research|duplicate_target)\]\s*$/, "").trim();
  return stripped || null;
}

/** The string values of one argument field (a string or an array of them). */
function stringValues(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === "string");
  }
  return [];
}

/**
 * The outbound target(s) of a proposal — recipient address(es), URL,
 * phone — extracted from args with the per-tool registry and the generic
 * target-key fallback. Normalized (trimmed, lowercased, `mailto:` stripped,
 * punctuation trimmed, phone digits, URL host lowercased) and deduplicated
 * within one proposal, so comparisons, provenance checks and the approve-all
 * confirm all speak the same language. A tool with no target field (an
 * internal write, say) extracts nothing: there is no outbound target to be
 * absent from the research.
 */
export function extractTargets(tool: string, args: unknown): string[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const record = args as Record<string, unknown>;
  const fields = targetFieldsFor(tool);
  const found = new Set<string>();
  for (const field of fields) {
    for (const raw of stringValues(record[field])) {
      const target = normalizeTarget(raw);
      if (target) found.add(target);
    }
  }
  return [...found];
}

/** How the safeguards read a tool's args schema (injectable in tests). */
export type SchemaFor = (tool: string) => ProposalArgSchema | null;

/**
 * The server's schema for a built-in tool (the same catalog the gate and
 * the proposal builder read). MCP tools are not in it — they arrive as a
 * JSON schema with no server-side validator, so they return null and their
 * args are size-checked only, exactly like the gate treats them.
 */
export const defaultSchemaFor: SchemaFor = (tool) => {
  const candidate = (declarations as Record<string, { inputSchema?: unknown }>)[tool]
    ?.inputSchema as { safeParse?: unknown } | undefined;
  return candidate && typeof candidate.safeParse === "function"
    ? (candidate as ProposalArgSchema)
    : null;
};

/**
 * The schema-and-size gate for one proposal: args must fit the field (16
 * KiB) and total (64 KiB) caps and validate against the tool's schema when
 * the server has one. Invalid proposals never reach the card — they are
 * dropped and reported as a run event. `schemaFor: null` skips the schema
 * half (size caps still apply).
 */
export function validateProposalArgs(
  tool: string,
  args: unknown,
  schemaFor: SchemaFor | null = defaultSchemaFor,
): { ok: true } | { ok: false; reason: string } {
  const json = JSON.stringify(args ?? null);
  if (Buffer.byteLength(json, "utf8") > MAX_TARGET_ARGS_BYTES) {
    return { ok: false, reason: `args exceed the ${MAX_TARGET_ARGS_BYTES}-byte cap` };
  }

  if (args && typeof args === "object" && !Array.isArray(args)) {
    for (const [field, value] of Object.entries(args as Record<string, unknown>)) {
      const strings = stringValues(value);
      if (
        strings.some(
          (entry) => Buffer.byteLength(entry, "utf8") > MAX_TARGET_FIELD_BYTES,
        )
      ) {
        return {
          ok: false,
          reason: `field "${field}" exceeds the ${MAX_TARGET_FIELD_BYTES}-byte cap`,
        };
      }
    }
  }

  const schema = schemaFor ? schemaFor(tool) : null;
  if (schema) {
    const parsed = schema.safeParse(args);
    if (!parsed.success) {
      const issue = parsed.error?.issues?.[0]?.message ?? "invalid arguments";
      return { ok: false, reason: `args fail the ${tool} schema: ${issue}` };
    }
  }
  return { ok: true };
}

/** One proposal the batch kept, with its typed flags. */
export type KeptProposal = {
  proposal: ProposedAction;
  /**
   * The typed flags the safeguards raised (Phase 3C, A2). Empty for a clean
   * proposal; at most one flag — research absence is reported before
   * duplication.
   */
  flags: ProposalFlag[];
};

/** One proposal the batch refused to raise (reported as a run event). */
export type DroppedProposal = {
  tool: string;
  reason: string;
  digest: string;
};

/**
 * The pre-card filter: validates every proposal (schema + size), extracts
 * its targets and flags it against the round's **observed** targets, flags
 * duplicate targets, and enforces the batch cap. Pure and order-preserving:
 * what survives is what the card shows, in proposal order.
 *
 * - **provenance** — a proposal whose target is not among the targets the
 *   round observed (the raw outputs of the tools that fetched external
 *   data) is flagged `target_not_in_research`. The comparison is **exact**
 *   on the normalized values: a paraphrase or a partial address is not the
 *   address. An empty corpus is not a pass — a target nobody observed is
 *   exactly what the check exists to catch. A proposal with no extractable
 *   target has nothing to verify and is never provenance-flagged.
 * - **duplicates** — a target proposed by more than one proposal flags
 *   every proposal that carries it (the verify-flagged ones keep verify's
 *   verdict: `verifier_flagged`).
 * - **precedence** — research absence is reported before duplication, and
 *   verify's verdict before both.
 */
export function filterBatchProposals(input: {
  proposals: readonly ProposedAction[];
  /**
   * The targets the round **observed** — the candidates extracted from the
   * raw outputs of the tools that fetched external data (Phase 3C, A1).
   * Model-written text is never part of it.
   */
  observedTargets?: readonly string[];
  /** Defaults to the built-in catalog; pass null to disable schema checks. */
  schemaFor?: SchemaFor | null;
  /** Digests verify flagged — those stay verify-flagged. */
  flaggedDigests?: Iterable<string>;
  maxBatch?: number;
}): { kept: KeptProposal[]; dropped: DroppedProposal[] } {
  const observed = new Set<string>();
  for (const raw of input.observedTargets ?? []) {
    const normalized = normalizeTarget(raw);
    if (normalized) observed.add(normalized);
  }
  const verify = input.flaggedDigests ? new Set(input.flaggedDigests) : null;
  const schemaFor = input.schemaFor === undefined ? defaultSchemaFor : input.schemaFor;
  const maxBatch = input.maxBatch ?? MAX_BATCH_ITEMS;

  const kept: KeptProposal[] = [];
  const dropped: DroppedProposal[] = [];
  for (const proposal of input.proposals) {
    const verdict = validateProposalArgs(proposal.tool, proposal.args, schemaFor);
    if (!verdict.ok) {
      dropped.push({
        tool: proposal.tool,
        reason: verdict.reason,
        digest: proposal.args_digest,
      });
      continue;
    }
    kept.push({ proposal, flags: [] });
  }

  // Provenance: the target must be among the targets the round observed.
  // Verify's verdict dominates — a verify-flagged digest is flagged as
  // `verifier_flagged`, never with a safeguard flag.
  const targetsOf = kept.map((entry) =>
    extractTargets(entry.proposal.tool, entry.proposal.args),
  );
  kept.forEach((entry, index) => {
    if (verify?.has(entry.proposal.args_digest)) {
      entry.flags = [{ code: "verifier_flagged" }];
      return;
    }
    const targets = targetsOf[index];
    if (targets.length > 0 && !targets.some((target) => observed.has(target))) {
      entry.flags = [flagOf("target_not_in_research")];
    }
  });

  // Duplicates: a target carried by more than one proposal flags every
  // proposal that carries it (verify's own flags are left alone).
  const owners = new Map<string, number>();
  targetsOf.forEach((targets) => {
    for (const target of targets) owners.set(target, (owners.get(target) ?? 0) + 1);
  });
  kept.forEach((entry, index) => {
    if (entry.flags.length > 0) return;
    if (targetsOf[index].some((target) => (owners.get(target) ?? 0) > 1)) {
      entry.flags = [flagOf("duplicate_target")];
    }
  });

  // The batch cap: proposal order, first 25 wins.
  const capped = kept.slice(0, maxBatch);
  for (const extra of kept.slice(maxBatch)) {
    dropped.push({
      tool: extra.proposal.tool,
      reason: `exceeds the ${maxBatch}-item batch cap`,
      digest: extra.proposal.args_digest,
    });
  }
  return { kept: capped, dropped };
}

/**
 * How many distinct targets a set of rows carries — the number the
 * approve-all `confirm` restates, computed from the stored args on both
 * sides (the card shows the same `targets` this counts), so a client and
 * the server cannot disagree about what "approve all" means.
 */
export function distinctTargetCount(
  rows: ReadonlyArray<{ tool_name: string | null; args: unknown }>,
): number {
  const found = new Set<string>();
  for (const row of rows) {
    for (const target of extractTargets(row.tool_name ?? "", row.args)) {
      found.add(target);
    }
  }
  return found.size;
}
