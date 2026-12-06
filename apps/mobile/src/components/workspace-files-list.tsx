import type { WorkspaceFile } from '@agent/shared';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { GroupedCard, HairlineDivider, PillButton, SectionLabel } from '@/components/design-system';
import { colors, radius, space, typography } from '@/theme';
import { formatFileSize } from '@/lib/approval-batch';
import { workspaceFileStatusLabel } from '@/lib/workspace-status';
import {
  canShowAsText,
  fileAge,
  fileExpiry,
  fileName,
  quotaLine,
} from '@/lib/workspace-files';

/**
 * The workspace files — the list (Phase 6A, step 6).
 *
 * The list shows what the Bots wrote: the files that wait for a review and
 * the files that were kept. Every row says the name, the size, the Bot that
 * wrote it, how long ago it was written, when it is thrown away and what it
 * is for.
 *
 * The rules the rows follow:
 *
 * - a file that may **not** be shown as text (its media type says so) is
 *   shown as **metadata only** — the app never asks for its content;
 * - deleting a file asks first, and only the confirmed delete reaches the
 *   server;
 * - the quota is shown, so the user can see what the workspace costs.
 */
export type WorkspaceFilesListProps = {
  /** The caller's files (the screen splits them into the two sections). */
  files: WorkspaceFile[];
  /** The bytes the workspace occupies. */
  usedBytes: number;
  /** The bytes the workspace may occupy. */
  quotaBytes: number;
  /** The file whose delete is being confirmed. */
  confirmingDeleteId?: string | null;
  /** Opens a file (its content). */
  onOpenFile?: (file: WorkspaceFile) => void;
  /** Asks for the delete to be confirmed. */
  onRequestDelete?: (file: WorkspaceFile) => void;
  /** Closes the confirmation. */
  onCancelDelete?: () => void;
  /** The confirmed delete. */
  onConfirmDelete?: (file: WorkspaceFile) => void;
  /** Opens the approvals inbox — where the pending Review Files batch waits. */
  onOpenApprovals?: () => void;
};

export function WorkspaceFilesList({
  files,
  usedBytes,
  quotaBytes,
  confirmingDeleteId = null,
  onOpenFile,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onOpenApprovals,
}: WorkspaceFilesListProps) {
  const pending = files.filter((file) => file.status === 'pending_review');
  const kept = files.filter((file) => file.status === 'kept');

  return (
    <View style={{ gap: space.xl }}>
      <View>
        <SectionLabel text="Workspace" />
        <GroupedCard style={{ paddingVertical: space.md }}>
          <Text style={styles.quota}>{quotaLine(usedBytes, quotaBytes)}</Text>
        </GroupedCard>
      </View>

      {pending.length > 0 ? (
        <View>
          <SectionLabel text="Waiting for your review" />
          <GroupedCard>
            {pending.map((file, index) => (
              <View key={file.id}>
                {index > 0 ? <HairlineDivider inset={0} /> : null}
                <WorkspaceFileRow
                  file={file}
                  confirming={confirmingDeleteId === file.id}
                  onOpenFile={onOpenFile}
                  onRequestDelete={onRequestDelete}
                  onCancelDelete={onCancelDelete}
                  onConfirmDelete={onConfirmDelete}
                />
              </View>
            ))}
          </GroupedCard>
          {onOpenApprovals ? (
            <View style={{ marginTop: space.sm, paddingHorizontal: space.lg, gap: space.sm }}>
              <Text style={styles.hint}>
                These files are also on the Review Files card in the approvals inbox.
              </Text>
              <PillButton
                label="Open the approvals inbox"
                onPress={onOpenApprovals}
                variant="secondary"
                accessibilityLabel="Open the approvals inbox"
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {kept.length > 0 ? (
        <View>
          <SectionLabel text="Kept" />
          <GroupedCard>
            {kept.map((file, index) => (
              <View key={file.id}>
                {index > 0 ? <HairlineDivider inset={0} /> : null}
                <WorkspaceFileRow
                  file={file}
                  confirming={confirmingDeleteId === file.id}
                  onOpenFile={onOpenFile}
                  onRequestDelete={onRequestDelete}
                  onCancelDelete={onCancelDelete}
                  onConfirmDelete={onConfirmDelete}
                />
              </View>
            ))}
          </GroupedCard>
        </View>
      ) : null}
    </View>
  );
}

/**
 * The notice of a workspace that is switched off (Phase 6A, step 6).
 *
 * The workspace is off by default and the **server** decides. When it is off
 * the screen says so — it never shows an empty list, which would read as
 * "your Bots wrote nothing".
 */
export function WorkspaceDisabledNotice() {
  return (
    <GroupedCard style={{ paddingVertical: space.lg, gap: space.xs }}>
      <Text style={typography.body}>The workspace is switched off.</Text>
      <Text style={styles.hint}>
        No file can be written or read while it is off — there is nothing to show here.
      </Text>
    </GroupedCard>
  );
}

/** One file of the list. */
function WorkspaceFileRow({
  file,
  confirming,
  onOpenFile,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
}: {
  file: WorkspaceFile;
  confirming: boolean;
  onOpenFile?: (file: WorkspaceFile) => void;
  onRequestDelete?: (file: WorkspaceFile) => void;
  onCancelDelete?: () => void;
  onConfirmDelete?: (file: WorkspaceFile) => void;
}) {
  const name = fileName(file.path);
  const meta = [
    formatFileSize(file.size),
    file.authorName ? `written by ${file.authorName}` : null,
    fileAge(file),
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <View style={styles.row}>
      <Pressable
        onPress={() => onOpenFile?.(file)}
        disabled={!onOpenFile}
        accessibilityRole="button"
        accessibilityLabel={name}
        accessibilityHint="Opens the file"
        style={({ pressed }) => ({ opacity: pressed && onOpenFile ? 0.6 : 1 })}
      >
        <View style={styles.rowTop}>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text numberOfLines={2} style={styles.name}>
              {name}
            </Text>
            <Text numberOfLines={1} style={styles.meta}>
              {meta}
            </Text>
          </View>
          <Text style={styles.status}>{workspaceFileStatusLabel(file.status)}</Text>
        </View>
      </Pressable>

      {file.description ? <Text style={styles.description}>{file.description}</Text> : null}
      <Text style={styles.expiry}>{fileExpiry(file)}</Text>

      {!canShowAsText(file) ? (
        <Text style={styles.hint}>
          {`This is a ${file.mime} — it cannot be shown as text, so only its details are shown.`}
        </Text>
      ) : null}

      {confirming ? (
        <View style={styles.confirmBlock}>
          <Text style={styles.confirmText}>{`Delete ${name}?`}</Text>
          <Text style={styles.hint}>
            The file is thrown away. It frees your quota and cannot be undone.
          </Text>
          <View style={styles.confirmActions}>
            <PillButton
              label="Delete file"
              onPress={() => onConfirmDelete?.(file)}
              variant="primary"
              accessibilityLabel={`Confirm deleting ${name}`}
            />
            <PillButton
              label="Cancel"
              onPress={() => onCancelDelete?.()}
              variant="secondary"
              accessibilityLabel="Cancel deleting the file"
            />
          </View>
        </View>
      ) : (
        <View style={styles.rowActions}>
          <PillButton
            label="Delete"
            onPress={() => onRequestDelete?.(file)}
            variant="secondary"
            accessibilityLabel={`Delete ${name}`}
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  quota: {
    ...typography.bodySecondary,
    fontSize: 15,
    lineHeight: 20,
  },
  row: {
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
    gap: space.xs,
  },
  rowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
  },
  name: {
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '500',
    color: colors.textPrimary,
  },
  meta: {
    fontSize: 14,
    lineHeight: 19,
    color: colors.textSecondary,
  },
  status: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500',
    color: colors.textSecondary,
  },
  description: {
    fontSize: 14,
    lineHeight: 19,
    color: colors.textPrimary,
  },
  expiry: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textTertiary,
  },
  hint: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textSecondary,
  },
  rowActions: {
    flexDirection: 'row',
    gap: space.sm,
    paddingTop: space.xs,
  },
  confirmBlock: {
    gap: space.sm,
    paddingTop: space.sm,
    backgroundColor: colors.surfaceRaised,
    borderRadius: radius.tile,
    padding: space.md,
  },
  confirmText: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  confirmActions: {
    flexDirection: 'row',
    gap: space.sm,
  },
});
