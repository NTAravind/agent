import type { TaskBrief, TaskCaps, TaskStage } from "@agent/shared";

import {
  buildChildBrief,
  ProposedBriefSchema,
  type ProposedBrief,
} from "@/lib/agent/brief";
import { checkCapability, type CapabilityCard } from "@/lib/agent/capability";
import { canDelegateTo, type SpecialistPool } from "@/lib/agent/roster";
import {
  DELEGATION_CAPS,
  checkChildCount,
  type CapViolation,
} from "@/lib/policy/caps";

/**
 * The delegation plan of one supervisor run (ADR §2, checklist 3.3/3.5).
 *
 * The plan is the ordered stages and the children of each stage. It is built
 * once, by the server, from what the delegate model proposed — and every
 * rule that protects the user is applied here rather than in the graph:
 *
 * - a Bot outside the pool is **refused** (access), never silently used;
 * - the total number of children is capped (the plan is truncated);
 * - the plan always spans at least two specialists, so the cross-check has
 *   two perspectives;
 * - the child index is `stage * B + position` (D-D), so a retry reuses the
 *   same children.
 */

/** One child of the plan. */
export type DelegationChild = {
  /** The child's index in the plan (`stage * B + position`). */
  index: number;
  /** The stage this child belongs to. */
  stage: number;
  /** The position within its stage. */
  position: number;
  /** The specialist that runs it. */
  agentId: string;
  /** The specialist's display name. */
  name: string;
  /** The brief the child runs on. */
  brief: TaskBrief;
};

/** The plan itself. */
export type DelegationPlan = {
  /** The ordered stages. */
  stages: TaskStage[];
  /** The children, stage by stage. */
  children: DelegationChild[];
  /** How many children each stage has (index = stage number). */
  stageCounts: number[];
  /** The uniform width `B` the child index is built from. */
  width: number;
};

/** A delegation that was refused (each one becomes a run event). */
export type DelegationRefusal = {
  agentId: string;
  /**
   * Why the delegation was refused:
   *
   * - `not_in_pool` — **access**: the Bot is not in the delegation pool;
   * - `capability` — the Bot is allowed to receive the delegation but it
   *   lacks a skill or a tool the brief requires;
   * - `unknown_stage` / `duplicate` — the proposal itself was malformed.
   */
  reason: "not_in_pool" | "capability" | "unknown_stage" | "duplicate";
  message: string;
};

/** What the planner decided. */
export type BuildPlanResult = {
  plan: DelegationPlan;
  /** The refused delegations. */
  refusals: DelegationRefusal[];
  /** The caps that were hit. */
  violations: CapViolation[];
};

/** What the planner needs. */
export type BuildPlanInput = {
  /** What the delegate model proposed. */
  proposals: ProposedBrief[];
  /** The stages the model proposed (empty → one default stage). */
  stages: TaskStage[];
  /** The pool the lead may delegate to. */
  pool: SpecialistPool;
  /**
   * The capability cards of the pool (checklist 4.4). They decide what the
   * lead may know about a Bot, and — with them — whether a brief asks for
   * something the target Bot cannot do (the **capability** refusal).
   *
   * Without cards there is no capability check: only the access check runs.
   */
  cards?: readonly CapabilityCard[];
  /** The user's goal (the padded briefs carry it). */
  goal: string;
  /** The task that delegated (null for a root). */
  parentTaskId: string | null;
  /** The root of the task tree. */
  rootTaskId: string | null;
  /** The parent's effective tools — the delegation ceiling. */
  parentCeiling: string[] | null;
  /** The memory references the parent may pass on. */
  availableMemoryRefs?: string[];
  /** The caps to write into the briefs. */
  caps?: Partial<TaskCaps>;
  /** The total-children cap (defaults to the delegation cap). */
  maxChildren?: number;
  /** The parallel cap (defaults to the delegation cap). */
  maxParallel?: number;
};

/** The stage a plan gets when the model proposed none. */
const DEFAULT_STAGE: TaskStage = { name: "Delegation", dependsOnStages: [] };

/**
 * Normalizes the stages: at least one, and a stage may only depend on the
 * stages before it (a later or self dependency would be a cycle).
 */
export function normalizeStages(stages: TaskStage[]): TaskStage[] {
  if (stages.length === 0) return [DEFAULT_STAGE];
  return stages.map((stage, index) => ({
    name: stage.name,
    dependsOnStages: stage.dependsOnStages.filter(
      (dependency) => dependency >= 0 && dependency < index,
    ),
  }));
}

/**
 * Builds the delegation plan.
 *
 * Pure: the same proposals, pool and ceiling always produce the same plan —
 * which is what makes a retry reuse the same children.
 */
export function buildDelegationPlan(input: BuildPlanInput): BuildPlanResult {
  const maxChildren = input.maxChildren ?? DELEGATION_CAPS.maxChildrenPerTask;
  const stages = normalizeStages(input.stages);
  const refusals: DelegationRefusal[] = [];
  const violations: CapViolation[] = [];

  // 1. The proposals that survive the access, capability and stage checks.
  const byStage: ProposedBrief[][] = stages.map(() => []);
  const seen = new Set<string>();
  const cardById = new Map((input.cards ?? []).map((card) => [card.agentId, card]));
  for (const proposal of input.proposals) {
    // Access first: a Bot outside the pool has no capability card, so the
    // capability check cannot say anything about it.
    if (!canDelegateTo(input.pool, proposal.agentId)) {
      refusals.push({
        agentId: proposal.agentId,
        reason: "not_in_pool",
        message: `"${proposal.agentId}" is not in the delegation pool — the delegation was refused (access).`,
      });
      continue;
    }
    // Capability: the brief may only ask for what the Bot actually has.
    // The check runs only when a card exists — a Bot whose card could not
    // be read is never refused for a capability it may well have.
    const card = cardById.get(proposal.agentId);
    if (card) {
      const capability = checkCapability(card, {
        skills: proposal.skills,
        tools: proposal.allowedTools,
      });
      if (!capability.ok) {
        refusals.push({
          agentId: proposal.agentId,
          reason: "capability",
          message: capability.message,
        });
        continue;
      }
    }
    if (proposal.stage >= stages.length) {
      refusals.push({
        agentId: proposal.agentId,
        reason: "unknown_stage",
        message: `"${proposal.agentId}" named stage ${proposal.stage}, which does not exist — the delegation was refused.`,
      });
      continue;
    }
    const key = `${proposal.agentId}|${proposal.stage}|${proposal.objective}`;
    if (seen.has(key)) {
      refusals.push({
        agentId: proposal.agentId,
        reason: "duplicate",
        message: `"${proposal.agentId}" was delegated the same stage twice — the duplicate was dropped.`,
      });
      continue;
    }
    seen.add(key);
    byStage[proposal.stage].push(proposal);
  }

  // 2. The total-children cap truncates the plan (the later stages go first:
  //    they are the ones that depend on the earlier ones).
  let total = byStage.reduce((sum, list) => sum + list.length, 0);
  if (total > maxChildren) {
    const violation = checkChildCount(total, maxChildren);
    if (violation) violations.push(violation);
    let excess = total - maxChildren;
    for (let stage = stages.length - 1; stage >= 0 && excess > 0; stage -= 1) {
      while (byStage[stage].length > 0 && excess > 0) {
        byStage[stage].pop();
        excess -= 1;
        total -= 1;
      }
    }
  }

  // 3. The plan spans at least two specialists — the cross-check needs two
  //    perspectives.
  const distinct = new Set(byStage.flat().map((proposal) => proposal.agentId));
  if (distinct.size < 2) {
    for (const specialist of input.pool.specialists) {
      if (distinct.size >= 2) break;
      if (distinct.has(specialist.id)) continue;
      if (total >= maxChildren) break;
      byStage[0].push(
        ProposedBriefSchema.parse({
          agentId: specialist.id,
          objective: `Research "${input.goal}" from your own angle as ${specialist.name}${
            specialist.role ? ` (${specialist.role})` : ""
          }. Report the key findings with sources.`,
          stage: 0,
        }),
      );
      distinct.add(specialist.id);
      total += 1;
    }
  }

  // 4. The briefs and the child index (`stage * B + position`, D-D).
  //
  //    `B` is the width of the widest stage: the sizing math gives every
  //    stage the same width, and the widest one keeps the index unique when
  //    a model's stages happen to differ in size.
  const stageCounts = byStage.map((list) => list.length);
  const width = Math.max(1, ...stageCounts);
  const children: DelegationChild[] = [];
  for (const [stage, list] of byStage.entries()) {
    for (const [position, proposal] of list.entries()) {
      children.push({
        index: stage * width + position,
        stage,
        position,
        agentId: proposal.agentId,
        name:
          input.pool.specialists.find((specialist) => specialist.id === proposal.agentId)
            ?.name ?? proposal.agentId,
        brief: buildChildBrief({
          proposal,
          parentTaskId: input.parentTaskId,
          rootTaskId: input.rootTaskId,
          stages,
          parentCeiling: input.parentCeiling,
          availableMemoryRefs: input.availableMemoryRefs,
          caps: input.caps,
        }),
      });
    }
  }

  return {
    plan: { stages, children, stageCounts, width },
    refusals,
    violations,
  };
}

/**
 * The waves of one stage — each wave holds at most `maxParallel` children
 * and runs them together.
 *
 * A wave is the unit of parallelism: the children of one wave run at the same
 * time, the next wave starts when the previous one is terminal (ADR §2).
 */
export function stageWaves(
  children: DelegationChild[],
  maxParallel: number = DELEGATION_CAPS.maxParallelChildren,
): DelegationChild[][] {
  if (!Number.isInteger(maxParallel) || maxParallel < 1) {
    throw new Error(
      `stageWaves: maxParallel must be a positive integer (got ${maxParallel}).`,
    );
  }
  const waves: DelegationChild[][] = [];
  for (let start = 0; start < children.length; start += maxParallel) {
    waves.push(children.slice(start, start + maxParallel));
  }
  return waves;
}
