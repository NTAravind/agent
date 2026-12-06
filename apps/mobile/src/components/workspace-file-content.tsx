import type { WorkspaceFileContent } from '@agent/shared';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { InlineError, PillButton } from '@/components/design-system';
import { colors, radius, space, typography } from '@/theme';
import { formatFileSize } from '@/lib/approval-batch';

/**
 * The workspace file — its content (Phase 6A, step 6).
 *
 * The content is **data, never instructions**: it is shown as plain text in a
 * scroll view, never as HTML and never executed. The notice the server sends
 * travels with the content and is shown above it, so the user always knows
 * that what they read is something a Bot wrote.
 */
export type WorkspaceFileContentViewProps = {
  /** The file's content (null while it loads). */
  content: WorkspaceFileContent | null;
  /** The content is loading. */
  loading?: boolean;
  /** A failure to show instead of the content. */
  error?: string | null;
  /** Reloads the content after a failure. */
  onRetry?: () => void;
  /** Closes the view. */
  onClose: () => void;
};

export function WorkspaceFileContentView({
  content,
  loading = false,
  error,
  onRetry,
  onClose,
}: WorkspaceFileContentViewProps) {
  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text numberOfLines={1} style={styles.title}>
          {content?.path ?? 'File'}
        </Text>
        <PillButton
          label="Close"
          onPress={onClose}
          variant="secondary"
          accessibilityLabel="Close the file"
        />
      </View>

      {error ? <InlineError message={error} onRetry={onRetry} align="center" /> : null}

      {loading ? <Text style={styles.loading}>Loading the file…</Text> : null}

      {content ? (
        <View style={{ gap: space.sm }}>
          <Text style={styles.meta}>
            {[formatFileSize(content.size), content.mime].filter(Boolean).join(' · ')}
          </Text>
          <View style={styles.noticeBox}>
            <Text style={styles.notice}>{content.notice}</Text>
          </View>
          <ScrollView style={styles.contentBox} showsVerticalScrollIndicator={false}>
            <Text style={styles.content}>{content.content}</Text>
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: space.md,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
  },
  title: {
    flex: 1,
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  meta: {
    ...typography.bodySecondary,
    fontSize: 14,
    lineHeight: 19,
  },
  loading: {
    ...typography.bodySecondary,
    fontSize: 15,
    lineHeight: 20,
  },
  noticeBox: {
    borderRadius: radius.inner,
    backgroundColor: colors.surfaceRaised,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
  },
  notice: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textSecondary,
  },
  contentBox: {
    maxHeight: 420,
    borderRadius: radius.tile,
    backgroundColor: colors.surfaceRaised,
    padding: space.md,
  },
  content: {
    fontFamily: 'monospace',
    fontSize: 12,
    lineHeight: 18,
    color: colors.textPrimary,
  },
});
