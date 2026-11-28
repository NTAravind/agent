import type { RunStatus, WorkTaskStatus } from "@agent/shared";

/**
 * The shapes and the storage contract of the work-task service.
 *
 * `work_tasks` is written by exactly one writer — `status.ts` — and every
 * write goes through the service role with an explicit `user_id` filter
 * (the RLS policies grant clients SELECT only).
 */

/** A `work_tasks` row as the service reads it. */
export type WorkTaskRow = {
  id: string;
  user_id: string;
  agent_id: string | null;
  root_task_id: string | null;
  parent_task_id: string | null;
  stage: number;
  depends_on: string[];
  idempotency_key: string | null;
  conversation_id: string | null;
  routine_id: string | null;
  objective: string;
  brief: Record<string, unknown>;
  plan: unknown;
  status: WorkTaskStatus;
  result: unknown;
  completion_criteria: Record<string, unknown>;
  revision_count: number;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
};

/** One run of a task, with the number of approvals it is waiting for. */
export type TaskRunState = {
  id: string;
  status: RunStatus;
  /** Pending approvals of this run — a paused run may be an approval park. */
  pending_approvals: number;
  /** When the run started (the newest run decides the task's status). */
  created_at: string;
};

/** What a creation needs. */
export type CreateWorkTaskInput = {
  /** The owner — always taken from the caller's context, never from a body. */
  userId: string;
  objective: string;
  agentId?: string | null;
  conversationId?: string | null;
  routineId?: string | null;
  parentTaskId?: string | null;
  rootTaskId?: string | null;
  stage?: number;
  dependsOn?: string[];
  brief?: Record<string, unknown>;
  plan?: unknown;
  completionCriteria?: Record<string, unknown>;
  /**
   * The caller's request id — the idempotency key is derived from it. When it
   * is missing, a fresh uuid is used (two anonymous requests are two tasks).
   */
  clientRequestId?: string;
  /** The conversation the task belongs to (part of the idempotency key). */
  threadId?: string | null;
};

/** The conditional update the status writer performs. */
export type WorkTaskStatusUpdate = {
  taskId: string;
  to: WorkTaskStatus;
  /** The source statuses the writer expects (`WHERE status = ANY(...)`). */
  expectedFrom: WorkTaskStatus[];
  /** The new revision count (only for a revision transition). */
  revisionCount?: number;
  /** Set on the first `→ running`. */
  startedAt?: string | null;
  /** Set on the first transition into a terminal status. */
  finishedAt?: string | null;
};

/**
 * The storage the work-task service needs.
 *
 * The interface exists so the rules (transition table, actor matrix, revision
 * cap) can be exercised without a database; the production implementation is
 * `supabaseWorkTaskStore` in `store.ts`.
 */
export type WorkTaskStore = {
  /** Reads a task. When `userId` is given, the read is filtered by it. */
  get(taskId: string, userId?: string | null): Promise<WorkTaskRow | null>;
  /** The tasks of a root task (the whole tree), newest first. */
  listByRoot(rootTaskId: string, userId: string): Promise<WorkTaskRow[]>;
  /** The direct children of a task. */
  listChildren(parentTaskId: string, userId: string): Promise<WorkTaskRow[]>;
  /**
   * Inserts a task. Returns the existing row when the idempotency key is
   * already taken (`created: false`) — a retried request never duplicates.
   */
  create(input: {
    row: Omit<WorkTaskRow, "id" | "status" | "revision_count" | "started_at" | "finished_at" | "created_at" | "updated_at">;
    idempotencyKey: string;
  }): Promise<{ task: WorkTaskRow | null; created: boolean }>;
  /**
   * The single conditional update of the status writer. Returns the updated
   * row, or `null` when no row matched the condition.
   */
  updateStatus(update: WorkTaskStatusUpdate): Promise<WorkTaskRow | null>;
  /** The task a run belongs to, and the run's owner. */
  findRunTask(runId: string): Promise<{ taskId: string | null; userId: string } | null>;
  /** The parent of a task (for the lead's descendant check). */
  findParentTaskId(taskId: string): Promise<string | null>;
  /** The runs of a task, newest first. */
  listTaskRuns(taskId: string): Promise<TaskRunState[]>;
};

/** The task does not exist (for this user). */
export class WorkTaskNotFoundError extends Error {
  constructor(readonly taskId: string) {
    super(`Work task ${taskId} was not found.`);
    this.name = "WorkTaskNotFoundError";
  }
}

/** The transition is not in the table, or not for this actor. */
export class IllegalTransitionError extends Error {
  constructor(
    readonly from: WorkTaskStatus,
    readonly to: WorkTaskStatus,
    readonly actor: string,
  ) {
    super(`A ${actor} may not move a work task from ${from} to ${to}.`);
    this.name = "IllegalTransitionError";
  }
}

/** The task has used up its revision budget. */
export class RevisionLimitError extends Error {
  constructor(
    readonly revisionCount: number,
    readonly maxRevisions: number,
  ) {
    super(
      `The task already used ${revisionCount} of ${maxRevisions} allowed revisions.`,
    );
    this.name = "RevisionLimitError";
  }
}

/** The actor may not touch this task at all. */
export class WorkTaskAccessError extends Error {
  constructor(
    readonly actor: string,
    readonly reason: string,
  ) {
    super(`A ${actor} may not change this work task: ${reason}`);
    this.name = "WorkTaskAccessError";
  }
}
