import { useCallback, useEffect, useState } from 'react';
import {
  ScrollView,
  StyleSheet,
  Text,
  View,
  RefreshControl,
  Pressable,
} from 'react-native';
import { Spinner } from 'heroui-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft, Trash2, History } from 'lucide-react-native';
import type { Dashboard } from '@agent/shared';

import { AppHeader, useHeaderInset } from '@/components/app-header';
import { reportAppError } from '@/components/error-dialog-provider';
import { InlineError, RoundButton, PillButton } from '@/components/design-system';
import { DashboardGrid } from '@/components/dashboard-grid';
import { colors, radius, space } from '@/theme';
import {
  fetchDashboard,
  deleteDashboard,
  restoreDashboardVersion,
} from '@/lib/dashboards';

export default function DashboardDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const headerInset = useHeaderInset();

  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadDashboard = useCallback(async () => {
    if (!id) return;
    try {
      setError(null);
      const data = await fetchDashboard(id);
      setDashboard(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [id]);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  const handleDelete = async () => {
    if (!id || deleting) return;
    try {
      setDeleting(true);
      await deleteDashboard(id);
      router.back();
    } catch (e) {
      reportAppError(e, { title: 'Could not delete dashboard' });
      setDeleting(false);
    }
  };

  const handleRefresh = () => {
    setRefreshing(true);
    void loadDashboard();
  };

  if (loading) {
    return (
      <View style={[styles.screen, styles.center]}>
        <Spinner size="lg" color="default" />
      </View>
    );
  }

  if (error || !dashboard) {
    return (
      <View style={[styles.screen, styles.center]}>
        <InlineError
          message={error ?? 'Dashboard not found'}
          onRetry={loadDashboard}
        />
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <AppHeader
        left={
          <RoundButton
            icon={ChevronLeft}
            onPress={() => router.back()}
            accessibilityLabel="Back"
          />
        }
        center={
          <View style={styles.headerCenter}>
            <Text style={styles.headerTitle} numberOfLines={1}>
              {dashboard.title}
            </Text>
            {dashboard.description ? (
              <Text style={styles.headerSubtitle} numberOfLines={1}>
                {dashboard.description}
              </Text>
            ) : null}
          </View>
        }
        right={
          <RoundButton
            icon={Trash2}
            onPress={handleDelete}
            accessibilityLabel="Delete dashboard"
            variant="secondary"
          />
        }
      />

      <ScrollView
        contentContainerStyle={{
          paddingTop: headerInset,
          paddingBottom: insets.bottom + space.xl,
          alignItems: 'center',
        }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handleRefresh}
            tintColor={colors.textPrimary}
          />
        }
      >
        <DashboardGrid dashboard={dashboard} />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  center: {
    alignItems: 'center',
    justifyContent: 'center',
    padding: space.xl,
  },
  headerCenter: {
    alignItems: 'center',
    maxWidth: 200,
  },
  headerTitle: {
    fontSize: 18,
    lineHeight: 24,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  headerSubtitle: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textSecondary,
  },
});