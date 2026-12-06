import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it } from 'node:test';

import { ApprovalBatchCard } from '@/components/approval-batch-card';
import type {
  ApprovalBatchDecisionRequest,
  ApprovalBatchView,
} from '@/lib/approval-batch';
import { pressWithLabel, resetRecordedPresses } from '../../../scripts/test-stubs/react-native';

/**
 * The approval batch card (Phase 3B follow-up, step 4).
 *
 * The fixture is a real `GET /api/approvals/batch/:batchId` payload: three
 * decidable items (one of them deterministically flagged) and one item the
 * verifier flagged. The card renders the stored rows and every decision
 * leaves it as exactly one request.
 */

const BATCH: ApprovalBatchView = {
  batchId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  runId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  decided: false,
  counts: {
    total: 4,
    approved: 0,
    denied: 0,
    expired: 0,
    pending: 3,
    flagged: 1,
  },
  items: [
    {
      id: 'item-1',
      tool: 'send_email',
      args: { to: 'alice@example.com', subject: 'Hello' },
      args_digest: 'digest-1',
      rationale: 'Send the outreach email the user asked for',
      status: 'pending',
      expires_at: '2026-12-04T10:00:00.000Z',
      targets: ['alice@example.com'],
      flags: [],
    },
    {
      id: 'item-2',
      tool: 'send_email',
      args: { to: 'bob@example.com', subject: 'Hello' },
      args_digest: 'digest-2',
      rationale: 'Send the outreach email the user asked for',
      status: 'pending',
      expires_at: '2026-12-04T10:00:00.000Z',
      targets: ['bob@example.com'],
      flags: [],
    },
    {
      id: 'item-3',
      tool: 'send_email',
      args: { to: 'stranger@example.com', subject: 'Hello' },
      args_digest: 'digest-3',
      rationale: 'Send the outreach email the user asked for',
      status: 'pending',
      expires_at: '2026-12-04T10:00:00.000Z',
      targets: ['stranger@example.com'],
      flags: [{ code: 'target_not_in_research' }],
    },
  ],
  flagged: [
    {
      id: 'item-4',
      tool: 'send_email',
      args: { to: 'mallory@example.com', subject: 'Hello' },
      args_digest: 'digest-4',
      rationale: 'Send the outreach email the user asked for',
      status: 'pending',
      expires_at: '2026-12-04T10:00:00.000Z',
      targets: ['mallory@example.com'],
      flags: [{ code: 'verifier_flagged' }],
    },
  ],
};

/** Renders the card and returns its markup plus the decisions it made. */
function render(props: Partial<Parameters<typeof ApprovalBatchCard>[0]> = {}) {
  resetRecordedPresses();
  const decisions: ApprovalBatchDecisionRequest[] = [];
  const markup = renderToStaticMarkup(
    createElement(ApprovalBatchCard, {
      batch: BATCH,
      onDecide: (request: ApprovalBatchDecisionRequest) => decisions.push(request),
      ...props,
    }),
  );
  return { markup, decisions };
}

describe('the approval batch card', () => {
  it('shows every item with its recipient, and the flag reason', () => {
    const { markup } = render();

    // The exact stored recipient is on the card — never a re-derivation.
    assert.match(markup, /alice@example\.com/);
    assert.match(markup, /bob@example\.com/);
    assert.match(markup, /stranger@example\.com/);
    assert.match(markup, /Send the outreach email the user asked for/);

    // The deterministic flag reads as a reason — the card never parses a
    // marker out of the rationale.
    assert.match(markup, /Recipient not found in the research/);
    assert.doesNotMatch(markup, /\[flag:/);

    // The verifier-flagged item is shown as not executed.
    assert.match(markup, /1 flagged action was not executed/);
    assert.match(markup, /mallory@example\.com/);
  });

  it('approves one item with one request', () => {
    const { decisions } = render();

    pressWithLabel('Approve send_email to alice@example.com').onPress?.();

    assert.equal(decisions.length, 1, 'one decision, one request');
    assert.deepEqual(decisions[0], {
      decisions: [{ id: 'item-1', decision: 'approve' }],
    });
  });

  it('denies one item with one request', () => {
    const { decisions } = render();

    pressWithLabel('Deny send_email to bob@example.com').onPress?.();

    assert.equal(decisions.length, 1);
    assert.deepEqual(decisions[0], {
      decisions: [{ id: 'item-2', decision: 'deny' }],
    });
  });

  it('lets the user override a deterministically flagged item item by item', () => {
    const { decisions } = render();

    pressWithLabel('Approve send_email to stranger@example.com').onPress?.();

    assert.equal(decisions.length, 1);
    assert.deepEqual(decisions[0], {
      decisions: [{ id: 'item-3', decision: 'approve' }],
    });
  });

  it('asks what approve-all means before it sends anything', () => {
    const requested: string[] = [];
    const { markup, decisions } = render({
      onRequestConfirmAll: () => requested.push('requested'),
    });

    pressWithLabel('Approve all actions').onPress?.();

    assert.deepEqual(requested, ['requested'], 'the confirmation opens first');
    assert.equal(decisions.length, 0, 'nothing is sent before the confirmation');
    assert.match(markup, /Approve all 2/);
  });

  it('sends one approve-all request with the count and the recipients', () => {
    const { markup, decisions } = render({ confirmingAll: true });

    // The confirmation says what it does: how many actions, how many
    // recipients, and which ones.
    assert.match(markup, /Approve 2 actions to 2 recipients\?/);
    assert.match(markup, /alice@example\.com/);
    assert.match(markup, /bob@example\.com/);

    pressWithLabel('Confirm approve all').onPress?.();

    assert.equal(decisions.length, 1, 'one request for the whole batch');
    assert.deepEqual(decisions[0], {
      all: 'approve',
      confirm: { count: 2, distinctTargets: 2 },
    });
  });

  it('shows the failure instead of the batch, and offers a retry', () => {
    const retried: string[] = [];
    const { markup } = render({
      batch: null,
      error: 'The service could not be reached.',
      onRetry: () => retried.push('retry'),
    });

    assert.match(markup, /The service could not be reached\./);
    pressWithLabel('Retry').onPress?.();
    assert.deepEqual(retried, ['retry']);
  });

  it('says so when nothing is left to decide', () => {
    const { markup } = render({
      batch: {
        ...BATCH,
        decided: true,
        items: BATCH.items.map((item) => ({ ...item, status: 'approved' as const })),
        counts: { ...BATCH.counts, approved: 3, pending: 0 },
      },
    });

    assert.match(markup, /Everything in this batch has been decided/);
    assert.doesNotMatch(markup, /Approve all/);
  });
});

/** A Review Files batch (Phase 5A, step 4): one item per file. */
const REVIEW_BATCH: ApprovalBatchView = {
  batchId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  runId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  decided: false,
  counts: {
    total: 2,
    approved: 0,
    denied: 0,
    expired: 0,
    pending: 2,
    flagged: 0,
  },
  items: [
    {
      id: 'file-1',
      tool: 'workspace_keep_file',
      args: {
        path: 'research/report.md',
        size: 2048,
        mime: 'text/markdown',
        description: 'The report the user asked for',
        content_hash: 'abc123',
      },
      args_digest: 'digest-file-1',
      rationale: 'Written by Researcher',
      status: 'pending',
      expires_at: '2026-12-05T10:00:00.000Z',
      targets: [],
      flags: [],
    },
    {
      id: 'file-2',
      tool: 'workspace_keep_file',
      args: {
        path: 'notes.csv',
        size: 512,
        mime: 'text/csv',
        description: 'The raw rows',
        content_hash: 'def456',
      },
      args_digest: 'digest-file-2',
      rationale: 'Written by Researcher',
      status: 'pending',
      expires_at: '2026-12-05T10:00:00.000Z',
      targets: [],
      flags: [],
    },
  ],
  flagged: [],
};

describe('the Review Files card (Phase 5A, step 4)', () => {
  it('shows the path, the size, the description and the author', () => {
    const { markup } = render({ batch: REVIEW_BATCH });

    assert.match(markup, /research\/report\.md/);
    assert.match(markup, /2 KB/);
    assert.match(markup, /text\/markdown/);
    assert.match(markup, /The report the user asked for/);
    // The author is the server-written rationale.
    assert.match(markup, /Written by Researcher/);
  });

  it('speaks of files, never of recipients', () => {
    const { markup } = render({ batch: REVIEW_BATCH, confirmingAll: true });

    assert.match(markup, /2 files/);
    assert.match(markup, /Approve 2 files\?/);
    assert.doesNotMatch(markup, /recipient/);
  });

  it('keeps one decision per file', () => {
    const { decisions } = render({ batch: REVIEW_BATCH });

    pressWithLabel('Approve workspace_keep_file').onPress?.();

    assert.equal(decisions.length, 1);
    assert.deepEqual(decisions[0], {
      decisions: [{ id: 'file-1', decision: 'approve' }],
    });
  });

  it('denies a file with one request', () => {
    const { decisions } = render({ batch: REVIEW_BATCH });

    pressWithLabel('Deny workspace_keep_file').onPress?.();

    assert.equal(decisions.length, 1);
    assert.deepEqual(decisions[0], {
      decisions: [{ id: 'file-1', decision: 'deny' }],
    });
  });
});
