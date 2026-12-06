import { colors } from '@/theme';
import type { TaskStatusTone } from '@/lib/task-status';

/**
 * The vocabulary of the **run** statuses (Phase 6A).
 *
 * A run is an attempt; a task is the work. They have different statuses, so
 * they get different words — but the same rule: a failure is never dressed
 * up as a success.
 *
 * The statuses themselves come from the shared contract
 * (`@agent/shared` → `RunStatusSchema`).
 */

/** The status of a run, in words. */
export function runStatusLabel(status: string): string {
  switch (status) {
    case 'succeeded':
      return 'Succeeded';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Stopped';
    case 'running':
      return 'Running';
    case 'queued':
      return 'Queued';
    case 'awaiting_approval':
      return 'Awaiting your approval';
    case 'paused':
      return 'Paused';
    default:
      return status.replace(/_/g, ' ');
  }
}

/** The tone of a run status. */
export function runStatusTone(status: string): TaskStatusTone {
  switch (status) {
    case 'succeeded':
      return 'success';
    case 'failed':
      return 'danger';
    case 'awaiting_approval':
      return 'warning';
    default:
      return 'neutral';
  }
}

/** The colour of a run status. */
export function runStatusColor(status: string): string {
  switch (runStatusTone(status)) {
    case 'success':
      return colors.success;
    case 'danger':
      return colors.danger;
    case 'warning':
      return colors.mark.amber;
    default:
      return colors.textSecondary;
  }
}
