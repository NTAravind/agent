import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ApprovalInboxEntry } from '@agent/shared';

import {
  formatInboxAge,
  formatTtlRemaining,
  inboxEntryTitle,
  sortInboxEntries,
  toBatchView,
} from '@/lib/approvals-inbox';

/**
 * The rules of the approvals inbox (Phase 6A, step 5).
 *
 * The inbox is a view over the server's own rows: it adds no decision logic,
 * only the order and the words. These tests pin the order (the soonest
 * expiry first), the words (an expired approval never counts down to a
 * cheerful zero) and the adapter that feeds the existing batch card.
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

describe('the inbox order — urgency first', () => {
  it('puts the soonest expiry first', () => {
    const soon = singleEntry({
      id: APPROVAL,
      expiresAt: '2026-12-06T12:00:00.000Z',
      ttlRemainingMs: 1000,
    });
    const later = batchEntry({
      id: BATCH,
      expiresAt: '2026-12-07T10:00:00.000Z',
      ttlRemainingMs: 100_000,
    });

    const sorted = sortInboxEntries([later, soon]);

    assert.deepEqual(
      sorted.map((entry) => entry.id),
      [APPROVAL, BATCH],
    );
  });

  it('puts an entry without an expiry last — it never expires', () => {
    const withoutExpiry = singleEntry({ id: APPROVAL, expiresAt: null, ttlRemainingMs: 0 });
    const withExpiry = batchEntry({ id: BATCH });

    const sorted = sortInboxEntries([withoutExpiry, withExpiry]);

    assert.deepEqual(
      sorted.map((entry) => entry.id),
      [BATCH, APPROVAL],
    );
  });

  it('breaks a tie by age — the older entry first', () => {
    const older = singleEntry({ id: APPROVAL, createdAt: '2026-12-06T09:00:00.000Z' });
    const newer = batchEntry({ id: BATCH, createdAt: '2026-12-06T10:00:00.000Z' });

    const sorted = sortInboxEntries([newer, older]);

    assert.deepEqual(
      sorted.map((entry) => entry.id),
      [APPROVAL, BATCH],
    );
  });
});

describe('the inbox words', () => {
  it('counts down the TTL', () => {
    assert.equal(formatTtlRemaining(30_000), 'Expires in less than a minute');
    assert.equal(formatTtlRemaining(5 * 60_000), 'Expires in 5 min');
    assert.equal(formatTtlRemaining(3 * 3_600_000), 'Expires in 3 h');
    assert.equal(formatTtlRemaining(2 * 86_400_000), 'Expires in 2 days');
  });

  it('says that an expired approval sent nothing', () => {
    assert.equal(formatTtlRemaining(0), 'Expired — nothing was sent');
    assert.equal(formatTtlRemaining(-10), 'Expired — nothing was sent');
  });

  it('says how old an entry is', () => {
    const now = new Date('2026-12-06T12:00:00.000Z');

    assert.equal(formatInboxAge('2026-12-06T11:59:30.000Z', now), 'just now');
    assert.equal(formatInboxAge('2026-12-06T11:30:00.000Z', now), '30 min ago');
    assert.equal(formatInboxAge('2026-12-06T09:00:00.000Z', now), '3 h ago');
    assert.equal(formatInboxAge('2026-12-04T12:00:00.000Z', now), '2 d ago');
  });

  it('names what waits', () => {
    assert.equal(inboxEntryTitle(batchEntry()), '2 actions to review');
    assert.equal(inboxEntryTitle(batchEntry({ pendingCount: 1 })), '1 action to review');
    assert.equal(inboxEntryTitle(singleEntry()), 'mcp_gmail_send_email');
  });
});

describe('the adapter to the batch card', () => {
  it('keeps every item, exactly as the server sent it', () => {
    const view = toBatchView(batchEntry().batch!);

    assert.equal(view.batchId, BATCH);
    assert.equal(view.runId, RUN);
    assert.equal(view.decided, false);
    assert.equal(view.counts.pending, 2);
    assert.equal(view.items.length, 1);
    assert.equal(view.items[0]?.tool, 'mcp_gmail_send_email');
    assert.deepEqual(view.items[0]?.targets, ['alice@example.com']);
    assert.equal(view.items[0]?.status, 'pending');
  });

  it('never shares the arrays of the server with the card', () => {
    const entry = batchEntry();
    const view = toBatchView(entry.batch!);

    view.items[0]!.targets.push('someone@example.com');

    assert.deepEqual(entry.batch!.items[0]!.targets, ['alice@example.com']);
  });
});
