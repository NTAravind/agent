import { useCallback, useEffect, useRef, useState } from 'react';

import { ApprovalsBadgeView } from '@/components/approvals-badge-view';
import { fetchApprovalsInbox } from '@/lib/bot-views';
import { useFocusedPoll } from '@/lib/use-focused-poll';

/**
 * The approvals badge (Phase 6A, step 5).
 *
 * The More hub shows how many approvals wait for the user. The count comes
 * from the **same** inbox route the inbox screen reads — the badge never
 * keeps its own counter, so it can never drift from the truth.
 *
 * The badge polls while the More hub is focused (10 s) and stops as soon as
 * another screen covers it. A failure hides the badge: a count that cannot be
 * read is no count at all, and a wrong "0" would say "nothing waits" when
 * something does.
 */

/** How often the badge re-reads the count while the hub is focused. */
const POLL_MS = 10_000;

export function ApprovalsBadge() {
  const [count, setCount] = useState<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      // One entry is enough — the response carries the true total.
      const inbox = await fetchApprovalsInbox({ limit: 1 });
      if (!mountedRef.current) return;
      setCount(inbox.pendingCount);
    } catch {
      if (!mountedRef.current) return;
      setCount(null);
    }
  }, []);

  useFocusedPoll(load, POLL_MS, true, true);

  return <ApprovalsBadgeView count={count} />;
}
