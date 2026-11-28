/**
 * The delegation caps (ADR §4, checklist 3.5).
 *
 * Every cap fails fast with a run event — never a hang, never a silent
 * truncation of the user's work.
 *
 * | cap | value | meaning |
 * |---|---|---|
 * | `maxDelegationDepth` | 2 | how deep a delegation chain may go (the lead is depth 0) |
 * | `maxChildrenPerTask` | 25 | total **direct** children of one task, across all stages |
 * | `maxParallelChildren` | 4 | children that may run at the same time — also the briefs per delegate call |
 * | `maxRevisionsPerTask` | 2 | how many revisions a task may get |
 * | `maxPlanBytes` | 64 KiB | the largest plan a task may carry |
 */

/** The caps every delegation run works under. */
export const DELEGATION_CAPS = {
  /** How deep a delegation chain may go (the lead is depth 0). */
  maxDelegationDepth: 2,
  /** Total direct children of one task, across all stages. */
  maxChildrenPerTask: 25,
  /** Children that may run at the same time (also the briefs per delegate call). */
  maxParallelChildren: 4,
  /** How many revisions a task may get. */
  maxRevisionsPerTask: 2,
  /** The largest plan (jsonb) a task may carry, in bytes. */
  maxPlanBytes: 64 * 1024,
} as const;

/** The byte size of a plan as it is stored (jsonb → utf-8 JSON). */
export function planByteSize(plan: unknown): number {
  const text =
    typeof plan === "string" ? plan : JSON.stringify(plan ?? null) ?? "null";
  return Buffer.byteLength(text, "utf8");
}

/** True when the plan fits the size cap. */
export function planFitsCap(
  plan: unknown,
  maxBytes: number = DELEGATION_CAPS.maxPlanBytes,
): boolean {
  return planByteSize(plan) <= maxBytes;
}

/** One exceeded cap. */
export type CapViolation = {
  /** Which cap was exceeded. */
  cap:
    | "max_delegation_depth"
    | "max_children_per_task"
    | "max_parallel_children"
    | "max_revisions_per_task"
    | "max_plan_bytes";
  /** The limit that was exceeded. */
  limit: number;
  /** What was asked for. */
  actual: number;
  /** A message for the run event. */
  message: string;
};

/** Checks the delegation depth a child would be created at. */
export function checkDepth(
  depth: number,
  maxDepth: number = DELEGATION_CAPS.maxDelegationDepth,
): CapViolation | null {
  if (depth <= maxDepth) return null;
  return {
    cap: "max_delegation_depth",
    limit: maxDepth,
    actual: depth,
    message: `Delegation depth ${depth} exceeds the limit of ${maxDepth}.`,
  };
}

/** Checks the number of children one task may have (total, across stages). */
export function checkChildCount(
  count: number,
  maxChildren: number = DELEGATION_CAPS.maxChildrenPerTask,
): CapViolation | null {
  if (count <= maxChildren) return null;
  return {
    cap: "max_children_per_task",
    limit: maxChildren,
    actual: count,
    message: `${count} children exceed the limit of ${maxChildren} for one task.`,
  };
}

/** Checks how many children may run at the same time. */
export function checkParallel(
  count: number,
  maxParallel: number = DELEGATION_CAPS.maxParallelChildren,
): CapViolation | null {
  if (count <= maxParallel) return null;
  return {
    cap: "max_parallel_children",
    limit: maxParallel,
    actual: count,
    message: `${count} parallel children exceed the limit of ${maxParallel}.`,
  };
}

/** Checks the plan size of a task. */
export function checkPlanSize(
  plan: unknown,
  maxBytes: number = DELEGATION_CAPS.maxPlanBytes,
): CapViolation | null {
  const size = planByteSize(plan);
  if (size <= maxBytes) return null;
  return {
    cap: "max_plan_bytes",
    limit: maxBytes,
    actual: size,
    message: `The plan is ${size} bytes, over the limit of ${maxBytes}.`,
  };
}
