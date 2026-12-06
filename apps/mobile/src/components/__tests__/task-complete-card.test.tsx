import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it } from 'node:test';

import { TaskCompleteCard } from '@/components/task-complete-card';
import { pressWithLabel, resetRecordedPresses } from '../../../scripts/test-stubs/react-native';

/**
 * The `task-complete` card (Phase 6A, step 2).
 *
 * The card tells the user what happened to the task — **honestly**: a failed
 * task says so, a task that waits for the user says exactly that, and the
 * Bot's name is the server's.
 */

function render(props: Partial<Parameters<typeof TaskCompleteCard>[0]> = {}) {
  resetRecordedPresses();
  const viewed: string[] = [];
  const opened: string[] = [];
  const markup = renderToStaticMarkup(
    createElement(TaskCompleteCard, {
      status: 'completed',
      botName: 'Researcher',
      onViewTask: () => viewed.push('view'),
      onOpenChat: () => opened.push('chat'),
      ...props,
    }),
  );
  return { markup, viewed, opened };
}

describe('the task-complete card', () => {
  it('says that the Bot completed the task', () => {
    const { markup } = render({ status: 'completed' });

    assert.match(markup, /Researcher/);
    assert.match(markup, /completed your task/);
    assert.match(markup, /Completed/);
  });

  it('says so when the task failed — it never dresses a failure up', () => {
    const { markup } = render({ status: 'failed' });

    assert.match(markup, /could not complete the task/);
    assert.match(markup, /Failed/);
    assert.doesNotMatch(markup, /completed your task/);
  });

  it('says that the task waits for the user', () => {
    const { markup } = render({ status: 'awaiting_review' });

    assert.match(markup, /waiting for your review/);
    assert.match(markup, /Awaiting your review/);
    assert.doesNotMatch(markup, /completed your task/);
  });

  it('says that the task waits for an approval', () => {
    const { markup } = render({ status: 'awaiting_approval' });

    assert.match(markup, /Awaiting your approval/);
  });

  it('names the Bot when there is one, and stays honest when there is not', () => {
    const { markup } = render({ botName: null });

    assert.match(markup, /Your Bot/);
    assert.match(markup, /completed your task/);
  });

  it('opens the task and the conversation', () => {
    const { viewed, opened } = render();

    pressWithLabel('View task').onPress?.();
    pressWithLabel('Open chat').onPress?.();

    assert.deepEqual(viewed, ['view']);
    assert.deepEqual(opened, ['chat']);
  });

  it('shows a stopped task as stopped', () => {
    const { markup } = render({ status: 'cancelled' });

    assert.match(markup, /stopped the task/);
    assert.match(markup, /Stopped/);
  });
});
