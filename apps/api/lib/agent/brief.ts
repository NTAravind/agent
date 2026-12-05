import {
  TaskBriefSchema,
  type TaskBrief,
  type TaskCaps,
  type TaskStage,
} from "@agent/shared";
import { z } from "zod";

import { DELEGATION_CAPS } from "@/lib/policy/caps";
import { briefCeiling, effectiveTools } from "@/lib/policy/tools";

/**
 * The structured brief a delegated child runs on (BOT_MASTER_SPEC §4,
 * checklist 3.3).
 *
 * The brief is the whole contract between the lead and the child: what to
 * do, what the answer must look like, which context and memories it may
 * read, which tools it may call, and when it is done. It never carries a
 * transcript — only summaries.
 *
 * Three things are the **server's** decision, never the model's:
 *
 * - `allowed_tools` — the delegation ceiling: the parent's effective tools
 *   ∩ the tools the model asked for. A brief can only narrow.
 * - `caps` — the ceilings of the tree (depth, children, parallel, revisions,
 *   plan size).
 * - `memory_refs` — only references the parent could read itself.
 */

/** The default step limit (mirrors the graph's `MAX_AGENT_STEPS`). */
export const DEFAULT_MAX_STEPS = 10;
/** The default tool-round limit (mirrors `MAX_TOOL_ROUNDS_PER_STEP`). */
export const DEFAULT_MAX_TOOL_ROUNDS = 4;
/** The largest step limit a brief may ask for. */
export const MAX_ALLOWED_STEPS = 50;
/** The largest tool-round limit a brief may ask for. */
export const MAX_ALLOWED_TOOL_ROUNDS = 10;

/** The most context summaries one brief may carry. */
const MAX_CONTEXT_ENTRIES = 10;
/** The most characters of one context summary. */
const MAX_CONTEXT_LENGTH = 2000;
/** The most memory references one brief may carry. */
const MAX_MEMORY_REFS = 50;
/** The most skills one brief may carry. */
const MAX_SKILLS = 20;
/** The most tools one brief may name. */
const MAX_ALLOWED_TOOLS = 100;

/**
 * What the delegate model proposes for one child.
 *
 * The model may propose the *content* of a brief; it may never decide the
 * ceiling, the caps or which memories exist.
 */
export const ProposedBriefSchema = z.object({
  /** The specialist to delegate to. */
  agentId: z.string().min(1).max(100),
  /** What this child must achieve (self-contained). */
  objective: z.string().min(1).max(2000),
  /** The stage this child belongs to (0-based). */
  stage: z.number().int().min(0).max(64).default(0),
  /** The JSON schema the answer must satisfy (null = free-form). */
  expectedOutputSchema: z.unknown().nullable().default(null),
  /** The context the child needs — summaries only, never a transcript. */
  context: z.array(z.string().max(4000)).max(20).default([]),
  /** The memories the child may use (ids the parent selected). */
  memoryRefs: z.array(z.string().min(1).max(200)).max(100).default([]),
  /** The skills the child may load. */
  skills: z.array(z.string().min(1).max(200)).max(50).default([]),
  /** The tools the child may call — intersected with the parent's ceiling. */
  allowedTools: z.array(z.string().min(1).max(200)).max(200).default([]),
  /** What "done" means. */
  completionCriteria: z.record(z.string(), z.unknown()).default({}),
  /** The child's own step limit (validated; default 10). */
  maxSteps: z.number().optional(),
  /** The child's own tool-round limit (validated; default 4). */
  maxToolRounds: z.number().optional(),
  /** The items this child covers (a batch-child covers several). */
  items: z.array(z.string().min(1).max(500)).max(100).default([]),
});
export type ProposedBrief = z.infer<typeof ProposedBriefSchema>;

/** What one brief is built from. */
export type BuildChildBriefInput = {
  /** The validated proposal. */
  proposal: ProposedBrief;
  /** The task that delegated this one (null for a root brief). */
  parentTaskId: string | null;
  /** The root of the task tree. */
  rootTaskId: string | null;
  /** The ordered stages of the delegation. */
  stages: TaskStage[];
  /**
   * The parent's effective tools — the delegation ceiling. `null` means the
   * parent is unrestricted.
   */
  parentCeiling: string[] | null;
  /**
   * The memory references the parent may pass on (its own access). A
   * proposal may only name references from this list — a child never gets
   * memory the parent could not read.
   */
  availableMemoryRefs?: string[];
  /** The caps to write into the brief (defaults to the delegation caps). */
  caps?: Partial<TaskCaps>;
  /** The items this child covers (overrides the proposal's items). */
  items?: string[];
};

/**
 * Validates a step limit: a positive integer within the server's bound.
 *
 * A garbage value falls back to the default; a value above the bound is
 * clamped to it — a brief may lower the limits, never raise them past what
 * the server allows.
 */
export function validateStepLimit(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return fallback;
  }
  return Math.min(value, max);
}

/**
 * Builds the brief of one delegated child.
 *
 * The result is parsed through the shared `TaskBriefSchema`, so the brief
 * that is stored is always the contract the API and the app agree on.
 */
export function buildChildBrief(input: BuildChildBriefInput): TaskBrief {
  const { proposal } = input;

  // The ceiling: the parent's effective tools ∩ the tools the model asked
  // for. An empty model list means "not specified" — the parent's ceiling
  // then stands on its own.
  const requested =
    proposal.allowedTools.length > 0 ? proposal.allowedTools : null;
  const ceiling = effectiveTools(null, input.parentCeiling, requested);
  const allowedTools = ceiling ?? [];

  // The memory references the parent could read — and only those.
  const available = new Set(input.availableMemoryRefs ?? []);
  const memoryRefs = proposal.memoryRefs
    .filter((ref) => available.has(ref))
    .slice(0, MAX_MEMORY_REFS);

  const context = proposal.context
    .slice(0, MAX_CONTEXT_ENTRIES)
    .map((entry) => entry.slice(0, MAX_CONTEXT_LENGTH));

  const caps: TaskCaps = TaskBriefSchema.shape.caps.parse({
    max_depth: DELEGATION_CAPS.maxDelegationDepth,
    max_children: DELEGATION_CAPS.maxChildrenPerTask,
    max_parallel: DELEGATION_CAPS.maxParallelChildren,
    max_revisions: DELEGATION_CAPS.maxRevisionsPerTask,
    max_plan_bytes: DELEGATION_CAPS.maxPlanBytes,
    ...(input.caps ?? {}),
  });

  const items = input.items ?? proposal.items;

  return TaskBriefSchema.parse({
    objective: proposal.objective,
    expected_output_schema: proposal.expectedOutputSchema ?? null,
    context,
    memory_refs: memoryRefs,
    skills: proposal.skills.slice(0, MAX_SKILLS),
    allowed_tools: allowedTools.slice(0, MAX_ALLOWED_TOOLS),
    completion_criteria: proposal.completionCriteria,
    workspace_manifest: [],
    stages: input.stages,
    caps,
    max_steps: validateStepLimit(
      proposal.maxSteps,
      DEFAULT_MAX_STEPS,
      MAX_ALLOWED_STEPS,
    ),
    max_tool_rounds: validateStepLimit(
      proposal.maxToolRounds,
      DEFAULT_MAX_TOOL_ROUNDS,
      MAX_ALLOWED_TOOL_ROUNDS,
    ),
    ...(items.length > 0 ? { items } : {}),
  });
}

/**
 * The context summaries a later stage receives from an earlier one.
 *
 * Only short summaries — never a transcript, never another Bot's raw output
 * beyond what the lead chose to pass on.
 */
export function stageContextFromResults(
  results: Array<{ name: string; answer: string }>,
): string[] {
  return results
    .filter((entry) => entry.answer.trim().length > 0)
    .map(
      (entry) =>
        `${entry.name}: ${entry.answer.slice(0, MAX_CONTEXT_LENGTH)}`,
    );
}

/**
 * The delegation ceiling a stored brief carries.
 *
 * The brief is the durable record of what the parent granted, so a run that
 * resumes long after the delegation can restore its ceiling from it. An
 * empty list means "no restriction" (the same convention as `briefCeiling`).
 */
export function ceilingFromBrief(brief: unknown): string[] | null {
  const allowed = (brief as { allowed_tools?: unknown } | null)?.allowed_tools;
  if (!Array.isArray(allowed)) return null;
  const names = allowed.filter(
    (name): name is string => typeof name === "string" && name.length > 0,
  );
  return briefCeiling(names);
}

/**
 * The tool names a stored brief **names** — the raw `allowed_tools` list.
 *
 * Unlike `ceilingFromBrief` this does not turn an empty list into "no
 * restriction": it answers "which tools did this brief name?", which is
 * what the late-round MCP rule asks (Phase 3C, Part B). A brief that names
 * no tool names none.
 */
export function briefAllowedTools(brief: unknown): string[] {
  const allowed = (brief as { allowed_tools?: unknown } | null)?.allowed_tools;
  if (!Array.isArray(allowed)) return [];
  return allowed.filter(
    (name): name is string => typeof name === "string" && name.length > 0,
  );
}

/**
 * The tool-round limit a stored brief carries (Phase 3C).
 *
 * `null` when the brief carries none — the caller then uses the graph's own
 * bound. A value above the server's maximum is clamped to it.
 */
export function briefToolRounds(brief: unknown): number | null {
  const rounds = (brief as { max_tool_rounds?: unknown } | null)?.max_tool_rounds;
  if (typeof rounds !== "number" || !Number.isInteger(rounds) || rounds < 1) {
    return null;
  }
  return Math.min(rounds, MAX_ALLOWED_TOOL_ROUNDS);
}
