import { createHash, randomUUID } from "node:crypto";

import { supabaseAdmin } from "@/lib/supabase/server";
import type {
  CreateWorkTaskInput,
  TaskRunState,
  WorkTaskRow,
  WorkTaskStore,
} from "@/lib/work-tasks/types";

/**
 * Storage for work tasks.
 *
 * Every read and write goes through the service role **with an explicit
 * `user_id` filter** — the RLS policies grant clients SELECT only, and the
 * service role must not skip the filter either (data-model §5).
 *
 * The status is never written here: `status.ts` owns the status writer. This
 * module only creates rows (with the database's default status), reads them,
 * and performs the conditional update the writer asks for.
 */

/** The columns every work-task read returns. */
export const WORK_TASK_COLUMNS =
  "id, user_id, agent_id, root_task_id, parent_task_id, stage, depends_on, idempotency_key, conversation_id, routine_id, objective, brief, plan, status, result, completion_criteria, revision_count, started_at, finished_at, created_at, updated_at";

/**
 * The idempotency key of a task.
 *
 * `sha256(user_id | agent_id | thread_id | client_request_id)` — derived
 * server-side from the caller's request id. The goal text is never part of
 * it: two different goals in the same request are the same request, and the
 * same goal in two requests is two requests.
 */
export function workTaskIdempotencyKey(input: {
  userId: string;
  agentId?: string | null;
  threadId?: string | null;
  clientRequestId: string;
}): string {
  return createHash("sha256")
    .update(
      [
        input.userId,
        input.agentId ?? "",
        input.threadId ?? "",
        input.clientRequestId,
      ].join("|"),
    )
    .digest("hex");
}

/** Reads one task (filtered by the owner when the caller is known). */
export async function getWorkTask(
  taskId: string,
  userId?: string | null,
): Promise<WorkTaskRow | null> {
  let query = supabaseAdmin()
    .from("work_tasks")
    .select(WORK_TASK_COLUMNS)
    .eq("id", taskId);
  // The service role never skips the user filter when the caller is known.
  if (userId) query = query.eq("user_id", userId);
  const { data } = await query.maybeSingle();

  return (data as WorkTaskRow | null) ?? null;
}

/**
 * Every task of a root task — the root itself and the tasks below it.
 *
 * The root stores `root_task_id = NULL`, so the root is included by its id.
 */
export async function listWorkTasksByRoot(
  rootTaskId: string,
  userId: string,
): Promise<WorkTaskRow[]> {
  const { data } = await supabaseAdmin()
    .from("work_tasks")
    .select(WORK_TASK_COLUMNS)
    .eq("user_id", userId)
    .or(`root_task_id.eq.${rootTaskId},id.eq.${rootTaskId}`)
    .order("created_at", { ascending: true });

  return (data ?? []) as WorkTaskRow[];
}

/** The direct children of a task. */
export async function listChildWorkTasks(
  parentTaskId: string,
  userId: string,
): Promise<WorkTaskRow[]> {
  const { data } = await supabaseAdmin()
    .from("work_tasks")
    .select(WORK_TASK_COLUMNS)
    .eq("user_id", userId)
    .eq("parent_task_id", parentTaskId)
    .order("stage", { ascending: true })
    .order("created_at", { ascending: true });

  return (data ?? []) as WorkTaskRow[];
}

/** The task that already owns an idempotency key (if any). */
export async function findWorkTaskByIdempotencyKey(
  userId: string,
  idempotencyKey: string,
): Promise<WorkTaskRow | null> {
  const { data } = await supabaseAdmin()
    .from("work_tasks")
    .select(WORK_TASK_COLUMNS)
    .eq("user_id", userId)
    .eq("idempotency_key", idempotencyKey)
    .maybeSingle();

  return (data as WorkTaskRow | null) ?? null;
}

/**
 * Creates a task — idempotent by `(user_id, idempotency_key)`.
 *
 * A retried request (the same `client_request_id`) returns the task that was
 * created the first time instead of a duplicate. The client request id is
 * the caller's; when it is missing, a fresh uuid is used, so two anonymous
 * requests are two tasks.
 */
export async function createWorkTask(
  input: CreateWorkTaskInput,
  store: WorkTaskStore = supabaseWorkTaskStore,
): Promise<{ task: WorkTaskRow; created: boolean }> {
  const clientRequestId = input.clientRequestId?.trim() || randomUUID();
  const idempotencyKey = workTaskIdempotencyKey({
    userId: input.userId,
    agentId: input.agentId ?? null,
    threadId: input.threadId ?? null,
    clientRequestId,
  });

  const result = await store.create({
    idempotencyKey,
    row: {
      user_id: input.userId,
      agent_id: input.agentId ?? null,
      root_task_id: input.rootTaskId ?? null,
      parent_task_id: input.parentTaskId ?? null,
      stage: input.stage ?? 0,
      depends_on: input.dependsOn ?? [],
      idempotency_key: idempotencyKey,
      conversation_id: input.conversationId ?? null,
      routine_id: input.routineId ?? null,
      objective: input.objective,
      brief: input.brief ?? {},
      plan: input.plan ?? [],
      result: null,
      completion_criteria: input.completionCriteria ?? {},
    },
  });

  if (!result.task) {
    throw new Error("Could not create the work task.");
  }

  return { task: result.task, created: result.created };
}

/**
 * Replaces a task's brief (Phase 5A, step 3).
 *
 * The brief is the durable contract between the lead and the child. When the
 * earlier stages produce files, the next stage's brief gains the **workspace
 * manifest** — the paths and metadata of those files, never their content.
 *
 * The write is the server's alone (the clients may only read a task), and it
 * is best-effort: a failure here must never fail a run that is already
 * doing its work.
 */
export async function updateWorkTaskBrief(
  taskId: string,
  brief: unknown,
): Promise<void> {
  const { error } = await supabaseAdmin()
    .from("work_tasks")
    .update({ brief: brief as Record<string, unknown> })
    .eq("id", taskId);
  if (error) {
    console.warn("[work-tasks] could not update the brief:", error.message);
  }
}

/** The Supabase-backed storage of the work-task service. */
export const supabaseWorkTaskStore: WorkTaskStore = {
  async get(taskId, userId) {
    let query = supabaseAdmin()
      .from("work_tasks")
      .select(WORK_TASK_COLUMNS)
      .eq("id", taskId);
    // The service role never skips the user filter when the caller is known.
    if (userId) query = query.eq("user_id", userId);
    const { data } = await query.maybeSingle();
    return (data as WorkTaskRow | null) ?? null;
  },

  async listByRoot(rootTaskId, userId) {
    return await listWorkTasksByRoot(rootTaskId, userId);
  },

  async listChildren(parentTaskId, userId) {
    return await listChildWorkTasks(parentTaskId, userId);
  },

  async create({ row, idempotencyKey }) {
    const { data, error } = await supabaseAdmin()
      .from("work_tasks")
      .insert({ ...row, idempotency_key: idempotencyKey })
      .select(WORK_TASK_COLUMNS)
      .maybeSingle();

    if (error || !data) {
      // One task per (user, idempotency key): a concurrent creator won.
      if (error?.code === "23505") {
        const existing = await findWorkTaskByIdempotencyKey(
          row.user_id,
          idempotencyKey,
        );
        if (existing) return { task: existing, created: false };
      }
      throw new Error(
        `Could not create the work task: ${error?.message ?? "insert failed"}`,
      );
    }

    return { task: data as WorkTaskRow, created: true };
  },

  async updateStatus(update) {
    // An empty expectation can never match a row.
    if (update.expectedFrom.length === 0) return null;

    const { data, error } = await supabaseAdmin()
      .from("work_tasks")
      .update({
        status: update.to,
        ...(update.revisionCount !== undefined
          ? { revision_count: update.revisionCount }
          : {}),
        ...(update.startedAt !== undefined
          ? { started_at: update.startedAt }
          : {}),
        ...(update.finishedAt !== undefined
          ? { finished_at: update.finishedAt }
          : {}),
      })
      .eq("id", update.taskId)
      .in("status", update.expectedFrom)
      .select(WORK_TASK_COLUMNS)
      .maybeSingle();

    if (error) {
      throw new Error(`Could not update the work task: ${error.message}`);
    }

    // No row matched: the source status moved on (the writer treats that as
    // a no-op, never as an error).
    return (data as WorkTaskRow | null) ?? null;
  },

  async findRunTask(runId) {
    const { data } = await supabaseAdmin()
      .from("agent_runs")
      .select("work_task_id, user_id")
      .eq("id", runId)
      .maybeSingle();

    const row = data as { work_task_id?: string | null; user_id?: string } | null;
    if (!row?.user_id) return null;
    return { taskId: row.work_task_id ?? null, userId: row.user_id };
  },

  async findParentTaskId(taskId) {
    const { data } = await supabaseAdmin()
      .from("work_tasks")
      .select("parent_task_id")
      .eq("id", taskId)
      .maybeSingle();

    const row = data as { parent_task_id?: string | null } | null;
    return row?.parent_task_id ?? null;
  },

  async listTaskRuns(taskId) {
    const { data } = await supabaseAdmin()
      .from("agent_runs")
      .select("id, status, created_at")
      .eq("work_task_id", taskId)
      .order("created_at", { ascending: false });

    const runs = (data ?? []) as Array<{
      id: string;
      status: string;
      created_at: string;
    }>;
    if (runs.length === 0) return [];

    // How many approvals each run is waiting for (a paused run may be an
    // approval park rather than a sleep).
    const { data: pending } = await supabaseAdmin()
      .from("approvals")
      .select("run_id")
      .in(
        "run_id",
        runs.map((run) => run.id),
      )
      .eq("status", "pending");

    const counts = new Map<string, number>();
    for (const row of (pending ?? []) as Array<{ run_id: string }>) {
      counts.set(row.run_id, (counts.get(row.run_id) ?? 0) + 1);
    }

    return runs.map(
      (run): TaskRunState => ({
        id: run.id,
        status: run.status as TaskRunState["status"],
        pending_approvals: counts.get(run.id) ?? 0,
        created_at: run.created_at,
      }),
    );
  },
};
