import { useMemo } from 'react';
import { StyleSheet, View, Text, type ViewStyle } from 'react-native';
import { LayoutDashboard } from 'lucide-react-native';
import type { Dashboard, DashboardWidget } from '@agent/shared';

import { colors, radius, space } from '@/theme';
import { DashboardWidgetCard } from '@/components/dashboard-widget-card';

/**
 * Grid constants for the 12-column system
 */
const COLUMNS = 12;
const COLUMN_WIDTH = 56; // px per column on mobile
const ROW_HEIGHT = 120; // px per row (matches default layout.rowHeight)

/**
 * DashboardGrid renders an interactive widget grid with drag selection.
 * Position widgets on a 12-column grid: each widget spans `width` columns starting at `x`.
 */
export function DashboardGrid({
  dashboard,
  onWidgetPress,
  onWidgetLongPress,
  style,
}: {
  dashboard: Dashboard;
  onWidgetPress?: (widget: DashboardWidget) => void;
  onWidgetLongPress?: (widget: DashboardWidget) => void;
  style?: ViewStyle;
}) {
  const widgets = dashboard.widgets || [];

  // Sort widgets by position for proper rendering order
  const sortedWidgets = useMemo(() => {
    return [...widgets].sort((a, b) => {
      // Sort by y, then by x
      const yDiff = (a.position?.y ?? 0) - (b.position?.y ?? 0);
      if (yDiff !== 0) return yDiff;
      return (a.position?.x ?? 0) - (b.position?.x ?? 0);
    });
  }, [widgets]);

  return (
    <View
      style={[styles.gridContainer, style]}
      accessibilityRole="none"
    >
      {/* Empty state overlay */}
      {widgets.length === 0 ? (
        <View style={styles.emptyState}>
          <LayoutDashboard
            size={48}
            color={colors.textSecondary}
            style={{ marginBottom: space.lg }}
          />
          <Text style={styles.emptyTitle}>No widgets yet</Text>
          <Text style={styles.emptyText}>
            Add widgets to build your dashboard. Widgets display data from
            connected sources.
          </Text>
        </View>
      ) : null}

      {/* Render widgets in sorted order */}
      {sortedWidgets.map((widget) => (
        <DashboardWidgetCard
          key={widget.id ?? `${widget.type}-${widget.position.x}-${widget.position.y}`}
          widget={widget}
          style={[
            {
              left: (widget.position?.x ?? 0) * COLUMN_WIDTH,
              top: (widget.position?.y ?? 0) * ROW_HEIGHT,
              width: (widget.size?.width ?? 3) * COLUMN_WIDTH,
              minHeight: (widget.size?.height ?? 2) * 32,
            },
          ]}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  gridContainer: {
    backgroundColor: colors.background,
    position: 'relative',
    width: COLUMNS * COLUMN_WIDTH,
    height: ROW_HEIGHT * 10,
  },
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: space.xl,
  },
  emptyTitle: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '600',
    color: colors.textPrimary,
    marginBottom: space.sm,
    textAlign: 'center',
  },
  emptyText: {
    fontSize: 15,
    lineHeight: 20,
    color: colors.textSecondary,
    textAlign: 'center',
    maxWidth: 280,
  },
});