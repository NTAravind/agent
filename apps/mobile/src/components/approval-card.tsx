import { StyleSheet, Text, View } from 'react-native';
import { AlertTriangle } from 'lucide-react-native';

import { SymbolIcon } from '@/components/symbol-icon';
import { InlineError, PillButton } from '@/components/design-system';
import { colors, radius, space } from '@/theme';

/**
 * The single-approval card (Phase 6A, step 5).
 *
 * One approval that belongs to no batch: the Bot wants to run one tool, and
 * the user says yes or no. The card shows the **exact stored args** — never a
 * re-derivation of the model's output — and the decision leaves through the
 * existing route `POST /api/approvals/:id`.
 *
 * The card is **presentational**: the screen owns the loading, the refetch and
 * the error handling, and hands the card the state it renders. The run screen
 * and the approvals inbox both use this one card, so there is never a second
 * version of "approve or deny" in the app.
 */
export type ApprovalCardProps = {
  /** The approval's id — the route decides it. */
  approvalId: string;
  /** The tool the Bot wants to run (null when the server stored none). */
  tool?: string | null;
  /** The exact stored args. */
  args?: unknown;
  /** The Bot that raised the approval (null when the Bot is gone). */
  agentName?: string | null;
  /** A decision is in flight — the buttons wait. */
  busy?: boolean;
  /** A failure to show instead of the approval. */
  error?: string | null;
  /** One decision leaves the card as one request. */
  onDecide: (approvalId: string, decision: 'approve' | 'deny') => void;
  /** Reloads the approval after a failure. */
  onRetry?: () => void;
};

export function ApprovalCard({
  approvalId,
  tool,
  args,
  agentName,
  busy = false,
  error,
  onDecide,
  onRetry,
}: ApprovalCardProps) {
  const who = agentName && agentName.trim().length > 0 ? agentName.trim() : 'The agent';
  const toolName = tool && tool.trim().length > 0 ? tool.trim() : 'a sensitive tool';
  const showArgs = typeof args === 'object' && args !== null;

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <SymbolIcon icon={AlertTriangle} size={18} color={colors.danger} strokeWidth={1.75} />
        <Text style={styles.headerTitle}>Approval required</Text>
      </View>

      {error ? <InlineError message={error} onRetry={onRetry} align="center" /> : null}

      <Text style={styles.body}>{`${who} wants to execute "${toolName}".`}</Text>

      {showArgs ? (
        <View style={styles.argsBox}>
          <Text style={styles.argsText}>{JSON.stringify(args, null, 2)}</Text>
        </View>
      ) : null}

      <View style={styles.actions}>
        <PillButton
          label="Approve"
          onPress={() => onDecide(approvalId, 'approve')}
          variant="primary"
          disabled={busy}
          accessibilityLabel={`Approve ${toolName}`}
        />
        <PillButton
          label="Deny"
          onPress={() => onDecide(approvalId, 'deny')}
          variant="secondary"
          disabled={busy}
          accessibilityLabel={`Deny ${toolName}`}
        />
      </View>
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
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  body: {
    fontSize: 15,
    lineHeight: 20,
    color: colors.textPrimary,
  },
  argsBox: {
    backgroundColor: colors.surfaceRaised,
    borderRadius: radius.tile,
    padding: space.md,
  },
  argsText: {
    fontFamily: 'monospace',
    fontSize: 12,
    lineHeight: 18,
    color: colors.textPrimary,
  },
  actions: {
    flexDirection: 'row',
    gap: space.sm,
    paddingTop: space.xs,
  },
});
