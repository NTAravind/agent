import type { WorkTaskDetail } from '@agent/shared';
import { isLiveWorkTaskStatus } from '@agent/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Spinner } from 'heroui-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft } from 'lucide-react-native';

import { AppHeader, useHeaderInset } from '@/components/app-header';
import { InlineError, RoundButton } from '@/components/design-system';
import { TaskDetailView } from '@/components/task-detail';
import { colors, space } from '@/theme';
import { fetchWorkTask } from '@/lib/bot-views';
import { useFocusedPoll } from '@/lib/use-focused-poll';

/**
 * The task detail (Phase 6A, step 4).
 *
 * A **separate route** from the Bot's chat — opening it never mutates the
 * conversation. It shows the tree, the statuses, the result, the calls that
 * were recorded but not run, the files and the attempts; every attempt opens
 * the **existing** run timeline.
 */

/** How often the detail re-reads while the task is live. */
const POLL_MS = 10_000;

export default function WorkTaskScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const headerInset = useHeaderInset();
  const params = useLocalSearchParams<{ id: string }>();
  const taskId = typeof params.id === 'string' ? params.id : '';

  const [detail, setDetail] = useState<WorkTaskDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (!taskId) return;
    try {
      const data = await fetchWorkTask(taskId);
      if (!mountedRef.current) return;
      setDetail(data);
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [taskId]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  // The detail keeps itself fresh while the task is still running.
  const isLive = detail ? isLiveWorkTaskStatus(detail.task.status) : false;
  useFocusedPoll(load, POLL_MS, isLive, false);

  const handleBack = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/agents' as never);
    }
  }, [router]);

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
        center={<Text style={styles.headerTitle}>Task</Text>}
      />

      <ScrollView
        contentContainerStyle={{
          paddingTop: headerInset,
          paddingHorizontal: space.lg,
          paddingBottom: insets.bottom + space.xxl,
          gap: space.md,
        }}
        showsVerticalScrollIndicator={false}
      >
        {error && !detail ? (
          <InlineError message={error} onRetry={() => void load()} />
        ) : null}

        {loading && !detail ? (
          <View style={styles.center}>
            <Spinner size="lg" color="default" />
          </View>
        ) : null}

        {detail ? (
          <TaskDetailView
            detail={detail}
            onOpenRun={(runId) => {
              router.push({ pathname: '/run', params: { id: runId } } as never);
            }}
            onOpenTask={(otherTaskId) => {
              router.push({ pathname: '/work-tasks/[id]', params: { id: otherTaskId } } as never);
            }}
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
});
