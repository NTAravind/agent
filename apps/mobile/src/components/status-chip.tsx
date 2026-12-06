import { Text, View } from 'react-native';

import { colors, radius } from '@/theme';
import { runStatusColor, runStatusLabel } from '@/lib/run-status';
import { taskStatusColor, taskStatusLabel } from '@/lib/task-status';

/**
 * The status of a task or a run, as a coloured dot and a word (Phase 6A).
 *
 * One chip for the whole app: the Bot screen, the task list, the task detail
 * and the completion card all say the **same** thing about the same status —
 * and a failure is never dressed up as a success.
 *
 * A task and a run have different statuses, so the chip is told which
 * vocabulary it speaks.
 */
export function StatusChip({
  status,
  kind = 'task',
}: {
  status: string;
  kind?: 'task' | 'run';
}) {
  const color = kind === 'run' ? runStatusColor(status) : taskStatusColor(status);
  const label = kind === 'run' ? runStatusLabel(status) : taskStatusLabel(status);
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        borderRadius: radius.pill,
        backgroundColor: colors.surfaceRaised,
        paddingHorizontal: 10,
        paddingVertical: 5,
      }}
    >
      <View
        style={{
          width: 8,
          height: 8,
          borderRadius: radius.pill,
          backgroundColor: color,
        }}
      />
      <Text style={{ fontSize: 13, fontWeight: '500', color: colors.textPrimary }}>
        {label}
      </Text>
    </View>
  );
}
