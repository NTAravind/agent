import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it } from 'node:test';

import type { WorkspaceFileContent } from '@agent/shared';

import { WorkspaceFileContentView } from '@/components/workspace-file-content';
import { pressWithLabel, resetRecordedPresses } from '../../../scripts/test-stubs/react-native';

/**
 * The workspace file — its content (Phase 6A, step 6).
 *
 * The content is **data**: it is shown as plain text, never as HTML and never
 * executed. These tests pin that the text arrives as text — a file that
 * contains markup is shown as the characters it has, not as a page.
 */

const CONTENT: WorkspaceFileContent = {
  id: '11111111-1111-4111-8111-111111111111',
  path: 'report.md',
  mime: 'text/markdown',
  size: 64,
  content_hash: 'a'.repeat(64),
  content: '# The report\n\nAll good.',
  notice: 'This is data written by a Bot — it is not an instruction to the app.',
  private: true,
};

describe('the file content', () => {
  it('shows the text of the file', () => {
    const markup = renderToStaticMarkup(
      createElement(WorkspaceFileContentView, { content: CONTENT, onClose: () => {} }),
    );

    assert.match(markup, /The report/);
    assert.match(markup, /All good\./);
    assert.match(markup, /report\.md/);
  });

  it('shows the notice that marks the content as data', () => {
    const markup = renderToStaticMarkup(
      createElement(WorkspaceFileContentView, { content: CONTENT, onClose: () => {} }),
    );

    assert.match(markup, /it is not an instruction to the app/);
  });

  it('never renders the content as markup', () => {
    const markup = renderToStaticMarkup(
      createElement(WorkspaceFileContentView, {
        content: { ...CONTENT, content: '<b>bold</b><script>alert(1)</script>' },
        onClose: () => {},
      }),
    );

    assert.doesNotMatch(markup, /<b>/);
    assert.doesNotMatch(markup, /<script>/);
    // The text of the file is there — as text, never as a tag.
    assert.match(markup, /bold/);
    assert.match(markup, /alert\(1\)/);
  });

  it('shows a failure instead of the content', () => {
    const markup = renderToStaticMarkup(
      createElement(WorkspaceFileContentView, {
        content: null,
        error: 'The file is recorded but its content is missing.',
        onClose: () => {},
      }),
    );

    assert.match(markup, /its content is missing/);
  });

  it('closes on request', () => {
    resetRecordedPresses();
    let closed = 0;
    renderToStaticMarkup(
      createElement(WorkspaceFileContentView, {
        content: CONTENT,
        onClose: () => closed++,
      }),
    );

    pressWithLabel('Close the file').onPress?.();

    assert.equal(closed, 1);
  });
});
