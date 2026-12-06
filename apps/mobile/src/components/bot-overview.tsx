import type { BotOverview } from '@agent/shared';
import { Text, View } from 'react-native';
import {
  Activity,
  ChevronRight,
  Clock,
  FolderOpen,
  ListChecks,
  Users,
} from 'lucide-react-native';

import {
  GroupedCard,
  GroupedRow,
  SectionLabel,
  TextAction,
} from '@/components/design-system';
import { colors, radius, space, typography } from '@/theme';
import { formatDateTime } from '@/lib/dates';
import { taskStatusColor, taskStatusLabel } from '@/lib/task-status';

/**
 * The Bot overview (Phase 6A, step 3).
 *
 * Everything here comes from **one** API response
 * (`GET /api/agents/:id/overview`) — there is no placeholder row and no
 * second request per section.
 *
 * The rules the sections follow:
 *
 * - a section with nothing in it is **hidden** (an empty "Recent tasks" card
 *   would look like the Bot never worked);
 * - the one section that must always be there — "Now" — says **"Nothing
 *   running"** when the Bot is idle, because an empty screen would look
 *   broken;
 * - a failure is shown as a failure: the status of a finished task is the
 *   server's own status, never a cheerful "Completed".
 */

export type BotOverviewProps = {
  overview: BotOverview;
  /** Opens a task (the live one or a finished one). */
  onOpenTask?: (taskId: string) => void;
  /** Opens the Bot's task history. */
  onOpenTaskList?: () => void;
  /** Opens the approvals inbox, filtered by this Bot. */
  onOpenApprovals?: () => void;
  /** Opens the files the Bot wrote. */
  onOpenFiles?: () => void;
  /** Opens the timeline of one run (a specialist). */
  onOpenRun?: (runId: string) => void;
};

/** The status of a task, as a coloured dot and a word. */
function StatusChip({ status }: { status: string }) {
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
          backgroundColor: taskStatusColor(status),
        }}
      />
      <Text style={{ fontSize: 13, fontWeight: '500', color: colors.textPrimary }}>
        {taskStatusLabel(status)}
      </Text>
    </View>
  );
}

/** The progress of the live task — the stage and the finished children. */
export function taskProgressLine(task: {
  stage: number;
  stageCount: number;
  childCount: number;
  childCompleted: number;
  revisionCount: number;
}): string {
  const parts: string[] = [];
  if (task.stageCount > 1) parts.push(`Stage ${task.stage + 1} of ${task.stageCount}`);
  if (task.childCount > 0) parts.push(`${task.childCompleted} of ${task.childCount} steps done`);
  if (task.revisionCount > 0) parts.push(`Revision ${task.revisionCount}`);
  return parts.join(' · ');
}

export function BotOverviewSections({
  overview,
  onOpenTask,
  onOpenTaskList,
  onOpenApprovals,
  onOpenFiles,
  onOpenRun,
}: BotOverviewProps) {
  const current = overview.currentTask;
  const hasFiles = overview.files.kept > 0 || overview.files.pendingReview > 0;

  return (
    <View style={{ gap: space.xl }}>
      {/* Now — the live task, or the honest idle line. */}
      <View>
        <SectionLabel text="Now" />
        <GroupedCard>
          {current ? (
            <>
              <GroupedRow
                title={current.objective}
                subtitle={taskProgressLine(current) || taskStatusLabel(current.status)}
                trailing={<StatusChip status={current.status} />}
                onPress={onOpenTask ? () => onOpenTask(current.id) : undefined}
              />
              {overview.pendingApprovals > 0 ? (
                <GroupedRow
                  icon={Clock}
                  title={`${overview.pendingApprovals} approval${
                    overview.pendingApprovals === 1 ? '' : 's'
                  } waiting`}
                  subtitle="Decide what this Bot may do next"
                  trailing={<ChevronRight size={17} color={colors.textSecondary} strokeWidth={2} />}
                  onPress={onOpenApprovals}
                  isLast
                />
              ) : null}
            </>
          ) : (
            <View style={{ paddingVertical: space.lg }}>
              <Text style={typography.bodySecondary}>Nothing running — this Bot is idle.</Text>
            </View>
          )}
        </GroupedCard>
      </View>

      {/* The specialists that work right now. */}
      {overview.activeSpecialists.length > 0 ? (
        <View>
          <SectionLabel text="Working on it" />
          <GroupedCard>
            {overview.activeSpecialists.map((specialist, index) => (
              <GroupedRow
                key={specialist.runId}
                icon={Users}
                title={specialist.agent?.name ?? specialist.goal}
                subtitle={specialist.goal}
                trailing={<StatusChip status={specialist.status} />}
                onPress={onOpenRun ? () => onOpenRun(specialist.runId) : undefined}
                isLast={index === overview.activeSpecialists.length - 1}
              />
            ))}
          </GroupedCard>
        </View>
      ) : null}

      {/* What happened recently. */}
      {overview.activity.length > 0 ? (
        <View>
          <SectionLabel text="Recent activity" />
          <GroupedCard>
            {overview.activity.map((event, index) => {
              const eventRunId = event.runId;
              return (
                <GroupedRow
                  key={event.id}
                  icon={Activity}
                  title={event.message}
                  subtitle={formatDateTime(event.createdAt)}
                  onPress={
                    eventRunId && onOpenRun ? () => onOpenRun(eventRunId) : undefined
                  }
                  isLast={index === overview.activity.length - 1}
                />
              );
            })}
          </GroupedCard>
        </View>
      ) : null}

      {/* The tasks that finished. */}
      {overview.recentTasks.length > 0 ? (
        <View>
          <SectionLabel text="Recent tasks" />
          <GroupedCard>
            {overview.recentTasks.map((task, index) => (
              <GroupedRow
                key={task.id}
                icon={ListChecks}
                title={task.objective}
                subtitle={task.finishedAt ? formatDateTime(task.finishedAt) : undefined}
                trailing={<StatusChip status={task.status} />}
                onPress={onOpenTask ? () => onOpenTask(task.id) : undefined}
                isLast={index === overview.recentTasks.length - 1}
              />
            ))}
          </GroupedCard>
          {onOpenTaskList ? (
            <View style={{ marginTop: space.sm, paddingHorizontal: space.lg }}>
              <TextAction label="See all tasks" onPress={onOpenTaskList} />
            </View>
          ) : null}
        </View>
      ) : null}

      {/* The files the Bot wrote. */}
      {hasFiles ? (
        <View>
          <SectionLabel text="Files" />
          <GroupedCard>
            <GroupedRow
              icon={FolderOpen}
              title={`${overview.files.kept} kept`}
              subtitle={
                overview.files.pendingReview > 0
                  ? `${overview.files.pendingReview} waiting for your review`
                  : 'Everything this Bot wrote was kept'
              }
              trailing={<ChevronRight size={17} color={colors.textSecondary} strokeWidth={2} />}
              onPress={onOpenFiles}
              isLast
            />
          </GroupedCard>
        </View>
      ) : null}
    </View>
  );
}
