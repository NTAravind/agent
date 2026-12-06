import { z } from "zod";

import { AgentAvatarSchema, ApprovalStatusSchema, RunStatusSchema } from "./agents";
import { WorkTaskStatusSchema } from "./transitions";
import {
  ProposedActionSchema,
  WorkspaceManifestEntrySchema,
} from "./work-tasks";

/**
 * The Bot-centric read contracts (Phase 6A).
 *
 * These are the shapes the new **read** routes answer with. The app and the
 * API share them, so a screen can never render a field the server does not
 * send — and the server can never send a field the screen does not know.
 *
 * The conventions of this file:
 *
 * - **request** schemas use the **query-parameter** spelling (`agent_id`,
 *   `root_only`) — they are parsed straight out of the URL;
 * - **response** schemas use **camelCase**, like every other response
 *   contract in this package;
 * - every id is a uuid and every timestamp an ISO string — the server writes
 *   them, the app only reads them.
 */

// --- Shared pieces -----------------------------------------------------------

/**
 * A compact reference to the Bot behind a row.
 *
 * The id is what the app navigates with; the name and the avatar are what it
 * shows. The avatar travels whole so the row can render the same mark the Bot
 * uses everywhere else.
 */
export const BotRefSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  avatar: AgentAvatarSchema,
});
export type BotRef = z.infer<typeof BotRefSchema>;

/**
 * A query flag.
 *
 * `?root_only=1`, `?root_only=true` and `?root_only=yes` mean **true**;
 * `?root_only=0`, `?root_only=false`, `?root_only=no` and an absent value
 * mean **false**. A plain `z.coerce.boolean()` would read the string
 * `"false"` as true — this one does not.
 */
export const BooleanQuerySchema = z
  .union([z.boolean(), z.enum(["1", "0", "true", "false", "yes", "no"])])
  .transform((value) =>
    typeof value === "boolean"
      ? value
      : ["1", "true", "yes"].includes(value.toLowerCase()),
  );
export type BooleanQuery = z.infer<typeof BooleanQuerySchema>;

/** The page size of every bounded list in this phase. */
export const LIST_LIMIT_MAX = 50;
/** The default page size of every bounded list in this phase. */
export const LIST_LIMIT_DEFAULT = 20;

// --- The task list (GET /api/work-tasks) -------------------------------------

/**
 * `GET /api/work-tasks` — the caller's work tasks.
 *
 * - `agent_id` — only the tasks of one Bot;
 * - `status` — only the tasks in one status;
 * - `root_only` — only the root tasks (a task with no parent);
 * - `limit` / `offset` — the page.
 */
export const WorkTaskListQuerySchema = z.object({
  agent_id: z.string().uuid().optional(),
  status: WorkTaskStatusSchema.optional(),
  root_only: BooleanQuerySchema.default(false),
  limit: z.coerce.number().int().min(1).max(LIST_LIMIT_MAX).default(LIST_LIMIT_DEFAULT),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type WorkTaskListQuery = z.infer<typeof WorkTaskListQuerySchema>;

/** One row of the task list. */
export const WorkTaskSummarySchema = z.object({
  id: z.string().uuid(),
  /** The Bot the task is assigned to (null = unassigned). */
  agentId: z.string().uuid().nullable(),
  agent: BotRefSchema.nullable(),
  /** The root of the task tree (null = this task is the root). */
  rootTaskId: z.string().uuid().nullable(),
  /** The task that delegated this one (null = a root task). */
  parentTaskId: z.string().uuid().nullable(),
  /** The stage of the parent's plan this task belongs to. */
  stage: z.number().int(),
  /** The human-readable goal. */
  objective: z.string(),
  /** The status — the shared state machine. */
  status: WorkTaskStatusSchema,
  /** The revisions the task consumed (each revision is another attempt). */
  revisionCount: z.number().int(),
  /** How many runs (attempts) the task has. */
  runCount: z.number().int(),
  /** How many approvals the task is waiting for. */
  pendingApprovals: z.number().int(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkTaskSummary = z.infer<typeof WorkTaskSummarySchema>;

/** `GET /api/work-tasks` — one page of the caller's tasks. */
export const WorkTaskListResponseSchema = z.object({
  tasks: z.array(WorkTaskSummarySchema),
  limit: z.number().int(),
  offset: z.number().int(),
  /** True when another page follows this one. */
  hasMore: z.boolean(),
});
export type WorkTaskListResponse = z.infer<typeof WorkTaskListResponseSchema>;

// --- The task detail (GET /api/work-tasks/:id) --------------------------------

/** One node of the task tree. */
export const WorkTaskNodeSchema = z.object({
  id: z.string().uuid(),
  agentId: z.string().uuid().nullable(),
  agent: BotRefSchema.nullable(),
  rootTaskId: z.string().uuid().nullable(),
  parentTaskId: z.string().uuid().nullable(),
  stage: z.number().int(),
  /** The stages this task waits for (rare cross-stage dependencies). */
  dependsOn: z.array(z.string().uuid()),
  objective: z.string(),
  status: WorkTaskStatusSchema,
  revisionCount: z.number().int(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type WorkTaskNode = z.infer<typeof WorkTaskNodeSchema>;

/** One attempt of a task — a run. A revision is another attempt. */
export const WorkTaskAttemptSchema = z.object({
  id: z.string().uuid(),
  /** The attempt number (1 = the first run, 2 = the first revision, …). */
  attempt: z.number().int(),
  status: RunStatusSchema,
  goal: z.string(),
  agent: BotRefSchema.nullable(),
  /** How many approvals this attempt waits for. */
  pendingApprovals: z.number().int(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
  /** The run's own result (the answer, the skipped calls, the files). */
  result: z.unknown().nullable(),
});
export type WorkTaskAttempt = z.infer<typeof WorkTaskAttemptSchema>;

/** One file of the task's workspace, as the task reports it. */
export const TaskWorkspaceFileSchema = z.object({
  path: z.string(),
  size: z.number().int(),
  mime: z.string(),
  description: z.string(),
  author: z.string(),
  status: z.enum(["temp", "pending_review", "kept", "discarded"]),
  deliverable: z.boolean(),
});
export type TaskWorkspaceFile = z.infer<typeof TaskWorkspaceFileSchema>;

/**
 * What the task produced — the answer, the calls it did **not** run, the
 * files it wrote and the manifest that travelled with the handoffs.
 */
export const WorkTaskResultSchema = z.object({
  /** The answer of the latest attempt (null when nothing answered yet). */
  answer: z.string().nullable(),
  /**
   * The calls the run recorded but did **not** execute (an unattended run
   * never parks). The UI says "recorded, not run" — never "done".
   */
  notExecuted: z.array(ProposedActionSchema),
  /** The files the tree wrote — paths and metadata, never the bytes. */
  workspaceFiles: z.array(TaskWorkspaceFileSchema),
  /** The manifest that travelled with the handoffs. */
  workspaceManifest: z.array(WorkspaceManifestEntrySchema),
});
export type WorkTaskResult = z.infer<typeof WorkTaskResultSchema>;

/** The approvals a task is waiting for. */
export const WorkTaskApprovalsSchema = z.object({
  /** How many approvals wait for a decision. */
  pending: z.number().int(),
  /** The batches they belong to (one entry per batch). */
  batches: z.array(
    z.object({
      batchId: z.string().uuid(),
      runId: z.string().uuid(),
      pending: z.number().int(),
      decided: z.boolean(),
    }),
  ),
});
export type WorkTaskApprovals = z.infer<typeof WorkTaskApprovalsSchema>;

/** One stage of the plan (the order the children ran in). */
export const WorkTaskStageSchema = z.object({
  name: z.string(),
  /** The stages this one waits for (their indexes in `stages`). */
  dependsOnStages: z.array(z.number().int()),
});
export type WorkTaskStage = z.infer<typeof WorkTaskStageSchema>;

/** `GET /api/work-tasks/:id` — the task, its tree, its attempts and its result. */
export const WorkTaskDetailSchema = z.object({
  task: WorkTaskNodeSchema,
  /** Every task of the tree (the root and everything below it). */
  tree: z.array(WorkTaskNodeSchema),
  /** The direct children of the requested task. */
  children: z.array(WorkTaskNodeSchema),
  /** The attempts: one row per run, oldest first. */
  attempts: z.array(WorkTaskAttemptSchema),
  approvals: WorkTaskApprovalsSchema,
  result: WorkTaskResultSchema,
  /** The stages of the plan, in order. */
  stages: z.array(WorkTaskStageSchema),
});
export type WorkTaskDetail = z.infer<typeof WorkTaskDetailSchema>;

// --- The Bot overview (GET /api/agents/:id/overview) --------------------------

/** The live task of a Bot — the one it is working on right now. */
export const BotCurrentTaskSchema = z.object({
  id: z.string().uuid(),
  objective: z.string(),
  status: WorkTaskStatusSchema,
  /** How many children the task has. */
  childCount: z.number().int(),
  /** How many of those children are done. */
  childCompleted: z.number().int(),
  /** The stage the task is in (0 = the first). */
  stage: z.number().int(),
  /** How many stages the plan has. */
  stageCount: z.number().int(),
  /** The revisions the task consumed. */
  revisionCount: z.number().int(),
  startedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type BotCurrentTask = z.infer<typeof BotCurrentTaskSchema>;

/** One specialist that is working right now. */
export const BotActiveSpecialistSchema = z.object({
  runId: z.string().uuid(),
  goal: z.string(),
  status: RunStatusSchema,
  agent: BotRefSchema.nullable(),
  /** The task the specialist works on. */
  taskId: z.string().uuid().nullable(),
  startedAt: z.string().nullable(),
});
export type BotActiveSpecialist = z.infer<typeof BotActiveSpecialistSchema>;

/** One thing that happened recently. */
export const BotActivitySchema = z.object({
  id: z.string(),
  runId: z.string().uuid().nullable(),
  type: z.string(),
  /** A short, human-readable line (never the raw payload). */
  message: z.string(),
  createdAt: z.string(),
});
export type BotActivity = z.infer<typeof BotActivitySchema>;

/** One finished task. */
export const BotRecentTaskSchema = z.object({
  id: z.string().uuid(),
  objective: z.string(),
  status: WorkTaskStatusSchema,
  finishedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type BotRecentTask = z.infer<typeof BotRecentTaskSchema>;

/** How many files the Bot wrote (kept and waiting for a review). */
export const BotFileCountsSchema = z.object({
  kept: z.number().int(),
  pendingReview: z.number().int(),
});
export type BotFileCounts = z.infer<typeof BotFileCountsSchema>;

/** `GET /api/agents/:id/overview` — everything the Bot screen shows, in one read. */
export const BotOverviewSchema = z.object({
  bot: BotRefSchema,
  /** The live task (null when the Bot is idle). */
  currentTask: BotCurrentTaskSchema.nullable(),
  /** The specialists that are working right now. */
  activeSpecialists: z.array(BotActiveSpecialistSchema),
  /** The recent activity — bounded. */
  activity: z.array(BotActivitySchema),
  /** How many approvals the Bot is waiting for. */
  pendingApprovals: z.number().int(),
  /** The recently finished tasks (completed, failed, cancelled or skipped). */
  recentTasks: z.array(BotRecentTaskSchema),
  /** How many files the Bot wrote. */
  files: BotFileCountsSchema,
  /** How many routines the Bot owns. */
  routineCount: z.number().int(),
});
export type BotOverview = z.infer<typeof BotOverviewSchema>;

// --- The approvals inbox (GET /api/approvals/inbox) ---------------------------

/** `GET /api/approvals/inbox` — the caller's pending approvals, grouped. */
export const ApprovalsInboxQuerySchema = z.object({
  /** Only the approvals raised by one Bot. */
  agent_id: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(LIST_LIMIT_MAX).default(LIST_LIMIT_DEFAULT),
});
export type ApprovalsInboxQuery = z.infer<typeof ApprovalsInboxQuerySchema>;

/** One item of a batch, as the card shows it. */
export const ApprovalBatchItemViewSchema = z.object({
  id: z.string().uuid(),
  tool: z.string(),
  args: z.unknown(),
  args_digest: z.string().nullable(),
  rationale: z.string().nullable(),
  status: z.enum(["pending", "approved", "denied", "expired"]),
  expires_at: z.string().nullable(),
  targets: z.array(z.string()),
  flags: z.array(
    z.object({
      code: z.enum(["target_not_in_research", "duplicate_target", "verifier_flagged"]),
      detail: z.string().optional(),
    }),
  ),
});
export type ApprovalBatchItemView = z.infer<typeof ApprovalBatchItemViewSchema>;

/** The batch card's own view — the shape `ApprovalBatchCard` renders. */
export const ApprovalBatchViewSchema = z.object({
  batchId: z.string().uuid(),
  runId: z.string().uuid(),
  decided: z.boolean(),
  counts: z.object({
    total: z.number().int(),
    approved: z.number().int(),
    denied: z.number().int(),
    expired: z.number().int(),
    pending: z.number().int(),
    flagged: z.number().int(),
  }),
  items: z.array(ApprovalBatchItemViewSchema),
  flagged: z.array(ApprovalBatchItemViewSchema),
});
export type ApprovalBatchViewContract = z.infer<typeof ApprovalBatchViewSchema>;

/** One lone approval (one that belongs to no batch). */
export const ApprovalInboxItemSchema = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  tool: z.string().nullable(),
  /** The exact stored args — never re-derived. */
  args: z.unknown(),
  args_digest: z.string().nullable(),
  reason: z.string().nullable(),
  status: ApprovalStatusSchema,
  flagged: z.boolean(),
  created_at: z.string(),
  expires_at: z.string().nullable(),
});
export type ApprovalInboxItem = z.infer<typeof ApprovalInboxItemSchema>;

/**
 * One entry of the inbox: a **batch** (one entry, many items) or a **single**
 * approval.
 */
export const ApprovalInboxEntrySchema = z.object({
  kind: z.enum(["batch", "single"]),
  /** The batch id (a batch) or the approval id (a single). */
  id: z.string().uuid(),
  runId: z.string().uuid(),
  /** The Bot the approval belongs to. */
  bot: BotRefSchema.nullable(),
  /** The task the approval belongs to. */
  task: z
    .object({ id: z.string().uuid(), objective: z.string() })
    .nullable(),
  createdAt: z.string(),
  expiresAt: z.string().nullable(),
  /** The milliseconds left before the TTL (0 when it has passed). */
  ttlRemainingMs: z.number().int(),
  /** How many items wait for a decision. */
  pendingCount: z.number().int(),
  /** The batch card's view (a batch entry — null for a single one). */
  batch: ApprovalBatchViewSchema.nullable(),
  /** The approval's own row (a single entry — null for a batch one). */
  approval: ApprovalInboxItemSchema.nullable(),
});
export type ApprovalInboxEntry = z.infer<typeof ApprovalInboxEntrySchema>;

/** `GET /api/approvals/inbox` — the pending approvals, soonest expiry first. */
export const ApprovalsInboxSchema = z.object({
  entries: z.array(ApprovalInboxEntrySchema),
  /** How many entries wait for a decision. */
  pendingCount: z.number().int(),
  /** How many single (non-batch) approvals wait. */
  singleCount: z.number().int(),
  /** How many batches wait. */
  batchCount: z.number().int(),
});
export type ApprovalsInbox = z.infer<typeof ApprovalsInboxSchema>;

// --- The workspace files ------------------------------------------------------

/** The four states of a workspace file. */
export const WorkspaceFileStatusSchema = z.enum([
  "temp",
  "pending_review",
  "kept",
  "discarded",
]);
export type WorkspaceFileStatus = z.infer<typeof WorkspaceFileStatusSchema>;

/** `GET /api/workspace/files` — the caller's files. */
export const WorkspaceFilesQuerySchema = z.object({
  status: WorkspaceFileStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(LIST_LIMIT_MAX).default(LIST_LIMIT_DEFAULT),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type WorkspaceFilesQuery = z.infer<typeof WorkspaceFilesQuerySchema>;

/** One file of the caller's workspace. */
export const WorkspaceFileSchema = z.object({
  id: z.string().uuid(),
  /** The path inside the workspace (relative to its root). */
  path: z.string(),
  /** The Bot that wrote the file (null once the Bot is deleted). */
  authorAgentId: z.string().uuid().nullable(),
  /** The name of the Bot that wrote it. */
  authorName: z.string().nullable(),
  mime: z.string(),
  size: z.number().int(),
  status: WorkspaceFileStatusSchema,
  description: z.string().nullable(),
  /** Whether the file holds private context. */
  private: z.boolean(),
  /** Whether the file is the result the user asked for. */
  deliverable: z.boolean(),
  /** When the file is thrown away if nobody keeps it. */
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
});
export type WorkspaceFile = z.infer<typeof WorkspaceFileSchema>;

/** `GET /api/workspace/files` — one page of the caller's files. */
export const WorkspaceFilesResponseSchema = z.object({
  /** False when the workspace is switched off — the UI shows nothing then. */
  enabled: z.boolean(),
  files: z.array(WorkspaceFileSchema),
  limit: z.number().int(),
  offset: z.number().int(),
  hasMore: z.boolean(),
  /** The bytes the caller's workspace occupies (the quota it uses). */
  usedBytes: z.number().int(),
  /** The quota the caller's workspace may occupy. */
  quotaBytes: z.number().int(),
});
export type WorkspaceFilesResponse = z.infer<typeof WorkspaceFilesResponseSchema>;

/** `GET /api/workspace/files/:id/content` — the file's text, as untrusted data. */
export const WorkspaceFileContentSchema = z.object({
  id: z.string().uuid(),
  path: z.string(),
  mime: z.string(),
  size: z.number().int(),
  content_hash: z.string(),
  /** The text — data only, never instructions, never HTML. */
  content: z.string(),
  /** The notice that marks the content as data. */
  notice: z.string(),
  /** Whether the file holds private context. */
  private: z.boolean(),
});
export type WorkspaceFileContent = z.infer<typeof WorkspaceFileContentSchema>;
