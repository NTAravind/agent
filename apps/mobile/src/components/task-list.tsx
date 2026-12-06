import type { WorkTaskSummary } from '@agent/shared';
import { Pressable, Text, View } from 'react-native';

import { GroupedCard, HairlineDivider, SectionLabel } from '@/components/design-system';
import { StatusChip } from '@/components/status-chip';
import { colors, space, typography } from '@/theme';
import { formatDateTime } from '@/lib/dates';

/**
 * The Bot's task history (Phase 6A, step 4).
 *
 * Every row is a real task from `GET /api/work-tasks` — the list never shows
 * a placeholder. The row says what the task is, what state it is in (the
 * server's own status) and how many attempts it took.
 */

export type TaskListProps = {
  tasks: WorkTaskSummary[];
  /** Opens a task. */
  onOpenTask?: (taskId: string) => void;
  /** The title of the section. */
  title?: string;
};

/** The meta line of a task — the attempts, the approvals and the time. */
export function taskMetaLine(task: WorkTaskSummary): string {
  const parts: string[] = [];
  parts.push(`${task.runCount} attempt${task.runCount === 1 ? '' : 's'}`);
  if (task.pendingApprovals > 0) {
    parts.push(`${task.pendingApprovals} approval${task.pendingApprovals === 1 ? '' : 's'} waiting`);
  }
  parts.push(formatDateTime(task.updatedAt));
  return parts.join(' · ');
}

/** One task of the list. */
export function TaskListRow({
  task,
  onPress,
}: {
  task: WorkTaskSummary;
  onPress?: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      accessibilityRole="button"
      accessibilityLabel={task.objective}
      accessibilityHint={taskMetaLine(task)}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: space.md,
        paddingVertical: 14,
        opacity: pressed && onPress ? 0.6 : 1,
      })}
    >
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={2} style={typography.rowTitle}>
          {task.objective}
        </Text>
        <Text numberOfLines={1} style={styles.meta}>
          {taskMetaLine(task)}
        </Text>
      </View>
      <StatusChip status={task.status} />
    </Pressable>
  );
}

export function TaskList({ tasks, onOpenTask, title }: TaskListProps) {
  if (tasks.length === 0) {
    return (
      <View>
        {title ? <SectionLabel text={title} /> : null}
        <GroupedCard>
          <View style={{ paddingVertical: space.lg }}>
            <Text style={typography.bodySecondary}>
              No tasks yet — this Bot has not been given any work.
            </Text>
          </View>
        </GroupedCard>
      </View>
    );
  }

  return (
    <View>
      {title ? <SectionLabel text={title} /> : null}
      <GroupedCard>
        {tasks.map((task, index) => (
          <View key={task.id}>
            {index > 0 ? <HairlineDivider inset={0} /> : null}
            <TaskListRow
              task={task}
              onPress={onOpenTask ? () => onOpenTask(task.id) : undefined}
            />
          </View>
        ))}
      </GroupedCard>
    </View>
  );
}

const styles = {
  meta: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: '400' as const,
    color: colors.textSecondary,
  },
};
