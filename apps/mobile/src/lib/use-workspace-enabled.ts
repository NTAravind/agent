import { useCallback, useEffect, useRef, useState } from 'react';

import { fetchWorkspaceFiles } from '@/lib/bot-views';
import { useFocusedPoll } from '@/lib/use-focused-poll';

/**
 * Is the workspace switched on? (Phase 6A, step 6)
 *
 * The workspace is **off by default** — the server decides, and it says so
 * in the very answer that lists the files (`enabled: false`). The app asks
 * the server, never its own build flags, so the two can never disagree.
 *
 * The flag is re-read while the screen is focused (once a minute — the
 * workspace rarely switches during a session) and the answer is `null` until
 * the server has spoken: the hub then shows **no** files entry, because an
 * entry that leads to a screen which says "the workspace is switched off" is
 * worse than no entry at all.
 */

/** How often the flag is re-read while the screen is focused. */
const POLL_MS = 60_000;

export function useWorkspaceEnabled(): boolean | null {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const response = await fetchWorkspaceFiles({ limit: 1, offset: 0 });
      if (!mountedRef.current) return;
      setEnabled(response.enabled);
    } catch {
      if (!mountedRef.current) return;
      setEnabled(null);
    }
  }, []);

  useFocusedPoll(load, POLL_MS, true, true);

  return enabled;
}
