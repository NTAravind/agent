import { colors } from '@/theme';

/**
 * The vocabulary of the work-task statuses (Phase 6A).
 *
 * One place for the whole app: the Bot screen, the task list, the task
 * detail and the completion card all say the **same** thing about the same
 * status — and a failure is never dressed up as a success.
 *
 * The statuses themselves come from the shared state machine
 * (`@agent/shared` → `WorkTaskStatusSchema`); this module only turns them
 * into words and a colour.
 */

/** How a status reads. */
export type TaskStatusTone = 'success' | 'danger' | 'warning' | 'neutral';

/** The status, in words. */
export function taskStatusLabel(status: string): string {
  switch (status) {
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'awaiting_review':
      return 'Awaiting your review';
    case 'awaiting_approval':
      return 'Awaiting your approval';
    case 'cancelled':
      return 'Stopped';
    case 'skipped':
      return 'Skipped';
    case 'running':
      return 'Running';
    case 'pending':
      return 'Not started';
    default:
      return status.replace(/_/g, ' ');
  }
}

/** The tone of a status. */
export function taskStatusTone(status: string): TaskStatusTone {
  switch (status) {
    case 'completed':
      return 'success';
    case 'failed':
      return 'danger';
    case 'awaiting_review':
    case 'awaiting_approval':
      return 'warning';
    default:
      return 'neutral';
  }
}

/** The colour of a status. */
export function taskStatusColor(status: string): string {
  switch (taskStatusTone(status)) {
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
