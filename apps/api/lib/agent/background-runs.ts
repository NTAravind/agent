import { LIVE_WORK_TASK_STATUSES, TaskBriefSchema } from "@agent/shared";
import type { RunStatus } from "@agent/shared";

import {
  createRun,
  failRun,
  findRunByIdempotencyKey,
  loadRunContext,
  RunCreationError,
  type CreateRunInput,
  type RunContextRow,
} from "@/lib/agent/runs";
import { inngest } from "@/lib/inngest/client";
import { agentRunRequested } from "@/lib/inngest/events";
import { supabaseAdmin } from "@/lib/supabase/server";
import {
  createWorkTask,
  findWorkTaskByIdempotencyKey,
  workTaskIdempotencyKey,
} from "@/lib/work-tasks/store";
import type { WorkTaskRow } from "@/lib/work-tasks/types";

/**
 * Starting durable background work from a model's tool call (checklist 3.10).
 *
 * The tool is the model-side door to the durable machinery: it creates a
 * `work_tasks` row and an `agent_runs` row and hands the run to Inngest. The
 * model never writes a row itself — the service below does, through the same
 * `createRun` + `agentRunRequested` path the start route uses.
 *
 * Three server rules:
 *
 * 1. **The identity is the run's, not the model's.** The Bot, the
 *    conversation and the timezone come from the calling run's row (the
 *    thread's Bot is the fallback). The model chooses only *what* the
 *    background task should achieve.
 * 2. **The call is idempotent.** The tool-call id is the client request id,
 *    so the task's idempotency key is stable across retries: a replay
 *    returns the *same* task and the *same* run — never a duplicate.
 * 3. **A child may not start background work.** A delegated child would
 *    grow a second tree outside the bounded delegation; the service refuses
 *    it, and the graph never offers the tool to a child in the first place.
 */

/** The most live work tasks one user may have at the same time. */
export const MAX_LIVE_BACKGROUND_TASKS = 5;

/** What a tool call asks for. */
export type BackgroundRunStart = {
  /** The owner — the run's user, never a model-supplied value. */
  userId: string;
  /** The run that asked for the background work. */
  callerRunId: string;
  /**
   * The tool-call id — the client request id the task's idempotency key is
   * derived from. A replay of the same call carries the same id.
   */
  clientRequestId: string;
  /** What the background task should achieve. */
  goal: string;
};

/** The outcome of a background-run request. */
export type BackgroundRunResult =
  | {
      ok: true;
      /** The work task the background run executes. */
      taskId: string;
      /** The durable run. */
      runId: string;
      /** True when this call replayed an earlier one (nothing was created). */
      replayed: boolean;
    }
  | { ok: false; error: string };

/** The event the service dispatches (the Inngest `agent/run.requested`). */
export type BackgroundRunEvent = {
  runId: string;
  userId: string;
  agentId?: string;
  goal: string;
  threadId?: string;
  preferredModel?: string;
  tz?: string;
};

/**
 * The collaborators of the service (injected in the unit tests — the rules
 * are about the *order* of the calls and the ids they carry, not about the
 * database).
 */
export type BackgroundRunDeps = {
  /** The calling run's context. */
  loadContext?: (runId: string) => Promise<RunContextRow | null>;
  /** The Bot of the conversation (the fallback when the run has none). */
  threadAgent?: (threadId: string, userId: string) => Promise<string | null>;
  /** How many live work tasks the user has. */
  countLiveTasks?: (userId: string) => Promise<number>;
  /** The task lookup by idempotency key. */
  findTask?: (userId: string, idempotencyKey: string) => Promise<WorkTaskRow | null>;
  /** The task creator. */
  createTask?: (
    input: Parameters<typeof createWorkTask>[0],
  ) => Promise<{ task: WorkTaskRow; created: boolean }>;
  /** The run creator. */
  createRun?: (input: CreateRunInput) => Promise<{ id: string; status: RunStatus }>;
  /** The run lookup by idempotency key. */
  findRun?: (
    userId: string,
    idempotencyKey: string,
  ) => Promise<{ id: string; status: RunStatus } | null>;
  /** The event sender. */
  send?: (event: BackgroundRunEvent) => Promise<void>;
  /** Marks a run failed when the dispatch fails. */
  failRun?: (runId: string, error: string) => Promise<void>;
};

/** The live work tasks of one user. */
async function defaultCountLiveTasks(userId: string): Promise<number> {
  const { count } = await supabaseAdmin()
    .from("work_tasks")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .in("status", [...LIVE_WORK_TASK_STATUSES]);
  return count ?? 0;
}

/** The Bot a conversation belongs to (the fallback identity). */
async function defaultThreadAgent(
  threadId: string,
  userId: string,
): Promise<string | null> {
  const { data } = await supabaseAdmin()
    .from("threads")
    .select("agent_id")
    .eq("id", threadId)
    .eq("user_id", userId)
    .maybeSingle();
  return (data as { agent_id?: string | null } | null)?.agent_id ?? null;
}

/** The default dispatcher — Inngest. */
async function defaultSend(event: BackgroundRunEvent): Promise<void> {
  await inngest.send(agentRunRequested.create(event));
}

/**
 * Starts durable background work.
 *
 * The order of the calls is the contract:
 *
 * 1. the caller's identity comes from the run row;
 * 2. an existing task (same client request id) is reused — the rate limit
 *    never applies to a replay;
 * 3. the rate limit is checked before anything is created;
 * 4. the task is created, then the run, then the dispatch;
 * 5. a dispatch failure fails the run — a queued run nobody executes is
 *    worse than a failed one the user can see.
 */
export async function startBackgroundRun(
  input: BackgroundRunStart,
  deps: BackgroundRunDeps = {},
): Promise<BackgroundRunResult> {
  const loadContext = deps.loadContext ?? loadRunContext;
  const threadAgent = deps.threadAgent ?? defaultThreadAgent;
  const countLiveTasks = deps.countLiveTasks ?? defaultCountLiveTasks;
  const findTask = deps.findTask ?? findWorkTaskByIdempotencyKey;
  const createTask = deps.createTask ?? createWorkTask;
  const createRunFn = deps.createRun ?? createRun;
  const findRun = deps.findRun ?? findRunByIdempotencyKey;
  const send = deps.send ?? defaultSend;
  const fail = deps.failRun ?? failRun;

  const goal = input.goal.trim();
  if (goal.length < 3) {
    return {
      ok: false,
      error: "A background task needs a goal of at least 3 characters.",
    };
  }

  const context = await loadContext(input.callerRunId);
  if (!context) {
    return {
      ok: false,
      error: "This run no longer exists, so the background task cannot start.",
    };
  }
  if (context.user_id !== input.userId) {
    return { ok: false, error: "This run belongs to somebody else." };
  }
  if (context.parent_run_id) {
    return {
      ok: false,
      error:
        "A delegated child cannot start background work — only the conversation's own run can.",
    };
  }

  const threadId = context.thread_id ?? null;
  const agentId =
    context.agent_id ?? (threadId ? await threadAgent(threadId, input.userId) : null);

  // The idempotency key is derived from the *call*, never from the goal:
  // the same call is the same task, a different call is a different task.
  const idempotencyKey = workTaskIdempotencyKey({
    userId: input.userId,
    agentId,
    threadId,
    clientRequestId: input.clientRequestId,
  });

  const existingTask = await findTask(input.userId, idempotencyKey);
  if (!existingTask) {
    const live = await countLiveTasks(input.userId);
    if (live >= MAX_LIVE_BACKGROUND_TASKS) {
      return {
        ok: false,
        error: `You already have ${live} live tasks (the limit is ${MAX_LIVE_BACKGROUND_TASKS}). Finish or cancel one before starting another.`,
      };
    }
  }

  const { task } = existingTask
    ? { task: existingTask }
    : await createTask({
        userId: input.userId,
        objective: goal,
        agentId,
        threadId,
        conversationId: threadId,
        clientRequestId: input.clientRequestId,
        brief: TaskBriefSchema.parse({ objective: goal }) as unknown as Record<
          string,
          unknown
        >,
        completionCriteria: {},
      });

  const runKey = `bg:${task.id}`;
  const existingRun = await findRun(input.userId, runKey);
  if (existingRun) {
    // A replay. The run is dispatched again only when it never started —
    // a queued run whose dispatch was lost must not stay queued forever.
    if (existingRun.status === "queued") {
      await dispatch(existingRun.id, {
        runId: existingRun.id,
        userId: input.userId,
        ...(agentId ? { agentId } : {}),
        goal,
        ...(threadId ? { threadId } : {}),
        ...(context.model ? { preferredModel: context.model } : {}),
        ...(context.tz ? { tz: context.tz } : {}),
      }, send, fail);
    }
    return {
      ok: true,
      taskId: task.id,
      runId: existingRun.id,
      replayed: true,
    };
  }

  let run: { id: string; status: RunStatus };
  try {
    run = await createRunFn({
      userId: input.userId,
      goal,
      threadId,
      agentId,
      model: context.model ?? null,
      tz: context.tz ?? null,
      workTaskId: task.id,
      idempotencyKey: runKey,
    });
  } catch (error) {
    // A concurrent attempt won the race — reuse its run.
    if (error instanceof RunCreationError && error.code === "23505") {
      const winner = await findRun(input.userId, runKey);
      if (winner) {
        return { ok: true, taskId: task.id, runId: winner.id, replayed: true };
      }
    }
    throw error;
  }

  await dispatch(
    run.id,
    {
      runId: run.id,
      userId: input.userId,
      ...(agentId ? { agentId } : {}),
      goal,
      ...(threadId ? { threadId } : {}),
      ...(context.model ? { preferredModel: context.model } : {}),
      ...(context.tz ? { tz: context.tz } : {}),
    },
    send,
    fail,
  );

  return { ok: true, taskId: task.id, runId: run.id, replayed: false };
}

/**
 * Hands the run to Inngest.
 *
 * A dispatch failure fails the run: a queued run nobody will ever execute
 * would sit in the user's task list forever.
 */
async function dispatch(
  runId: string,
  event: BackgroundRunEvent,
  send: (event: BackgroundRunEvent) => Promise<void>,
  fail: (runId: string, error: string) => Promise<void>,
): Promise<void> {
  try {
    await send(event);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await fail(runId, `Could not start the background task: ${message}`);
    throw new Error(`Could not start the background task: ${message}`);
  }
}
