import type { ApprovalStatus, ProposalFlag, RunStatus, WorkTaskStatus } from "@agent/shared";

import type { WorkTaskRow } from "@/lib/work-tasks/types";

/**
 * The rows the Bot-centric views read (Phase 6A).
 *
 * The views are **reads**: they never write `work_tasks`, `workspace_files`
 * or `approvals`. Every read goes through the service role **with an
 * explicit `user_id` filter** — the RLS policies grant the clients SELECT
 * only, and the service role must not skip the filter either.
 */

/** One run, as the views read it. */
export type BotViewRun = {
  id: string;
  user_id: string;
  agent_id: string | null;
  work_task_id: string | null;
  parent_run_id: string | null;
  status: RunStatus;
  goal: string;
  result: unknown;
  created_at: string;
  finished_at: string | null;
};

/** One approval, as the views read it. */
export type BotViewApproval = {
  id: string;
  user_id: string;
  run_id: string;
  batch_id: string | null;
  tool_name: string | null;
  args: unknown;
  args_digest: string | null;
  reason: string | null;
  status: ApprovalStatus;
  expires_at: string | null;
  created_at: string;
  flagged: boolean;
  flags: ProposalFlag[] | null;
};

/** One timeline event, as the views read it. */
export type BotViewEvent = {
  id: number;
  run_id: string;
  type: string;
  payload: Record<string, unknown> | null;
  created_at: string;
};

/** One Bot, as the views read it. */
export type BotViewAgent = {
  id: string;
  name: string;
  avatar: unknown;
};

/** The status of a task, as the store filters on it. */
export type BotViewTaskStatus = WorkTaskStatus;

/**
 * The storage the Bot views need.
 *
 * The interface exists so the rules (ownership, bounds, grouping, ordering)
 * can be exercised without a database; the production implementation is
 * `supabaseBotViewStore` in `store.ts`.
 */
export type BotViewStore = {
  /**
   * The caller's tasks, newest first.
   *
   * The filters are the ones `GET /api/work-tasks` accepts: the Bot, the
   * status and the root-only flag. The method reads **one page** plus one
   * extra row (so the caller knows whether another page follows).
   */
  listTasks(input: {
    userId: string;
    agentId?: string | null;
    status?: BotViewTaskStatus | null;
    rootOnly?: boolean;
    limit: number;
    offset: number;
  }): Promise<WorkTaskRow[]>;

  /** One task of the caller (null when it is not theirs, or does not exist). */
  getTask(taskId: string, userId: string): Promise<WorkTaskRow | null>;

  /** The caller's tasks with the given ids (the ones that exist). */
  listTasksByIds(taskIds: string[], userId: string): Promise<WorkTaskRow[]>;

  /** The whole tree of a root task — the root itself and everything below. */
  listTree(rootTaskId: string, userId: string): Promise<WorkTaskRow[]>;

  /** The runs of the caller, narrowed by task, by id or by Bot. */
  listRuns(input: {
    userId: string;
    taskIds?: string[];
    runIds?: string[];
    agentId?: string | null;
    limit?: number;
  }): Promise<BotViewRun[]>;

  /** The pending approvals of the given runs. */
  listPendingApprovals(runIds: string[]): Promise<BotViewApproval[]>;

  /** The caller's pending approvals (the inbox), oldest first. */
  listUserPendingApprovals(userId: string, limit: number): Promise<BotViewApproval[]>;

  /** The recent timeline events of the given runs, newest first. */
  listEvents(runIds: string[], limit: number): Promise<BotViewEvent[]>;

  /** One Bot of the caller (null when it is not theirs). */
  getAgent(agentId: string, userId: string): Promise<BotViewAgent | null>;

  /** The caller's Bots with the given ids (the ones that exist). */
  listAgents(agentIds: string[], userId: string): Promise<BotViewAgent[]>;

  /** How many of the caller's workspace files the Bot wrote, per status. */
  countAgentFiles(
    agentId: string,
    userId: string,
  ): Promise<{ kept: number; pendingReview: number }>;

  /** How many routines the Bot owns. */
  countAgentRoutines(agentId: string, userId: string): Promise<number>;
};
