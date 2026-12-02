import type { RunEventType, RunStatus } from "@agent/shared";

import type { AgentFinding } from "@/lib/agent/state";

import { loadAgentSummaries } from "@/lib/agents";
import type { PerfTraceEvent } from "@/lib/perf";
import { supabaseAdmin } from "@/lib/supabase/server";
import {
  syncRunTask,
  type RunTaskSyncPhase,
  type RunTaskSyncResult,
} from "@/lib/work-tasks/run-sync";

/**
 * Persistence for agent runs and their timeline events.
 * Written by the graph nodes as the run progresses; read by the API routes
 * that power the timeline UI.
 *
 * Run status and work-task status are kept in step: every run status write
 * syncs the run's work task through the Phase 2 single writer
 * (`lib/work-tasks/run-sync.ts`). A run without a task is untouched.
 */

/** The Supabase client the run persistence uses (injectable for tests). */
export type RunClient = ReturnType<typeof supabaseAdmin>;

/** The task sync the run lifecycle makes (injectable for tests). */
export type TaskSyncer = (input: {
  runId: string;
  phase: RunTaskSyncPhase;
  userId?: string;
}) => Promise<RunTaskSyncResult>;

/** The optional collaborators of the run persistence. */
export type RunDeps = {
  client?: RunClient;
  sync?: TaskSyncer;
};

/**
 * A run could not be created.
 *
 * `code` carries the database error code so callers can react to a unique
 * violation (a concurrent request won the idempotency race) instead of
 * treating every failure as fatal.
 */
export class RunCreationError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "RunCreationError";
  }
}

/** What one run creation needs. */
export type CreateRunInput = {
  userId: string;
  goal: string;
  threadId?: string | null;
  agentId?: string | null;
  model?: string | null;
  /** Supervisor runs set this so children nest under the parent timeline. */
  parentRunId?: string | null;
  /** The user's timezone — relative dates in the goal resolve against it. */
  tz?: string | null;
  /** Set when the run was fired by a routine (Phase 10). */
  routineId?: string | null;
  /** The occurrence instant a routine run fired for. */
  scheduledFor?: string | null;
  /** Group this run belongs to (Phase 11). */
  groupId?: string | null;
  /** Persisted, bounded context for a group member turn. */
  groupContext?: Record<string, unknown> | null;
  /** Nested-ask depth for a group member turn. */
  groupDepth?: number;
  /** Idempotency key to prevent duplicate runs on retry. */
  idempotencyKey?: string | null;
  /** Bounded prior-conversation context for a Task Mode turn. */
  threadContext?: Record<string, unknown> | null;
  /**
   * The work task this run executes (Phase 2 `0024`). Null for every run
   * that is not task-backed — the link is what makes the task's status
   * follow the run.
   */
  workTaskId?: string | null;
};

/**
 * The row a run insert writes.
 *
 * Pure, so the task link is provable without a database: a task-backed run
 * carries `work_task_id`, every other run leaves it null.
 */
export function runInsertRow(input: CreateRunInput): Record<string, unknown> {
  return {
    user_id: input.userId,
    goal: input.goal,
    thread_id: input.threadId ?? null,
    agent_id: input.agentId ?? null,
    parent_run_id: input.parentRunId ?? null,
    status: "queued",
    model: input.model ?? null,
    tz: input.tz ?? "Asia/Kolkata",
    ...(input.routineId ? { routine_id: input.routineId } : {}),
    ...(input.scheduledFor ? { scheduled_for: input.scheduledFor } : {}),
    ...(input.groupId ? { group_id: input.groupId } : {}),
    ...(input.idempotencyKey ? { idempotency_key: input.idempotencyKey } : {}),
    ...(input.threadContext ? { thread_context: input.threadContext } : {}),
    ...(input.workTaskId ? { work_task_id: input.workTaskId } : {}),
    group_context: input.groupContext ?? {},
    group_depth: input.groupDepth ?? 0,
  };
}

export async function createRun(
  input: CreateRunInput,
  deps: RunDeps = {},
): Promise<{ id: string; status: RunStatus }> {
  const client = deps.client ?? supabaseAdmin();
  const { data, error } = await client
    .from("agent_runs")
    .insert(runInsertRow(input))
    .select("id, status")
    .single();

  if (error || !data) {
    throw new RunCreationError(
      `Could not create the run: ${error?.message ?? "insert failed"}`,
      error?.code,
    );
  }

  return { id: data.id as string, status: data.status as RunStatus };
}

/**
 * The run that already owns an idempotency key (if any).
 *
 * Used by the start-task route to answer a retried request with the run that
 * was created the first time.
 */
export async function findRunByIdempotencyKey(
  userId: string,
  idempotencyKey: string,
): Promise<{
  id: string;
  status: RunStatus;
  thread_id: string | null;
  agent_id: string | null;
  group_id: string | null;
} | null> {
  const { data } = await supabaseAdmin()
    .from("agent_runs")
    .select("id, status, thread_id, agent_id, group_id")
    .eq("user_id", userId)
    .eq("idempotency_key", idempotencyKey)
    .maybeSingle();

  return (
    (data as {
      id: string;
      status: RunStatus;
      thread_id: string | null;
      agent_id: string | null;
      group_id: string | null;
    } | null) ?? null
  );
}

/** The mutable columns of a run row. */
export type RunPatch = Partial<{
  status: RunStatus;
  result: unknown;
  error: string | null;
  model: string | null;
  tokens_used: number;
  finished_at: string | null;
}>;

/**
 * The context a run carries — the server-side facts about *who* is running.
 *
 * The agent, the thread and the task are never taken from a model or a
 * request body: they are read from the run row.
 */
export type RunContextRow = {
  user_id: string;
  agent_id: string | null;
  work_task_id: string | null;
  thread_id: string | null;
  model: string | null;
  tz: string | null;
  /** The run this one hangs under (a delegated child or a group member). */
  parent_run_id: string | null;
  /**
   * The routine this run was fired for (Phase 3B follow-up, step 1). A run
   * that carries one is **unattended**: it never parks on a batch approval
   * (its proposals are recorded as `not_executed` instead). Null for every
   * interactive run.
   */
  routine_id?: string | null;
};

/** Reads the context of one run (null when the run does not exist). */
export async function loadRunContext(
  runId: string,
): Promise<RunContextRow | null> {
  const { data } = await supabaseAdmin()
    .from("agent_runs")
    .select(
      "user_id, agent_id, work_task_id, thread_id, model, tz, parent_run_id, routine_id",
    )
    .eq("id", runId)
    .maybeSingle();
  return (data as RunContextRow | null) ?? null;
}

/**
 * Atomically claims a parked run for a resume: `awaiting_approval →
 * running` (follow-up step 2).
 *
 * Exactly one caller can win the flip, so a sweep tick and a batch decision
 * that land together resume the run once — and a run that was cancelled,
 * paused or already resumed in the meantime is never woken by the loser.
 * Returns whether this call did the claiming.
 */
export async function claimParkedRunForResume(runId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin()
    .from("agent_runs")
    .update({ status: "running" })
    .eq("id", runId)
    .eq("status", "awaiting_approval")
    .select("id");
  if (error) {
    console.warn("[agent/runs] could not claim the parked run:", error.message);
    return false;
  }
  return Boolean(data?.length);
}

/**
 * Links a run to the work task it executes.
 *
 * The link is what makes the task's status follow the run. It is written
 * once, when a delegation creates the root task of its tree — the run's own
 * task is never changed afterwards.
 */
export async function linkRunToTask(
  runId: string,
  taskId: string,
  userId: string,
): Promise<void> {
  const { error } = await supabaseAdmin()
    .from("agent_runs")
    .update({ work_task_id: taskId })
    .eq("id", runId)
    .eq("user_id", userId);
  if (error) {
    console.warn("[agent/runs] could not link the run to its task:", error.message);
  }
}

/**
 * The task-sync phase each run status implies (undefined = nothing to sync).
 *
 * `queued` and `cancelled` are absent on purpose: a queued run has not
 * started (the task stays `pending` until the first node runs) and a
 * cancellation is synced by the user path, not by the status write.
 */
const TASK_SYNC_BY_STATUS: Partial<Record<RunStatus, RunTaskSyncPhase>> = {
  running: "start",
  awaiting_approval: "park",
  paused: "park",
  failed: "failure",
  succeeded: "success",
};

/**
 * Keeps the run's work task in step with the run's status.
 *
 * Never breaks the run: a sync failure is logged as a run event and the run
 * continues — the next sync (or the resume path) converges the task, because
 * the reconciler derives the status from durable state rather than counting
 * transitions in memory.
 */
export async function syncTaskAfterRunWrite(
  runId: string,
  status: RunStatus | undefined,
  sync: TaskSyncer = syncRunTask,
): Promise<void> {
  const phase = status ? TASK_SYNC_BY_STATUS[status] : undefined;
  if (!phase) return;
  try {
    await sync({ runId, phase });
  } catch (error) {
    console.warn("[agent/runs] work-task sync failed:", error);
    await appendRunEvent(runId, "error", { message: "work_task_sync_failed" });
  }
}

export async function updateRun(
  runId: string,
  patch: RunPatch,
  deps: RunDeps = {},
): Promise<void> {
  const client = deps.client ?? supabaseAdmin();
  let written = false;
  try {
    const { error } = await client.from("agent_runs").update(patch).eq("id", runId);
    if (error) console.warn("[agent/runs] could not update run:", error.message);
    else written = true;
  } catch (error) {
    console.warn("[agent/runs] could not update run:", error);
  }
  if (written) await syncTaskAfterRunWrite(runId, patch.status, deps.sync);
}

/**
 * Updates a run row and fails loudly when the write did not happen.
 *
 * The final write of a run stores the answer that the transcript step reads
 * back. A swallowed error there would leave the run without an answer, and the
 * transcript step would then write nothing at all — a silent loss. This
 * variant throws so the run step fails and is retried.
 */
export async function updateRunStrict(
  runId: string,
  patch: RunPatch,
  deps: RunDeps = {},
): Promise<void> {
  const client = deps.client ?? supabaseAdmin();
  const { data, error } = await client
    .from("agent_runs")
    .update(patch)
    .eq("id", runId)
    .select("id")
    .maybeSingle();

  if (error) {
    throw new Error(`Could not update run ${runId}: ${error.message}`);
  }
  if (!data) {
    throw new Error(`Could not update run ${runId}: no row matched.`);
  }

  await syncTaskAfterRunWrite(runId, patch.status, deps.sync);
}

/**
 * Writes one row to run_events. Never throws: the timeline is observability,
 * it must not break a run (e.g. before the migration is applied).
 */
export async function appendRunEvent(
  runId: string,
  type: RunEventType,
  payload?: Record<string, unknown>,
): Promise<void> {
  try {
    const { error } = await supabaseAdmin().from("run_events").insert({
      run_id: runId,
      type,
      payload: payload ?? null,
    });
    if (error) console.warn("[agent/runs] could not append event:", error.message);
  } catch (error) {
    console.warn("[agent/runs] could not append event:", error);
  }
}

/**
 * Persists one Phase 0 performance sample on a run timeline. Telemetry is
 * emitted only when PERF_TRACE=1 and never contains prompts or tool payloads.
 */
export async function appendPerfRunEvent(
  runId: string,
  event: PerfTraceEvent,
): Promise<void> {
  await appendRunEvent(runId, "perf", { ...event });
}

export async function getRunWithEvents(runId: string, userId: string): Promise<{
  run: Record<string, unknown> | null;
  events: Array<Record<string, unknown>>;
} | null> {
  const { data: run } = await supabaseAdmin()
    .from("agent_runs")
    .select("*")
    .eq("id", runId)
    .eq("user_id", userId)
    .maybeSingle();

  if (!run) return null;

  const { data: events } = await supabaseAdmin()
    .from("run_events")
    .select("id, run_id, type, payload, created_at")
    .eq("run_id", runId)
    .order("id", { ascending: true });

  return { run, events: events ?? [] };
}

/**
 * The user's runs, newest first.
 *
 * With `taskId`, the list is narrowed to the runs of one work task (the
 * task's own runs, in order) — the link `agent_runs.work_task_id` carries.
 */
export async function listRuns(
  userId: string,
  limit = 30,
  deps: RunDeps & { taskId?: string | null } = {},
): Promise<Record<string, unknown>[]> {
  const client = deps.client ?? supabaseAdmin();
  const base = client
    .from("agent_runs")
    .select(
      "id, goal, status, model, tokens_used, created_at, finished_at, agent_id, group_id, work_task_id",
    )
    .eq("user_id", userId)
    // Child runs nest under their supervisor's detail, never the top list.
    .is("parent_run_id", null);
  const query = deps.taskId ? base.eq("work_task_id", deps.taskId) : base;
  const { data } = await query.order("created_at", { ascending: false }).limit(limit);

  const rows = (data ?? []) as { agent_id: string | null }[];
  const summaries = await loadAgentSummaries(rows.map((row) => row.agent_id), userId);
  return rows.map((row) => ({
    ...row,
    agent: row.agent_id ? (summaries.get(row.agent_id) ?? null) : null,
  }));
}

/**
 * Supervisor children for the nested timeline: one row per child run with its
 * agent summary, oldest first (creation order matches the delegation order).
 */
export async function listChildRuns(
  parentRunId: string,
  userId: string,
): Promise<Record<string, unknown>[]> {
  const { data } = await supabaseAdmin()
    .from("agent_runs")
    .select("id, goal, status, model, tokens_used, created_at, finished_at, result, agent_id, parent_run_id, group_id, group_depth")
    .eq("parent_run_id", parentRunId)
    .eq("user_id", userId)
    .order("created_at", { ascending: true });

  const rows = (data ?? []) as { agent_id: string | null }[];
  const summaries = await loadAgentSummaries(rows.map((row) => row.agent_id), userId);
  return rows.map((row) => ({
    ...row,
    agent: row.agent_id ? (summaries.get(row.agent_id) ?? null) : null,
  }));
}

/** Statuses a run can still be acted on (pause, cancel, sleep). */
export const ACTIVE_RUN_STATUSES = ["queued", "running", "awaiting_approval"] as const;

/** One run row for the action routes (ownership enforced by the caller). */
export type RunActionRow = {
  id: string;
  status: string;
  agent_id: string | null;
  parent_run_id: string | null;
};

export async function loadRunForUser(
  runId: string,
  userId: string,
): Promise<RunActionRow | null> {
  const { data } = await supabaseAdmin()
    .from("agent_runs")
    .select("id, status, agent_id, parent_run_id")
    .eq("id", runId)
    .eq("user_id", userId)
    .maybeSingle();
  return (data as RunActionRow | null) ?? null;
}

export const runError = (message: string, status: number, code: string): Error =>
  Object.assign(new Error(message), { status, code });

export async function cancelRun(
  userId: string,
  runId: string,
  deps: RunDeps = {},
): Promise<void> {
  const client = deps.client ?? supabaseAdmin();
  const sync = deps.sync ?? syncRunTask;
  await client
    .from("agent_runs")
    .update({ status: "cancelled", finished_at: new Date().toISOString() })
    .eq("id", runId)
    .eq("user_id", userId)
    .in("status", [...ACTIVE_RUN_STATUSES, "paused"]);
  // Supervisor children execute inline inside the parent's fan_out — cancelling
  // the parent must stop them too (their wrappers throw RunCancelledError).
  const { data: children } = await client
    .from("agent_runs")
    .update({ status: "cancelled", finished_at: new Date().toISOString() })
    .eq("parent_run_id", runId)
    .eq("user_id", userId)
    .in("status", [...ACTIVE_RUN_STATUSES, "paused"])
    .select("id");

  // The user's cancellation also cancels the work tasks of the run and of
  // its children — a task exists only for task-backed runs, so the others
  // are a no-op.
  const cancelledRunIds = [
    runId,
    ...((children ?? []) as Array<{ id: string }>).map((row) => row.id),
  ];

  // A cancelled run's batch approval (Phase 3B) expires with it: every
  // still-pending item of the run tree becomes `expired` — a denial — so the
  // inbox card can never decide actions for a run that no longer exists.
  const { error: expireError } = await client
    .from("approvals")
    .update({ status: "expired", decided_at: new Date().toISOString() })
    .in("run_id", cancelledRunIds)
    .eq("status", "pending");
  if (expireError) {
    console.warn("[agent/runs] could not expire the run's approvals:", expireError.message);
  }

  for (const id of cancelledRunIds) {
    try {
      await sync({ runId: id, phase: "cancel", userId });
    } catch (error) {
      console.warn("[agent/runs] could not cancel the work task:", error);
    }
  }
}

/**
 * Pauses one run (and, for a supervisor, its unfinished children): the status
 * flip is the whole change — the graph stops at its next node boundary.
 * Idempotent when the run is already paused.
 */
export async function pauseRun(
  userId: string,
  runId: string,
): Promise<{ status: string; pausedChildren: number }> {
  const run = await loadRunForUser(runId, userId);
  if (!run) throw runError("No such run.", 404, "not_found");
  if (run.status === "paused") return { status: "paused", pausedChildren: 0 };
  if (!ACTIVE_RUN_STATUSES.includes(run.status as (typeof ACTIVE_RUN_STATUSES)[number])) {
    throw runError("This task has already finished.", 409, "conflict");
  }

  await supabaseAdmin()
    .from("agent_runs")
    .update({ status: "paused" })
    .eq("id", runId)
    .in("status", ACTIVE_RUN_STATUSES);

  // Children run inline in the supervisor's fan_out — pause them too so the
  // parent's fan_out returns quickly instead of waiting them out.
  const { data: children } = await supabaseAdmin()
    .from("agent_runs")
    .update({ status: "paused" })
    .eq("parent_run_id", runId)
    .eq("user_id", userId)
    .in("status", ACTIVE_RUN_STATUSES)
    .select("id");

  return { status: "paused", pausedChildren: children?.length ?? 0 };
}

/**
 * Marks a run failed when the Inngest function exhausts its retries.
 */
export async function failRun(runId: string, error: string): Promise<void> {
  await updateRun(runId, {
    status: "failed",
    error: error.slice(0, 500),
    finished_at: new Date().toISOString(),
  });
}
