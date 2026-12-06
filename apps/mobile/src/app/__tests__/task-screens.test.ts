import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * The task screens are **separate routes** (Phase 6A, step 4).
 *
 * The Bot's task history must not disturb the Bot's chat: the two screens
 * are different files, neither of them opens a chat session, and the
 * productivity task list (`tasks.tsx`) is untouched.
 *
 * These are source-level assertions — the property is structural, so the
 * source is what proves it.
 */

const APP_ROOT = join(import.meta.dirname, '..');

function source(relative: string): string {
  return readFileSync(join(APP_ROOT, relative), 'utf8');
}

describe('the task screens', () => {
  it('live in their own routes', () => {
    const list = source('agents/[id]/tasks.tsx');
    const detail = source('work-tasks/[id].tsx');

    assert.ok(list.includes("'/work-tasks/[id]'"), 'the list opens the task detail');
    assert.ok(detail.includes("'/work-tasks/[id]'"), 'the detail opens a task of the tree');
  });

  it('never touch the chat state', () => {
    for (const file of ['agents/[id]/tasks.tsx', 'work-tasks/[id].tsx']) {
      const text = source(file);
      assert.ok(!text.includes('useChat'), `${file} never opens a chat session`);
      assert.ok(
        !/setMessages|addToolApprovalResponse|sendMessage/.test(text),
        `${file} never changes the chat state`,
      );
      assert.ok(
        !text.includes('(tabs)/chat'),
        `${file} never reaches into the chat screen`,
      );
    }
  });

  it('are registered in the root layout', () => {
    const layout = source('_layout.tsx');

    assert.ok(layout.includes('agents/[id]/tasks'));
    assert.ok(layout.includes('work-tasks/[id]'));
  });

  it('leave the productivity task list alone', () => {
    const layout = source('_layout.tsx');
    const productivity = source('tasks.tsx');

    // The productivity list is the root `tasks.tsx`; the Bot's history lives
    // under `agents/`.
    assert.ok(productivity.includes('TaskList'), 'the productivity list is its own screen');
    assert.ok(
      !productivity.includes('work-tasks'),
      'the productivity list does not read the work tasks',
    );
    assert.ok(layout.includes('name="tasks"'));
  });
});
