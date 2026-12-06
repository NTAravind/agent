import {
  AgentAvatarSchema,
  DEFAULT_AGENT_AVATAR,
  ProposedActionSchema,
  WorkspaceManifestEntrySchema,
  type BotRef,
  type ProposedAction,
  type TaskWorkspaceFile,
  type WorkTaskAttempt,
  type WorkTaskDetail,
  type WorkTaskListQuery,
  type WorkTaskListResponse,
  type WorkTaskNode,
  type WorkTaskResult,
  type WorkTaskSummary,
  type WorkspaceManifestEntry,
} from "@agent/shared";
import { z } from "zod";

import { resolveAvatar } from "@/lib/agents";
import { buildBatchView } from "@/lib/agent/approval-batch";
import { supabaseBotViewStore } from "@/lib/bot-views/store";
import type { BotViewAgent, BotViewStore } from "@/lib/bot-views/types";
import type { WorkTaskRow } from "@/lib/work-tasks/types";

/**
 * The task views (Phase 6A): the list and the detail.
 *
 * The views are **reads** — they never write a task, a run or an approval.
 * Every rule that is not a plain join lives in a **pure** function here, so
 * it can be exercised without a database:
 *
 * - `buildWorkTaskSummary` / `buildWorkTaskNode` — the row shapes;
 * - `summarizeResult` — what the task produced (the answer, the calls it did
 *   **not** run, the files it wrote, the manifest that travelled);
 * - `listWorkTasksView` / `getWorkTaskDetailView` — the two reads.
 */

/**
 * A proposed action, read leniently.
 *
 * The stored digest is what the server computed; a row whose digest is not a
 * hex string (an old row, a hand-written one) must still be **shown** — the
 * user decides on the exact args, not on the digest's shape.
 */
const LenientProposedActionSchema = ProposedActionSchema.extend({
  args_digest: z.string().max(128).default(""),
});

/** A workspace file, as the run result lists it. */
const TaskWorkspaceFileSchema = z.object({
  path: z.string().default(""),
  size: z.number().int().min(0).default(0),
  mime: z.string().default("text/plain"),
  description: z.string().default(""),
  author: z.string().default(""),
  status: z.enum(["temp", "pending_review", "kept", "discarded"]).default("temp"),
  deliverable: z.boolean().default(false),
});

/** Parses the avatar of a Bot row (the default emoji when it is malformed). */
export function botAvatar(avatar: unknown) {
  const parsed = AgentAvatarSchema.safeParse(avatar);
  return parsed.success ? parsed.data : DEFAULT_AGENT_AVATAR;
}

/**
 * Loads the compact references of the given Bots.
 *
 * The ids that do not belong to the caller are simply missing from the map —
 * the view then shows no Bot for that row rather than somebody else's.
 */
export async function loadBotRefs(
  userId: string,
  agentIds: Array<string | null | undefined>,
  store: BotViewStore = supabaseBotViewStore,
): Promise<Map<string, BotRef>> {
  const unique = [...new Set(agentIds.filter((id): id is string => Boolean(id)))];
  const refs = new Map<string, BotRef>();
  if (unique.length === 0) return refs;

  const rows = await store.listAgents(unique, userId);
  for (const row of rows) {
    refs.set(row.id, {
      id: row.id,
      name: row.name,
      avatar: await resolveAvatar(botAvatar(row.avatar)),
    });
  }
  return refs;
}

/** One row of the task list. */
export function buildWorkTaskSummary(input: {
  task: WorkTaskRow;
  agent: BotRef | null;
  runCount: number;
  pendingApprovals: number;
}): WorkTaskSummary {
  const task = input.task;
  return {
    id: task.id,
    agentId: task.agent_id,
    agent: input.agent,
    rootTaskId: task.root_task_id,
    parentTaskId: task.parent_task_id,
    stage: task.stage,
    objective: task.objective,
    status: task.status,
    revisionCount: task.revision_count,
    runCount: input.runCount,
    pendingApprovals: input.pendingApprovals,
    startedAt: task.started_at,
    finishedAt: task.finished_at,
    createdAt: task.created_at,
    updatedAt: task.updated_at,
  };
}

/** One node of the task tree. */
export function buildWorkTaskNode(input: {
  task: WorkTaskRow;
  agent: BotRef | null;
}): WorkTaskNode {
  const task = input.task;
  return {
    id: task.id,
    agentId: task.agent_id,
    agent: input.agent,
    rootTaskId: task.root_task_id,
    parentTaskId: task.parent_task_id,
    stage: task.stage,
    dependsOn: Array.isArray(task.depends_on) ? task.depends_on : [],
    objective: task.objective,
    status: task.status,
    revisionCount: task.revision_count,
    startedAt: task.started_at,
    finishedAt: task.finished_at,
    createdAt: task.created_at,
  };
}

/** The answer a run result carries (null when there is none). */
export function answerOf(result: unknown): string | null {
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const answer = (result as { answer?: unknown }).answer;
  return typeof answer === "string" && answer.length > 0 ? answer : null;
}

/** The calls a run recorded but did **not** execute. */
export function notExecutedOf(result: unknown) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return [];
  const items = (result as { not_executed?: unknown }).not_executed;
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => LenientProposedActionSchema.safeParse(item))
    .filter((parsed) => parsed.success)
    .map((parsed) => parsed.data);
}

/** The manifest a run result carries (paths and metadata, never the bytes). */
export function manifestOf(result: unknown) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return [];
  const entries = (result as { workspace_manifest?: unknown }).workspace_manifest;
  if (!Array.isArray(entries)) return [];
  return entries
    .map((entry) => WorkspaceManifestEntrySchema.safeParse(entry))
    .filter((parsed) => parsed.success)
    .map((parsed) => parsed.data);
}

/** The files a run result lists. */
export function workspaceFilesOf(result: unknown): TaskWorkspaceFile[] {
  if (!result || typeof result !== "object" || Array.isArray(result)) return [];
  const files = (result as { workspace_files?: unknown }).workspace_files;
  if (!Array.isArray(files)) return [];
  return files
    .map((file) => TaskWorkspaceFileSchema.safeParse(file))
    .filter((parsed) => parsed.success)
    .map((parsed) => parsed.data);
}

/**
 * What the task produced — the answer of its own latest attempt, and the
 * skipped calls, the files and the manifest of **the whole tree**.
 *
 * The skipped calls and the files are merged across the tree (a child records
 * its own), de-duplicated by their digest and their path. The answer comes
 * from the task's own latest attempt — a child's answer belongs to the child.
 */
export function summarizeResult(input: {
  /** The runs of the whole tree, oldest first. */
  runs: Array<{ work_task_id: string | null; result: unknown }>;
  /** The id of the task the detail is about. */
  taskId: string;
}): WorkTaskResult {
  const notExecuted = new Map<string, ProposedAction>();
  const files = new Map<string, TaskWorkspaceFile>();
  const manifest = new Map<string, WorkspaceManifestEntry>();

  for (const run of input.runs) {
    for (const item of notExecutedOf(run.result)) {
      const key = item.args_digest || `${item.tool}:${JSON.stringify(item.args)}`;
      if (!notExecuted.has(key)) notExecuted.set(key, item);
    }
    for (const file of workspaceFilesOf(run.result)) {
      if (!files.has(file.path)) files.set(file.path, file);
    }
    for (const entry of manifestOf(run.result)) {
      if (!manifest.has(entry.path)) manifest.set(entry.path, entry);
    }
  }

  const own = input.runs.filter((run) => run.work_task_id === input.taskId);
  const latest = own[own.length - 1];

  return {
    answer: latest ? answerOf(latest.result) : null,
    notExecuted: [...notExecuted.values()],
    workspaceFiles: [...files.values()],
    workspaceManifest: [...manifest.values()],
  };
}

/** The stages of the plan, as the task's brief carries them. */
export function stagesOf(task: WorkTaskRow): Array<{ name: string; dependsOnStages: number[] }> {
  const brief = task.brief ?? {};
  const stages = (brief as { stages?: unknown }).stages;
  if (!Array.isArray(stages)) return [];
  return stages
    .map((stage) => {
      if (!stage || typeof stage !== "object" || Array.isArray(stage)) return null;
      const record = stage as { name?: unknown; dependsOnStages?: unknown };
      if (typeof record.name !== "string") return null;
      const dependsOn = Array.isArray(record.dependsOnStages)
        ? record.dependsOnStages.filter((index): index is number => typeof index === "number")
        : [];
      return { name: record.name, dependsOnStages: dependsOn };
    })
    .filter((stage): stage is { name: string; dependsOnStages: number[] } => stage !== null);
}

/** Counts the pending approvals of each run. */
function pendingApprovalsByRun(
  approvals: Array<{ run_id: string }>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const approval of approvals) {
    counts.set(approval.run_id, (counts.get(approval.run_id) ?? 0) + 1);
  }
  return counts;
}

/**
 * `GET /api/work-tasks` — one page of the caller's tasks.
 *
 * The list is bounded: it reads one page of tasks plus the runs and the
 * approvals of **those** tasks — never the whole table.
 */
export async function listWorkTasksView(
  userId: string,
  query: WorkTaskListQuery,
  store: BotViewStore = supabaseBotViewStore,
): Promise<WorkTaskListResponse> {
  const rows = await store.listTasks({
    userId,
    agentId: query.agent_id ?? null,
    status: query.status ?? null,
    rootOnly: query.root_only,
    limit: query.limit,
    offset: query.offset,
  });

  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;

  const taskIds = page.map((row) => row.id);
  const runs = await store.listRuns({ userId, taskIds });
  const approvals = await store.listPendingApprovals(runs.map((run) => run.id));
  const approvalCounts = pendingApprovalsByRun(approvals);

  const runsByTask = new Map<string, number>();
  const approvalsByTask = new Map<string, number>();
  for (const run of runs) {
    if (!run.work_task_id) continue;
    runsByTask.set(run.work_task_id, (runsByTask.get(run.work_task_id) ?? 0) + 1);
    const pending = approvalCounts.get(run.id) ?? 0;
    if (pending > 0) {
      approvalsByTask.set(run.work_task_id, (approvalsByTask.get(run.work_task_id) ?? 0) + pending);
    }
  }

  const refs = await loadBotRefs(
    userId,
    page.map((row) => row.agent_id),
    store,
  );

  return {
    tasks: page.map((task) =>
      buildWorkTaskSummary({
        task,
        agent: task.agent_id ? (refs.get(task.agent_id) ?? null) : null,
        runCount: runsByTask.get(task.id) ?? 0,
        pendingApprovals: approvalsByTask.get(task.id) ?? 0,
      }),
    ),
    limit: query.limit,
    offset: query.offset,
    hasMore,
  };
}

/**
 * `GET /api/work-tasks/:id` — the task, its tree, its attempts and its result.
 *
 * Returns null when the task does not exist **or** does not belong to the
 * caller — the route answers 404 for both, so the caller learns nothing about
 * another account's task.
 */
export async function getWorkTaskDetailView(
  userId: string,
  taskId: string,
  store: BotViewStore = supabaseBotViewStore,
): Promise<WorkTaskDetail | null> {
  const task = await store.getTask(taskId, userId);
  if (!task) return null;

  const rootId = task.root_task_id ?? task.id;
  const tree = await store.listTree(rootId, userId);
  const treeIds = tree.map((row) => row.id);
  const runs = await store.listRuns({ userId, taskIds: treeIds });
  const runIds = runs.map((run) => run.id);
  const approvals = await store.listPendingApprovals(runIds);
  const approvalCounts = pendingApprovalsByRun(approvals);

  const refs = await loadBotRefs(
    userId,
    [...tree.map((row) => row.agent_id), ...runs.map((run) => run.agent_id)],
    store,
  );

  const nodes = tree.map((row) =>
    buildWorkTaskNode({
      task: row,
      agent: row.agent_id ? (refs.get(row.agent_id) ?? null) : null,
    }),
  );
  const nodeOf = (id: string) => nodes.find((node) => node.id === id) ?? null;

  // The attempts of **this** task: a revision is another attempt, so they
  // are numbered in the order they ran.
  const ownRuns = runs.filter((run) => run.work_task_id === task.id);
  const attempts: WorkTaskAttempt[] = ownRuns.map((run, index) => ({
    id: run.id,
    attempt: index + 1,
    status: run.status,
    goal: run.goal,
    agent: run.agent_id ? (refs.get(run.agent_id) ?? null) : null,
    pendingApprovals: approvalCounts.get(run.id) ?? 0,
    createdAt: run.created_at,
    finishedAt: run.finished_at,
    result: run.result ?? null,
  }));

  // The batches the task is waiting for (one entry per batch).
  const batchIds = [...new Set(approvals.map((row) => row.batch_id).filter((id): id is string => Boolean(id)))];
  const batches = batchIds.map((batchId) => {
    const rows = approvals.filter((row) => row.batch_id === batchId);
    const view = buildBatchView({ batchId, rows });
    return {
      batchId,
      runId: rows[0]?.run_id ?? "",
      pending: rows.length,
      decided: view?.decided ?? false,
    };
  });

  return {
    task: nodeOf(task.id) ?? buildWorkTaskNode({ task, agent: null }),
    tree: nodes,
    children: nodes.filter((node) => node.parentTaskId === task.id),
    attempts,
    approvals: {
      pending: approvals.length,
      batches,
    },
    result: summarizeResult({
      runs: runs.map((run) => ({ work_task_id: run.work_task_id, result: run.result })),
      taskId: task.id,
    }),
    stages: stagesOf(task),
  };
}
