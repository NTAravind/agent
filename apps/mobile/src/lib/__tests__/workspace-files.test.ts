import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  canShowAsText,
  fileExpiry,
  fileName,
  isTextLikeMime,
  quotaLine,
} from '@/lib/workspace-files';
import type { WorkspaceFile } from '@agent/shared';

/**
 * The workspace files — the client's own rules (Phase 6A, step 6).
 *
 * The server is the authority about what a workspace holds; the client
 * mirrors the media types only so it can answer "this cannot be shown as
 * text" before it asks.
 */

const FILE: WorkspaceFile = {
  id: '11111111-1111-4111-8111-111111111111',
  path: 'notes/report.md',
  authorAgentId: null,
  authorName: null,
  mime: 'text/markdown',
  size: 1024,
  status: 'kept',
  description: null,
  private: true,
  deliverable: false,
  expiresAt: null,
  createdAt: '2026-12-06T10:00:00.000Z',
};

describe('what may be shown as text', () => {
  it('accepts the text-like types', () => {
    assert.equal(isTextLikeMime('text/plain'), true);
    assert.equal(isTextLikeMime('text/markdown'), true);
    assert.equal(isTextLikeMime('application/json'), true);
    assert.equal(isTextLikeMime('TEXT/PLAIN; charset=utf-8'), true);
  });

  it('refuses everything else', () => {
    assert.equal(isTextLikeMime('image/png'), false);
    assert.equal(isTextLikeMime('application/octet-stream'), false);
    assert.equal(isTextLikeMime(''), false);
  });

  it('answers for a file', () => {
    assert.equal(canShowAsText(FILE), true);
    assert.equal(canShowAsText({ ...FILE, mime: 'image/png' }), false);
  });
});

describe('the words of a file', () => {
  it('names the file', () => {
    assert.equal(fileName('notes/report.md'), 'report.md');
    assert.equal(fileName('report.md'), 'report.md');
  });

  it('says when a file is thrown away', () => {
    const now = new Date('2026-12-06T12:00:00.000Z');

    assert.equal(fileExpiry(FILE, now), 'Kept — no expiry');
    assert.equal(
      fileExpiry({ ...FILE, expiresAt: '2026-12-06T18:00:00.000Z' }, now),
      'Expires in 6 h',
    );
    assert.equal(
      fileExpiry({ ...FILE, expiresAt: '2026-12-06T11:00:00.000Z' }, now),
      'Expired — it will be thrown away',
    );
  });

  it('says how much of the quota is used', () => {
    assert.equal(quotaLine(0, 300 * 1024 * 1024), '0 B of 300.0 MB used');
    assert.equal(quotaLine(2048, 300 * 1024 * 1024), '2 KB of 300.0 MB used');
  });
});
