import postgres from 'postgres';
import type { DB } from './db.ts';
import { now } from './db.ts';

/** A half-dead socket is alive as far as TCP is concerned — so judge the connection by whether a NOTIFY sent through the main pool comes back to the listener within the deadline. */
export const LISTEN_HEARTBEAT_CHANNEL = 'sedeon_listen_heartbeat';

export interface ListenHealth {
  state: 'connecting' | 'live' | 'lost';
  since: number;
  last_heartbeat_at: number | null;
  reconnects: number;
  last_error: string | null;
}

export interface EventListenOpts {
  sql: DB;
  channels: Record<string, (payload: string) => void>;
  /** Called every time it is (re)attached — signals in the gap may have been lost, so the caller must read again. */
  onListen?: () => void;
  heartbeatMs?: number;
  timeoutMs?: number;
  open?: () => DB;
  log?: (line: string) => void;
}

export interface EventListen {
  health(): ListenHealth;
  stop(): Promise<void>;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 200);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const RETRY_MAX_MS = 30_000;

/** Kept the same as the settings postgres.js uses for listen — if the connection closes through idle · lifetime limits, LISTEN is dropped too. */
function openListenClient(sql: DB): DB {
  const o = sql.options as unknown as Record<string, unknown> & { connection?: Record<string, unknown> };
  return postgres({
    ...o, max: 1, idle_timeout: null, max_lifetime: null, fetch_types: false,
    connection: { ...(o.connection ?? {}), application_name: 'sedeon-listen' },
  } as unknown as postgres.Options<Record<string, postgres.PostgresType>>) as unknown as DB;
}

// postgres.js's listen re-attaches only after the connection closes, and does not retry if re-attaching fails — so a dedicated connection · heartbeat · re-attach are held here.
// Returns even if the first attach fails and keeps re-attaching in the background.
export async function startEventListen(o: EventListenOpts): Promise<EventListen> {
  const log = o.log ?? ((line: string) => console.error(line));
  // A value that is not a positive number would reach setInterval · setTimeout as NaN or 0 and fire them at once.
  const envMs = (name: string, dflt: number): number => {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return dflt;
    const v = Number(raw);
    if (Number.isFinite(v) && v > 0) return v;
    log(`[listen] ${name}=${JSON.stringify(raw)} is not a positive number of milliseconds — using ${dflt}`);
    return dflt;
  };
  const heartbeatMs = o.heartbeatMs ?? envMs('SEDEON_LISTEN_HEARTBEAT_MS', 15_000);
  const timeoutMs = o.timeoutMs ?? envMs('SEDEON_LISTEN_TIMEOUT_MS', 5_000);
  const open = o.open ?? (() => openListenClient(o.sql));
  const tag = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const h: ListenHealth = { state: 'connecting', since: now(), last_heartbeat_at: null, reconnects: 0, last_error: null };
  let client: DB | null = null;
  let stopped = false;
  let seq = 0;
  let awaiting: { n: number; timer: ReturnType<typeof setTimeout> } | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let backoff = 1000;
  let downSince: number | null = null;
  let loggedErr: string | null = null;

  const setState = (state: ListenHealth['state']): void => { if (h.state !== state) { h.state = state; h.since = now(); } };

  const onBeat = (payload: string): void => {
    const i = payload.lastIndexOf(':');
    if (payload.slice(0, i) !== tag) return;                       // heartbeat of another instance
    const n = Number(payload.slice(i + 1));
    if (awaiting && n === awaiting.n) { clearTimeout(awaiting.timer); awaiting = null; }
    h.last_heartbeat_at = now();
  };

  /** The clean shutdown of a half-dead socket may never return — close right away without waiting. */
  const drop = async (graceSec = 0): Promise<void> => {
    const c = client;
    client = null;
    if (awaiting) { clearTimeout(awaiting.timer); awaiting = null; }
    if (c) await Promise.race([c.end({ timeout: graceSec }).catch(() => undefined), sleep(graceSec * 1000 + 1000)]);
  };

  const connect = async (): Promise<boolean> => {
    const c = open();
    client = c;
    // Attach onListen only to the heartbeat channel — the channels are (re)attached together on one connection, so once is enough, and it is called also when postgres.js re-attaches itself.
    const all = Promise.all([
      ...Object.entries(o.channels).map(([ch, fn]) => c.listen(ch, fn)),
      c.listen(LISTEN_HEARTBEAT_CHANNEL, onBeat, () => { if (!stopped) o.onListen?.(); }),
    ]);
    const limit = Math.max(timeoutMs * 2, 10_000);
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([all, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`LISTEN not established in ${limit} ms`)), limit); })]);
      return !stopped && client === c;
    } catch (e) {
      all.catch(() => undefined);
      h.last_error = errText(e);
      if (client === c) await drop();
      return false;
    } finally { if (timer) clearTimeout(timer); }
  };

  const schedule = (ms: number): void => {
    if (stopped || retry) return;
    retry = setTimeout(() => { retry = null; void reconnect(); }, ms);
  };

  const reconnect = async (): Promise<void> => {
    if (stopped) return;
    if (await connect()) {
      const wasDown = downSince;
      downSince = null;
      backoff = 1000;
      setState('live');
      loggedErr = null;
      if (wasDown !== null) {
        h.reconnects += 1;
        log(`[events] LISTEN restored after ${Math.round((now() - wasDown) / 1000)} s`);
      }
      return;
    }
    if (stopped) return;
    if (h.last_error !== loggedErr) { loggedErr = h.last_error; log(`[events] LISTEN reconnect failed (${h.last_error ?? 'unknown'}) — retrying with backoff`); }
    schedule(backoff);
    backoff = Math.min(backoff * 2, RETRY_MAX_MS);
  };

  const lose = async (why: string): Promise<void> => {
    if (stopped || h.state === 'lost') return;
    h.last_error = why;
    downSince = now();
    setState('lost');
    log(`[events] LISTEN lost (${why}) — event streams fall back to the periodic re-read until it is back; reconnecting`);
    await drop();
    schedule(0);
  };

  const beat = setInterval(() => {
    if (stopped || h.state !== 'live' || awaiting || !client) return;   // if a heartbeat is awaited, its deadline decides
    const n = ++seq;
    const timer = setTimeout(() => { if (awaiting?.n === n) { awaiting = null; void lose(`no heartbeat back in ${timeoutMs} ms`); } }, timeoutMs);
    awaiting = { n, timer };
    o.sql`SELECT pg_notify(${LISTEN_HEARTBEAT_CHANNEL}, ${`${tag}:${n}`})`.catch((e: unknown) => {
      // Could not even send (the main pool cannot reach the DB) — the listener cannot be judged. This heartbeat is not counted.
      if (awaiting?.n === n) { clearTimeout(timer); awaiting = null; }
      h.last_error = `heartbeat not sent: ${errText(e)}`;
    });
  }, heartbeatMs);

  if (await connect()) setState('live');
  else if (!stopped) {
    downSince = now();
    setState('lost');
    log(`[events] LISTEN failed (${h.last_error ?? 'unknown'}) — event streams fall back to the periodic re-read; retrying`);
    schedule(backoff);
    backoff = Math.min(backoff * 2, RETRY_MAX_MS);
  }

  return {
    health: () => ({ ...h }),
    async stop() {
      stopped = true;
      clearInterval(beat);
      if (retry) { clearTimeout(retry); retry = null; }
      await drop(1);
    },
  };
}
