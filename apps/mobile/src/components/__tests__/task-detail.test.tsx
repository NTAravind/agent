import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it } from 'node:test';

import { TaskDetailView } from '@/components/task-detail';
import type { WorkTaskDetail, WorkTaskNode } from '@agent/shared';
import { pressWithLabel, resetRecordedPresses } from '../../../scripts/test-stubs/react-native';

/**
 * The task detail (Phase 6A, step 4).
 *
 * The fixture is a real `GET /api/work-tasks/:id` payload: a root task with
 * two stages, three children (one completed, one failed, one skipped), two
 * attempts (a revision), one recorded-but-not-run call and one file.
 *
 * The rules under test: the tree is shown as the plan, every step carries its
 * own status, the calls that did **not** run are labelled as such and carry
 * the exact arguments, and a revision is another attempt of the same task.
 */

const AGENT = '11111111-1111-4111-8111-111111111111';
const ROOT = '22222222-2222-4222-8222-222222222222';
const RESEARCH = '33333333-3333-4333-8333-333333333333';
const WRITE = '44444444-4444-4444-8444-444444444444';
const WRITE2 = '55555555-5555-4555-8555-555555555555';
const RUN_1 = '66666666-6666-4666-8666-666666666666';
const RUN_2 = '77777777-7777-4777-8777-777777777777';

const BOT = {
  id: AGENT,
  name: 'Researcher',
  avatar: { type: 'emoji' as const, value: '🦉' },
};

const ROOT_NODE: WorkTaskNode = {
  id: ROOT,
  agentId: AGENT,
  agent: BOT,
  rootTaskId: null,
  parentTaskId: null,
  stage: 0,
  dependsOn: [],
  objective: 'Write the quarterly report',
  status: 'running',
  revisionCount: 1,
  startedAt: '2026-12-06T10:00:00.000Z',
  finishedAt: null,
  createdAt: '2026-12-06T10:00:00.000Z',
};

const RESEARCH_NODE: WorkTaskNode = {
  id: RESEARCH,
  agentId: AGENT,
  agent: BOT,
  rootTaskId: ROOT,
  parentTaskId: ROOT,
  stage: 0,
  dependsOn: [],
  objective: 'Collect the quotes',
  status: 'completed',
  revisionCount: 0,
  startedAt: '2026-12-06T10:01:00.000Z',
  finishedAt: '2026-12-06T10:10:00.000Z',
  createdAt: '2026-12-06T10:01:00.000Z',
};

const WRITE_NODE: WorkTaskNode = {
  id: WRITE,
  agentId: null,
  agent: null,
  rootTaskId: ROOT,
  parentTaskId: ROOT,
  stage: 1,
  dependsOn: [],
  objective: 'Draft the report',
  status: 'failed',
  revisionCount: 0,
  startedAt: '2026-12-06T10:11:00.000Z',
  finishedAt: '2026-12-06T10:20:00.000Z',
  createdAt: '2026-12-06T10:11:00.000Z',
};

const WRITE2_NODE: WorkTaskNode = {
  id: WRITE2,
  agentId: null,
  agent: null,
  rootTaskId: ROOT,
  parentTaskId: ROOT,
  stage: 1,
  dependsOn: [],
  objective: 'Check the numbers',
  status: 'skipped',
  revisionCount: 0,
  startedAt: null,
  finishedAt: null,
  createdAt: '2026-12-06T10:11:00.000Z',
};

const DETAIL: WorkTaskDetail = {
  task: ROOT_NODE,
  tree: [ROOT_NODE, RESEARCH_NODE, WRITE_NODE, WRITE2_NODE],
  children: [RESEARCH_NODE, WRITE_NODE, WRITE2_NODE],
  attempts: [
    {
      id: RUN_1,
      attempt: 1,
      status: 'failed',
      goal: 'Draft the report',
      agent: BOT,
      pendingApprovals: 0,
      createdAt: '2026-12-06T10:11:00.000Z',
      finishedAt: '2026-12-06T10:20:00.000Z',
      result: null,
    },
    {
      id: RUN_2,
      attempt: 2,
      status: 'running',
      goal: 'Draft the report (revision)',
      agent: BOT,
      pendingApprovals: 1,
      createdAt: '2026-12-06T10:21:00.000Z',
      finishedAt: null,
      result: null,
    },
  ],
  approvals: {
    pending: 1,
    batches: [
      {
        batchId: '88888888-8888-4888-8888-888888888888',
        runId: RUN_2,
        pending: 1,
        decided: false,
      },
    ],
  },
  result: {
    answer: 'The draft is ready.',
    notExecuted: [
      {
        tool: 'mcp_gmail_send_email',
        args: { to: 'alice@example.com', subject: 'The quarterly report' },
        args_digest: 'a'.repeat(64),
        rationale: 'The user asked for the report by mail',
        child_task_id: null,
        child_run_id: RUN_2,
      },
    ],
    workspaceFiles: [
      {
        path: 'report.md',
        size: 2048,
        mime: 'text/markdown',
        description: 'The quarterly report',
        author: 'Researcher',
        status: 'kept',
        deliverable: true,
      },
    ],
    workspaceManifest: [],
  },
  stages: [
    { name: 'Research', dependsOnStages: [] },
    { name: 'Write', dependsOnStages: [0] },
  ],
};

function render(detail: WorkTaskDetail = DETAIL) {
  resetRecordedPresses();
  const runs: string[] = [];
  const tasks: string[] = [];
  const markup = renderToStaticMarkup(
    createElement(TaskDetailView, {
      detail,
      onOpenRun: (runId: string) => runs.push(runId),
      onOpenTask: (taskId: string) => tasks.push(taskId),
    }),
  );
  return { markup, runs, tasks };
}

describe('the task detail — the tree', () => {
  it('shows the plan: the stages and the steps under them', () => {
    const { markup } = render();

    assert.match(markup, /The plan/);
    assert.match(markup, /Research/);
    assert.match(markup, /Write/);
    assert.match(markup, /Collect the quotes/);
    assert.match(markup, /Draft the report/);
    assert.match(markup, /Check the numbers/);
  });

  it('shows each step with its own status', () => {
    const { markup } = render();

    assert.match(markup, /Completed/);
    assert.match(markup, /Failed/);
    assert.match(markup, /Skipped/);
  });

  it('opens another task of the tree', () => {
    const { tasks } = render();

    pressWithLabel('Draft the report').onPress?.();

    assert.deepEqual(tasks, [WRITE]);
  });

  it('shows the task itself with its status and its revision', () => {
    const { markup } = render();

    assert.match(markup, /Write the quarterly report/);
    assert.match(markup, /1 revision/);
  });
});

describe('the task detail — the result', () => {
  it('shows the answer of the task', () => {
    const { markup } = render();

    assert.match(markup, /The result/);
    assert.match(markup, /The draft is ready\./);
  });

  it('shows the calls that were recorded but not run, with their exact args', () => {
    const { markup } = render();

    // The exact words: the calls were **recorded**, never **run**.
    assert.match(markup, /Recorded, not run/);
    assert.match(markup, /never executed/);
    assert.match(markup, /nothing was sent/);
    assert.match(markup, /mcp_gmail_send_email/);
    // The exact stored arguments — the user sees what would have been sent.
    assert.match(markup, /alice@example\.com/);
    assert.match(markup, /The quarterly report/);
  });

  it('shows the files the task wrote', () => {
    const { markup } = render();

    assert.match(markup, /report\.md/);
    assert.match(markup, /2 KB/);
    assert.match(markup, /The quarterly report/);
    assert.match(markup, /Kept/);
  });
});

describe('the task detail — the attempts', () => {
  it('shows a revision as another attempt of the same task', () => {
    const { markup } = render();

    assert.match(markup, /Attempts/);
    assert.match(markup, /Attempt 1/);
    assert.match(markup, /Attempt 2/);
    assert.match(markup, /Draft the report \(revision\)/);
  });

  it('opens the run timeline of an attempt', () => {
    const { runs } = render();

    pressWithLabel('Attempt 1').onPress?.();
    pressWithLabel('Attempt 2').onPress?.();

    assert.deepEqual(runs, [RUN_1, RUN_2]);
  });
});

describe('the task detail — an empty task', () => {
  it('shows nothing it does not have', () => {
    const { markup } = render({
      ...DETAIL,
      children: [],
      tree: [DETAIL.task],
      attempts: [],
      result: {
        answer: null,
        notExecuted: [],
        workspaceFiles: [],
        workspaceManifest: [],
      },
      stages: [],
    });

    assert.doesNotMatch(markup, /The plan/);
    assert.doesNotMatch(markup, /Recorded, not run/);
    assert.doesNotMatch(markup, /Files/);
    assert.doesNotMatch(markup, /Attempts/);
  });
});
