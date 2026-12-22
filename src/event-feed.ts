import { now } from './db.ts';

export interface FeedEvent {
  seq: number; kind: string; line: string; source_kind: string; source_id: string; group_key: string; urgent: boolean; created_at: number;
  /** Time when an event delayed by the cascade limit is released — events sit in the buffer in order, but whoever is waiting is not woken before then. */
  release_at?: number | null;
}

export const released = (e: Pick<FeedEvent, 'release_at'>, t: number = now()): boolean => e.release_at == null || e.release_at <= t;
export interface FeedState {
  summary: { note: string; reason?: string; resync: boolean; at: number } | null;
  denied: string | null;
  connected: boolean;
  /** A 409 does not stop; keep reattaching — if the holding runner dies it is caught when the lease ends. How long to wait is decided by the consumer. */
  conflict: { since: number; message: string } | null;
}

const BUFFER_MAX = 1000;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class EventFeed {
  private buffer: FeedEvent[] = [];
  private lastSeq = 0;
  private waiters = new Set<() => void>();
  private running = false;
  private stopped = false;
  private abort: AbortController | null = null;
  private backoffMs = 1000;
  /** Overflowing events are dropped and the count is kept — events are only hints and the inbox is the truth, so reading again suffices. */
  dropped = 0;
  state: FeedState = { summary: null, denied: null, connected: false, conflict: null };

  constructor(private readonly o: {
    apiUrl: string;
    /** A function is read again on every attach — a session on the server's HTTP entrance hands in the newest token its client sent. */
    token: string | (() => string | null);
    consumer: string; holder?: string; startAfter?: number; startAtCursor?: boolean;
    fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
    /** The token is replaced while the feed runs (its client refreshes it) — a close for expiry waits for a newer token and reattaches after the last event instead of stopping. Revocation, cutoff, suspension and isolation still stop it. */
    refreshable?: boolean;
  }) {
    if (o.startAfter !== undefined && o.startAfter >= 0) { this.lastSeq = o.startAfter; this.sendStart = true; }
  }
  /** The token the stream was last attached with, and the one a refreshable feed saw expire — it waits for a different one before attaching again. */
  private attachedWith: string | null = null;
  private expiredToken: string | null = null;
  private tokenWake: (() => void) | null = null;
  /** Last-Event-ID 0 and absent differ — 0 means 'from the start', and when absent the server starts 'from now'. */
  private sendStart = false;

  start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    this.abort?.abort();
    this.tokenChanged();
    this.wake();
  }

  /** Call when the token source holds a newer token — a refreshable feed waiting after an expiry attaches again at once (otherwise it looks every 5 s). */
  tokenChanged(): void { const w = this.tokenWake; this.tokenWake = null; w?.(); }

  private currentToken(): string | null {
    return typeof this.o.token === 'function' ? this.o.token() : this.o.token;
  }

  /** A refreshable feed waits, without spinning, until its source holds a token that has not expired on it. */
  private async usableToken(): Promise<string | null> {
    for (;;) {
      if (this.stopped) return null;
      const t = this.currentToken();
      if (!this.o.refreshable || (t && t !== this.expiredToken)) return t;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { this.tokenWake = null; resolve(); }, 5_000);
        this.tokenWake = () => { clearTimeout(timer); resolve(); };
      });
    }
  }

  pending(after: number): FeedEvent[] {
    return this.buffer.filter((e) => e.seq > after);
  }

  get last(): number { return this.lastSeq; }

  async waitFor(after: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const ready = (): boolean => this.pending(after).some((e) => released(e)) || this.stopped;
    if (ready() || timeoutMs <= 0) return;
    const deadline = now() + timeoutMs;
    await new Promise<void>((resolve) => {
      let done = false;
      let recheck: ReturnType<typeof setTimeout> | null = null;
      const finish = (): void => {
        if (done) return; done = true; clearTimeout(timer); if (recheck) clearTimeout(recheck);
        this.waiters.delete(check); signal?.removeEventListener('abort', finish); resolve();
      };
      const armRelease = (): void => {
        if (recheck) { clearTimeout(recheck); recheck = null; }
        const next = Math.min(...this.pending(after).filter((e) => !released(e)).map((e) => e.release_at as number));
        if (Number.isFinite(next)) recheck = setTimeout(check, Math.max(0, Math.min(next, deadline) - now()) + 5);
      };
      const check = (): void => { if (ready()) finish(); else armRelease(); };
      const timer = setTimeout(finish, timeoutMs);
      this.waiters.add(check);
      signal?.addEventListener('abort', finish);
      armRelease();
    });
  }

  private wake(): void { for (const w of [...this.waiters]) w(); }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      const token = await this.usableToken();
      if (this.stopped) break;
      try {
        await this.connectOnce(token ?? '');
      } catch { /* back off below */ }
      this.state.connected = false;
      if (this.stopped) break;
      await sleep(this.backoffMs * (0.5 + Math.random()));
      this.backoffMs = Math.min(this.backoffMs * 2, 60_000);
    }
    this.running = false;
  }

  private async connectOnce(token: string): Promise<void> {
    const ac = new AbortController();
    this.abort = ac;
    this.attachedWith = token;
    const f = this.o.fetchImpl ?? ((url: string, init: RequestInit) => fetch(url, init));
    const base = this.o.apiUrl.replace(/\/$/, '');
    const refuse = async (res: Response): Promise<void> => {
      const body = await res.text().catch(() => '');
      // An expired token only pauses a refreshable feed — the client's next request brings a newer one.
      if (this.o.refreshable && res.status === 401 && /\bexpired\b/.test(body)) { this.expiredToken = token; throw new Error('event stream: token expired — waiting for a newer one'); }
      this.state.denied = `event stream refused (${res.status}): ${body.slice(0, 200)}`;
      this.stopped = true;
      this.wake();
    };
    if (this.o.startAtCursor && !this.sendStart && this.lastSeq === 0) {
      // If the cursor cannot be read, back off instead of attaching — attaching 'from now' would keep events that arrived meanwhile from reaching events.wait.
      const cr = await f(`${base}/api/events/cursor?consumer=${encodeURIComponent(this.o.consumer)}`, {
        headers: { authorization: `Bearer ${token}` }, signal: ac.signal,
      });
      if (cr.status === 401 || cr.status === 403) return refuse(cr);
      if (!cr.ok) throw new Error(`event stream: cursor HTTP ${cr.status}`);
      const n = Number((await cr.json() as { last_returned_seq?: unknown }).last_returned_seq ?? 0);
      this.lastSeq = Number.isInteger(n) && n > 0 ? n : 0;
      this.sendStart = true;
    }
    const res = await f(`${base}/api/events/stream?consumer=${encodeURIComponent(this.o.consumer)}${this.o.holder ? `&holder=${encodeURIComponent(this.o.holder)}` : ''}`, {
      headers: {
        authorization: `Bearer ${token}`, accept: 'text/event-stream',
        ...(this.lastSeq > 0 || this.sendStart ? { 'last-event-id': String(this.lastSeq) } : {}),
      },
      signal: ac.signal,
    });
    if (res.status === 401 || res.status === 403) return refuse(res);
    if (res.status === 409) {
      const body = await res.text().catch(() => '');
      this.state.conflict = { since: this.state.conflict?.since ?? now(), message: body.slice(0, 300) };
      this.wake();
      throw new Error('event stream: another runner holds this resident (409)');
    }
    if (!res.ok || !res.body) throw new Error(`event stream: HTTP ${res.status}`);
    this.state.connected = true;
    this.state.conflict = null;
    this.backoffMs = 1000;
    const reader = res.body.getReader();
    // Aborting must end the read even when the response does not come over the network (a call into the same server) — cancel tells the server side the client is gone.
    ac.signal.addEventListener('abort', () => { reader.cancel().catch(() => { /* already closed */ }); }, { once: true });
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        this.onFrame(frame);
        if (this.stopped) return;
      }
    }
  }

  private onFrame(frame: string): void {
    let id: string | null = null, event = 'message';
    const data: string[] = [];
    for (const line of frame.split('\n')) {
      if (!line || line.startsWith(':')) continue;   // keep-alive line
      const k = line.indexOf(':');
      const field = k < 0 ? line : line.slice(0, k);
      const value = k < 0 ? '' : line.slice(k + 1).replace(/^ /, '');
      if (field === 'id') id = value;
      else if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(data.join('\n') || '{}') as Record<string, unknown>; } catch { return; }
    if (event === 'summary' || event === 'resync') {
      // The server says where this stream starts — attach again from there even when it is 0 (an empty history); without Last-Event-ID the server would start 'from now' and skip what arrived in between.
      if (id !== null && Number.isInteger(Number(id))) { this.lastSeq = Math.max(this.lastSeq, Number(id)); this.sendStart = true; }
      this.state.summary = {
        note: String(payload['note'] ?? ''), resync: event === 'resync', at: now(),
        ...(typeof payload['reason'] === 'string' ? { reason: payload['reason'] } : {}),
      };
      if (event === 'resync') this.wake();
      return;
    }
    if (event === 'closed') {
      const reason = String(payload['reason'] ?? '');
      // Expiry is not a withdrawal for a refreshable feed — attach again with the next token, after the last event received.
      if (this.o.refreshable && reason === 'token expired') { this.expiredToken = this.attachedWith; this.abort?.abort(); return; }
      // Kept in line with the reason sentence the server sends when it closes — do not reattach if the token was blocked (reattaching is refused too) or handed to another runner.
      if (/^token |revoked|cut off|suspended|isolated|^superseded/.test(reason)) { this.state.denied = `event stream closed: ${reason}`; this.stopped = true; this.wake(); }
      this.abort?.abort();
      return;
    }
    // Accumulate anything outside the control lines (summary · resync · closed) whatever its kind — filtering by kind would make new event kinds silently vanish for server-routed residents.
    const seq = Number(payload['seq'] ?? id);
    if (!Number.isInteger(seq) || seq <= this.lastSeq) return;
    this.lastSeq = seq;
    this.buffer.push({
      seq, kind: event, line: String(payload['line'] ?? ''), source_kind: String(payload['source_kind'] ?? ''),
      source_id: String(payload['source_id'] ?? ''), group_key: String(payload['group_key'] ?? ''),
      urgent: payload['urgent'] === true, created_at: Number(payload['created_at'] ?? 0),
      release_at: typeof payload['release_at'] === 'number' ? payload['release_at'] : null,
    });
    if (this.buffer.length > BUFFER_MAX) { this.dropped += this.buffer.length - BUFFER_MAX; this.buffer.splice(0, this.buffer.length - BUFFER_MAX); }
    this.wake();
  }
}

export function eventDigest(events: readonly FeedEvent[]): string {
  const groups = new Map<string, { n: number; urgent: boolean; sample: string }>();
  for (const e of events) {
    const g = groups.get(e.group_key) ?? { n: 0, urgent: e.urgent, sample: e.line };
    g.n += 1; g.urgent = g.urgent || e.urgent;
    groups.set(e.group_key, g);
  }
  const parts = [...groups.values()].sort((a, b) => Number(b.urgent) - Number(a.urgent))
    .map((g) => (g.n > 1 ? `${g.n}× ${g.sample.split(' · ')[0]}` : g.sample.split(' · ')[0]));
  return parts.join('; ');
}
