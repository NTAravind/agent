import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * The workspace files — how the screen is wired (Phase 6A, step 6).
 *
 * The screen may only exist when the workspace is switched on, the file's
 * content must never be rendered as markup, and the delete must go through
 * the **existing** route.
 *
 * These are source-level assertions — the property is structural, so the
 * source is what proves it.
 */

const APP_ROOT = join(import.meta.dirname, '..');

function source(relative: string): string {
  return readFileSync(join(APP_ROOT, relative), 'utf8');
}

describe('the workspace files screen', () => {
  it('is a route of its own, registered in the root layout', () => {
    assert.ok(source('_layout.tsx').includes('name="workspace/files"'));
  });

  it('is reachable from the More hub only when the workspace is on', () => {
    const more = source('(tabs)/more.tsx');

    assert.ok(more.includes('useWorkspaceEnabled'), 'the hub asks the server');
    assert.ok(more.includes("route: '/workspace/files'"), 'the hub carries the entry');
    assert.ok(
      /workspaceEnabled\s*\?[\s\S]{0,400}route: '\/workspace\/files'/.test(more),
      'the entry exists only when the workspace is enabled',
    );
  });

  it('never renders the file content as markup', () => {
    const screen = source('workspace/files.tsx');
    const view = source('../components/workspace-file-content.tsx');

    for (const text of [screen, view]) {
      assert.ok(!text.includes('dangerouslySetInnerHTML'), 'no raw HTML');
      assert.ok(!text.includes('WebView'), 'no web view');
      assert.ok(!text.includes('eval('), 'nothing is executed');
    }
  });

  it('reads and deletes through the existing routes', () => {
    const client = source('../lib/bot-views.ts');

    assert.ok(client.includes('/api/workspace/files?'), 'the list route is used');
    assert.ok(client.includes('/api/workspace/files/${fileId}/content'), 'the content route is used');
    assert.ok(client.includes("method: 'DELETE'"), 'the delete route is used');
  });

  it('shows the disabled state instead of an empty list', () => {
    const screen = source('workspace/files.tsx');
    const notice = source('../components/workspace-files-list.tsx');

    assert.ok(screen.includes('enabled === false'), 'the screen knows the workspace is off');
    assert.ok(screen.includes('WorkspaceDisabledNotice'), 'and shows the notice');
    assert.ok(
      notice.includes('The workspace is switched off.'),
      'the notice says so',
    );
    assert.ok(
      screen.includes('enabled === true && !loading && files.length === 0'),
      'the empty list belongs to an enabled workspace, never to a disabled one',
    );
  });
});
