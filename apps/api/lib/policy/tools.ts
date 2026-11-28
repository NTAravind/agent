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
