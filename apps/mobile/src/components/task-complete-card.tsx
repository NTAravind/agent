import { Pressable, Text, View } from 'react-native';
import { AlertTriangle, Check, ShieldAlert, X } from 'lucide-react-native';

import { SymbolIcon } from '@/components/symbol-icon';
import { colors, radius, space, typography } from '@/theme';

/**
 * The `task-complete` card (Phase 6A, step 2).
 *
 * The API posts one `task-complete` part when a work task finishes
 * (`apps/api/lib/agent/task-complete.ts`). The card tells the user what
 * happened, **honestly**:
 *
 * - a finished task says "completed", a failed one says so — the card never
 *   dresses a failure up as a success;
 * - a task that waits for the user says exactly that ("Awaiting your
 *   review"), because the user still has to do something;
 * - the Bot's name is the server's, and the task's own ids travel with the
 *   card — the app never guesses them.
 *
 * Two actions: **View task** opens the task (its tree, its result, its
 * files) and **Open chat** opens the conversation the card belongs to.
 */

/** How the card reads — the tone follows the status, never the other way. */
export type TaskCompleteTone = 'success' | 'danger' | 'warning' | 'neutral';

export type TaskCompleteCardProps = {
  /** The status the server recorded (the shared task statuses). */
  status: string;
  /** The Bot that owns the task (null when the Bot is gone). */
  botName?: string | null;
  /** Opens the task detail. */
  onViewTask?: () => void;
  /** Opens the conversation the card belongs to. */
  onOpenChat?: () => void;
};

/** The tone of a status. */
export function taskCompleteTone(status: string): TaskCompleteTone {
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

/** The status, in words. */
export function taskCompleteStatusLabel(status: string): string {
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
      return 'Still running';
    case 'pending':
      return 'Not started';
    default:
      return status.replace(/_/g, ' ');
  }
}

/**
 * The headline of the card — the Bot's name and what it did.
 *
 * The name is returned apart from the sentence so the card can set it in
 * italics (the sentence is never italicised with it).
 */
export function taskCompleteHeadline(
  status: string,
  botName?: string | null,
): { who: string; rest: string } {
  const name = botName && botName.trim().length > 0 ? botName.trim() : 'Your Bot';
  switch (status) {
    case 'completed':
      return { who: name, rest: ' completed your task' };
    case 'failed':
      return { who: name, rest: ' could not complete the task' };
    case 'awaiting_review':
      return { who: name, rest: ' finished the task — it is waiting for your review' };
    case 'awaiting_approval':
      return { who: name, rest: ' finished the task — it is waiting for your approval' };
    case 'cancelled':
      return { who: name, rest: ' stopped the task' };
    case 'skipped':
      return { who: name, rest: ' skipped the task' };
    case 'running':
      return { who: name, rest: ' is still working on the task' };
    case 'pending':
      return { who: name, rest: ' has not started the task yet' };
    default:
      return { who: name, rest: ' finished the task' };
  }
}

/** The colour of a tone. */
function toneColor(tone: TaskCompleteTone): string {
  switch (tone) {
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

export function TaskCompleteCard({
  status,
  botName,
  onViewTask,
  onOpenChat,
}: TaskCompleteCardProps) {
  const tone = taskCompleteTone(status);
  const color = toneColor(tone);
  const headline = taskCompleteHeadline(status, botName);

  const Icon =
    tone === 'success' ? Check : tone === 'danger' ? X : tone === 'warning' ? AlertTriangle : ShieldAlert;

  return (
    <View
      style={{
        width: '100%',
        borderRadius: radius.inner,
        backgroundColor: colors.surfaceRaised,
        padding: 14,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <SymbolIcon icon={Icon} size={18} color={color} strokeWidth={2} />
        <Text
          style={{
            ...typography.body,
            flex: 1,
          }}
        >
          <Text style={{ fontStyle: 'italic' }}>{headline.who}</Text>
          {headline.rest}
        </Text>
      </View>

      <View
        style={{
          alignSelf: 'flex-start',
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
          borderRadius: radius.pill,
          backgroundColor: colors.surface,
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
          {taskCompleteStatusLabel(status)}
        </Text>
      </View>

      <View style={{ flexDirection: 'row', gap: space.sm }}>
        <Pressable
          onPress={onViewTask}
          disabled={!onViewTask}
          accessibilityRole="button"
          accessibilityLabel="View task"
          style={({ pressed }) => ({
            minHeight: 44,
            flex: 1,
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: radius.pill,
            backgroundColor: colors.primary,
            paddingHorizontal: 14,
            opacity: pressed ? 0.6 : onViewTask ? 1 : 0.5,
          })}
        >
          <Text style={{ fontSize: 15, fontWeight: '600', color: colors.onPrimary }}>
            View task
          </Text>
        </Pressable>
        <Pressable
          onPress={onOpenChat}
          disabled={!onOpenChat}
          accessibilityRole="button"
          accessibilityLabel="Open chat"
          style={({ pressed }) => ({
            minHeight: 44,
            flex: 1,
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: radius.pill,
            backgroundColor: colors.surface,
            paddingHorizontal: 14,
            opacity: pressed ? 0.6 : onOpenChat ? 1 : 0.5,
          })}
        >
          <Text style={{ fontSize: 15, fontWeight: '600', color: colors.textPrimary }}>
            Open chat
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
