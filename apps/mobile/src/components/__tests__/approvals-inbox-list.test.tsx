import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it } from 'node:test';

import type { ApprovalInboxEntry } from '@agent/shared';

import { ApprovalsInboxList } from '@/components/approvals-inbox-list';
import { pressWithLabel, resetRecordedPresses } from '../../../scripts/test-stubs/react-native';

/**
 * The approvals inbox — the list (Phase 6A, step 5).
 *
 * The fixture is a real `GET /api/approvals/inbox` payload: one batch of two
 * actions and one lone approval.
 *
 * The rules under test: a batch is **one** entry (the card decides it
 * together), the entries say which Bot raised them and how long is left, an
 * expired entry says that nothing was sent, and the decisions leave with the
 * payload the **existing** routes expect.
 */

const BOT = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Researcher',
  avatar: { type: 'emoji' as const, value: '🦉' },
};

const RUN = '22222222-2222-4222-8222-222222222222';
const TASK = '33333333-3333-4333-8333-333333333333';
const BATCH = '44444444-4444-4444-8444-444444444444';
const APPROVAL = '55555555-5555-4555-8555-555555555555';

function batchEntry(overrides: Partial<ApprovalInboxEntry> = {}): ApprovalInboxEntry {
  return {
    kind: 'batch',
    id: BATCH,
    runId: RUN,
    bot: BOT,
    task: { id: TASK, objective: 'Write the quarterly report' },
    createdAt: '2026-12-06T10:00:00.000Z',
    expiresAt: '2026-12-07T10:00:00.000Z',
    ttlRemainingMs: 60 * 60_000,
    pendingCount: 2,
    batch: {
      batchId: BATCH,
      runId: RUN,
      decided: false,
      counts: { total: 2, approved: 0, denied: 0, expired: 0, pending: 2, flagged: 0 },
      items: [
        {
          id: APPROVAL,
          tool: 'mcp_gmail_send_email',
          args: { to: 'alice@example.com' },
          args_digest: 'a'.repeat(64),
          rationale: 'The user asked for the report by mail',
          status: 'pending',
          expires_at: '2026-12-07T10:00:00.000Z',
          targets: ['alice@example.com'],
          flags: [],
        },
      ],
      flagged: [],
    },
    approval: null,
    ...overrides,
  };
}

function singleEntry(overrides: Partial<ApprovalInboxEntry> = {}): ApprovalInboxEntry {
  return {
    kind: 'single',
    id: APPROVAL,
    runId: RUN,
    bot: BOT,
    task: { id: TASK, objective: 'Write the quarterly report' },
    createdAt: '2026-12-06T10:00:00.000Z',
    expiresAt: '2026-12-07T10:00:00.000Z',
    ttlRemainingMs: 60 * 60_000,
    pendingCount: 1,
    batch: null,
    approval: {
      id: APPROVAL,
      runId: RUN,
      tool: 'mcp_gmail_send_email',
      args: { to: 'alice@example.com' },
      args_digest: 'a'.repeat(64),
      reason: 'The user asked for the report by mail',
      status: 'pending',
      flagged: false,
      created_at: '2026-12-06T10:00:00.000Z',
      expires_at: '2026-12-07T10:00:00.000Z',
    },
    ...overrides,
  };
}

function render(entries: ApprovalInboxEntry[]) {
  resetRecordedPresses();
  const batches: { entryId: string; request: unknown }[] = [];
  const singles: { entryId: string; decision: string }[] = [];
  const markup = renderToStaticMarkup(
    createElement(ApprovalsInboxList, {
      entries,
      onDecideBatch: (entryId: string, request: unknown) => batches.push({ entryId, request }),
      onDecideSingle: (entryId: string, decision: string) => singles.push({ entryId, decision }),
    }),
  );
  return { markup, batches, singles };
}

describe('the inbox list', () => {
  it('shows a batch as one entry and a lone approval as its own', () => {
    const { markup } = render([batchEntry(), singleEntry()]);

    assert.match(markup, /2 actions to review/);
    assert.match(markup, /mcp_gmail_send_email/);
    // The batch is one entry, not two.
    assert.equal(markup.match(/Approval required/g)?.length, 2);
  });

  it('says which Bot raised it, which task it belongs to and how long is left', () => {
    const { markup } = render([singleEntry()]);

    assert.match(markup, /Researcher/);
    assert.match(markup, /Write the quarterly report/);
    assert.match(markup, /Expires in 1 h/);
  });

  it('says that an expired approval sent nothing', () => {
    const { markup } = render([
      singleEntry({ ttlRemainingMs: 0, expiresAt: '2026-12-06T11:00:00.000Z' }),
    ]);

    assert.match(markup, /Expired — nothing was sent/);
    assert.doesNotMatch(markup, /Expires in/);
  });

  it('decides a batch with the payload the existing route expects', () => {
    const { batches } = render([batchEntry()]);

    pressWithLabel('Approve mcp_gmail_send_email to alice@example.com').onPress?.();

    assert.equal(batches.length, 1);
    assert.equal(batches[0]?.entryId, BATCH);
    assert.deepEqual(batches[0]?.request, {
      decisions: [{ id: APPROVAL, decision: 'approve' }],
    });
  });

  it('decides a lone approval with the payload the existing route expects', () => {
    const { singles } = render([singleEntry()]);

    pressWithLabel('Approve mcp_gmail_send_email').onPress?.();
    pressWithLabel('Deny mcp_gmail_send_email').onPress?.();

    assert.deepEqual(singles, [
      { entryId: APPROVAL, decision: 'approve' },
      { entryId: APPROVAL, decision: 'deny' },
    ]);
  });

  it('shows the exact stored args of the approval', () => {
    const { markup } = render([singleEntry()]);

    assert.match(markup, /alice@example\.com/);
  });
});
