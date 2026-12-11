import React, { useState, type ReactNode } from 'react';
import type { AgentSummary } from '@agent/shared';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableWithoutFeedback,
  View,
} from 'react-native';
import {
  ArrowUp,
  Camera,
  Folder,
  Globe,
  Image as ImageIcon,
  Lightbulb,
  ListChecks,
  Mic,
  Pause,
  Plus,
  X,
} from 'lucide-react-native';
import { SymbolIcon } from '@/components/symbol-icon';

import { AgentAvatar } from '@/components/agent-avatar';
import { colors, radius, shadow, space, typography } from '@/theme';
import type { PendingAttachment } from '@/lib/attachments';
import { hapticTap } from '@/lib/haptics';

type Props = {
  value: string;
  onChangeText: (value: string) => void;
  onSend: () => void;
  onAttachImage: () => void | Promise<void>;
  onAttachDocument: () => void | Promise<void>;
  onTakePhoto?: () => void | Promise<void>;
  attachments: PendingAttachment[];
  onRemoveAttachment: (documentId: string) => void;
  isStreaming: boolean;
  disabled?: boolean;
  deepSearchActive?: boolean;
  onToggleDeepSearch?: () => void;
  thinkActive?: boolean;
  onToggleThink?: () => void;
  taskModeActive?: boolean;
  onToggleTaskMode?: () => void;
  mentionMembers?: AgentSummary[];
  showAttachments?: boolean;
  placeholder?: string;
  agentName?: string;
  isTaskActive?: boolean;
  onPause?: () => void | Promise<void>;
  modelPicker?: ReactNode;
};

/**
 * 6.5 Composer conforming strictly to design.md:
 * - Row at the bottom with safe-area padding:
 *   - round + button (44x44, grey `surface`, floating shadow)
 *   - pill text field (grey `surface`, floating shadow, height 52, placeholder "Ask {AgentName}" in textSecondary)
 *   - Right inside the field: small mic button, 36x36 circle, white `surfaceRaised` fill, textSecondary mic icon.
 *     The mic is currently disabled: there is no transcription path yet, so it must not
 *     pretend to record (DESIGN.md 6.5's recording state returns once audio capture lands).
 *   - Round send button, 40x40, primary fill with a white arrow-up icon.
 *   - Task active state: the action button becomes an enabled round pause button (40x40, primary fill, white pause icon) that pauses the active task.
 *   - Popover + menu above button: surfaceRaised, radius 32, floating shadow, rows with 28pt outline icon + label 20/400 ("Attach Image", "Take Photo", "Choose File"). No dividers, 16 vertical padding per row.
 */
export function Composer({
  value,
  onChangeText,
  onSend,
  onAttachImage,
  onAttachDocument,
  onTakePhoto,
  attachments,
  onRemoveAttachment,
  isStreaming,
  disabled = false,
  deepSearchActive = false,
  onToggleDeepSearch,
  thinkActive = false,
  onToggleThink,
  taskModeActive = false,
  onToggleTaskMode,
  mentionMembers = [],
  showAttachments = true,
  placeholder,
  agentName = 'Agent',
  isTaskActive,
  onPause,
  modelPicker,
}: Props) {
  const [uploading, setUploading] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  const isCarryingOutTask = Boolean(isTaskActive ?? isStreaming);
  const hasText = value.trim().length > 0;
  const canSend = hasText && !isCarryingOutTask && !disabled;
  const inputPlaceholder = placeholder ?? `Ask ${agentName}`;
  const showQuickToggles = Boolean(
    onToggleDeepSearch || onToggleThink || onToggleTaskMode,
  );

  const withBusy = async (fn: () => void | Promise<void>) => {
    setUploading(true);
    setMenuOpen(false);
    try {
      await fn();
    } finally {
      setUploading(false);
    }
  };

  /** Mention query match */
  const mentionMatch = value.match(/@([^\s@]*)$/u);
  const mentionQuery = mentionMatch ? mentionMatch[1].toLocaleLowerCase() : null;
  const visibleMentionMembers = mentionMembers.filter((member) =>
    mentionQuery === null
      ? true
      : member.name.toLocaleLowerCase().includes(mentionQuery),
  );

  const insertMention = (name: string) => {
    const partial = value.match(/@([^\s@]*)$/u);
    const base = partial ? value.slice(0, value.length - partial[0].length) : value;
    onChangeText(`${base}@${name} `);
  };

  return (
    <View style={styles.container}>
      {/* 6.5 + Menu Popover */}
      {menuOpen && (
        <Modal
          transparent
          visible={menuOpen}
          animationType="fade"
          onRequestClose={() => setMenuOpen(false)}
        >
          <TouchableWithoutFeedback onPress={() => setMenuOpen(false)}>
            <View style={styles.backdrop}>
              <View style={styles.popoverCard}>
                <Pressable
                  onPress={() => void withBusy(onAttachImage)}
                  accessibilityRole="button"
                  accessibilityLabel="Attach image"
                  style={({ pressed }) => [styles.popoverRow, { opacity: pressed ? 0.6 : 1 }]}
                >
                  <SymbolIcon icon={ImageIcon} size={28} color={colors.textPrimary} strokeWidth={1.5} />
                  <Text style={styles.popoverText}>Attach image</Text>
                </Pressable>

                <Pressable
                  onPress={() => void withBusy(onTakePhoto ?? onAttachImage)}
                  accessibilityRole="button"
                  accessibilityLabel="Take photo"
                  style={({ pressed }) => [styles.popoverRow, { opacity: pressed ? 0.6 : 1 }]}
                >
                  <SymbolIcon icon={Camera} size={28} color={colors.textPrimary} strokeWidth={1.5} />
                  <Text style={styles.popoverText}>Take photo</Text>
                </Pressable>

                <Pressable
                  onPress={() => void withBusy(onAttachDocument)}
                  accessibilityRole="button"
                  accessibilityLabel="Choose file"
                  style={({ pressed }) => [styles.popoverRow, { opacity: pressed ? 0.6 : 1 }]}
                >
                  <SymbolIcon icon={Folder} size={28} color={colors.textPrimary} strokeWidth={1.5} />
                  <Text style={styles.popoverText}>Choose file</Text>
                </Pressable>
              </View>
            </View>
          </TouchableWithoutFeedback>
        </Modal>
      )}

      {/* Attachment Previews */}
      {attachments.length > 0 && (
        <View style={styles.attachmentsRow}>
          {attachments.map((attachment) => (
            <Pressable
              key={attachment.documentId}
              onPress={() => onRemoveAttachment(attachment.documentId)}
              accessibilityRole="button"
              accessibilityLabel={`Remove attachment ${attachment.name}`}
              style={({ pressed }) => [styles.attachmentPill, { opacity: pressed ? 0.6 : 1 }]}
            >
              <Text numberOfLines={1} style={styles.attachmentName}>
                {attachment.name}
              </Text>
              <SymbolIcon icon={X} size={14} color={colors.textSecondary} strokeWidth={2} />
            </Pressable>
          ))}
        </View>
      )}

      {/* Mention Auto-Complete Bar */}
      {mentionMembers.length > 0 && visibleMentionMembers.length > 0 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          style={styles.mentionsScroll}
          contentContainerStyle={{ gap: 8, paddingHorizontal: 4 }}
        >
          {visibleMentionMembers.map((member) => (
            <Pressable
              key={member.name}
              onPress={() => insertMention(member.name)}
              accessibilityRole="button"
              accessibilityLabel={`Mention ${member.name}`}
              style={({ pressed }) => [styles.mentionPill, { opacity: pressed ? 0.6 : 1 }]}
            >
              <AgentAvatar avatar={member.avatar} name={member.name} size={18} />
              <Text style={styles.mentionText}>@{member.name}</Text>
            </Pressable>
          ))}
        </ScrollView>
      )}

      {/* Quick capability toggles */}
      {showQuickToggles ? (
        <View style={styles.quickToggleRow}>
          {[
            {
              key: 'deep-search',
              label: 'DeepSearch',
              Icon: Globe,
              active: deepSearchActive,
              onPress: onToggleDeepSearch,
            },
            {
              key: 'think',
              label: 'Think',
              Icon: Lightbulb,
              active: thinkActive,
              onPress: onToggleThink,
            },
            {
              key: 'task-mode',
              label: 'Task mode',
              Icon: ListChecks,
              active: taskModeActive,
              onPress: onToggleTaskMode,
            },
          ].map(({ key, label, Icon, active, onPress }) => (
            <Pressable
              key={key}
              onPress={onPress}
              disabled={disabled || !onPress}
              accessibilityRole="switch"
              accessibilityLabel={label}
              accessibilityState={{ checked: active, disabled: disabled || !onPress }}
              style={({ pressed }) => [
                styles.quickToggle,
                active ? styles.quickToggleActive : styles.quickToggleInactive,
                { opacity: pressed ? 0.6 : disabled || !onPress ? 0.5 : 1 },
              ]}
            >
              <SymbolIcon
                icon={Icon}
                size={15}
                color={active ? colors.onPrimary : colors.textSecondary}
                strokeWidth={1.75}
              />
              <Text
                numberOfLines={1}
                style={[
                  styles.quickToggleText,
                  { color: active ? colors.onPrimary : colors.textSecondary },
                ]}
              >
                {label}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {/* Main Composer Card */}
      <View style={styles.composerCard}>
        <TextInput
          style={styles.textInput}
          placeholder={inputPlaceholder}
          placeholderTextColor={colors.textSecondary}
          value={value}
          onChangeText={onChangeText}
          editable={!disabled}
          multiline={false}
          returnKeyType="send"
          onSubmitEditing={() => {
            if (canSend) onSend();
          }}
        />

        <View style={styles.composerActions}>
          <View style={styles.composerLeftActions}>
            {showAttachments && (
              <Pressable
                onPress={() => setMenuOpen(!menuOpen)}
                disabled={uploading || disabled}
                accessibilityRole="button"
                accessibilityLabel="Add attachment"
                hitSlop={4}
                style={({ pressed }) => [
                  styles.plusButton,
                  { opacity: pressed ? 0.6 : 1 },
                ]}
              >
                <SymbolIcon icon={Plus} size={18} color={colors.textPrimary} strokeWidth={1.75} />
              </Pressable>
            )}
            {modelPicker}
          </View>

          <View style={styles.composerRightActions}>
            {/* Mic button — disabled until a real transcription path exists */}
            <Pressable
              disabled
              accessibilityRole="button"
              accessibilityLabel="Voice input"
              accessibilityHint="Voice input isn't available yet"
              accessibilityState={{ disabled: true }}
              hitSlop={6}
              style={styles.micButton}
            >
              <SymbolIcon icon={Mic} size={18} color={colors.textSecondary} strokeWidth={1.75} />
            </Pressable>

            {(isCarryingOutTask || hasText) && (
              <Pressable
                onPress={() => {
                  if (isCarryingOutTask) {
                    void onPause?.();
                  } else if (canSend) {
                    hapticTap();
                    onSend();
                  }
                }}
                disabled={!isCarryingOutTask && !canSend}
                accessibilityRole="button"
                accessibilityLabel={isCarryingOutTask ? 'Pause task' : 'Send message'}
                accessibilityHint={isCarryingOutTask ? "Pauses the agent's current task" : 'Sends your message'}
                accessibilityState={{ disabled: !isCarryingOutTask && !canSend }}
                hitSlop={4}
                style={({ pressed }) => [
                  styles.sendButton,
                  { opacity: pressed ? 0.6 : isCarryingOutTask || canSend ? 1 : 0.5 },
                ]}
              >
                {isCarryingOutTask ? (
                  <SymbolIcon icon={Pause} size={16} color={colors.onPrimary} strokeWidth={2.5} />
                ) : (
                  <SymbolIcon icon={ArrowUp} size={18} color={colors.onPrimary} strokeWidth={2.5} />
                )}
              </Pressable>
            )}
          </View>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    width: '100%',
  },
  backdrop: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'flex-end',
    paddingBottom: 80,
    paddingHorizontal: space.lg,
  },
  popoverCard: {
    backgroundColor: colors.surfaceRaised,
    borderRadius: radius.sheet,
    paddingVertical: space.sm,
    paddingHorizontal: space.lg,
    width: 230,
    ...shadow.floating,
  },
  popoverRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingVertical: 16,
  },
  popoverText: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '400',
    color: colors.textPrimary,
  },
  attachmentsRow: {
    marginBottom: space.sm,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: space.sm,
    paddingHorizontal: space.xs,
  },
  attachmentPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.xs,
    backgroundColor: colors.surface,
    borderRadius: radius.pill,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  attachmentName: {
    fontSize: 15,
    lineHeight: 20,
    color: colors.textPrimary,
    maxWidth: 160,
  },
  mentionsScroll: {
    marginBottom: space.sm,
  },
  mentionPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.surface,
    borderRadius: radius.pill,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  mentionText: {
    fontSize: 15,
    color: colors.textPrimary,
    fontWeight: '500',
  },
  quickToggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    marginBottom: space.sm,
  },
  quickToggle: {
    minHeight: 44,
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: radius.pill,
    paddingHorizontal: 10,
  },
  quickToggleActive: {
    backgroundColor: colors.primary,
  },
  quickToggleInactive: {
    backgroundColor: colors.surface,
  },
  quickToggleText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500',
  },
  composerCard: {
    borderRadius: radius.card,
    backgroundColor: colors.surface,
    paddingHorizontal: 14,
    paddingTop: 14,
    paddingBottom: 12,
    gap: 12,
  },
  textInput: {
    fontSize: 17,
    lineHeight: 22,
    color: colors.textPrimary,
    paddingVertical: 0,
    paddingHorizontal: 4,
  },
  composerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.sm,
  },
  composerLeftActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    flex: 1,
    minWidth: 0,
  },
  composerRightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.xs,
    flexShrink: 0,
  },
  plusButton: {
    width: 36,
    height: 36,
    borderRadius: radius.pill,
    backgroundColor: colors.surfaceRaised,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.divider,
    alignItems: 'center',
    justifyContent: 'center',
  },
  micButton: {
    width: 36,
    height: 36,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendButton: {
    width: 36,
    height: 36,
    borderRadius: radius.pill,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
