import { StyleSheet, Text, View } from 'react-native';
import { AlertTriangle, ShieldAlert } from 'lucide-react-native';

import { SymbolIcon } from '@/components/symbol-icon';
import { InlineError, PillButton } from '@/components/design-system';
import {
  approveAllScope,
  type ApprovalBatchDecisionRequest,
  type ApprovalBatchFlagReason,
  type ApprovalBatchItem,
  type ApprovalBatchView,
} from '@/lib/approval-batch';
import { colors, radius, space, typography } from '@/theme';

/**
 * The approval batch card (Phase 3B follow-up, step 4).
 *
 * One delegated round raises **one batch**: the card shows every item of
 * that batch with the exact args the server stored, and every decision
 * leaves the app as one request. What the card shows is what executes —
 * the component never re-derives an item from the model's output.
 *
 * The component is presentational on purpose: the run screen owns the
 * loading, the refetch and the error handling, and hands the card the
 * state it renders. That keeps every rule (what approve-all covers, what
 * the confirm says, what a flag means) testable without a device.
 *
 * - **per item** — approve or deny one item; a flagged item the
 *   deterministic safeguards marked (provenance) can still be approved
 *   here: that is the user's explicit override. A verifier-flagged item
 *   is shown, never decidable;
 * - **approve all** — one request for every clean item still waiting. The
 *   user first sees what it means ("3 actions to 2 recipients"), because
 *   the server checks those numbers against the stored rows;
 * - **honest states** — a load failure says so and offers a retry; a
 *   batch with nothing left to decide says that instead of pretending to
 *   wait.
 */

/** The trailing marker the server writes for a deterministic flag. */
const FLAG_MARKER = /\s\[flag:(target_not_in_research|duplicate_target)\]\s*$/;

/** What each deterministic flag means, in the user's words. */
const FLAG_LABEL: Record<ApprovalBatchFlagReason, string> = {
  target_not_in_research: 'Recipient not found in the research',
  duplicate_target: 'Same recipient as another action',
};

/** The status line under an item. */
const STATUS_LABEL: Record<ApprovalBatchItem['status'], string> = {
  pending: 'Waiting for your decision',
  approved: 'Approved',
  denied: 'Denied',
  expired: 'Expired — nothing was sent',
};

/** The rationale without the server's flag marker. */
function rationaleOf(item: ApprovalBatchItem): string | null {
  if (!item.rationale) return null;
  const stripped = item.rationale.replace(FLAG_MARKER, '').trim();
  return stripped || null;
}

/** How one item is named in the UI and in the button labels. */
function itemLabel(item: ApprovalBatchItem): string {
  if (item.targets.length === 0) return item.tool;
  return `${item.tool} to ${item.targets.join(', ')}`;
}

export function ApprovalBatchCard({
  batch,
  error,
  busy = false,
  confirmingAll = false,
  onRequestConfirmAll,
  onCancelConfirmAll,
  onDecide,
  onRetry,
}: {
  /** The batch as the server returned it (null while it loads). */
  batch: ApprovalBatchView | null;
  /** A failure to show instead of the batch (load or decision). */
  error?: string | null;
  /** A decision is in flight — the buttons wait. */
  busy?: boolean;
  /**
   * Whether the approve-all confirmation is open. The screen owns it, so
   * the card stays a pure view of one state.
   */
  confirmingAll?: boolean;
  /** Opens the approve-all confirmation. */
  onRequestConfirmAll?: () => void;
  /** Closes the approve-all confirmation. */
  onCancelConfirmAll?: () => void;
  /** One decision leaves the card as one request. */
  onDecide: (request: ApprovalBatchDecisionRequest) => void;
  /** Reloads the batch after a failure. */
  onRetry?: () => void;
}) {
  if (!batch) {
    if (error) {
      return <InlineError message={error} onRetry={onRetry} align="center" />;
    }
    return (
      <View style={styles.loading}>
        <Text style={styles.loadingText}>Loading the actions that need your decision…</Text>
      </View>
    );
  }

  const scope = approveAllScope(batch);
  const pendingItems = batch.items.filter((item) => item.status === 'pending');
  const nothingLeft = pendingItems.length === 0;

  const decideOne = (item: ApprovalBatchItem, decision: 'approve' | 'deny') => {
    onDecide({ decisions: [{ id: item.id, decision }] });
  };

  const approveAll = () => {
    onDecide({
      all: 'approve',
      confirm: { count: scope.count, distinctTargets: scope.distinctTargets },
    });
  };

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <SymbolIcon icon={AlertTriangle} size={18} color={colors.danger} strokeWidth={1.75} />
        <Text style={styles.headerTitle}>Approval required</Text>
        <Text style={styles.headerCount}>
          {pendingItems.length === 1 ? '1 action' : `${pendingItems.length} actions`}
        </Text>
      </View>

      {error ? <InlineError message={error} onRetry={onRetry} /> : null}

      {nothingLeft ? (
        <Text style={styles.emptyText}>
          Everything in this batch has been decided. Nothing is waiting for you.
        </Text>
      ) : (
        <>
          {batch.items.map((item) => (
            <View key={item.id} style={styles.item}>
              <View style={styles.itemHeader}>
                <Text style={styles.itemTool}>{item.tool}</Text>
                {item.targets.length > 0 ? (
                  <Text style={styles.itemTargets} numberOfLines={2}>
                    {item.targets.join(', ')}
                  </Text>
                ) : null}
              </View>

              {rationaleOf(item) ? (
                <Text style={styles.itemRationale} numberOfLines={3}>
                  {rationaleOf(item)}
                </Text>
              ) : null}

              {item.flagReason ? (
                <View style={styles.flagRow}>
                  <SymbolIcon icon={ShieldAlert} size={13} color={colors.danger} strokeWidth={1.75} />
                  <Text style={styles.flagText}>{FLAG_LABEL[item.flagReason]}</Text>
                </View>
              ) : null}

              {item.status === 'pending' ? (
                <View style={styles.itemActions}>
                  <PillButton
                    label="Approve"
                    onPress={() => decideOne(item, 'approve')}
                    variant="primary"
                    disabled={busy}
                    accessibilityLabel={`Approve ${itemLabel(item)}`}
                  />
                  <PillButton
                    label="Deny"
                    onPress={() => decideOne(item, 'deny')}
                    variant="secondary"
                    disabled={busy}
                    accessibilityLabel={`Deny ${itemLabel(item)}`}
                  />
                </View>
              ) : (
                <Text style={styles.itemStatus}>{STATUS_LABEL[item.status]}</Text>
              )}
            </View>
          ))}

          {/* Approve all — one request, confirmed with what it means. */}
          {scope.count > 0 ? (
            <View style={styles.allRow}>
              {confirmingAll ? (
                <View style={styles.confirmBlock}>
                  <Text style={styles.confirmText}>
                    {scope.count === 1
                      ? `Approve 1 action to ${scope.distinctTargets} recipient${scope.distinctTargets === 1 ? '' : 's'}?`
                      : `Approve ${scope.count} actions to ${scope.distinctTargets} recipient${scope.distinctTargets === 1 ? '' : 's'}?`}
                  </Text>
                  {scope.recipients.length > 0 ? (
                    <Text style={styles.confirmRecipients} numberOfLines={3}>
                      {scope.recipients.join(', ')}
                    </Text>
                  ) : null}
                  <View style={styles.confirmActions}>
                    <PillButton
                      label={busy ? 'Approving…' : 'Yes, approve'}
                      onPress={approveAll}
                      variant="primary"
                      disabled={busy}
                      accessibilityLabel="Confirm approve all"
                    />
                    <PillButton
                      label="Cancel"
                      onPress={() => onCancelConfirmAll?.()}
                      variant="secondary"
                      disabled={busy}
                      accessibilityLabel="Cancel approve all"
                    />
                  </View>
                </View>
              ) : (
                <PillButton
                  label={`Approve all ${scope.count}`}
                  onPress={() => onRequestConfirmAll?.()}
                  variant="primary"
                  disabled={busy}
                  accessibilityLabel="Approve all actions"
                />
              )}
            </View>
          ) : null}
        </>
      )}

      {/* What the verifier flagged: shown, never decidable, never executed. */}
      {batch.flagged.length > 0 ? (
        <View style={styles.flaggedSection}>
          <Text style={styles.flaggedTitle}>
            {batch.flagged.length === 1
              ? '1 flagged action was not executed'
              : `${batch.flagged.length} flagged actions were not executed`}
          </Text>
          {batch.flagged.map((item) => (
            <View key={item.id} style={styles.flaggedItem}>
              <Text style={styles.flaggedTool}>{item.tool}</Text>
              {item.targets.length > 0 ? (
                <Text style={styles.flaggedTargets} numberOfLines={2}>
                  {item.targets.join(', ')}
                </Text>
              ) : null}
              {rationaleOf(item) ? (
                <Text style={styles.flaggedRationale} numberOfLines={2}>
                  {rationaleOf(item)}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.card,
    padding: space.lg,
    gap: space.md,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
  },
  headerTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  headerCount: {
    fontSize: 13,
    fontWeight: '500',
    color: colors.textSecondary,
    fontVariant: ['tabular-nums'],
  },
  loading: {
    paddingVertical: space.lg,
    alignItems: 'center',
  },
  loadingText: {
    fontSize: 13,
    color: colors.textSecondary,
  },
  emptyText: {
    ...typography.bodySecondary,
    fontSize: 15,
    lineHeight: 20,
  },
  item: {
    backgroundColor: colors.surfaceRaised,
    borderRadius: radius.tile,
    padding: space.md,
    gap: space.xs,
  },
  itemHeader: {
    gap: 2,
  },
  itemTool: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  itemTargets: {
    fontSize: 14,
    lineHeight: 19,
    color: colors.textPrimary,
  },
  itemRationale: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textSecondary,
  },
  flagRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  flagText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
    color: colors.danger,
  },
  itemActions: {
    flexDirection: 'row',
    gap: space.sm,
    paddingTop: space.xs,
  },
  itemStatus: {
    fontSize: 13,
    color: colors.textSecondary,
    paddingTop: space.xs,
  },
  allRow: {
    paddingTop: space.xs,
  },
  confirmBlock: {
    gap: space.sm,
  },
  confirmText: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  confirmRecipients: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textSecondary,
  },
  confirmActions: {
    flexDirection: 'row',
    gap: space.sm,
  },
  flaggedSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.divider,
    paddingTop: space.md,
    gap: space.xs,
  },
  flaggedTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
  },
  flaggedItem: {
    gap: 2,
  },
  flaggedTool: {
    fontSize: 13,
    fontWeight: '500',
    color: colors.textSecondary,
  },
  flaggedTargets: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textPrimary,
  },
  flaggedRationale: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.textTertiary,
  },
});
