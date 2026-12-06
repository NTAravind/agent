import { z } from "zod";

import { WorkTaskStatusSchema } from "./transitions";

/**
 * Work tasks — the durable goal behind one or more runs.
 *
 * A task is the *what* (objective, brief, plan, status, result); a run is the
 * *attempt*. The task's status lives in the shared state machine
 * (`./transitions`), so the API writer and the mobile read model can never
 * disagree about it.
 *
 * No API route uses these schemas yet — they are the contract Phase 3 builds
 * on.
 */

/**
 * The ceilings of a task tree (Q13).
 *
 * The caps are written into the brief by the server and re-checked in the
 * gate: the model can never widen them.
 */
export const TaskCapsSchema = z.object({
  /** How deep the delegation tree may go. */
  max_depth: z.number().int().min(1).max(2).default(2),
  /** How many child tasks one parent may create in total. */
  max_children: z.number().int().min(1).max(25).default(25),
  /** How many children may run at the same time. */
  max_parallel: z.number().int().min(1).max(4).default(4),
  /** How many revisions the task may consume. */
  max_revisions: z.number().int().min(0).max(2).default(2),
  /** The largest plan the server accepts (64 KB). */
  max_plan_bytes: z.number().int().min(1).max(65_536).default(65_536),
});
export type TaskCaps = z.infer<typeof TaskCapsSchema>;

/** One stage of a task's plan. */
export const TaskStageSchema = z.object({
  /** The stage's name (the plan's step). */
  name: z.string().min(1).max(200),
  /** The stages this one waits for (their indexes in `stages`). */
  dependsOnStages: z.array(z.number().int().min(0)).default([]),
});
export type TaskStage = z.infer<typeof TaskStageSchema>;

/**
 * One file of a workspace manifest (Phase 5A).
 *
 * The manifest is what a handoff carries: **paths and metadata only**, never
 * the content. A child reads the file itself through `ws_read`, so the bytes
 * never travel through a brief, a prompt or a run result.
 */
export const WorkspaceManifestEntrySchema = z.object({
  /** The path inside the task's workspace (relative to its root). */
  path: z.string().min(1).max(500),
  /** The file's media type. */
  mime: z.string().min(1).max(200).default("text/plain"),
  /** The size in bytes. */
  size: z.number().int().min(0).default(0),
  /** What the file is for — the description the writer gave it. */
  description: z.string().max(1000).default(""),
  /** Who wrote it. */
  author: z.string().max(200).default(""),
  /** The sha256 of the bytes. */
  content_hash: z.string().max(128).default(""),
});
export type WorkspaceManifestEntry = z.infer<typeof WorkspaceManifestEntrySchema>;

/**
 * One file of the task's workspace manifest.
 *
 * The brief names the files the task expects to read (`kind: "input"`) and
 * the ones it produces (`kind: "output"`); the manifest metadata of a file
 * that was actually written rides along in the same entry.
 */
export const TaskWorkspaceEntrySchema = WorkspaceManifestEntrySchema.extend({
  /** What the file is for. */
  purpose: z.string().max(500).default(""),
  /** Whether the file is an input, an output or scratch space. */
  kind: z.enum(["input", "output", "scratch"]).default("output"),
});
export type TaskWorkspaceEntry = z.infer<typeof TaskWorkspaceEntrySchema>;

/**
 * The structured brief a task carries.
 *
 * The brief is the whole contract between the lead and a child: what to do,
 * what the answer must look like, what the child may read, which tools it
 * may use, and when it is done. It never carries a transcript.
 */
export const TaskBriefSchema = z.object({
  /** What the task has to achieve. */
  objective: z.string().min(1).max(4000),
  /** The JSON schema the answer must satisfy (null = free-form). */
  expected_output_schema: z.unknown().nullable().default(null),
  /** The context the child needs (never the whole transcript). */
  context: z.array(z.string().max(4000)).default([]),
  /** The memories the child may use (ids — the scope is enforced server-side). */
  memory_refs: z.array(z.string().min(1)).default([]),
  /** The skills the child may load. */
  skills: z.array(z.string().min(1)).default([]),
  /**
   * The items this child covers.
   *
   * One item for a per-item child, several for a batch-child (when the
   * per-item fan-out does not fit the children budget).
   */
  items: z.array(z.string().min(1)).default([]),
  /** The tools the child may call — the delegation ceiling. */
  allowed_tools: z.array(z.string().min(1)).default([]),
  /** What "done" means. */
  completion_criteria: z.record(z.string(), z.unknown()).default({}),
  /** The files the task expects to read and to produce. */
  workspace_manifest: z.array(TaskWorkspaceEntrySchema).default([]),
  /** The stages of the plan, in order. */
  stages: z.array(TaskStageSchema).default([]),
  /** The ceilings of the task tree. */
  caps: TaskCapsSchema.prefault({}),
  /**
   * The most plan steps this task may take.
   *
   * The default mirrors the agent graph's own `MAX_AGENT_STEPS`; the server
   * validates the value (a brief may lower it, never raise it beyond the
   * server's own bound).
   */
  max_steps: z.number().int().min(1).max(50).default(10),
  /**
   * The most tool rounds per step.
   *
   * The default mirrors the agent graph's own `MAX_TOOL_ROUNDS_PER_STEP`.
   */
  max_tool_rounds: z.number().int().min(1).max(10).default(4),
});
export type TaskBrief = z.infer<typeof TaskBriefSchema>;

/** A work task as the API and the app read it. */
export const WorkTaskSchema = z.object({
  id: z.string().uuid(),
  /** The owner. */
  userId: z.string().uuid(),
  /** The Bot the task is assigned to (null = unassigned). */
  agentId: z.string().uuid().nullable(),
  /** The root of the task tree (null = this task is the root). */
  rootTaskId: z.string().uuid().nullable(),
  /** The task that delegated this one (null = a root task). */
  parentTaskId: z.string().uuid().nullable(),
  /** The stage of the parent's plan this task belongs to. */
  stage: z.number().int().min(0).default(0),
  /** Rare cross-task dependencies. */
  dependsOn: z.array(z.string().uuid()).default([]),
  /** The server-derived idempotency key. */
  idempotencyKey: z.string().nullable(),
  /** The conversation the task was raised in. */
  conversationId: z.string().uuid().nullable(),
  /** The routine that created the task. */
  routineId: z.string().uuid().nullable(),
  /** The human-readable goal. */
  objective: z.string().min(1),
  /** The structured brief. */
  brief: TaskBriefSchema,
  /** The plan the lead maintains. */
  plan: z.array(z.unknown()).default([]),
  /** The status — the shared state machine. */
  status: WorkTaskStatusSchema,
  /** The structured result, written once at completion. */
  result: z.unknown().nullable(),
  /** What "done" means. */
  completionCriteria: z.record(z.string(), z.unknown()).default({}),
  /** The revisions the task consumed. */
  revisionCount: z.number().int().min(0).default(0),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkTask = z.infer<typeof WorkTaskSchema>;

/**
 * What a caller asks for when it creates a task.
 *
 * `client_request_id` is the caller's request id: the server derives the
 * idempotency key from it, so a retried request returns the task that was
 * created the first time. It is never derived from the objective.
 */
export const WorkTaskCreateSchema = z
  .object({
    /** What the task has to achieve. */
    objective: z.string().min(1).max(4000),
    /** The Bot the task is assigned to. */
    agentId: z.string().uuid().nullish(),
    /** The task that delegates this one. */
    parentTaskId: z.string().uuid().nullish(),
    /** The root of the task tree. */
    rootTaskId: z.string().uuid().nullish(),
    /** The stage of the parent's plan. */
    stage: z.number().int().min(0).max(64).optional(),
    /** Rare cross-task dependencies. */
    dependsOn: z.array(z.string().uuid()).optional(),
    /** The structured brief. */
    brief: TaskBriefSchema.optional(),
    /** The plan. */
    plan: z.array(z.unknown()).optional(),
    /** What "done" means. */
    completionCriteria: z.record(z.string(), z.unknown()).optional(),
    /** The conversation the task was raised in. */
    conversationId: z.string().uuid().nullish(),
    /** The routine that created the task. */
    routineId: z.string().uuid().nullish(),
    /** The caller's request id — the idempotency key is derived from it. */
    client_request_id: z.string().min(1).max(200).optional(),
    /** The same field in the app's camelCase spelling. */
    clientRequestId: z.string().min(1).max(200).optional(),
  })
  .transform((data) => ({
    ...data,
    client_request_id: data.client_request_id ?? data.clientRequestId,
  }));
export type WorkTaskCreate = z.infer<typeof WorkTaskCreateSchema>;

/**
 * A typed flag on a proposal or an approval row (Phase 3C, A2).
 *
 * A flag says **why** an item is held back. The codes are closed — the
 * server, the card and the app agree on the vocabulary, so nothing has to
 * be parsed out of free text:
 *
 * - `target_not_in_research` — the deterministic safeguards found the
 *   target nowhere in the raw tool output the round observed (A1). The user
 *   may still approve it item by item: that is their override.
 * - `duplicate_target` — another proposal of the same round carries the same
 *   target. Same override rule.
 * - `verifier_flagged` — the round's verifier flagged the proposal. Shown
 *   for review, **never** decidable, never executed.
 *
 * `detail` is optional free text for the server's own explanation (never
 * model text, never a second source of truth).
 */
export const ProposalFlagCodeSchema = z.enum([
  "target_not_in_research",
  "duplicate_target",
  "verifier_flagged",
]);
export type ProposalFlagCode = z.infer<typeof ProposalFlagCodeSchema>;

export const ProposalFlagSchema = z.object({
  code: ProposalFlagCodeSchema,
  detail: z.string().max(200).optional(),
});
export type ProposalFlag = z.infer<typeof ProposalFlagSchema>;

/**
 * The flags of one proposal or row. A malformed list is read as "no flags"
 * rather than dropping the whole record — a row with an unknown code must
 * still be shown to the user.
 */
export const ProposalFlagsSchema = z.array(ProposalFlagSchema).max(8).catch([]);
export type ProposalFlags = z.infer<typeof ProposalFlagsSchema>;

/**
 * A sensitive action a child run proposes instead of executing.
 *
 * A child never runs a sensitive external action itself: it returns the
 * action it would like to run, the lead raises **one** batch approval for
 * the round, and the lead executes it. `args_digest` is the canonical digest
 * of `args` — the same digest the approval binds to, so the approval can
 * never authorize a different call.
 */
export const ProposedActionSchema = z.object({
  /** The tool the child wants to run. */
  tool: z.string().min(1).max(200),
  /** The arguments it would run it with. */
  args: z.record(z.string(), z.unknown()).default({}),
  /** The canonical digest of `args` (sha256, hex). */
  args_digest: z.string().regex(/^[0-9a-f]{64}$/),
  /** Why the child wants it. */
  rationale: z.string().max(2000).default(""),
  /**
   * The child task the proposal was recorded on (null when the proposing run
   * has no task). The batch the lead raises is scoped to one root task, so
   * every proposal must say where it came from.
   */
  child_task_id: z.string().min(1).nullable().default(null),
  /** The child run that proposed it — the attempt whose ideas these are. */
  child_run_id: z.string().min(1).default(""),
  /**
   * The typed flags on this proposal (Phase 3C, A2). Empty when nothing
   * flagged it — the field is the source of truth, never a marker hidden in
   * the rationale. Absent on a proposal recorded before the field existed.
   */
  flags: ProposalFlagsSchema.optional(),
});
export type ProposedAction = z.infer<typeof ProposedActionSchema>;

/** The proposed actions of a child run. */
export const ProposedActionsSchema = z.array(ProposedActionSchema);
