import type { WorkTaskDetail, WorkTaskNode } from '@agent/shared';
import { Text, View } from 'react-native';
import { Clock, FileText } from 'lucide-react-native';

import { GroupedCard, GroupedRow, HairlineDivider, SectionLabel } from '@/components/design-system';
import { StatusChip } from '@/components/status-chip';
import { colors, radius, space, typography } from '@/theme';
import { formatFileSize } from '@/lib/approval-batch';
import { formatDateTime } from '@/lib/dates';
import { workspaceFileStatusLabel } from '@/lib/workspace-status';

/**
 * The task detail (Phase 6A, step 4).
 *
 * Everything here comes from `GET /api/work-tasks/:id` — the task, its tree,
 * its attempts and its result. The screen is a **separate route** from the
 * Bot's chat: opening it never touches the conversation.
 *
 * The rules the sections follow:
 *
 * - the tree is shown as the **plan** — the stages with the steps under them
 *   — and every step carries its own status (a skipped step says "Skipped",
 *   a failed one says "Failed");
 * - the calls the run recorded but did **not** execute are listed as
 *   "recorded, not run", with the **exact** arguments — never as "done";
 * - a revision is another **attempt** of the same task, and every attempt
 *   opens the existing run timeline.
 */

export type TaskDetailProps = {
  detail: WorkTaskDetail;
  /** Opens the timeline of one attempt (the existing run screen). */
  onOpenRun?: (runId: string) => void;
  /** Opens another task of the tree. */
  onOpenTask?: (taskId: string) => void;
};

/** One group of the tree — a stage of the plan and the steps under it. */
export type TaskStageGroup = {
  stage: number;
  name: string | null;
  children: WorkTaskNode[];
};

/**
 * The steps of the tree, grouped by the stage of the plan they belong to.
 *
 * A step whose stage is not in the plan is still shown — under "Steps" —
 * because hiding it would hide work that really happened.
 */
export function groupByStage(detail: WorkTaskDetail): TaskStageGroup[] {
  const nodes = detail.tree.filter((node) => node.id !== detail.task.id);
  const groups: TaskStageGroup[] = detail.stages.map((stage, index) => ({
    stage: index,
    name: stage.name,
    children: nodes.filter((node) => node.stage === index),
  }));

  const planned = new Set(detail.stages.map((_, index) => index));
  const rest = nodes.filter((node) => !planned.has(node.stage));
  if (rest.length > 0) groups.push({ stage: -1, name: null, children: rest });

  return groups.filter((group) => group.children.length > 0);
}

/** The exact arguments of a recorded call, as they would have been sent. */
export function recordedArgsText(args: unknown): string {
  if (args === undefined || args === null) return '';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args, null, 2) ?? '';
  } catch {
    return '';
  }
}

export function TaskDetailView({ detail, onOpenRun, onOpenTask }: TaskDetailProps) {
  const task = detail.task;
  const groups = groupByStage(detail);
  const { answer, notExecuted, workspaceFiles } = detail.result;

  return (
    <View style={{ gap: space.xl }}>
      {/* The task itself. */}
      <View>
        <GroupedCard style={{ paddingVertical: space.lg, gap: space.sm }}>
          <Text style={typography.screenTitle}>{task.objective}</Text>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm }}>
            <StatusChip status={task.status} />
            {task.revisionCount > 0 ? (
              <Text style={styles.meta}>{`${task.revisionCount} revision${task.revisionCount === 1 ? '' : 's'}`}</Text>
            ) : null}
          </View>
          {task.startedAt ? (
            <Text style={styles.meta}>{`Started ${formatDateTime(task.startedAt)}`}</Text>
          ) : null}
          {task.finishedAt ? (
            <Text style={styles.meta}>{`Finished ${formatDateTime(task.finishedAt)}`}</Text>
          ) : null}
        </GroupedCard>
      </View>

      {/* The plan — the stages and the steps under them. */}
      {groups.length > 0 ? (
        <View>
          <SectionLabel text="The plan" />
          {groups.map((group) => (
            <View key={`${group.stage}`} style={{ marginBottom: space.md }}>
              {group.name ? (
                <Text style={styles.stageName}>{group.name}</Text>
              ) : null}
              <GroupedCard>
                {group.children.map((child, index) => (
                  <View key={child.id}>
                    {index > 0 ? <HairlineDivider inset={0} /> : null}
                    <GroupedRow
                      title={child.objective}
                      subtitle={child.agent?.name ?? undefined}
                      trailing={<StatusChip status={child.status} />}
                      onPress={onOpenTask ? () => onOpenTask(child.id) : undefined}
                      isLast={index === group.children.length - 1}
                    />
                  </View>
                ))}
              </GroupedCard>
            </View>
          ))}
        </View>
      ) : null}

      {/* What the task produced. */}
      {answer ? (
        <View>
          <SectionLabel text="The result" />
          <GroupedCard style={{ paddingVertical: space.lg }}>
            <Text style={typography.body}>{answer}</Text>
          </GroupedCard>
        </View>
      ) : null}

      {/* The calls the run recorded but did NOT execute. */}
      {notExecuted.length > 0 ? (
        <View>
          <SectionLabel text="Recorded, not run" />
          <Text style={styles.sectionNote}>
            These calls were recorded but never executed — nothing was sent.
          </Text>
          <GroupedCard style={{ paddingVertical: space.md, gap: space.md }}>
            {notExecuted.map((item, index) => {
              const args = recordedArgsText(item.args);
              return (
                <View key={item.args_digest || `${item.tool}-${index}`} style={{ gap: space.xs }}>
                  {index > 0 ? <HairlineDivider inset={0} /> : null}
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm }}>
                    <RecordedMark />
                    <Text style={styles.toolName}>{item.tool}</Text>
                  </View>
                  {item.rationale ? (
                    <Text style={styles.meta}>{item.rationale}</Text>
                  ) : null}
                  {args ? <Text style={styles.args}>{args}</Text> : null}
                </View>
              );
            })}
          </GroupedCard>
        </View>
      ) : null}

      {/* The files the task wrote. */}
      {workspaceFiles.length > 0 ? (
        <View>
          <SectionLabel text="Files" />
          <GroupedCard>
            {workspaceFiles.map((file, index) => (
              <View key={file.path}>
                {index > 0 ? <HairlineDivider inset={0} /> : null}
                <GroupedRow
                  icon={FileText}
                  title={file.path}
                  subtitle={[file.description, formatFileSize(file.size)].filter(Boolean).join(' · ')}
                  trailing={
                    <Text style={styles.meta}>{workspaceFileStatusLabel(file.status)}</Text>
                  }
                  isLast={index === workspaceFiles.length - 1}
                />
              </View>
            ))}
          </GroupedCard>
        </View>
      ) : null}

      {/* The attempts — a revision is another attempt of the same task. */}
      {detail.attempts.length > 0 ? (
        <View>
          <SectionLabel text="Attempts" />
          <GroupedCard>
            {detail.attempts.map((attempt, index) => (
              <View key={attempt.id}>
                {index > 0 ? <HairlineDivider inset={0} /> : null}
                <GroupedRow
                  icon={Clock}
                  title={`Attempt ${attempt.attempt}`}
                  subtitle={attempt.goal}
                  trailing={<StatusChip status={attempt.status} kind="run" />}
                  onPress={onOpenRun ? () => onOpenRun(attempt.id) : undefined}
                  isLast={index === detail.attempts.length - 1}
                />
              </View>
            ))}
          </GroupedCard>
        </View>
      ) : null}
    </View>
  );
}

/** The small mark of a recorded call. */
function RecordedMark() {
  return (
    <View
      style={{
        width: 8,
        height: 8,
        borderRadius: radius.pill,
        backgroundColor: colors.mark.amber,
      }}
    />
  );
}

const styles = {
  meta: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: '400' as const,
    color: colors.textSecondary,
  },
  sectionNote: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: '400' as const,
    color: colors.textSecondary,
    marginBottom: space.sm,
    marginHorizontal: space.lg,
  },
  stageName: {
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '500' as const,
    color: colors.textPrimary,
    marginBottom: space.sm,
    marginHorizontal: space.lg,
  },
  toolName: {
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '500' as const,
    color: colors.textPrimary,
  },
  args: {
    fontFamily: 'monospace' as const,
    fontSize: 12,
    lineHeight: 18,
    color: colors.textPrimary,
    backgroundColor: colors.surfaceRaised,
    borderRadius: radius.tile,
    padding: 12,
  },
};
