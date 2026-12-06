import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it } from 'node:test';

import { ApprovalsBadgeView } from '@/components/approvals-badge-view';

/**
 * The approvals badge (Phase 6A, step 5).
 *
 * The badge shows how many approvals wait. A count of zero shows **nothing**
 * (an empty pill would look broken) and a count the server could not read
 * shows nothing either — a wrong "0" would say "nothing waits" while
 * something does.
 */
describe('the approvals badge', () => {
  it('shows the number that waits', () => {
    const markup = renderToStaticMarkup(createElement(ApprovalsBadgeView, { count: 3 }));

    assert.match(markup, />3</);
  });

  it('shows nothing when nothing waits', () => {
    const markup = renderToStaticMarkup(createElement(ApprovalsBadgeView, { count: 0 }));

    assert.equal(markup, '');
  });

  it('shows nothing when the count could not be read', () => {
    const markup = renderToStaticMarkup(createElement(ApprovalsBadgeView, { count: null }));

    assert.equal(markup, '');
  });

  it('caps a huge count', () => {
    const markup = renderToStaticMarkup(createElement(ApprovalsBadgeView, { count: 150 }));

    assert.match(markup, />99\+</);
  });
});
