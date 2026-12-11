import { useCallback, useEffect, useState, useMemo } from 'react';
import {
  FlatList,
  RefreshControl,
  StyleSheet,
  Text,
  View,
  ActivityIndicator,
  Pressable,
  TextInput,
  type ViewStyle,
} from 'react-native';
import { Spinner } from 'heroui-native';
import { useRouter, usePathname } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Plus, LayoutDashboard, RefreshCw } from 'lucide-react-native';

import { AppHeader, useHeaderInset } from '@/components/app-header';
import { reportAppError } from '@/components/error-dialog-provider';
import { InlineError, RoundButton, PillButton, SectionLabel } from '@/components/design-system';
import { DashboardGrid } from '@/components/dashboard-grid';
import { colors, radius, space } from '@/theme';
import {
  listDashboards,
  createDashboard,
  fetchDashboard,
  deleteDashboard,
  restoreDashboardVersion,
  listDashboardVersions,
  type Dashboard,
  type DashboardSummary,
  type DashboardWidget,
} from '@/lib/dashboards';

export default function DashboardScreen() {
  const router = useRouter();
  const pathname = usePathname();
  const insets = useSafeAreaInsets();

  const [dashboardSummaries, setDashboardSummaries] = useState<DashboardSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newDashboardTitle, setNewDashboardTitle] = useState('');

  const headerInset = useHeaderInset();

  const loadDashboards = useCallback(async () => {
    try {
      setError(null);
      const summaries = await listDashboards();
      setDashboardSummaries(summaries);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadDashboards();
  }, [loadDashboards]);

  const handleCreateDashboard = async () => {
    if (!newDashboardTitle.trim()) return;

    try {
      const dashboard = await createDashboard({
        title: newDashboardTitle.trim(),
        description: null,
      });
      setDashboardSummaries((prev) => [dashboard, ...prev]);
      setShowCreateModal(false);
      setNewDashboardTitle('');
    } catch (e) {
      reportAppError(e, { title: 'Could not create dashboard' });
    }
  };

  const handleOpenDashboard = (id: string) => {
    router.push({ pathname: '/dashboards/[id]', params: { id } } as never);
  };

  const handleRefresh = () => {
    setRefreshing(true);
    void loadDashboards();
  };

  const dashboardCount = dashboardSummaries.length;

  return (
    <View style={styles.screen}>
      <AppHeader
        center={
          <View style={styles.headerCenter}>
            <Text style={styles.headerTitle}>Dashboards</Text>
            {dashboardCount > 0 ? (
              <Text style={styles.headerSubtitle}>{dashboardCount} {dashboardCount === 1 ? 'dashboard' : 'dashboards'}</Text>
            ) : null}
          </View>
        }
        right={
          <RoundButton
            icon={Plus}
            onPress={() => setShowCreateModal(true)}
            accessibilityLabel="Create new dashboard"
          />
        }
      />

      <View style={[styles.content, { paddingTop: headerInset }]}>
        {loading ? (
          <View style={styles.center}>
            <Spinner size="lg" color="default" />
          </View>
        ) : error ? (
          <View style={styles.center}>
            <InlineError message={error} onRetry={loadDashboards} />
          </View>
        ) : dashboardSummaries.length === 0 ? (
          <View style={styles.emptyState}>
            <LayoutDashboard size={64} color={colors.textSecondary} />
            <Text style={styles.emptyTitle}>No dashboards yet</Text>
            <Text style={styles.emptyText}>
              Create your first dashboard to get started. Add widgets to display
              data from connected services.
            </Text>
            <Pressable
              onPress={() => setShowCreateModal(true)}
              accessibilityRole="button"
              accessibilityLabel="Create first dashboard"
              style={({ pressed }) => [
                styles.createButton,
                { opacity: pressed ? 0.8 : 1 },
              ]}
            >
              <Plus size={20} color={colors.onPrimary} strokeWidth={2.5} />
              <Text style={styles.createButtonText}>Create dashboard</Text>
            </Pressable>
          </View>
        ) : (
          <FlatList
            data={dashboardSummaries}
            keyExtractor={(item) => item.id}
            renderItem={({ item: dashboard }) => (
              <DashboardCard
                dashboard={dashboard}
                onPress={() => handleOpenDashboard(dashboard.id)}
              />
            )}
            contentContainerStyle={{ gap: space.lg }}
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={handleRefresh}
                tintColor={colors.textPrimary}
              />
            }
            ListEmptyComponent={
              <View style={styles.center}>
                <Text style={styles.emptyText}>No dashboards found.</Text>
              </View>
            }
          />
        )}
      </View>

      {/* Create Dashboard Modal */}
      {showCreateModal ? (
        <View style={styles.modalOverlay}>
          <View style={styles.modal}>
            <Text style={styles.modalTitle}>Create Dashboard</Text>
            <Text style={styles.modalSubtitle}>
              Give your dashboard a name to get started.
            </Text>
            <TextInput
              style={styles.modalInput}
              placeholder="Dashboard name"
              value={newDashboardTitle}
              onChangeText={setNewDashboardTitle}
              onSubmitEditing={handleCreateDashboard}
              autoCapitalize="sentences"
              returnKeyType="done"
            />
            <View style={styles.modalActions}>
              <PillButton
                label="Cancel"
                onPress={() => {
                  setShowCreateModal(false);
                  setNewDashboardTitle('');
                }}
                variant="secondary"
              />
              <PillButton
                label="Create"
                onPress={handleCreateDashboard}
                disabled={!newDashboardTitle.trim()}
              />
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}

function DashboardCard({
  dashboard,
  onPress,
}: {
  dashboard: DashboardSummary;
  onPress: () => void;
}) {
  // DashboardSummary doesn't include widgets; show placeholder or fetch separately
  // For now, just show the title and description
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={dashboard.title}
      style={({ pressed }) => [
        styles.dashboardCard,
        { opacity: pressed ? 0.8 : 1 },
      ]}
    >
      <View style={styles.dashboardCardContent}>
        <View style={styles.dashboardCardHeader}>
          <Text style={styles.dashboardTitle}>{dashboard.title}</Text>
          {dashboard.description ? (
            <Text style={styles.dashboardDescription} numberOfLines={1}>
              {dashboard.description}
            </Text>
          ) : null}
        </View>
        <View style={styles.dashboardFooter}>
          <RefreshCw size={16} color={colors.textSecondary} strokeWidth={1.5} />
        </View>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  headerCenter: {
    alignItems: 'center',
    gap: 2,
  },
  headerTitle: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  headerSubtitle: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textSecondary,
  },
  content: {
    flex: 1,
    gap: space.lg,
    paddingHorizontal: space.lg,
  },
  center: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 200,
  },
  emptyState: {
    alignItems: 'center',
    justifyContent: 'center',
    padding: space.xl,
    gap: space.lg,
  },
  emptyTitle: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  emptyText: {
    fontSize: 15,
    lineHeight: 20,
    color: colors.textSecondary,
    textAlign: 'center',
    maxWidth: 280,
  },
  createButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 12,
    paddingHorizontal: space.lg,
    backgroundColor: colors.primary,
    borderRadius: radius.pill,
  },
  createButtonText: {
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '600',
    color: colors.onPrimary,
  },
  dashboardCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.card,
    padding: space.lg,
    elevation: 2,
    shadowColor: '#000',
    shadowOpacity: 0.08,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
  },
  dashboardCardContent: {
    gap: space.sm,
  },
  dashboardCardHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
  },
  dashboardTitle: {
    fontSize: 18,
    lineHeight: 24,
    fontWeight: '600',
    color: colors.textPrimary,
    flex: 1,
    marginRight: space.sm,
  },
  dashboardDescription: {
    fontSize: 14,
    lineHeight: 20,
    color: colors.textSecondary,
  },
  dashboardFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 4,
  },
  widgetCount: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '500',
    color: colors.textSecondary,
  },
  modalOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(0,0,0,0.5)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: space.lg,
  },
  modal: {
    backgroundColor: colors.surface,
    borderRadius: radius.sheet,
    padding: space.lg * 1.5,
    maxWidth: 400,
    width: '100%',
    gap: space.md,
  },
  modalTitle: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  modalSubtitle: {
    fontSize: 15,
    lineHeight: 20,
    color: colors.textSecondary,
  },
  modalInput: {
    fontSize: 16,
    lineHeight: 22,
    paddingHorizontal: space.md,
    paddingVertical: 12,
    backgroundColor: colors.background,
    borderRadius: radius.pill,
    color: colors.textPrimary,
    fontWeight: '500',
  },
  modalActions: {
    flexDirection: 'row',
    gap: space.sm,
    marginTop: 8,
  },
});