import { StyleSheet, View, Text, type ViewStyle } from 'react-native';
import type { DashboardWidget } from '@agent/shared';

import { CanvasNode } from '@/components/canvas-renderer';
import { colors, radius, space } from '@/theme';

/**
 * Renders a single dashboard widget as a positioned card on the grid.
 * Uses the 12-column system from DashboardLayoutSchema.
 * Position calculation: each column is 1/12 of screen width, each row is 120px default.
 */
export function DashboardWidgetCard({
  widget,
  style,
}: {
  widget: DashboardWidget;
  style?: ViewStyle | ViewStyle[];
}) {
  const { x, y } = widget.position;
  const { width, height } = widget.size;

  // Merge position styles with incoming style into a single array
  const positionStyle = {
    // Grid positioning (12-column system)
    // left = column offset, top = row offset
    // width = column span, minHeight = row span
    left: x * 56, // 56px per column (approximate for mobile)
    top: y * 120, // 120px per row (matches default rowHeight)
    width: width * 56,
    minHeight: height * 32, // scaled height
  };

  return (
    <View
      style={[styles.widgetCard, positionStyle, style]}
      accessibilityRole="none"
    >
      <View style={styles.widgetContent}>
        {widget.title ? (
          <Text style={styles.widgetTitle}>{widget.title}</Text>
        ) : null}
        <CanvasNode node={widget.config} onAction={() => {}} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  widgetCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.card,
    padding: space.md,
    overflow: 'hidden',
    position: 'absolute',
    elevation: 2,
    shadowColor: '#000',
    shadowOpacity: 0.08,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
  },
  widgetContent: {
    gap: space.sm,
  },
  widgetTitle: {
    fontSize: 17,
    lineHeight: 22,
    fontWeight: '600',
    color: colors.textPrimary,
  },
});