import type { ProposedAction } from "@agent/shared";

import { supabaseAdmin } from "@/lib/supabase/server";

/**
 * The routine run history (Phase 4, step 5).
 *
 * One occurrence is a **chain**: the routine fired it, the occurrence owns a
 * work task, the task owns a run, and the run owns the children it
 * delegated to. The history shows that chain — and the items an unattended
 * run proposed but deliberately did **not** execute (Q3).
 *
 * Everything here is a **read** over the tables that already exist:
 * `routines`, `work_tasks`, `agent_runs` and `run_events`. No new table is
 * introduced for the history.
 */

/** One child of a run (the delegation chain). */
export type RoutineRunChild = {
  id: string;
  agentId: string | null;
  agentName: string | null;
  goal: string;
  status: string;
};

/** One occurrence of a routine, as the history shows it. */
export type RoutineRunHistory = {
  id: string;
  routineId: string | null;
  goal: string;
  status: string;
  model: string | null;
  tokensUsed: number;
  scheduledFor: string | null;
  createdAt: string;
  finishedAt: string | null;
  /** The work task of the occurrence (Phase 4, step 2). */
  taskId: string | null;
  /** The task's status — `failed` after a failed occurrence. */
  taskStatus: string | null;
  /** The children of the run (the delegation chain). */
  children: RoutineRunChild[];
  /** The items the run proposed but did not execute (Q3). */
  notExecuted: ProposedAction[];
  /** How many items were not executed. */
  notExecutedCount: number;
  /** The run's summary line (the first line of the answer). */
  summary: string | null;
};

/** The longest summary line a push or a history row carries. */
export const MAX_SUMMARY_LENGTH = 120;

/**
 * The `not_executed` items of a run result.
 *
 * The run result is a jsonb column the graph writes; this reads the list
 * defensively — an old row without the key simply has none.
 */
export function notExecutedItems(result: unknown): ProposedAction[] {
  if (!result || typeof result !== "object") return [];
  const items = (result as { not_executed?: unknown }).not_executed;
  if (!Array.isArray(items)) return [];
  return items.filter(
    (item): item is ProposedAction =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as { tool?: unknown }).tool === "string",
  );
}

/**
 * The summary line of a run result — the first line of the answer.
 *
 * It is what a push shows and what the history row shows, so it has to be
 * one line: the markdown emphasis and the heading marks are stripped.
 */
export function runSummaryLine(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const answer = (result as { answer?: unknown }).answer;
  if (typeof answer !== "string") return null;
  const line = answer
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  if (!line) return null;
  const plain = line
    .replace(/^#+\s*/, "")
    .replace(/^[-*]\s+/, "")
    .replace(/\*\*/g, "")
    .replace(/^_+/, "")
    .replace(/_$/, "")
    .trim();
  if (!plain) return null;
  return plain.length > MAX_SUMMARY_LENGTH
    ? `${plain.slice(0, MAX_SUMMARY_LENGTH - 1).trimEnd()}…`
    : plain;
}

/** The push body of a routine occurrence: the summary line and the count. */
export function routinePushBody(
  summary: string | null,
  notExecutedCount: number,
): string {
  if (notExecutedCount > 0) {
    const items = `${notExecutedCount} item${notExecutedCount === 1 ? "" : "s"} not executed`;
    return summary ? `${summary} — ${items}` : items;
  }
  return summary ?? "The routine finished.";
}

/** The deep link of a routine occurrence's push — one tap to the run. */
export function routineRunUrl(runId: string): string {
  return `/run?id=${encodeURIComponent(runId)}`;
}

/** The collaborators of the history reader (injected in the unit tests). */
export type RoutineHistoryDeps = {
  client?: ReturnType<typeof supabaseAdmin>;
};

/**
 * Reads the run history of a routine (newest first).
 *
 * Three reads, no new table:
 *
 * 1. the routine's runs (with their task id and their result);
 * 2. the tasks those runs point at (their status);
 * 3. the children of those runs (the delegation chain).
 */
export async function listRoutineRunHistory(
  userId: string,
  routineId: string,
  limit = 20,
  deps: RoutineHistoryDeps = {},
): Promise<RoutineRunHistory[]> {
  const client = deps.client ?? supabaseAdmin();

  const { data: runRows } = await client
    .from("agent_runs")
    .select(
      "id, routine_id, goal, status, model, tokens_used, scheduled_for, created_at, finished_at, work_task_id, result",
    )
    .eq("user_id", userId)
    .eq("routine_id", routineId)
    .order("created_at", { ascending: false })
    .limit(limit);

  const runs = (runRows ?? []) as Array<{
    id: string;
    routine_id: string | null;
    goal: string;
    status: string;
    model: string | null;
    tokens_used: number | null;
    scheduled_for: string | null;
    created_at: string;
    finished_at: string | null;
    work_task_id: string | null;
    result: unknown;
  }>;

  if (runs.length === 0) return [];

  // The tasks of the occurrences (their status — `failed` after a failure).
  const taskIds = runs
    .map((run) => run.work_task_id)
    .filter((id): id is string => Boolean(id));
  const taskStatus = new Map<string, string>();
  if (taskIds.length > 0) {
    const { data: taskRows } = await client
      .from("work_tasks")
      .select("id, status")
      .eq("user_id", userId)
      .in("id", taskIds);
    for (const row of (taskRows ?? []) as Array<{ id: string; status: string }>) {
      taskStatus.set(row.id, row.status);
    }
  }

  // The children of the runs (the delegation chain).
  const runIds = runs.map((run) => run.id);
  const { data: childRows } = await client
    .from("agent_runs")
    .select("id, parent_run_id, goal, status, agent_id")
    .eq("user_id", userId)
    .in("parent_run_id", runIds)
    .order("created_at", { ascending: true });
  const children = (childRows ?? []) as Array<{
    id: string;
    parent_run_id: string | null;
    goal: string;
    status: string;
    agent_id: string | null;
  }>;

  // The names of the children's agents.
  const agentIds = [
    ...new Set(children.map((child) => child.agent_id).filter((id): id is string => Boolean(id))),
  ];
  const agentNames = new Map<string, string>();
  if (agentIds.length > 0) {
    const { data: agentRows } = await client
      .from("agents")
      .select("id, name")
      .eq("user_id", userId)
      .in("id", agentIds);
    for (const row of (agentRows ?? []) as Array<{ id: string; name: string }>) {
      agentNames.set(row.id, row.name);
    }
  }

  return runs.map((run) => {
    const notExecuted = notExecutedItems(run.result);
    return {
      id: run.id,
      routineId: run.routine_id,
      goal: run.goal,
      status: run.status,
      model: run.model,
      tokensUsed: run.tokens_used ?? 0,
      scheduledFor: run.scheduled_for,
      createdAt: run.created_at,
      finishedAt: run.finished_at,
      taskId: run.work_task_id,
      taskStatus: run.work_task_id ? (taskStatus.get(run.work_task_id) ?? null) : null,
      children: children
        .filter((child) => child.parent_run_id === run.id)
        .map((child) => ({
          id: child.id,
          agentId: child.agent_id,
          agentName: child.agent_id ? (agentNames.get(child.agent_id) ?? null) : null,
          goal: child.goal,
          status: child.status,
        })),
      notExecuted,
      notExecutedCount: notExecuted.length,
      summary: runSummaryLine(run.result),
    };
  });
}
