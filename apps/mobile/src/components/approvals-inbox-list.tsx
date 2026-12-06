import type { ApprovalInboxEntry } from '@agent/shared';
import { StyleSheet, Text, View } from 'react-native';

import { ApprovalBatchCard } from '@/components/approval-batch-card';
import { ApprovalCard } from '@/components/approval-card';
import { GroupedCard } from '@/components/design-system';
import { colors, space } from '@/theme';
import type { ApprovalBatchDecisionRequest } from '@/lib/approval-batch';
import { formatInboxAge, formatTtlRemaining, inboxEntryTitle, toBatchView } from '@/lib/approvals-inbox';

/**
 * The approvals inbox — the list (Phase 6A, step 5).
 *
 * One entry per decision: a **batch** is one entry (its items are decided
 * together), a lone approval is an entry of its own.
 *
 * The list **reuses** the cards the app already has:
 *
 * - a batch entry renders the **existing** `ApprovalBatchCard` — the same
 *   component the run screen uses, never a fork of it;
 * - a lone approval renders the **existing** `ApprovalCard` — the same
 *   component the run screen uses for an approval outside a batch.
 *
 * Every entry says who raised it, what it belongs to, how long ago it was
 * raised and how long is left. An entry whose TTL has run out says so — it
 * never counts down to a cheerful "0 seconds left" that hides a denial.
 */
export type ApprovalsInboxListProps = {
  /** The entries, in the order the screen shows them (urgency first). */
  entries: ApprovalInboxEntry[];
  /** The entry whose decision is in flight. */
  busyEntryId?: string | null;
  /** The entry whose approve-all confirmation is open. */
  confirmingAllId?: string | null;
  /** Opens the approve-all confirmation of one entry. */
  onRequestConfirmAll?: (entryId: string) => void;
  /** Closes the approve-all confirmation. */
  onCancelConfirmAll?: () => void;
  /** One batch decision — the request the existing route expects. */
  onDecideBatch?: (entryId: string, request: ApprovalBatchDecisionRequest) => void;
  /** One single decision. */
  onDecideSingle?: (entryId: string, decision: 'approve' | 'deny') => void;
  /** Reloads the inbox after a failure. */
  onRetry?: () => void;
};

export function ApprovalsInboxList({
  entries,
  busyEntryId = null,
  confirmingAllId = null,
  onRequestConfirmAll,
  onCancelConfirmAll,
  onDecideBatch,
  onDecideSingle,
  onRetry,
}: ApprovalsInboxListProps) {
  return (
    <View style={{ gap: space.lg }}>
      {entries.map((entry) => (
        <View key={entry.id} style={{ gap: space.sm }}>
          <InboxEntryHeader entry={entry} />
          {entry.kind === 'batch' && entry.batch ? (
            <ApprovalBatchCard
              batch={toBatchView(entry.batch)}
              busy={busyEntryId === entry.id}
              confirmingAll={confirmingAllId === entry.id}
              onRequestConfirmAll={() => onRequestConfirmAll?.(entry.id)}
              onCancelConfirmAll={() => onCancelConfirmAll?.()}
              onDecide={(request) => onDecideBatch?.(entry.id, request)}
              onRetry={() => onRetry?.()}
            />
          ) : entry.approval ? (
            <ApprovalCard
              approvalId={entry.approval.id}
              tool={entry.approval.tool}
              args={entry.approval.args}
              agentName={entry.bot?.name}
              busy={busyEntryId === entry.id}
              onDecide={(_approvalId, decision) => onDecideSingle?.(entry.id, decision)}
            />
          ) : null}
        </View>
      ))}
    </View>
  );
}

/**
 * The head of one entry: who raised it, what it belongs to, how old it is and
 * how long is left.
 */
function InboxEntryHeader({ entry }: { entry: ApprovalInboxEntry }) {
  const expired = entry.ttlRemainingMs <= 0;
  return (
    <GroupedCard style={{ paddingVertical: space.md, gap: space.xs }}>
      <View style={styles.entryTop}>
        <Text style={styles.entryTitle}>{inboxEntryTitle(entry)}</Text>
        <Text style={[styles.entryTtl, expired && styles.entryTtlExpired]}>
          {formatTtlRemaining(entry.ttlRemainingMs)}
        </Text>
      </View>
      <Text style={styles.entryMeta}>
        {entry.bot?.name ? `${entry.bot.name} · ` : ''}
        {entry.task ? `${entry.task.objective} · ` : ''}
        {formatInboxAge(entry.createdAt)}
      </Text>
    </GroupedCard>
  );
}

const styles = StyleSheet.create({
  entryTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
  },
  entryTitle: {
    flex: 1,
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  entryTtl: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500',
    color: colors.textSecondary,
    fontVariant: ['tabular-nums'],
  },
  entryTtlExpired: {
    color: colors.danger,
  },
  entryMeta: {
    fontSize: 15,
    lineHeight: 20,
    color: colors.textSecondary,
  },
});
