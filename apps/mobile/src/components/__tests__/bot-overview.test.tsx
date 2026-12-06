import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it } from 'node:test';

import { BotOverviewSections } from '@/components/bot-overview';
import type { BotOverview } from '@agent/shared';
import { pressWithLabel, resetRecordedPresses } from '../../../scripts/test-stubs/react-native';

/**
 * The Bot overview (Phase 6A, step 3).
 *
 * The fixture is a real `GET /api/agents/:id/overview` payload: a Bot with a
 * live task, two specialists, some activity, approvals waiting, two finished
 * tasks and the files it wrote.
 *
 * The rules under test: a live Bot shows its work, an idle Bot says so
 * instead of showing an empty screen, a **failed** task is shown as failed,
 * and a section with nothing in it is hidden.
 */

const AGENT = '11111111-1111-4111-8111-111111111111';
const TASK = '22222222-2222-4222-8222-222222222222';
const OTHER_TASK = '33333333-3333-4333-8333-333333333333';
const RUN = '44444444-4444-4444-8444-444444444444';
const CHILD_RUN = '55555555-5555-4555-8555-555555555555';

const BOT = {
  id: AGENT,
  name: 'Researcher',
  avatar: { type: 'emoji' as const, value: '🦉' },
};

/** The overview of a Bot that is working. */
const LIVE: BotOverview = {
  bot: BOT,
  currentTask: {
    id: TASK,
    objective: 'Write the quarterly report',
    status: 'running',
    childCount: 4,
    childCompleted: 1,
    stage: 1,
    stageCount: 3,
    revisionCount: 0,
    startedAt: '2026-12-06T10:00:00.000Z',
    updatedAt: '2026-12-06T10:05:00.000Z',
  },
  activeSpecialists: [
    {
      runId: RUN,
      goal: 'Collect the quotes',
      status: 'running',
      agent: BOT,
      taskId: TASK,
      startedAt: '2026-12-06T10:01:00.000Z',
    },
    {
      runId: CHILD_RUN,
      goal: 'Check the numbers',
      status: 'awaiting_approval',
      agent: null,
      taskId: TASK,
      startedAt: '2026-12-06T10:02:00.000Z',
    },
  ],
  activity: [
    {
      id: '1',
      runId: RUN,
      type: 'node_start',
      message: 'Collected three quotes',
      createdAt: '2026-12-06T10:03:00.000Z',
    },
  ],
  pendingApprovals: 2,
  recentTasks: [
    {
      id: OTHER_TASK,
      objective: 'Find the last benchmark',
      status: 'completed',
      finishedAt: '2026-12-05T09:00:00.000Z',
      updatedAt: '2026-12-05T09:00:00.000Z',
    },
  ],
  files: { kept: 3, pendingReview: 1 },
  routineCount: 2,
};

/** The overview of a Bot that has nothing to do. */
const IDLE: BotOverview = {
  bot: BOT,
  currentTask: null,
  activeSpecialists: [],
  activity: [],
  pendingApprovals: 0,
  recentTasks: [],
  files: { kept: 0, pendingReview: 0 },
  routineCount: 0,
};

function render(overview: BotOverview) {
  resetRecordedPresses();
  const opened: { tasks: string[]; runs: string[]; approvals: number; files: number; list: number } = {
    tasks: [],
    runs: [],
    approvals: 0,
    files: 0,
    list: 0,
  };
  const markup = renderToStaticMarkup(
    createElement(BotOverviewSections, {
      overview,
      onOpenTask: (id: string) => opened.tasks.push(id),
      onOpenTaskList: () => opened.list++,
      onOpenApprovals: () => opened.approvals++,
      onOpenFiles: () => opened.files++,
      onOpenRun: (id: string) => opened.runs.push(id),
    }),
  );
  return { markup, opened };
}

describe('the Bot overview — a Bot that is working', () => {
  it('shows the live task and its progress', () => {
    const { markup } = render(LIVE);

    assert.match(markup, /Write the quarterly report/);
    assert.match(markup, /Stage 2 of 3/);
    assert.match(markup, /1 of 4 steps done/);
    assert.match(markup, /Running/);
  });

  it('shows the specialists that work right now', () => {
    const { markup } = render(LIVE);

    assert.match(markup, /Collect the quotes/);
    assert.match(markup, /Check the numbers/);
    assert.match(markup, /Awaiting your approval/);
  });

  it('shows the recent activity', () => {
    const { markup } = render(LIVE);

    assert.match(markup, /Recent activity/);
    assert.match(markup, /Collected three quotes/);
  });

  it('shows the approvals that wait, and links to the inbox', () => {
    const { markup, opened } = render(LIVE);

    assert.match(markup, /2 approvals waiting/);
    pressWithLabel('2 approvals waiting').onPress?.();
    assert.equal(opened.approvals, 1);
  });

  it('shows the finished tasks with their own status', () => {
    const { markup, opened } = render(LIVE);

    assert.match(markup, /Find the last benchmark/);
    assert.match(markup, /Completed/);
    pressWithLabel('Find the last benchmark').onPress?.();
    assert.deepEqual(opened.tasks, [OTHER_TASK]);
  });

  it('shows the file counts and links to the files', () => {
    const { markup, opened } = render(LIVE);

    assert.match(markup, /3 kept/);
    assert.match(markup, /1 waiting for your review/);
    pressWithLabel('3 kept').onPress?.();
    assert.equal(opened.files, 1);
  });

  it('opens the live task and the task history', () => {
    const { opened } = render(LIVE);

    pressWithLabel('Write the quarterly report').onPress?.();
    assert.deepEqual(opened.tasks, [TASK]);

    pressWithLabel('See all tasks').onPress?.();
    assert.equal(opened.list, 1);
  });
});

describe('the Bot overview — an idle Bot', () => {
  it('says that nothing is running', () => {
    const { markup } = render(IDLE);

    assert.match(markup, /Nothing running/);
    assert.match(markup, /idle/);
  });

  it('hides the sections that have nothing in them', () => {
    const { markup } = render(IDLE);

    assert.doesNotMatch(markup, /Working on it/);
    assert.doesNotMatch(markup, /Recent activity/);
    assert.doesNotMatch(markup, /Recent tasks/);
    assert.doesNotMatch(markup, /Files/);
    assert.doesNotMatch(markup, /approvals waiting/);
  });
});

describe('the Bot overview — a failure', () => {
  it('shows a failed task as failed', () => {
    const { markup } = render({
      ...LIVE,
      currentTask: null,
      recentTasks: [
        {
          id: OTHER_TASK,
          objective: 'Find the last benchmark',
          status: 'failed',
          finishedAt: '2026-12-05T09:00:00.000Z',
          updatedAt: '2026-12-05T09:00:00.000Z',
        },
      ],
    });

    assert.match(markup, /Failed/);
    assert.doesNotMatch(markup, /Completed/);
  });

  it('shows a task that waits for the user as waiting', () => {
    const { markup } = render({
      ...LIVE,
      currentTask: { ...LIVE.currentTask!, status: 'awaiting_review' },
    });

    assert.match(markup, /Awaiting your review/);
  });
});

describe('the Bot overview — work that has not started', () => {
  it('says that the task has not started — it never says it is running', () => {
    const { markup } = render({
      ...LIVE,
      // No specialists — so the word "running" could only come from the task.
      activeSpecialists: [],
      currentTask: { ...LIVE.currentTask!, status: 'pending' },
    });

    assert.match(markup, /Not started/);
    assert.doesNotMatch(markup, /Running/);
  });

  it('says that a queued specialist is queued', () => {
    const { markup } = render({
      ...LIVE,
      activeSpecialists: [
        {
          runId: RUN,
          goal: 'Collect the quotes',
          status: 'queued',
          agent: BOT,
          taskId: TASK,
          startedAt: null,
        },
      ],
    });

    assert.match(markup, /Queued/);
    assert.doesNotMatch(markup, /Succeeded/);
  });
});
