/**
 * The vocabulary of the workspace file statuses (Phase 6A).
 *
 * The statuses come from the shared contract (`@agent/shared` →
 * `WorkspaceFileStatusSchema`); this module only turns them into words.
 */

/** The status of a workspace file, in words. */
export function workspaceFileStatusLabel(status: string): string {
  switch (status) {
    case 'kept':
      return 'Kept';
    case 'pending_review':
      return 'Waiting for review';
    case 'discarded':
      return 'Discarded';
    case 'temp':
      return 'Temporary';
    default:
      return status.replace(/_/g, ' ');
  }
}
