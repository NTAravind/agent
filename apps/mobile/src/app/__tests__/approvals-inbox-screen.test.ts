import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * The approvals inbox — how it is wired (Phase 6A, step 5).
 *
 * The inbox must not fork the approval machinery: the decisions leave through
 * the **existing** routes, the cards are the **existing** cards, and the hub
 * entry carries the badge.
 *
 * These are source-level assertions — the property is structural, so the
 * source is what proves it.
 */

const APP_ROOT = join(import.meta.dirname, '..');

function source(relative: string): string {
  return readFileSync(join(APP_ROOT, relative), 'utf8');
}

describe('the approvals inbox', () => {
  it('is a route of its own, registered in the root layout', () => {
    const layout = source('_layout.tsx');

    assert.ok(layout.includes('name="approvals"'), 'the inbox is registered');
    assert.ok(source('approvals.tsx').length > 0, 'the inbox screen exists');
  });

  it('reaches the inbox from the More hub, with the badge', () => {
    const more = source('(tabs)/more.tsx');

    assert.ok(more.includes("route: '/approvals'"), 'the hub carries the entry');
    assert.ok(more.includes('ApprovalsBadge'), 'the entry carries the badge count');
  });

  it('decides through the existing routes only', () => {
    const screen = source('approvals.tsx');
    const client = source('../lib/approvals.ts');

    assert.ok(
      screen.includes('decideApprovalBatch') && screen.includes('decideSingleApproval'),
      'the screen uses the existing decision calls',
    );
    assert.ok(client.includes('/api/approvals/batch/${batchId}'), 'the batch route is reused');
    assert.ok(client.includes('/api/approvals/${approvalId}'), 'the single route is reused');
    assert.ok(
      !screen.includes('/api/approvals/') && !screen.includes('fetch('),
      'the screen invents no endpoint of its own',
    );
  });

  it('renders the existing cards, not a fork of them', () => {
    const list = source('../components/approvals-inbox-list.tsx');

    assert.ok(list.includes("from '@/components/approval-batch-card'"), 'the batch card is reused');
    assert.ok(list.includes("from '@/components/approval-card'"), 'the approval card is reused');
    assert.ok(
      !list.includes('function ApprovalBatchCard') && !list.includes('function ApprovalCard'),
      'the inbox defines no card of its own',
    );
  });

  it('reads the inbox through the shared client', () => {
    const screen = source('approvals.tsx');

    assert.ok(screen.includes('fetchApprovalsInbox'), 'the screen reads the inbox route');
    assert.ok(
      source('../lib/bot-views.ts').includes('/api/approvals/inbox'),
      'the client reads the inbox route',
    );
  });
});
