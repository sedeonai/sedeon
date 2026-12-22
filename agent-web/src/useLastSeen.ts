// After a long absence, the changes since are shown in a drawer. On closing, last_seen is set to the response's until, not to the moment of closing — so changes between reading and closing are not missed.
// The heartbeat runs only while visible — if a hidden tab cleared the gap, the drawer would never show.

import { useEffect, useRef, useState } from 'react';
import { getToken } from './auth';

const KEY = 'sedeon.agent.last_seen_at';
const THRESHOLD_MS = 60 * 60 * 1000;
const HEARTBEAT_MS = 5 * 60 * 1000;

function readLastSeen(): number | null {
  const raw = localStorage.getItem(KEY);
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function writeLastSeen(ts: number): void {
  localStorage.setItem(KEY, String(ts));
}

const visible = (): boolean => typeof document === 'undefined' || document.visibilityState === 'visible';

export interface UseLastSeenResult {
  sinceTs: number | null;
  dismiss: (until?: number) => void;
}

export function useLastSeen(): UseLastSeenResult {
  const [sinceTs, setSinceTs] = useState<number | null>(null);
  const openRef = useRef(false);
  openRef.current = sinceTs !== null;

  const check = (): void => {
    if (!getToken()) return;
    const now = Date.now();
    const last = readLastSeen();
    if (last === null) {
      writeLastSeen(now);
      return;
    }
    if (now - last > THRESHOLD_MS) {
      setSinceTs(last);
      // Leave last_seen as it is until dismiss — reopening the drawer shows the same gap.
    } else {
      writeLastSeen(now);
    }
  };

  useEffect(() => {
    if (visible()) check();
    // If the drawer is already open, leave it — there is no need to measure the same gap again. check uses only the setter and localStorage (called once at mount).
    const onVisibility = (): void => { if (visible() && !openRef.current) check(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  useEffect(() => {
    if (sinceTs !== null) return;
    if (!getToken()) return;
    const id = setInterval(() => {
      if (visible()) writeLastSeen(Date.now());
    }, HEARTBEAT_MS);
    return () => clearInterval(id);
  }, [sinceTs]);

  const dismiss = (until?: number): void => {
    writeLastSeen(until ?? Date.now());
    setSinceTs(null);
  };

  return { sinceTs, dismiss };
}
