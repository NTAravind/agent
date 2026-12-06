/**
 * Central permission policy (BOT_MASTER_SPEC §4, checklist 3.1).
 *
 * A child's effective tool set is the pure intersection of three sources:
 *
 *   effectiveTools(childPermissions, parentCeiling, briefAllowedTools)
 *     = child ∩ parentCeiling ∩ brief
 *
 * - `childPermissions` — what the child Bot may use on its own (its config,
 *   its MCP enablement, its skills).
 * - `parentCeiling`    — the parent's effective tools at delegation time.
 *   Delegation can never grant more than the parent has; the server stores
 *   this ceiling on the child (`brief.allowed_tools`), never the model.
 * - `briefAllowedTools` — the tools named in the delegation brief. A brief
 *   may only narrow further.
 *
 * `null` / `undefined` means *unconstrained* (that source imposes no limit);
 * an empty array means *nothing is allowed* by that source. The result is
 * therefore `null` only when every source is unconstrained, and otherwise a
 * sorted, de-duplicated array that is a subset of every constrained input —
 * skills and briefs can only ever narrow, never widen.
 *
 * This module is the pure core: the gate (`tool_gate`) and the offered set
 * (`toolsForStep`) enforce it once wired in Phase 3A.
 */

/** One source of tool permission: unconstrained (`null`) or an allowlist. */
export type ToolAllowance = readonly string[] | null | undefined;

/**
 * The ceiling a stored brief carries.
 *
 * The brief's `allowed_tools` is the *stored* form: an empty list means the
 * parent granted no restriction (the same convention `narrowToolSet` uses
 * for a skill without a tools list). `null` means unrestricted; a non-empty
 * list is the ceiling the child may not exceed.
 */
export function briefCeiling(
  allowedTools: readonly string[] | null | undefined,
): string[] | null {
  if (!allowedTools || allowedTools.length === 0) return null;
  return [...allowedTools];
}

/**
 * True when the delegation ceiling allows this tool.
 *
 * `null` / `undefined` / an empty list means *unrestricted* (the same
 * convention as `briefCeiling`).
 */
export function ceilingAllows(
  ceiling: readonly string[] | null | undefined,
  tool: string,
): boolean {
  if (!ceiling || ceiling.length === 0) return true;
  return ceiling.includes(tool);
}

/**
 * The tools of a set that the ceiling allows.
 *
 * Used by `toolsForStep` — a child never even *sees* a tool its parent did
 * not grant it.
 */
export function filterByCeiling(
  names: readonly string[],
  ceiling: readonly string[] | null | undefined,
): string[] {
  if (!ceiling || ceiling.length === 0) return [...names];
  return names.filter((name) => ceiling.includes(name));
}

/**
 * Splits the calls of one round into the permitted and the refused ones.
 *
 * The gate uses it before anything else: a call outside the delegation
 * ceiling is refused — never executed, never parked on an approval.
 */
export function partitionByCeiling<T extends { name: string }>(
  calls: readonly T[],
  ceiling: readonly string[] | null | undefined,
): { permitted: T[]; refused: T[] } {
  const permitted: T[] = [];
  const refused: T[] = [];
  for (const call of calls) {
    if (ceilingAllows(ceiling, call.name)) permitted.push(call);
    else refused.push(call);
  }
  return { permitted, refused };
}

/**
 * The tools a delegated child may never call.
 *
 * `start_background_run` starts durable work of its own. A child that may
 * start background runs would grow a second, untracked tree outside the
 * delegation the server bounded (depth, children, revisions) — the very
 * divergence the engine-of-record rule forbids. The rule is the server's:
 * the model never grants it, and the gate refuses a forced call.
 */
export const CHILD_FORBIDDEN_TOOLS: readonly string[] = ["start_background_run"];

/**
 * The tools the **server** may call but a model may never.
 *
 * `workspace_keep_file` is the Review Files decision (Phase 5A): the server
 * raises it as an approval row and executes it on the parent's behalf once
 * the user approved it. A model must never call it — keeping a file is the
 * user's decision, and the model cannot make it.
 *
 * A server-only tool is:
 *
 * - **never offered** to a model (it is filtered out of the tool list), and
 * - **refused by the gate** unless the call is marked as the server's own
 *   (`call.server === true`) — a model that forces the call is refused, not
 *   parked on an approval.
 */
export const SERVER_ONLY_TOOLS: readonly string[] = ["workspace_keep_file"];

/** True when the tool is the server's own — a model may never call it. */
export function isServerOnlyTool(name: string): boolean {
  return SERVER_ONLY_TOOLS.includes(name);
}

/**
 * Splits the calls of one round into the permitted and the refused ones.
 *
 * Three server rules apply, in this order:
 *
 * 1. the **forbidden tools** — a tool this run may never call at all
 *    (a delegated child starting background work);
 * 2. the **server-only tools** — a tool only the server may call. A call
 *    that is not marked as the server's own is refused, whatever the model
 *    did;
 * 3. the **delegation ceiling** — a tool the parent never granted is
 *    refused (never executed, never parked on an approval).
 *
 * The reason travels with the refusal so the gate can log *why* a call was
 * turned down.
 *
 * A call the **server** raised (`server: true`) is not bound by the
 * delegation ceiling: the ceiling bounds what a *model* may call, and this
 * call is the server's own (the Review Files decision). The forbidden list
 * still applies to it.
 */
export function partitionByPolicy<T extends { name: string; server?: boolean }>(
  calls: readonly T[],
  policy: {
    ceiling?: readonly string[] | null;
    forbidden?: readonly string[];
  },
): {
  permitted: T[];
  refused: Array<{ call: T; reason: "ceiling" | "forbidden" | "server_only" }>;
} {
  const forbidden = new Set(policy.forbidden ?? []);
  const permitted: T[] = [];
  const refused: Array<{ call: T; reason: "ceiling" | "forbidden" | "server_only" }> = [];
  for (const call of calls) {
    if (forbidden.has(call.name)) {
      refused.push({ call, reason: "forbidden" });
      continue;
    }
    if (isServerOnlyTool(call.name) && call.server !== true) {
      // The model tried to call a tool only the server may call.
      refused.push({ call, reason: "server_only" });
      continue;
    }
    if (call.server !== true && !ceilingAllows(policy.ceiling, call.name)) {
      refused.push({ call, reason: "ceiling" });
      continue;
    }
    permitted.push(call);
  }
  return { permitted, refused };
}

/**
 * Intersects the three permission sources of a (possibly delegated) run.
 *
 * Never widens: every tool in the result is present in each constrained
 * input. Deterministic (sorted) so callers and tests can compare directly.
 */
export function effectiveTools(
  childPermissions: ToolAllowance,
  parentCeiling: ToolAllowance,
  briefAllowedTools: ToolAllowance,
): string[] | null {
  const constrained: Array<readonly string[]> = [];
  if (childPermissions != null) constrained.push(childPermissions);
  if (parentCeiling != null) constrained.push(parentCeiling);
  if (briefAllowedTools != null) constrained.push(briefAllowedTools);

  // No source constrains anything → no restriction at all.
  if (constrained.length === 0) return null;

  // Start from the first constrained set (de-duplicated) and keep only what
  // every other constrained set also allows.
  let allowed = new Set(constrained[0]);
  for (let index = 1; index < constrained.length; index += 1) {
    const keep = new Set(constrained[index]);
    for (const name of allowed) {
      if (!keep.has(name)) allowed.delete(name);
    }
  }

  return [...allowed].sort();
}
