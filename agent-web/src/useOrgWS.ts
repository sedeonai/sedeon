// Receives other users' changes by WS push and invalidates the screen's queries — connects only when there is a token and reconnects with exponential backoff.

import { useEffect, useRef } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { decodeTokenClaims, getToken } from './auth';

/** Same strings as src/ws-auth.ts: the token travels as a subprotocol, never in the URL (URLs end up in proxy and access logs), and the server answers with WS_PROTOCOL. */
const WS_PROTOCOL = 'sedeon';
const WS_BEARER_PREFIX = 'sedeon.bearer.';

interface OrgPushPayload {
  type: 'org_context_updated';
  kind: string;
  ts: number;
  to?: string[];
}
interface MeetingPushPayload {
  type: 'meeting';
  event?: string;
  meeting_id?: string;
}

/** A periodic refetch that covers writes a push does not reach (other processes) — it stops when the window is hidden (the default). */
export const LIVE_QUERY = { refetchInterval: 30_000, refetchOnWindowFocus: true } as const;

export const BADGE_KEYS: readonly QueryKey[] = [
  ['urgent-reports'],
  ['tasks-awaiting-acceptance'],
  ['suspension-review'],
  ['challenges'],
  ['pending-canon'],
  ['canon-review-queue'],
  ['dimensions'],
  ['kr-claims-open'],
  ['planning-obj-proposals'],
  ['planning-kr-proposals'],
  ['resolutions'],
  ['packs'],
];

/** Invalidate once even when pushes arrive in a burst (a batch of messages) — so a refetch in progress is not cut off repeatedly. */
const FLUSH_MS = 800;

export function useOrgWS(): void {
  const qc = useQueryClient();
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const pending = new Map<string, QueryKey>();
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const invalidate = (keys: readonly QueryKey[]): void => {
      for (const k of keys) pending.set(JSON.stringify(k), k);
      if (flushTimer) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        const batch = [...pending.values()];
        pending.clear();
        for (const k of batch) void qc.invalidateQueries({ queryKey: k });
      }, FLUSH_MS);
    };

    const connect = (): void => {
      if (cancelled) return;
      const token = getToken();
      if (!token) return;
      // The server refuses the upgrade of an expired token with 401 — reconnecting gets the same 401 and the backoff only fills the browser console, so an expired token neither connects nor reconnects.
      const claims = decodeTokenClaims(token);
      const exp = claims?.exp;
      if (exp !== undefined && exp * 1000 <= Date.now()) return;
      const me = claims?.sub;

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${window.location.host}/ws`;
      let ws: WebSocket;
      try {
        ws = new WebSocket(url, [WS_PROTOCOL, `${WS_BEARER_PREFIX}${token}`]);
      } catch {
        scheduleReconnect();
        return;
      }
      wsRef.current = ws;

      ws.onopen = (): void => {
        reconnectAttemptRef.current = 0;
      };
      ws.onmessage = (ev: MessageEvent<string>): void => {
        let payload: OrgPushPayload | MeetingPushPayload | undefined;
        try {
          payload = JSON.parse(ev.data) as OrgPushPayload | MeetingPushPayload;
        } catch {
          return;
        }
        if (!payload) return;
        // The body is not used — go by the id and read again. Without meeting_id, all open meetings.
        if (payload.type === 'meeting') {
          invalidate([['meetings'], payload.meeting_id ? ['meeting', payload.meeting_id] : ['meeting']]);
          return;
        }
        if (payload.type !== 'org_context_updated') return;
        // Badges are re-read whatever the push kind — matching kinds per badge would miss again whenever the server emits a new kind.
        invalidate(BADGE_KEYS);
        if (payload.kind === 'inbox') {
          // If the recipient is known, read only what came to me; if not (old server), read again.
          if (!payload.to || !me || payload.to.includes(me)) invalidate([['my-inbox'], ['message']]);
          return;
        }
        // BADGE_KEYS already covers the resolution push.
        if (payload.kind === 'resolution') return;
        // Other governance changes (canon, plans, packs) invalidate the org-context family of keys.
        invalidate([['org-context'], ['planning-reviews'], ['planning-memory'], ['routing-health'], ['changelog']]);
      };
      ws.onerror = (): void => {
      };
      ws.onclose = (): void => {
        wsRef.current = null;
        if (!cancelled) scheduleReconnect();
      };
    };

    const scheduleReconnect = (): void => {
      if (cancelled) return;
      reconnectAttemptRef.current += 1;
      const delay = Math.min(30_000, 1000 * Math.pow(2, reconnectAttemptRef.current - 1));
      reconnectTimerRef.current = setTimeout(connect, delay);
    };

    connect();

    return (): void => {
      cancelled = true;
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (wsRef.current) {
        try { wsRef.current.close(); } catch { }
        wsRef.current = null;
      }
    };
  }, [qc]);
}
