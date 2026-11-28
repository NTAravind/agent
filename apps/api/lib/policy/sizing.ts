import { DELEGATION_CAPS } from "@/lib/policy/caps";

/**
 * Fan-out sizing (ADR §4, checklist 3.14).
 *
 * "Do X for each of N items" must not be squeezed into one step. When the
 * per-item children fit the budget, every item gets its own child; otherwise
 * the items are batched, and each batch-child returns a **per-item array** so
 * the personalization survives.
 *
 * ```
 * if N × S ≤ T:            per-item children — each stage gets N children
 *                          waves per stage = ceil(N / P)
 * else:                    B_max = floor(T / S)      // children budget per stage
 *                          b      = ceil(N / B_max)    // items per batch-child
 *                          B      = ceil(N / b)        // children per stage
 *                          waves per stage = ceil(B / P)
 * ```
 *
 * `T` = `maxChildrenPerTask` (25), `P` = `maxParallelChildren` (4).
 *
 * Bangalore (N=20, S=2): 20×2 = 40 > 25 → `B_max = 12`, `b = 2`, `B = 10` →
 * 10 batch-children per stage, 20 in total, 3 waves of ≤4 per stage.
 */

/** How one fan-out is sized. */
export type FanOutSizing = {
  /** The items the task covers. */
  items: number;
  /** The stages the task is split into. */
  stages: number;
  /** True when every item gets its own child (no batching). */
  perItem: boolean;
  /** Items per child (1 in the per-item case). */
  itemsPerChild: number;
  /** Children per stage. */
  childrenPerStage: number;
  /** Children in total, across all stages. */
  totalChildren: number;
  /** Waves per stage — each wave is at most `maxParallelChildren` children. */
  wavesPerStage: number;
};

/**
 * Sizes the fan-out of a task.
 *
 * Throws on nonsense input (a task always has at least one item and one
 * stage) — a malformed delegation fails fast, it never hangs.
 */
export function sizeFanOut(
  items: number,
  stages: number,
  caps: {
    maxChildrenPerTask: number;
    maxParallelChildren: number;
  } = DELEGATION_CAPS,
): FanOutSizing {
  if (!Number.isInteger(items) || items < 1) {
    throw new Error(`sizeFanOut: items must be a positive integer (got ${items}).`);
  }
  if (!Number.isInteger(stages) || stages < 1) {
    throw new Error(`sizeFanOut: stages must be a positive integer (got ${stages}).`);
  }

  const { maxChildrenPerTask: total, maxParallelChildren: parallel } = caps;

  // Per-item when it fits the budget; otherwise batch.
  if (items * stages <= total) {
    return {
      items,
      stages,
      perItem: true,
      itemsPerChild: 1,
      childrenPerStage: items,
      totalChildren: items * stages,
      wavesPerStage: Math.ceil(items / parallel),
    };
  }

  // The children budget per stage.
  const budgetPerStage = Math.floor(total / stages);
  // The items one batch-child carries.
  const itemsPerChild = Math.ceil(items / budgetPerStage);
  // The children one stage needs.
  const childrenPerStage = Math.ceil(items / itemsPerChild);

  return {
    items,
    stages,
    perItem: false,
    itemsPerChild,
    childrenPerStage,
    totalChildren: childrenPerStage * stages,
    wavesPerStage: Math.ceil(childrenPerStage / parallel),
  };
}

/**
 * The children of one stage, split into waves of at most `maxParallel`
 * children (the briefs of one delegate call).
 */
export function fanOutWaves(
  childrenPerStage: number,
  maxParallel: number = DELEGATION_CAPS.maxParallelChildren,
): number[][] {
  if (!Number.isInteger(childrenPerStage) || childrenPerStage < 0) {
    throw new Error(
      `fanOutWaves: childrenPerStage must be a non-negative integer (got ${childrenPerStage}).`,
    );
  }
  if (!Number.isInteger(maxParallel) || maxParallel < 1) {
    throw new Error(
      `fanOutWaves: maxParallel must be a positive integer (got ${maxParallel}).`,
    );
  }
  const waves: number[][] = [];
  for (let start = 0; start < childrenPerStage; start += maxParallel) {
    waves.push(
      Array.from(
        { length: Math.min(maxParallel, childrenPerStage - start) },
        (_, index) => start + index,
      ),
    );
  }
  return waves;
}
