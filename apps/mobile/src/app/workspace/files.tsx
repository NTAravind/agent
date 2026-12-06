import type { WorkspaceFile, WorkspaceFileContent } from '@agent/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Modal, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Spinner } from 'heroui-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft } from 'lucide-react-native';

import { AppHeader, useHeaderInset } from '@/components/app-header';
import { GroupedCard, InlineError, RoundButton } from '@/components/design-system';
import { WorkspaceFileContentView } from '@/components/workspace-file-content';
import { WorkspaceFilesList } from '@/components/workspace-files-list';
import { colors, space, typography } from '@/theme';
import { deleteWorkspaceFile, fetchWorkspaceFileContent, fetchWorkspaceFiles } from '@/lib/bot-views';
import { canShowAsText } from '@/lib/workspace-files';
import { useFocusedPoll } from '@/lib/use-focused-poll';

/**
 * The workspace files (Phase 6A, step 6).
 *
 * The screen shows what the Bots wrote: the files that wait for a review and
 * the files that were kept. It is visible **only when the workspace is
 * switched on** — when the server says the workspace is off, the screen says
 * so instead of showing an empty list that would look like "the Bot wrote
 * nothing".
 *
 * The rules the screen follows:
 *
 * - a file's content is shown as **plain text** — never HTML, never executed;
 * - a file whose media type is not text-like is shown as **metadata only**;
 * - deleting a file asks first, and only the confirmed delete reaches the
 *   server;
 * - the quota is shown, so the user sees what the workspace costs.
 */

/** How often the screen re-reads the files while it is focused. */
const POLL_MS = 15_000;

export default function WorkspaceFilesScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const headerInset = useHeaderInset();
  const params = useLocalSearchParams<{ agent_id?: string }>();
  const agentId = typeof params.agent_id === 'string' ? params.agent_id : undefined;

  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [usedBytes, setUsedBytes] = useState(0);
  const [quotaBytes, setQuotaBytes] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** The file whose delete is being confirmed. */
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  /** The file that is open (its content is loaded). */
  const [openFile, setOpenFile] = useState<WorkspaceFile | null>(null);
  const [content, setContent] = useState<WorkspaceFileContent | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const response = await fetchWorkspaceFiles({ limit: 50, offset: 0 });
      if (!mountedRef.current) return;
      setEnabled(response.enabled);
      setFiles(response.files);
      setUsedBytes(response.usedBytes);
      setQuotaBytes(response.quotaBytes);
      setHasMore(response.hasMore);
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  useFocusedPoll(load, POLL_MS, true, false);

  /** Opens a file — its content, when it may be shown as text. */
  const openFileContent = useCallback(async (file: WorkspaceFile) => {
    setOpenFile(file);
    setContent(null);
    setContentError(null);

    // A file that may not be shown as text is **metadata only** — the app
    // never asks for its content.
    if (!canShowAsText(file)) {
      setContentError(
        `This is a ${file.mime} — it cannot be shown as text, so only its details are shown.`,
      );
      return;
    }

    setContentLoading(true);
    try {
      const next = await fetchWorkspaceFileContent(file.id);
      if (!mountedRef.current) return;
      setContent(next);
    } catch (err) {
      if (!mountedRef.current) return;
      setContentError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setContentLoading(false);
    }
  }, []);

  const closeFile = useCallback(() => {
    setOpenFile(null);
    setContent(null);
    setContentError(null);
    setContentLoading(false);
  }, []);

  /** Deletes the file the user confirmed. */
  const confirmDelete = useCallback(
    async (file: WorkspaceFile) => {
      setConfirmingDeleteId(null);
      try {
        await deleteWorkspaceFile(file.id);
        await load();
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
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

  const openApprovals = useCallback(() => {
    router.push({ pathname: '/approvals', params: agentId ? { agent_id: agentId } : {} } as never);
  }, [router, agentId]);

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
        center={<Text style={styles.headerTitle}>Files</Text>}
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
        {error ? <InlineError message={error} onRetry={() => void load()} /> : null}

        {loading && enabled === null ? (
          <View style={styles.center}>
            <Spinner size="lg" color="default" />
          </View>
        ) : null}

        {enabled === false ? (
          <GroupedCard style={{ paddingVertical: space.lg, gap: space.xs }}>
            <Text style={typography.body}>The workspace is switched off.</Text>
            <Text style={styles.hint}>
              No file can be written or read while it is off — there is nothing to show here.
            </Text>
          </GroupedCard>
        ) : null}

        {enabled === true ? (
          <WorkspaceFilesList
            files={files}
            usedBytes={usedBytes}
            quotaBytes={quotaBytes}
            confirmingDeleteId={confirmingDeleteId}
            onOpenFile={(file) => void openFileContent(file)}
            onRequestDelete={(file) => setConfirmingDeleteId(file.id)}
            onCancelDelete={() => setConfirmingDeleteId(null)}
            onConfirmDelete={(file) => void confirmDelete(file)}
            onOpenApprovals={openApprovals}
          />
        ) : null}

        {enabled === true && !loading && files.length === 0 ? (
          <GroupedCard style={{ paddingVertical: space.lg }}>
            <Text style={typography.bodySecondary}>
              No files yet — your Bots have not written anything.
            </Text>
          </GroupedCard>
        ) : null}

        {hasMore ? (
          <Text style={styles.hint}>More files are waiting — open the workspace again to see them.</Text>
        ) : null}
      </ScrollView>

      {/* The file's content — plain text, as data. */}
      <Modal
        visible={openFile !== null}
        transparent
        animationType="slide"
        onRequestClose={closeFile}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <ScrollView contentContainerStyle={{ gap: space.md }}>
              <WorkspaceFileContentView
                content={content}
                loading={contentLoading}
                error={contentError}
                onRetry={openFile ? () => void openFileContent(openFile) : undefined}
                onClose={closeFile}
              />
            </ScrollView>
          </View>
        </View>
      </Modal>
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
  hint: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textSecondary,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.35)',
    justifyContent: 'flex-end',
  },
  modalCard: {
    backgroundColor: colors.background,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    padding: space.lg,
    paddingBottom: space.xxl,
    maxHeight: '85%',
  },
});
