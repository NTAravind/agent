import React, { useCallback, useEffect, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Spinner } from 'heroui-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { LucideIcon } from 'lucide-react-native';
import {
  Activity,
  BookMarked,
  CalendarClock,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Database,
  FolderOpen,
  Layers,
  LayoutDashboard,
  ListTodo,
  LogOut,
  ShieldCheck,
  Sun,
  Users,
} from 'lucide-react-native';
import { SymbolIcon } from '@/components/symbol-icon';

import { AppHeader, useHeaderInset } from '@/components/app-header';
import { ApprovalsBadge } from '@/components/approvals-badge';
import { GroupedCard, HairlineDivider, RoundButton, SectionLabel } from '@/components/design-system';
import { colors, radius, shadow, space } from '@/theme';
import { apiFetchDebug, ApiRequestError } from '@/lib/api';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';
import { useWorkspaceEnabled } from '@/lib/use-workspace-enabled';

/** One row of the More hub. */
type NavItem = {
  title: string;
  subtitle: string;
  icon: LucideIcon;
  route: string;
  /** An optional trailing badge — the approvals count (Phase 6A, step 5). */
  badge?: React.ReactNode;
};

export default function MoreScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { session, isLoading, signOut } = useSession();
  const [health, setHealth] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * Whether the workspace is switched on (Phase 6A, step 6).
   *
   * The hub shows the files entry **only** when the workspace is on — the
   * server decides, and it says so in the answer that lists the files.
   */
  const workspaceEnabled = useWorkspaceEnabled();

  useEffect(() => {
    if (!isLoading && !session) {
      router.replace('/sign-in');
    }
  }, [isLoading, session, router]);

  const checkHealth = useCallback(async () => {
    setChecking(true);
    setError(null);
    setHealth(null);
    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (sessionError || !sessionData.session) {
        throw new ApiRequestError(401, 'unauthorized', 'No active session.');
      }
      const result = await apiFetchDebug('/api/health', {
        // Strip all whitespace incl. newlines — OkHttp (Android) rejects 0x0a
        // in Authorization header values with IllegalArgumentException.
        token: sessionData.session.access_token?.replace(/\s/g, ''),
      });
      if (result.status === 200) {
        setHealth('All systems operational');
      } else {
        setError(`HTTP ${result.status}`);
      }
    } catch (err) {
      setError(err instanceof ApiRequestError ? `${err.code}: ${err.message}` : String(err));
    } finally {
      setChecking(false);
    }
  }, []);

  const headerInset = useHeaderInset();

  if (isLoading) {
    return (
      <View style={styles.loadingContainer}>
        <Spinner size="lg" color="default" />
      </View>
    );
  }

  const email = session?.user.email ?? session?.user.id ?? '';
  const initial = email.slice(0, 2).toUpperCase() || 'FL';

  const NAV_GROUPS: { title: string; items: NavItem[] }[] = [
    {
      title: 'Productivity',
      items: [
        {
          title: 'Today',
          subtitle: 'Agenda, due tasks and quick capture',
          icon: Sun,
          route: '/',
        },
        {
          title: 'Tasks',
          subtitle: 'Lists, subtasks, due dates & priorities',
          icon: ListTodo,
          route: '/tasks',
        },
        {
          title: 'Calendar',
          subtitle: 'Month, week and agenda — with recurrence',
          icon: CalendarDays,
          route: '/calendar',
        },
      ],
    },
    {
      title: 'Bot work',
      items: [
        {
          title: 'Approvals',
          subtitle: 'What your Bots want to do — waiting for you',
          icon: ShieldCheck,
          route: '/approvals',
          badge: <ApprovalsBadge />,
        },
        // The files entry exists only when the workspace is switched on — the
        // server decides, and it says so in the answer that lists the files.
        ...(workspaceEnabled
          ? [
              {
                title: 'Files',
                subtitle: 'What your Bots wrote — and what to keep',
                icon: FolderOpen,
                route: '/workspace/files',
              },
            ]
          : []),
      ],
    },
    {
      title: 'Workspace',
      items: [
        {
          title: 'Canvas',
          subtitle: 'Saved dashboards, metrics & interactive reports',
          icon: LayoutDashboard,
          route: '/canvas',
        },
        {
          title: 'Routines',
          subtitle: 'Scheduled agent runs that post back into their chat',
          icon: CalendarClock,
          route: '/routines',
        },
        {
          title: 'Groups',
          subtitle: 'Multi-agent chats with handoffs and shared context',
          icon: Users,
          route: '/groups',
        },
        {
          title: 'Integrations (MCP)',
          subtitle: 'Connect web search, databases, APIs & tool servers',
          icon: Layers,
          route: '/mcp',
        },
        {
          title: 'Skills',
          subtitle: 'Reusable instruction bundles agents load on demand',
          icon: BookMarked,
          route: '/skills',
        },
        {
          title: 'Agent memory',
          subtitle: 'Durable facts, preferences and decisions',
          icon: Database,
          route: '/memories',
        },
      ],
    },
  ];


  return (
    <View style={styles.screen}>
      <AppHeader
        left={
          <View style={styles.headerAvatar}>
            <Text style={styles.headerAvatarText}>{initial}</Text>
          </View>
        }
        center={
          <Text style={styles.headerTitle}>More</Text>
        }
        right={
          <RoundButton
            icon={LogOut}
            onPress={() => void signOut()}
            accessibilityLabel="Sign out"
          />
        }
      />

      <ScrollView
        contentContainerStyle={{
          paddingTop: headerInset,
          paddingHorizontal: space.lg,
          paddingBottom: insets.bottom + 100,
          gap: space.lg,
        }}
        keyboardShouldPersistTaps="handled"
      >
        {/* User Account Card */}
        <View style={styles.profileCard}>
          <View style={styles.profileAvatar}>
            <Text style={styles.profileAvatarText}>{initial}</Text>
          </View>
          <View style={styles.profileInfo}>
            <Text style={styles.profileTitle}>Connected account</Text>
            <Text numberOfLines={1} style={styles.profileEmail}>
              {email}
            </Text>
          </View>
        </View>

        {/* Navigation Groups */}
        {NAV_GROUPS.map((group) => (
          <View key={group.title}>
            <SectionLabel text={group.title} />
            <GroupedCard>
              {group.items.map((item, index) => {
                return (
                  <React.Fragment key={item.title}>
                    {index > 0 && <HairlineDivider inset={60} />}
                    <Pressable
                      onPress={() => router.push(item.route as never)}
                      accessibilityRole="button"
                      accessibilityLabel={item.title}
                      style={({ pressed }) => [
                        styles.navRow,
                        { opacity: pressed ? 0.6 : 1 },
                      ]}
                    >
                      <View style={styles.tileIcon}>
                        <SymbolIcon icon={item.icon} size={18} color={colors.textPrimary} strokeWidth={1.75} />
                      </View>
                      <View style={styles.navContent}>
                        <Text style={styles.navTitle}>{item.title}</Text>
                        <Text numberOfLines={1} style={styles.navSubtitle}>
                          {item.subtitle}
                        </Text>
                      </View>
                      {item.badge ? (
                        item.badge
                      ) : (
                        <SymbolIcon icon={ChevronRight} size={16} color={colors.textTertiary} strokeWidth={1.75} />
                      )}
                    </Pressable>
                  </React.Fragment>
                );
              })}
            </GroupedCard>
          </View>
        ))}

        {/* Diagnostics */}
        <View>
          <SectionLabel text="System diagnostics" />
          <GroupedCard style={{ padding: space.md, gap: space.sm }}>
            <View style={styles.diagHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.xs }}>
                <SymbolIcon icon={Activity} size={16} color={colors.textSecondary} strokeWidth={1.75} />
                <Text style={styles.diagTitle}>Backend API status</Text>
              </View>
              <Pressable
                onPress={() => void checkHealth()}
                disabled={checking}
                accessibilityRole="button"
                accessibilityLabel="Run API health check"
                style={({ pressed }) => [
                  styles.diagCheckButton,
                  { opacity: pressed ? 0.6 : 1 },
                ]}
              >
                {checking ? (
                  <Spinner size="sm" color="default" />
                ) : (
                  <Text style={styles.diagCheckText}>Run check</Text>
                )}
              </Pressable>
            </View>

            {health ? (
              <View style={styles.diagSuccess}>
                <View style={styles.statusDot} />
                <Text style={styles.diagSuccessText}>{health}</Text>
              </View>
            ) : error ? (
              <View style={styles.diagError}>
                <Text style={styles.diagErrorText}>{error}</Text>
              </View>
            ) : (
              <Text style={styles.diagPlaceholder}>
                Tap &quot;Run check&quot; to test API gateway connectivity.
              </Text>
            )}
          </GroupedCard>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  loadingContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.background,
  },
  headerTitle: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  headerAvatar: {
    width: 44,
    height: 44,
    borderRadius: radius.pill,
    backgroundColor: colors.profileAvatar,
    alignItems: 'center',
    justifyContent: 'center',
    ...shadow.floating,
  },
  headerAvatarText: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '500',
    color: colors.textSecondary,
  },
  profileCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    backgroundColor: colors.surface,
    borderRadius: radius.card,
    padding: space.md,
  },
  profileAvatar: {
    width: 44,
    height: 44,
    borderRadius: radius.pill,
    backgroundColor: colors.profileAvatar,
    alignItems: 'center',
    justifyContent: 'center',
  },
  profileAvatarText: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '500',
    color: colors.textSecondary,
  },
  profileInfo: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  profileTitle: {
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  profileEmail: {
    fontSize: 15,
    lineHeight: 20,
    color: colors.textSecondary,
  },
  navRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: 12,
  },
  tileIcon: {
    width: 36,
    height: 36,
    borderRadius: radius.tile,
    backgroundColor: colors.surfaceRaised,
    alignItems: 'center',
    justifyContent: 'center',
  },
  navContent: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  navTitle: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '400',
    color: colors.textPrimary,
  },
  navSubtitle: {
    fontSize: 17,
    lineHeight: 22,
    color: colors.textSecondary,
  },
  diagHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  diagTitle: {
    fontSize: 15,
    fontWeight: '500',
    color: colors.textPrimary,
  },
  diagCheckButton: {
    minHeight: 44,
    justifyContent: 'center',
    borderRadius: radius.pill,
    backgroundColor: colors.surface,
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  diagCheckText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500',
    color: colors.textPrimary,
  },
  diagSuccess: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: radius.inner,
    backgroundColor: colors.surfaceRaised,
    paddingHorizontal: space.sm,
    paddingVertical: 6,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: radius.pill,
    backgroundColor: colors.success,
  },
  diagSuccessText: {
    fontSize: 13,
    color: colors.success,
    fontWeight: '500',
  },
  diagError: {
    borderRadius: radius.inner,
    backgroundColor: colors.surface,
    paddingHorizontal: space.sm,
    paddingVertical: 6,
  },
  diagErrorText: {
    fontSize: 13,
    color: colors.danger,
  },
  diagPlaceholder: {
    fontSize: 13,
    color: colors.textSecondary,
  },
});
