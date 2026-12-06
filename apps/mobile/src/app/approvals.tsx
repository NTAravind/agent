import type { ApprovalsInbox } from '@agent/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Spinner } from 'heroui-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft } from 'lucide-react-native';

import { AppHeader, useHeaderInset } from '@/components/app-header';
import { ApprovalsInboxList } from '@/components/approvals-inbox-list';
import { GroupedCard, InlineError, RoundButton } from '@/components/design-system';
import { colors, radius, space, typography } from '@/theme';
import { fetchApprovalsInbox } from '@/lib/bot-views';
import { decideApprovalBatch, decideSingleApproval } from '@/lib/approvals';
import { sortInboxEntries } from '@/lib/approvals-inbox';
import type { ApprovalBatchDecisionRequest } from '@/lib/approval-batch';
import { useFocusedPoll } from '@/lib/use-focused-poll';

/**
 * The approvals inbox (Phase 6A, step 5).
 *
 * One place where **every** pending approval of the user waits — across all
 * Bots, all runs and all batches. The inbox reaches the **More** hub, which
 * carries the badge count.
 *
 * The rules the screen follows:
 *
 * - a **batch** is one entry, and it opens the **existing** batch card — the
 *   same component the run screen uses, never a fork of it;
 * - a lone approval opens the **existing** single-approval card;
 * - the entries are sorted by **urgency** — the soonest expiry first,
 *   because a forgotten approval is a denial;
 * - every entry says which Bot raised it, which task it belongs to, how long
 *   ago it was raised and how long is left;
 * - a decision leaves through the **existing** routes only, and the list is
 *   read again afterwards — so a decision that landed as `expired` (the TTL
 *   ran out between the render and the tap) shows as expired, never as
 *   approved.
 */

/** How often the inbox re-reads itself while the screen is focused. */
const POLL_MS = 10_000;

export default function ApprovalsScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const headerInset = useHeaderInset();
  const params = useLocalSearchParams<{ agent_id?: string }>();
  const agentId = typeof params.agent_id === 'string' ? params.agent_id : undefined;

  const [inbox, setInbox] = useState<ApprovalsInbox | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** The entry whose decision is in flight. */
  const [busyEntryId, setBusyEntryId] = useState<string | null>(null);
  /** The entry whose approve-all confirmation is open. */
  const [confirmingAllId, setConfirmingAllId] = useState<string | null>(null);
  /** What the last decision really did (the honest notice). */
  const [notice, setNotice] = useState<string | null>(null);
  /** The failure of one entry's decision. */
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const data = await fetchApprovalsInbox({ limit: 20, agent_id: agentId });
      if (!mountedRef.current) return;
      setInbox(data);
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [agentId]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  // The inbox keeps itself fresh while it is focused; the loop stops as soon
  // as another screen covers it.
  useFocusedPoll(load, POLL_MS, true, false);

  /** Decides one batch — the existing route, then a fresh read. */
  const decideBatch = useCallback(
    async (entryId: string, request: ApprovalBatchDecisionRequest) => {
      setBusyEntryId(entryId);
      setDecisionError(null);
      setNotice(null);
      setConfirmingAllId(null);
      try {
        const outcome = await decideApprovalBatch(entryId, request);
        const expired = outcome.batch.items.some((item) => item.status === 'expired');
        setNotice(
          expired
            ? 'That approval had expired — nothing was sent.'
            : 'The decision was recorded.',
        );
        await load();
      } catch (err) {
        setDecisionError(err instanceof Error ? err.message : String(err));
        await load();
      } finally {
        if (mountedRef.current) setBusyEntryId(null);
      }
    },
    [load],
  );

  /** Decides one lone approval — the existing route, then a fresh read. */
  const decideSingle = useCallback(
    async (entryId: string, decision: 'approve' | 'deny') => {
      setBusyEntryId(entryId);
      setDecisionError(null);
      setNotice(null);
      try {
        const outcome = await decideSingleApproval(entryId, decision);
        setNotice(
          outcome.status === 'expired'
            ? 'That approval had expired — nothing was sent.'
            : decision === 'approve'
              ? 'Approved — the Bot may continue.'
              : 'Denied — the Bot will not do it.',
        );
        await load();
      } catch (err) {
        setDecisionError(err instanceof Error ? err.message : String(err));
        await load();
      } finally {
        if (mountedRef.current) setBusyEntryId(null);
      }
    },
    [load],
  );

  const handleBack = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(tabs)/more' as never);
    }
  }, [router]);

  const entries = inbox ? sortInboxEntries(inbox.entries) : [];
  const pending = inbox?.pendingCount ?? 0;

  return (
    <View style={styles.screen}>
      <AppHeader
        left={
          <RoundButton
            icon={ChevronLeft}
            onPress={handleBack}
            accessibilityLabel="Go back"
          />
        }
        center={<Text style={styles.headerTitle}>Approvals</Text>}
      />

      <ScrollView
        contentContainerStyle={{
          paddingTop: headerInset,
          paddingHorizontal: space.lg,
          paddingBottom: insets.bottom + space.xxl,
          gap: space.lg,
        }}
        showsVerticalScrollIndicator={false}
      >
        {error && !inbox ? (
          <InlineError message={error} onRetry={() => void load()} />
        ) : null}

        {decisionError ? <InlineError message={decisionError} /> : null}

        {notice ? (
          <View style={styles.notice}>
            <Text style={styles.noticeText}>{notice}</Text>
          </View>
        ) : null}

        {inbox && pending > 0 ? (
          <Text style={styles.countLine}>
            {pending === 1
              ? '1 approval is waiting for you.'
              : `${pending} approvals are waiting for you.`}
          </Text>
        ) : null}

        {loading && !inbox ? (
          <View style={styles.center}>
            <Spinner size="lg" color="default" />
          </View>
        ) : null}

        {inbox && entries.length === 0 ? (
          <GroupedCard style={{ paddingVertical: space.lg }}>
            <View style={{ alignItems: 'center', gap: space.sm }}>
              <Text style={typography.bodySecondary}>Nothing is waiting for you.</Text>
              <Text style={styles.emptyHint}>
                When a Bot wants to do something that needs your say-so, it waits here.
              </Text>
            </View>
          </GroupedCard>
        ) : null}

        {entries.length > 0 ? (
          <ApprovalsInboxList
            entries={entries}
            busyEntryId={busyEntryId}
            confirmingAllId={confirmingAllId}
            onRequestConfirmAll={(entryId) => setConfirmingAllId(entryId)}
            onCancelConfirmAll={() => setConfirmingAllId(null)}
            onDecideBatch={(entryId, request) => void decideBatch(entryId, request)}
            onDecideSingle={(entryId, decision) => void decideSingle(entryId, decision)}
            onRetry={() => void load()}
          />
        ) : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  headerTitle: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  center: {
    paddingVertical: 64,
    alignItems: 'center',
    justifyContent: 'center',
  },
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
  countLine: {
    fontSize: 15,
    lineHeight: 20,
    color: colors.textSecondary,
    marginBottom: space.xs,
  },
  notice: {
    borderRadius: radius.inner,
    backgroundColor: colors.surfaceRaised,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
  },
  noticeText: {
    fontSize: 15,
    lineHeight: 20,
    color: colors.textPrimary,
  },
  emptyHint: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textTertiary,
    textAlign: 'center',
  },
});
