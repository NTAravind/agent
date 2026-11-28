import { createHash } from "node:crypto";

import { upsertOwnedMessage } from "@/lib/chat/persist";
import { supabaseAdmin } from "@/lib/supabase/server";

/**
 * The `task-complete` message part (checklist 3.9).
 *
 * When a work task finishes, the conversation learns about it through one
 * message part:
 *
 * ```json
 * { "type": "task-complete", "work_task_id": "…", "run_id": "…",
 *   "agent_id": "…", "conversation_id": "…" }
 * ```
 *
 * The part is the whole contract — the app renders "*<Bot> completed your
 * task*" with an **Open chat** button from these four ids (Phase 6 renders
 * it; Phase 3A only delivers it).
 *
 * Three rules:
 *
 * 1. **Only the root task posts a card.** A delegated child is internal: the
 *    user sees the lead's report, not one card per specialist.
 * 2. **The write is idempotent.** The message id is derived from the run id,
 *    so a retried transcript write updates the same row instead of adding a
 *    second card — and re-fetching the history shows the card once.
 * 3. **The card never overwrites the answer.** It is its own message row, so
 *    the answer (which uses the run id as its message id) stays intact.
 */

/** The part the conversation receives. */
export type TaskCompletePart = {
  type: "task-complete";
  /** The work task that finished. */
  work_task_id: string;
  /** The run that finished the task. */
  run_id: string;
  /** The Bot that owns the task (null = unassigned). */
  agent_id: string | null;
  /** The conversation the card belongs to (null = no conversation). */
  conversation_id: string | null;
  /** How the task ended — the card shows a failure honestly. */
  status: string;
};

/** The statuses a run may finish with (a card is posted for these only). */
const FINISHED_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled"]);

/** The run row the card needs. */
export type TaskCompleteRunRow = {
  user_id: string | null;
  thread_id: string | null;
  agent_id: string | null;
  status: string | null;
  work_task_id: string | null;
};

/** The task row the card needs. */
export type TaskCompleteTaskRow = {
  id: string;
  parent_task_id: string | null;
  status: string | null;
};

/** The collaborators of the card writer (injected in the unit tests). */
export type TaskCompleteDeps = {
  /** The run row reader. */
  loadRun?: (runId: string) => Promise<TaskCompleteRunRow | null>;
  /** The task row reader. */
  loadTask?: (
    taskId: string,
    userId: string,
  ) => Promise<TaskCompleteTaskRow | null>;
  /** The message writer. */
  writeMessage?: (input: {
    userId: string;
    threadId: string;
    messageId: string;
    parts: Array<Record<string, unknown>>;
    fromAgentId: string | null;
    runId: string;
  }) => Promise<void>;
};

/**
 * The message id of the card.
 *
 * Derived from the run id, so it is stable across retries (the same card,
 * written twice, is one row) and distinct from the answer's message id (the
 * answer uses the run id itself).
 */
export function taskCompleteMessageId(runId: string): string {
  const hex = createHash("sha256")
    .update(`task-complete|${runId}`)
    .digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    // Version 5 (name-based) + the RFC 4122 variant bits.
    `5${hex.slice(13, 16)}`,
    `${((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

/** Builds the part of one finished task. */
export function buildTaskCompletePart(input: {
  workTaskId: string;
  runId: string;
  agentId: string | null;
  conversationId: string | null;
  status: string;
}): TaskCompletePart {
  return {
    type: "task-complete",
    work_task_id: input.workTaskId,
    run_id: input.runId,
    agent_id: input.agentId,
    conversation_id: input.conversationId,
    status: input.status,
  };
}

/** Reads the run row of the card. */
async function defaultLoadRun(
  runId: string,
): Promise<TaskCompleteRunRow | null> {
  const { data } = await supabaseAdmin()
    .from("agent_runs")
    .select("user_id, thread_id, agent_id, status, work_task_id")
    .eq("id", runId)
    .maybeSingle();
  return (data as TaskCompleteRunRow | null) ?? null;
}

/** Reads the task row of the card. */
async function defaultLoadTask(
  taskId: string,
  userId: string,
): Promise<TaskCompleteTaskRow | null> {
  const { data } = await supabaseAdmin()
    .from("work_tasks")
    .select("id, parent_task_id, status")
    .eq("id", taskId)
    .eq("user_id", userId)
    .maybeSingle();
  return (data as TaskCompleteTaskRow | null) ?? null;
}

/** Writes the card into the conversation (ownership-scoped upsert). */
async function defaultWriteMessage(input: {
  userId: string;
  threadId: string;
  messageId: string;
  parts: Array<Record<string, unknown>>;
  fromAgentId: string | null;
  runId: string;
}): Promise<void> {
  await upsertOwnedMessage({
    userId: input.userId,
    threadId: input.threadId,
    messageId: input.messageId,
    role: "assistant",
    parts: input.parts,
    model: null,
    fromAgentId: input.fromAgentId,
    runId: input.runId,
  });
}

/**
 * Posts the completion card of a finished task into its conversation.
 *
 * A no-op when the run has no task (a plain chat run), when the task is a
 * delegated child (the lead reports for it), or when the run has not
 * finished. The write is idempotent — the message id is derived from the run
 * id.
 *
 * Never throws: the card is a convenience for the transcript, and a failed
 * write must not fail the run that already succeeded.
 */
export async function postTaskCompleteCard(
  runId: string,
  deps: TaskCompleteDeps = {},
): Promise<void> {
  try {
    await postTaskCompleteCardInner(runId, deps);
  } catch (error) {
    console.warn("[agent/task-complete] could not post the card:", error);
  }
}

async function postTaskCompleteCardInner(
  runId: string,
  deps: TaskCompleteDeps,
): Promise<void> {
  const loadRun = deps.loadRun ?? defaultLoadRun;
  const loadTask = deps.loadTask ?? defaultLoadTask;
  const writeMessage = deps.writeMessage ?? defaultWriteMessage;

  const row = await loadRun(runId);
  if (!row?.user_id) return;
  if (!row.work_task_id) return;
  if (!FINISHED_RUN_STATUSES.has(row.status ?? "")) return;
  if (!row.thread_id) return;

  const task = await loadTask(row.work_task_id, row.user_id);
  if (!task?.id) return;
  // A delegated child is internal — only the root task posts a card.
  if (task.parent_task_id) return;

  const part = buildTaskCompletePart({
    workTaskId: task.id,
    runId,
    agentId: row.agent_id ?? null,
    conversationId: row.thread_id,
    status: task.status ?? row.status ?? "completed",
  });

  await writeMessage({
    userId: row.user_id,
    threadId: row.thread_id,
    messageId: taskCompleteMessageId(runId),
    parts: [part as unknown as Record<string, unknown>],
    fromAgentId: row.agent_id ?? null,
    runId,
  });
}
