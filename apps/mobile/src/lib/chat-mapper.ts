import type { StoredMessage } from '@agent/shared';

/**
 * The chat history mapper (Phase 6A, step 2).
 *
 * Two jobs, both pure — the chat screen only wires them up:
 *
 * 1. **Keep `run_id`.** The API returns the run that produced every message
 *    (`chat/persist.ts`); the mapper used to drop it and the chat fell back
 *    to "the most recent active run", which pointed at the **wrong** run as
 *    soon as two runs overlapped (the D7 drift). The mapper keeps it, and the
 *    chat links "View task" to the run the message actually carries.
 * 2. **One completion card per task.** The `task-complete` part is posted by
 *    the server once per finished **run**; a task that was revised posts one
 *    card per attempt. The transcript shows **one** card per task — the
 *    latest attempt wins, because that is the task's current outcome — and
 *    the stale card disappears with its message.
 *
 * Nothing here talks to the network: the mapper is a pure function over the
 * history the API already returned.
 */

/** One message part, as the app sees it. */
export type ChatMessagePart = { type: string; [key: string]: unknown };

/** The role of a chat message. */
export type ChatMessageRole = 'user' | 'assistant' | 'system' | 'tool';

/**
 * A stored message, mapped for the chat screen.
 *
 * `run_id` is part of the shape on purpose — see the note above.
 */
export type MappedChatMessage = {
  id: string;
  role: ChatMessageRole;
  parts: ChatMessagePart[];
  /** The run that produced the message (null when the API did not know one). */
  run_id?: string | null;
};

/**
 * The `task-complete` part (written by the API in Phase 3A, rendered here).
 *
 * The part is the whole contract: the task, the run that finished it, the
 * Bot that owns it, the conversation it belongs to and how it ended.
 */
export type TaskCompletePart = {
  type: 'task-complete';
  work_task_id: string;
  run_id: string;
  agent_id: string | null;
  conversation_id: string | null;
  status: string;
};

/** Maps the stored history into the chat messages, keeping `run_id`. */
export function mapStoredMessages(messages: StoredMessage[]): MappedChatMessage[] {
  return messages.map((message) => ({
    id: message.id,
    role: message.role,
    parts: (message.parts ?? []) as ChatMessagePart[],
    run_id: message.run_id ?? null,
  }));
}

/**
 * True when the part is a usable `task-complete` card.
 *
 * A part without the task id or the run id is **not** a card — it is
 * dropped rather than rendered half-empty.
 */
export function isTaskCompletePart(part: ChatMessagePart): part is TaskCompletePart {
  if (part.type !== 'task-complete') return false;
  const candidate = part as Partial<TaskCompletePart>;
  return (
    typeof candidate.work_task_id === 'string' &&
    candidate.work_task_id.length > 0 &&
    typeof candidate.run_id === 'string' &&
    candidate.run_id.length > 0
  );
}

/** The completion cards of a transcript — one per task. */
export type TaskCompleteCard = {
  /** A stable key for the card (the message and the part it lives in). */
  key: string;
  workTaskId: string;
  runId: string;
  agentId: string | null;
  conversationId: string | null;
  status: string;
};

/** The key of one part of one message. */
function partKey(messageId: string, index: number): string {
  return `${messageId}:${index}`;
}

/**
 * The completion cards of the messages — **one per task**.
 *
 * The **latest** attempt wins: a task that failed and was then revised shows
 * its final outcome on the card, not the first failure. The earlier attempts
 * stay visible in the task detail (they are the task's attempts).
 */
export function selectTaskCompleteCards(
  messages: MappedChatMessage[],
): TaskCompleteCard[] {
  const byTask = new Map<string, TaskCompleteCard>();
  for (const message of messages) {
    message.parts.forEach((part, index) => {
      if (!isTaskCompletePart(part)) return;
      byTask.set(part.work_task_id, {
        key: partKey(message.id, index),
        workTaskId: part.work_task_id,
        runId: part.run_id,
        agentId: part.agent_id ?? null,
        conversationId: part.conversation_id ?? null,
        status: part.status ?? 'completed',
      });
    });
  }
  return [...byTask.values()];
}

/**
 * Removes the completion cards that lost their task.
 *
 * A message that carried **only** a stale card disappears with it — the
 * transcript never shows a stale card next to the current one, and never
 * shows an empty bubble where a card used to be.
 *
 * The function is idempotent: running it twice changes nothing, so a
 * re-render (or a re-fetched history) never duplicates a card.
 */
export function dedupeTaskCompleteParts<
  T extends { id: string; parts: ChatMessagePart[] },
>(messages: T[]): T[] {
  const winnerByTask = new Map<string, string>();
  for (const message of messages) {
    message.parts.forEach((part, index) => {
      if (!isTaskCompletePart(part)) return;
      winnerByTask.set(part.work_task_id, partKey(message.id, index));
    });
  }

  const result: T[] = [];
  for (const message of messages) {
    const kept = message.parts.filter((part, index) => {
      // A part that is not a card at all is an ordinary part.
      if (part.type !== 'task-complete') return true;
      // A broken card (no task, no run) is never shown.
      if (!isTaskCompletePart(part)) return false;
      return winnerByTask.get(part.work_task_id) === partKey(message.id, index);
    });
    if (kept.length === message.parts.length) {
      result.push(message);
      continue;
    }
    // The whole message was a stale card — it goes with the card.
    if (kept.length === 0) continue;
    result.push({ ...message, parts: kept });
  }
  return result;
}
