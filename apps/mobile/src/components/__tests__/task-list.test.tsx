import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it } from 'node:test';

import { TaskList } from '@/components/task-list';
import type { WorkTaskSummary } from '@agent/shared';
import { pressWithLabel, resetRecordedPresses } from '../../../scripts/test-stubs/react-native';

/**
 * The Bot's task history (Phase 6A, step 4).
 *
 * Every row is a real task: the objective, the server's own status and how
 * many attempts the task took. Nothing is a placeholder.
 */

const AGENT = '11111111-1111-4111-8111-111111111111';
const TASK = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';

function summary(overrides: Partial<WorkTaskSummary> = {}): WorkTaskSummary {
  return {
    id: TASK,
    agentId: AGENT,
    agent: { id: AGENT, name: 'Researcher', avatar: { type: 'emoji', value: '🦉' } },
    rootTaskId: null,
    parentTaskId: null,
    stage: 0,
    objective: 'Write the quarterly report',
    status: 'running',
    revisionCount: 0,
    runCount: 1,
    pendingApprovals: 0,
    startedAt: '2026-12-06T10:00:00.000Z',
    finishedAt: null,
    createdAt: '2026-12-06T10:00:00.000Z',
    updatedAt: '2026-12-06T10:05:00.000Z',
    ...overrides,
  };
}

function render(tasks: WorkTaskSummary[]) {
  resetRecordedPresses();
  const opened: string[] = [];
  const markup = renderToStaticMarkup(
    createElement(TaskList, {
      tasks,
      onOpenTask: (taskId: string) => opened.push(taskId),
    }),
  );
  return { markup, opened };
}

describe('the task list', () => {
  it('shows the objective, the status and the attempts', () => {
    const { markup } = render([summary()]);

    assert.match(markup, /Write the quarterly report/);
    assert.match(markup, /Running/);
    assert.match(markup, /1 attempt/);
  });

  it('says how many approvals wait', () => {
    const { markup } = render([summary({ pendingApprovals: 2, runCount: 3 })]);

    assert.match(markup, /3 attempts/);
    assert.match(markup, /2 approvals waiting/);
  });

  it('opens the task', () => {
    const { opened } = render([summary(), summary({ id: OTHER, objective: 'Find the benchmark' })]);

    pressWithLabel('Find the benchmark').onPress?.();

    assert.deepEqual(opened, [OTHER]);
  });

  it('shows a failed task as failed', () => {
    const { markup } = render([summary({ status: 'failed', runCount: 2 })]);

    assert.match(markup, /Failed/);
    assert.doesNotMatch(markup, /Completed/);
  });

  it('says so when the Bot has no tasks', () => {
    const { markup } = render([]);

    assert.match(markup, /No tasks yet/);
  });
});
