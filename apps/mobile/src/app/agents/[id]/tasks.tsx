import type { WorkTaskSummary } from '@agent/shared';
import { isLiveWorkTaskStatus } from '@agent/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { Spinner } from 'heroui-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft } from 'lucide-react-native';

import { AppHeader, useHeaderInset } from '@/components/app-header';
import { InlineError, RoundButton, TextAction } from '@/components/design-system';
import { TaskList } from '@/components/task-list';
import { colors, space } from '@/theme';
import { fetchWorkTasks } from '@/lib/bot-views';
import { useFocusedPoll } from '@/lib/use-focused-poll';

/**
 * The Bot's task history (Phase 6A, step 4).
 *
 * A **separate route** from the Bot's chat: the task history never touches
 * the conversation, and the conversation never touches this screen.
 *
 * The list is the Bot's own tasks (`GET /api/work-tasks?agent_id=…`), paged
 * and polled while a task is still live.
 */

/** How often the list re-reads while a task is live. */
const POLL_MS = 10_000;
/** How many tasks one page holds. */
const PAGE_SIZE = 20;

export default function AgentTasksScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const headerInset = useHeaderInset();
  const params = useLocalSearchParams<{ id: string }>();
  const agentId = typeof params.id === 'string' ? params.id : '';

  const [tasks, setTasks] = useState<WorkTaskSummary[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(
    async (offset: number) => {
      if (!agentId) return;
      try {
        const page = await fetchWorkTasks({
          agent_id: agentId,
          limit: PAGE_SIZE,
          offset,
          root_only: false,
        });
        if (!mountedRef.current) return;
        setTasks((current) => (offset === 0 ? page.tasks : [...current, ...page.tasks]));
        setHasMore(page.hasMore);
        setError(null);
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    },
    [agentId],
  );

  useFocusEffect(
    useCallback(() => {
      void load(0);
    }, [load]),
  );

  // The list keeps itself fresh while a task is still running; it stops as
  // soon as the screen is covered or every task has finished.
  const hasLiveTask = tasks.some((task) => isLiveWorkTaskStatus(task.status));
  useFocusedPoll(() => load(0), POLL_MS, hasLiveTask, false);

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
        center={<Text style={styles.headerTitle}>Tasks</Text>}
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
        {error ? (
          <InlineError message={error} onRetry={() => void load(0)} />
        ) : null}

        {loading && tasks.length === 0 ? (
          <View style={styles.center}>
            <Spinner size="lg" color="default" />
          </View>
        ) : (
          <TaskList
            tasks={tasks}
            onOpenTask={(taskId) => {
              router.push({ pathname: '/work-tasks/[id]', params: { id: taskId } } as never);
            }}
          />
        )}

        {hasMore ? (
          <TextAction
            label="Load more"
            onPress={() => void load(tasks.length)}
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
