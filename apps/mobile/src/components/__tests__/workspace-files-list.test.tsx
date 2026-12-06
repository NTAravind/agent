import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it } from 'node:test';

import type { WorkspaceFile } from '@agent/shared';

import { WorkspaceDisabledNotice, WorkspaceFilesList } from '@/components/workspace-files-list';
import { pressWithLabel, resetRecordedPresses } from '../../../scripts/test-stubs/react-native';

/**
 * The workspace files — the list (Phase 6A, step 6).
 *
 * The fixture is a real `GET /api/workspace/files` payload: one file that
 * waits for a review and one that was kept.
 *
 * The rules under test: every row says what the file is, a file that may not
 * be shown as text is **metadata only**, the delete asks first, and the
 * quota is shown.
 */

const PENDING = '11111111-1111-4111-8111-111111111111';
const KEPT = '22222222-2222-4222-8222-222222222222';
const AGENT = '33333333-3333-4333-8333-333333333333';

function file(overrides: Partial<WorkspaceFile> = {}): WorkspaceFile {
  return {
    id: PENDING,
    path: 'report.md',
    authorAgentId: AGENT,
    authorName: 'Researcher',
    mime: 'text/markdown',
    size: 2048,
    status: 'pending_review',
    description: 'The quarterly report',
    private: true,
    deliverable: true,
    expiresAt: '2026-12-13T10:00:00.000Z',
    createdAt: '2026-12-06T10:00:00.000Z',
    ...overrides,
  };
}

function render(props: Partial<Parameters<typeof WorkspaceFilesList>[0]> = {}) {
  resetRecordedPresses();
  const opened: string[] = [];
  const requested: string[] = [];
  const deleted: string[] = [];
  const inbox: string[] = [];
  const markup = renderToStaticMarkup(
    createElement(WorkspaceFilesList, {
      files: [file(), file({ id: KEPT, path: 'notes.txt', status: 'kept', size: 512 })],
      usedBytes: 2560,
      quotaBytes: 300 * 1024 * 1024,
      onOpenFile: (item: WorkspaceFile) => opened.push(item.id),
      onRequestDelete: (item: WorkspaceFile) => requested.push(item.id),
      onConfirmDelete: (item: WorkspaceFile) => deleted.push(item.id),
      onOpenApprovals: () => inbox.push('inbox'),
      ...props,
    }),
  );
  return { markup, opened, requested, deleted, inbox };
}

describe('the workspace files list', () => {
  it('says what each file is', () => {
    const { markup } = render();

    assert.match(markup, /report\.md/);
    assert.match(markup, /notes\.txt/);
    assert.match(markup, /2 KB/);
    assert.match(markup, /written by Researcher/);
    assert.match(markup, /The quarterly report/);
  });

  it('separates the files that wait for a review from the kept ones', () => {
    const { markup } = render();

    assert.match(markup, /Waiting for your review/);
    assert.match(markup, /Kept/);
  });

  it('shows when a file is thrown away', () => {
    const { markup } = render();

    assert.match(markup, /Expires in/);
  });

  it('shows the quota', () => {
    const { markup } = render();

    assert.match(markup, /3 KB of 300\.0 MB used/);
  });

  it('shows a file that may not be shown as text as metadata only', () => {
    const { markup, opened } = render({
      files: [file({ mime: 'image/png', path: 'chart.png' })],
    });

    assert.match(markup, /chart\.png/);
    assert.match(markup, /image\/png/);
    assert.match(markup, /cannot be shown as text/);
    assert.deepEqual(opened, []);
  });

  it('opens a file that may be shown as text', () => {
    const { opened } = render();

    pressWithLabel('report.md').onPress?.();

    assert.deepEqual(opened, [PENDING]);
  });

  it('asks before it deletes', () => {
    const { markup, requested, deleted } = render();

    pressWithLabel('Delete report.md').onPress?.();

    // The delete is only **requested** — nothing was thrown away yet.
    assert.deepEqual(requested, [PENDING]);
    assert.deepEqual(deleted, []);
    assert.doesNotMatch(markup, /Delete report\.md\?/);
  });

  it('deletes only when the user confirms', () => {
    const { deleted } = render({ confirmingDeleteId: PENDING });

    pressWithLabel('Confirm deleting report.md').onPress?.();

    assert.deepEqual(deleted, [PENDING]);
  });

  it('lets the user cancel the delete', () => {
    const { deleted } = render({ confirmingDeleteId: PENDING });

    pressWithLabel('Cancel deleting the file').onPress?.();

    assert.deepEqual(deleted, []);
  });

  it('sends the pending files to the approvals inbox', () => {
    const { inbox } = render();

    pressWithLabel('Open the approvals inbox').onPress?.();

    assert.deepEqual(inbox, ['inbox']);
  });

  it('shows nothing of a file that does not exist', () => {
    const { markup } = render({ files: [] });

    assert.doesNotMatch(markup, /report\.md/);
    assert.doesNotMatch(markup, /Waiting for your review/);
    assert.doesNotMatch(markup, />Kept</);
  });
});

describe('the workspace when it is switched off', () => {
  it('says that the workspace is off — it never shows an empty list', () => {
    const markup = renderToStaticMarkup(createElement(WorkspaceDisabledNotice, {}));

    assert.match(markup, /The workspace is switched off\./);
    assert.match(markup, /nothing to show here/);
    assert.doesNotMatch(markup, /Your Bots have not written anything/);
  });
});
