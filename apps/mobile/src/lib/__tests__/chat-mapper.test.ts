import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  dedupeTaskCompleteParts,
  isTaskCompletePart,
  mapStoredMessages,
  selectTaskCompleteCards,
  type MappedChatMessage,
} from '@/lib/chat-mapper';

/**
 * The chat history mapper (Phase 6A, step 2).
 *
 * Two guarantees:
 *
 * - the mapper **keeps `run_id`** — the API returns it and the chat links
 *   "View task" to the run the message belongs to (the D7 drift);
 * - the transcript shows **one** completion card per task, even when the
 *   history is fetched again.
 */

const THREAD = '11111111-1111-4111-8111-111111111111';
const TASK = '22222222-2222-4222-8222-222222222222';
const OTHER_TASK = '33333333-3333-4333-8333-333333333333';
const RUN = '44444444-4444-4444-8444-444444444444';
const OTHER_RUN = '55555555-5555-4555-8555-555555555555';
const AGENT = '66666666-6666-4666-8666-666666666666';

/** A stored message, as the API returns it. */
function storedMessage(
  overrides: Partial<{
    id: string;
    role: 'user' | 'assistant' | 'system' | 'tool';
    parts: { type: string; [key: string]: unknown }[];
    run_id: string | null;
  }> = {},
) {
  return {
    id: overrides.id ?? '77777777-7777-4777-8777-777777777777',
    thread_id: THREAD,
    role: overrides.role ?? 'assistant',
    model: null,
    parts: overrides.parts ?? [{ type: 'text', text: 'The report is ready.' }],
    run_id: overrides.run_id === undefined ? RUN : overrides.run_id,
    created_at: '2026-12-06T10:00:00.000Z',
  };
}

/** A `task-complete` part, as the API posts it. */
function taskCompletePart(
  overrides: Partial<{
    work_task_id: string;
    run_id: string;
    agent_id: string | null;
    conversation_id: string | null;
    status: string;
  }> = {},
) {
  return {
    type: 'task-complete',
    work_task_id: overrides.work_task_id ?? TASK,
    run_id: overrides.run_id ?? RUN,
    agent_id: overrides.agent_id === undefined ? AGENT : overrides.agent_id,
    conversation_id: overrides.conversation_id === undefined ? THREAD : overrides.conversation_id,
    status: overrides.status ?? 'completed',
  };
}

describe('the chat mapper', () => {
  it('keeps the run id of every stored message', () => {
    const mapped = mapStoredMessages([
      storedMessage({ id: '77777777-7777-4777-8777-777777777777', run_id: RUN }),
      storedMessage({ id: '88888888-8888-4888-8888-888888888888', run_id: null }),
    ]);

    assert.equal(mapped[0]?.run_id, RUN, 'the run id travels with the message');
    assert.equal(mapped[1]?.run_id, null, 'a message without a run says so');
    assert.equal(mapped[0]?.parts[0]?.type, 'text', 'the parts travel unchanged');
  });

  it('keeps the parts of the stored message', () => {
    const mapped = mapStoredMessages([
      storedMessage({ parts: [taskCompletePart()] }),
    ]);

    assert.equal(mapped[0]?.parts.length, 1);
    assert.equal(mapped[0]?.parts[0]?.type, 'task-complete');
  });
});

describe('the completion cards', () => {
  it('shows one card per task — the latest attempt wins', () => {
    const messages: MappedChatMessage[] = [
      {
        id: 'm1',
        role: 'assistant',
        parts: [taskCompletePart({ status: 'failed', run_id: RUN })],
      },
      {
        id: 'm2',
        role: 'assistant',
        parts: [taskCompletePart({ status: 'completed', run_id: OTHER_RUN })],
      },
    ];

    const cards = selectTaskCompleteCards(messages);

    assert.equal(cards.length, 1, 'one card for the task');
    assert.equal(cards[0]?.runId, OTHER_RUN, 'the latest attempt is the card');
    assert.equal(cards[0]?.status, 'completed');
    assert.equal(cards[0]?.workTaskId, TASK);
    assert.equal(cards[0]?.conversationId, THREAD);
    assert.equal(cards[0]?.agentId, AGENT);
  });

  it('shows one card per task — different tasks are different cards', () => {
    const cards = selectTaskCompleteCards([
      { id: 'm1', role: 'assistant', parts: [taskCompletePart()] },
      {
        id: 'm2',
        role: 'assistant',
        parts: [taskCompletePart({ work_task_id: OTHER_TASK, run_id: OTHER_RUN })],
      },
    ]);

    assert.equal(cards.length, 2);
  });

  it('removes the stale card and the message that carried it', () => {
    const messages: MappedChatMessage[] = [
      { id: 'm1', role: 'assistant', parts: [taskCompletePart({ status: 'failed' })] },
      { id: 'm2', role: 'assistant', parts: [{ type: 'text', text: 'Done.' }] },
      { id: 'm3', role: 'assistant', parts: [taskCompletePart({ status: 'completed' })] },
    ];

    const visible = dedupeTaskCompleteParts(messages);

    assert.deepEqual(
      visible.map((message) => message.id),
      ['m2', 'm3'],
      'the stale card takes its message with it — no empty bubble is left',
    );
    const cards = selectTaskCompleteCards(visible);
    assert.equal(cards.length, 1);
    assert.equal(cards[0]?.status, 'completed');
  });

  it('does not duplicate a card when the transcript is rendered again', () => {
    const messages: MappedChatMessage[] = [
      { id: 'm1', role: 'assistant', parts: [taskCompletePart()] },
      {
        id: 'm2',
        role: 'assistant',
        parts: [{ type: 'text', text: 'The report is ready.' }],
      },
    ];

    const once = dedupeTaskCompleteParts(messages);
    const twice = dedupeTaskCompleteParts(once);

    assert.deepEqual(
      twice.map((message) => message.id),
      once.map((message) => message.id),
      'the second pass changes nothing',
    );
    assert.equal(
      selectTaskCompleteCards(twice).length,
      1,
      'the card is still shown once',
    );
  });

  it('keeps a message that carries more than the card', () => {
    const messages: MappedChatMessage[] = [
      {
        id: 'm1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Here it is.' }, taskCompletePart({ status: 'failed' })],
      },
      { id: 'm2', role: 'assistant', parts: [taskCompletePart({ status: 'completed' })] },
    ];

    const visible = dedupeTaskCompleteParts(messages);

    assert.equal(visible.length, 2);
    assert.equal(visible[0]?.parts.length, 1, 'the stale card is gone');
    assert.equal(visible[0]?.parts[0]?.type, 'text', 'the answer stays');
  });

  it('drops a card part that names no task', () => {
    const broken = { type: 'task-complete', run_id: RUN };
    assert.equal(isTaskCompletePart(broken), false, 'a card without a task is not a card');

    const visible = dedupeTaskCompleteParts([
      { id: 'm1', role: 'assistant', parts: [broken] },
    ]);

    assert.deepEqual(visible, [], 'the broken card disappears with its message');
  });
});
