import { Text, View } from 'react-native';

import { colors, radius } from '@/theme';

/**
 * The approvals badge — the view (Phase 6A, step 5).
 *
 * The count is the number of approvals that wait for the user. The view is
 * **pure** on purpose: the count comes from the server's inbox route and the
 * screen owns the polling, so the badge itself is only the number.
 *
 * A count of zero shows **nothing** — an empty pill would look like a broken
 * badge — and a count the server could not read shows nothing either: a
 * wrong "0" would say "nothing waits" while something does.
 */
export function ApprovalsBadgeView({ count }: { count: number | null }) {
  if (count === null || count <= 0) return null;

  return (
    <View
      style={{
        minWidth: 22,
        height: 22,
        borderRadius: radius.pill,
        backgroundColor: colors.danger,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 6,
      }}
    >
      <Text
        style={{
          fontSize: 13,
          lineHeight: 18,
          fontWeight: '600',
          color: colors.background,
          fontVariant: ['tabular-nums'],
        }}
      >
        {count > 99 ? '99+' : count}
      </Text>
    </View>
  );
}
