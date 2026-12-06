import {
  isLiveWorkTaskStatus,
  type BotActivity,
  type BotCurrentTask,
  type BotOverview,
  type BotRef,
} from "@agent/shared";

import { supabaseBotViewStore } from "@/lib/bot-views/store";
import type { BotViewEvent, BotViewStore } from "@/lib/bot-views/types";
import { loadBotRefs, stagesOf } from "@/lib/bot-views/work-tasks";
import type { WorkTaskRow } from "@/lib/work-tasks/types";

/**
 * The Bot overview (Phase 6A): everything the Bot screen shows, in **one**
 * bounded read.
 *
 * The screen must not fan out into six requests, so this module reads the
 * live task, its tree, the runs, the events, the approvals, the files and
 * the routines — and returns them as one payload. Every part is bounded:
 * a handful of tasks, a handful of runs, a fixed number of events.
 */

/** How many recent tasks the overview looks at. */
export const OVERVIEW_TASK_LIMIT = 10;
/** How many finished tasks the overview shows. */
export const OVERVIEW_RECENT_TASK_LIMIT = 5;
/** How many activity lines the overview shows. */
export const OVERVIEW_ACTIVITY_LIMIT = 20;
/** How many specialists the overview shows. */
export const OVERVIEW_SPECIALIST_LIMIT = 10;

/** The run statuses that still have work left to do. */
const LIVE_RUN_STATUSES = new Set(["queued", "running", "awaiting_approval", "paused"]);

/**
 * One activity line — a short, human-readable description of a timeline
 * event.
 *
 * The raw payload never travels: it may hold tool arguments, file contents
 * or model text. The line is built from the few fields that are safe to show.
 */
export function describeEvent(event: BotViewEvent): string {
  const payload = event.payload ?? {};
  const message = payload.message;
  if (typeof message === "string" && message.trim().length > 0) {
    return message.trim().slice(0, 200);
  }
  const tool = payload.tool ?? payload.tool_name ?? payload.name;
  if (typeof tool === "string" && tool.length > 0) {
    return `Used ${tool}`;
  }
  const goal = payload.goal;
  if (typeof goal === "string" && goal.length > 0) {
    return goal.slice(0, 200);
  }
  return event.type.replace(/_/g, " ");
}

/**
 * The live task of a Bot — the newest task that still has work left.
 *
 * A Bot that is idle has none: the screen then says "nothing running",
 * never a placeholder.
 */
export function currentTaskOf(tasks: WorkTaskRow[]): WorkTaskRow | null {
  const live = tasks.filter((task) => isLiveWorkTaskStatus(task.status));
  if (live.length === 0) return null;
  return live.reduce((newest, task) =>
    task.created_at > newest.created_at ? task : newest,
  );
}

/** The finished tasks of a Bot, newest first. */
export function recentTerminalTasks(tasks: WorkTaskRow[]): WorkTaskRow[] {
  return tasks
    .filter((task) => !isLiveWorkTaskStatus(task.status))
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
}

/**
 * `GET /api/agents/:id/overview` — the Bot's screen in one payload.
 *
 * Returns null when the Bot does not exist **or** does not belong to the
 * caller — the route answers 404 for both.
 */
export async function getBotOverview(
  userId: string,
  agentId: string,
  store: BotViewStore = supabaseBotViewStore,
): Promise<BotOverview | null> {
  const agent = await store.getAgent(agentId, userId);
  if (!agent) return null;

  const refs = await loadBotRefs(userId, [agent.id], store);
  const bot: BotRef = refs.get(agent.id) ?? {
    id: agent.id,
    name: agent.name,
    avatar: { type: "emoji", value: "🤖" },
  };

  // The Bot's recent tasks — the live one and the finished ones.
  const recent = await store.listTasks({
    userId,
    agentId,
    limit: OVERVIEW_TASK_LIMIT,
    offset: 0,
  });
  const live = currentTaskOf(recent);

  // The tree of the live task: the children and the stages.
  const tree = live
    ? await store.listTree(live.root_task_id ?? live.id, userId)
    : [];
  const treeIds = tree.map((row) => row.id);

  // The runs of the tree — the specialists that work right now.
  const runs = await store.listRuns({ userId, taskIds: treeIds });
  const runIds = runs.map((run) => run.id);

  // The approvals the tree waits for.
  const approvals = await store.listPendingApprovals(runIds);

  // The activity — the recent timeline of the tree's runs.
  const events = await store.listEvents(runIds, OVERVIEW_ACTIVITY_LIMIT);

  // The files and the routines.
  const [files, routineCount] = await Promise.all([
    store.countAgentFiles(agent.id, userId),
    store.countAgentRoutines(agent.id, userId),
  ]);

  const runRefs = await loadBotRefs(
    userId,
    runs.map((run) => run.agent_id),
    store,
  );

  const children = tree.filter((row) => row.parent_task_id !== null);
  const stages = live ? stagesOf(live) : [];

  const currentTask: BotCurrentTask | null = live
    ? {
        id: live.id,
        objective: live.objective,
        status: live.status,
        childCount: children.length,
        childCompleted: children.filter((row) => !isLiveWorkTaskStatus(row.status)).length,
        stage: live.stage,
        stageCount: Math.max(stages.length, 1),
        revisionCount: live.revision_count,
        startedAt: live.started_at,
        updatedAt: live.updated_at,
      }
    : null;

  const activity: BotActivity[] = events.map((event) => ({
    id: String(event.id),
    runId: event.run_id,
    type: event.type,
    message: describeEvent(event),
    createdAt: event.created_at,
  }));

  return {
    bot,
    currentTask,
    activeSpecialists: runs
      .filter((run) => LIVE_RUN_STATUSES.has(run.status))
      .slice(0, OVERVIEW_SPECIALIST_LIMIT)
      .map((run) => ({
        runId: run.id,
        goal: run.goal,
        status: run.status,
        agent: run.agent_id ? (runRefs.get(run.agent_id) ?? null) : null,
        taskId: run.work_task_id,
        startedAt: run.created_at,
      })),
    activity,
    pendingApprovals: approvals.length,
    recentTasks: recentTerminalTasks(recent)
      .slice(0, OVERVIEW_RECENT_TASK_LIMIT)
      .map((task) => ({
        id: task.id,
        objective: task.objective,
        status: task.status,
        finishedAt: task.finished_at,
        updatedAt: task.updated_at,
      })),
    files,
    routineCount,
  };
}
