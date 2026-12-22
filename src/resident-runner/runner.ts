import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { EventFeed, released } from '../event-feed.ts';
import { ResidentTracker, type ProviderError, type RuntimeSignal } from './state.ts';
import { wakeDecision, wakeInput, WakeBudget } from './wake.ts';
import type { RuntimeAdapter, RuntimeSession, RuntimeStartOptions } from './runtime.ts';

export const RUNNER_TEXT = {
  contract: 'You are a standing member of this organization, running under a resident runner. When you have nothing to do, end your turn — do not invent activity. '
    + 'When something addressed to you arrives, the runner starts a new turn with one line saying what it is; receive it with events.wait. '
    + 'Use events.wait only to wait briefly for a reply you expect within the task at hand.',
  start: (resident: string): string => `You are on standing duty as ${resident} — this session continues. Get your bearings with the sedeon MCP tools `
    + '(org.context, messages.inbox, task.list), then do what your role calls for. When you have nothing to do, end your turn.',
  resumed: 'The session was resumed after a restart. Re-read org.context and messages.inbox and follow the current state where it differs from this conversation; '
    + 'when you have nothing to do, end your turn.',
  continued: 'Your turn reached its step limit and ended. Carry on with what you were doing; when you have nothing to do, end your turn.',
  preCompact: 'Keep in the summary: what you were doing, who is waiting for an answer from you, the tasks you hold, and events you have not acted on yet with the reason.',
  afterCompact: 'The conversation was compacted. Re-read org.context and messages.inbox; where the summary and the current state differ, follow the current state.',
} as const;

export const SHUTDOWN_SETTLE_MS = 20_000;
export const SHUTDOWN_EXIT_MS = 60_000;
/** After the model provider refuses the credential or the account, no wake for this long, doubling up to the maximum — each wake would only be refused again. */
export const REFUSED_HOLD_MS = 15 * 60_000;
export const REFUSED_HOLD_MAX_MS = 6 * 3_600_000;

export interface RunnerConfig {
  resident: string;
  apiUrl: string;
  token: string;
  adapter: RuntimeAdapter;
  persona: string;
  startPrompt?: string;
  model?: string;
  stateDir: string;
  mcp: { command: string[]; env: Record<string, string> };
  credential?: { value: string; kind: 'oauth' | 'api_key' } | null;
  maxTurns?: number;
  breakerPerHour?: number;
  hangMs?: number;
  tickMs?: number;
  livenessMs?: number;
  wakePerHour?: { normal: number; urgent: number };
  pauseAtUtilization?: number | null;
  resumeAtUtilization?: number;
  conflictGiveUpMs?: number;
  backoffMs?: number;
  leaseSec?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Where lines for the operator go (the container's log). Default: stderr. */
  report?: (line: string) => void;
}

export class ResidentRunner {
  private readonly c: Required<Omit<RunnerConfig, 'startPrompt' | 'model' | 'credential' | 'fetchImpl' | 'now' | 'pauseAtUtilization' | 'report'>> & RunnerConfig;
  private readonly now: () => number;
  private readonly report: (line: string) => void;
  private readonly holder = `runner-${randomBytes(8).toString('hex')}`;
  private feed: EventFeed | null = null;
  private session: RuntimeSession | null = null;
  private sessionId: string | null = null;
  private tracker: ResidentTracker;
  private budget: WakeBudget;
  private lastWokenSeq = 0;
  private deferredUpto = 0;
  private stopping = false;
  private stopWhy = '';
  private busy = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private launchedAt = 0;
  private launchedWithResume = false;
  private backoffMs: number;
  private restarts = 0;
  private lastPing = 0;
  private paused = false;
  private pauseUntil = 0;
  private limitBackoffMs = 15 * 60_000;
  private refusedHoldMs = REFUSED_HOLD_MS;
  private refused = false;
  private breakerLogged = false;
  private lastUsage: { fiveHour?: number; sevenDay?: number } = {};
  private done!: (r: { why: string }) => void;
  readonly finished: Promise<{ why: string }>;
  readonly stats = { wakes: 0, deferred: 0, continues: 0, breakerOpens: 0, restarts: 0, interrupts: 0, claims: 0 };

  constructor(cfg: RunnerConfig) {
    this.c = {
      maxTurns: 200, breakerPerHour: 300, hangMs: 30 * 60_000, tickMs: 1000, livenessMs: 60_000, wakePerHour: { normal: 20, urgent: 10 },
      resumeAtUtilization: 0.5, conflictGiveUpMs: 150_000, backoffMs: 5_000, leaseSec: 1800,
      ...cfg,
    } as ResidentRunner['c'];
    this.now = cfg.now ?? Date.now;
    this.report = cfg.report ?? ((line) => { console.error(line); });
    mkdirSync(this.c.stateDir, { recursive: true });
    this.tracker = new ResidentTracker(this.now());
    this.budget = new WakeBudget(join(this.c.stateDir, 'wake-budget.jsonl'), this.c.wakePerHour);
    this.backoffMs = this.c.backoffMs;
    this.finished = new Promise((r) => { this.done = r; });
  }

  private log(event: string, extra: Record<string, unknown> = {}): void {
    appendFileSync(join(this.c.stateDir, 'runner-ledger.jsonl'), JSON.stringify({ t: this.now(), resident: this.c.resident, event, ...extra }) + '\n');
  }
  private async api(path: string, init: RequestInit = {}): Promise<Response> {
    return (this.c.fetchImpl ?? fetch)(`${this.c.apiUrl.replace(/\/$/, '')}${path}`, {
      ...init, headers: { authorization: `Bearer ${this.c.token}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
    });
  }
  /** Whether to wake is decided by what the model actually received back from events.wait (the server's resident cursor) — if it cannot be read, this is null and no wake happens. */
  private async residentReturned(): Promise<number | null> {
    try {
      const r = await this.api('/api/events/cursor?consumer=resident');
      if (!r.ok) return null;
      return Number((await r.json() as { last_returned_seq: number }).last_returned_seq);
    } catch { return null; }
  }

  async run(): Promise<{ why: string }> {
    if (this.c.adapter.guarantees.liveInput !== 'yes') {
      const why = `runtime '${this.c.adapter.name}' does not accept live input (liveInput: ${this.c.adapter.guarantees.liveInput}) — the resident runner needs it; per-turn processes are not supported yet`;
      this.log('refused', { why });
      this.done({ why });
      return this.finished;
    }
    const start = (await this.residentReturned()) ?? 0;
    this.feed = new EventFeed({ apiUrl: this.c.apiUrl, token: this.c.token, consumer: 'runner', holder: this.holder, startAfter: start, ...(this.c.fetchImpl ? { fetchImpl: this.c.fetchImpl } : {}) });
    this.feed.start();
    this.log('feed_start', { holder: this.holder, start_after: start });
    // Take the hold on the event stream first — if it cannot be taken, no session is started (prevents two model sessions for the same identity)
    for (;;) {
      if (this.stopping) { this.feed.stop(); this.done({ why: this.stopWhy || 'stopped before start' }); return this.finished; }
      const st = this.feed.state;
      if (st.denied) { this.log('denied', { why: st.denied }); this.feed.stop(); this.done({ why: `denied: ${st.denied}` }); return this.finished; }
      if (st.connected) break;
      if (st.conflict && this.now() - st.conflict.since > this.c.conflictGiveUpMs) {
        this.log('conflict_give_up', { message: st.conflict.message });
        this.feed.stop();
        this.done({ why: `another runner holds this resident: ${st.conflict.message}` });
        return this.finished;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    this.log('feed_connected');
    const saved = join(this.c.stateDir, 'session.json');
    this.sessionId = existsSync(saved) ? ((JSON.parse(readFileSync(saved, 'utf8')) as { session_id?: string }).session_id ?? null) : null;
    this.launch(this.sessionId ? 'resume' : 'start');
    this.timer = setInterval(() => { void this.tick(); }, this.c.tickMs);
    return this.finished;
  }

  private launch(mode: 'start' | 'resume' | 'restart'): void {
    const resumeId = mode !== 'start' ? this.sessionId : null;
    const opts: RuntimeStartOptions = {
      resident: this.c.resident, persona: this.c.persona, contract: RUNNER_TEXT.contract, mcp: this.c.mcp, stateDir: this.c.stateDir,
      ...(this.c.model ? { model: this.c.model } : {}), resumeId, credential: this.c.credential ?? null, maxTurns: this.c.maxTurns,
      hooks: { preCompact: RUNNER_TEXT.preCompact, afterCompact: RUNNER_TEXT.afterCompact },
    };
    this.launchedAt = this.now();
    this.launchedWithResume = !!resumeId;
    this.tracker.restarted(this.now());
    this.session = this.c.adapter.start(opts, {
      signal: (s) => this.onSignal(s),
      exit: (code, signal) => this.onExit(code, signal),
      stderr: (text) => this.log('stderr', { text }),
    });
    this.log('session_start', { mode, resume: resumeId, pid: this.session.pid ?? null });
    this.send(resumeId ? RUNNER_TEXT.resumed : (this.c.startPrompt ?? RUNNER_TEXT.start(this.c.resident)), resumeId ? 'resumed' : 'start');
  }

  private send(text: string, kind: string, extra: Record<string, unknown> = {}): boolean {
    if (!this.session) return false;
    const before = this.tracker.state;
    const ok = this.session.send(text);
    if (ok) this.tracker.inputSent(this.now());
    this.log('input', { kind, ok, state_before: before, ...extra });
    return ok;
  }

  private onSignal(s: RuntimeSignal): void {
    const t = this.now();
    const before = this.tracker.state;
    this.tracker.feed(s, t);
    if (this.tracker.state !== before) this.log('state', { from: before, to: this.tracker.state });
    if (s.type === 'session' && s.id !== this.sessionId) {
      this.sessionId = s.id;
      writeFileSync(join(this.c.stateDir, 'session.json'), JSON.stringify({ session_id: s.id }));
    }
    if (s.type === 'usage') {
      const moved = (a?: number, b?: number): boolean => typeof a === 'number' && (typeof b !== 'number' || Math.abs(a - b) >= 0.01);
      if (moved(s.fiveHour, this.lastUsage.fiveHour) || moved(s.sevenDay, this.lastUsage.sevenDay)) {
        this.lastUsage = { ...this.lastUsage, ...(typeof s.fiveHour === 'number' ? { fiveHour: s.fiveHour } : {}), ...(typeof s.sevenDay === 'number' ? { sevenDay: s.sevenDay } : {}) };
        this.log('usage', { five_hour: this.lastUsage.fiveHour ?? null, seven_day: this.lastUsage.sevenDay ?? null });
      }
    }
    if (s.type === 'usage' && this.c.pauseAtUtilization != null && typeof s.fiveHour === 'number') {
      if (s.fiveHour >= this.c.pauseAtUtilization && !this.paused) { this.paused = true; this.log('pause', { five_hour: s.fiveHour }); }
      else if (s.fiveHour <= this.c.resumeAtUtilization && this.paused) { this.paused = false; this.log('resume', { five_hour: s.fiveHour }); }
    }
    if (s.type === 'turn_end') {
      this.log('turn_end', { outcome: s.outcome, ...(s.limit ? { limit: s.limit } : {}), ...(s.outcome === 'error' ? { error: s.error ?? null, text: s.text ?? null } : {}) });
      if (s.outcome === 'limit') {
        const wait = s.limit === 'weekly' ? 6 * 3_600_000 : this.limitBackoffMs;
        if (s.limit !== 'weekly') this.limitBackoffMs = Math.min(this.limitBackoffMs * 2, 2 * 3_600_000);
        this.pauseUntil = Math.max(this.pauseUntil, t + wait);
        this.log('limit_backoff', { kind: s.limit ?? 'other', until: this.pauseUntil });
      } else this.limitBackoffMs = 15 * 60_000;
      if (s.outcome === 'error') this.onTurnError(s.error ?? null, s.text ?? null, t);
      else if (s.outcome === 'success' && this.refused) {
        this.refused = false; this.refusedHoldMs = REFUSED_HOLD_MS;
        this.log('refused_cleared');
        this.report('resident run: the model provider accepted this resident\'s turns again');
      }
      setTimeout(() => { void this.tick(); }, 0);
    }
  }

  /** A turn that ended in an error did no work, so the operator is told — the container's log, not only the ledger. A refused credential or
   *  account also holds wakes: until the operator acts, each wake is one more refused call. */
  private onTurnError(e: ProviderError | null, text: string | null, t: number): void {
    const what = [e?.code, e?.status != null ? `HTTP ${e.status}` : null].filter(Boolean).join(', ') || 'no error code';
    const said = text ? `: ${text}` : '';
    if (!e || e.cause === 'other') { this.report(`resident run: a turn ended with an error from the model provider (${what})${said}`); return; }
    const wait = this.refusedHoldMs;
    this.refused = true;
    this.refusedHoldMs = Math.min(wait * 2, REFUSED_HOLD_MAX_MS);
    this.pauseUntil = Math.max(this.pauseUntil, t + wait);
    this.log('refused_hold', { cause: e.cause, until: this.pauseUntil });
    const fix = e.cause === 'credential' ? 'give it a working credential and restart it' : 'check the account behind its credential';
    this.report(`resident run: the model provider refused this resident's ${e.cause === 'credential' ? 'credential' : 'account'} (${what})${said} — `
      + `no wakes for ${Math.round(wait / 60_000)} min, then it tries again; ${fix}`);
  }

  private onExit(code: number | null, signal: string | null): void {
    const t = this.now();
    this.session = null;
    this.tracker.down(t, `exit ${code ?? signal}`);
    if (this.launchedWithResume && t - this.launchedAt < 60_000) { this.sessionId = null; this.log('resume_failed'); }
    this.log('session_exit', { code, signal, stopping: this.stopping });
    if (this.stopping) return;
    this.restarts += 1; this.stats.restarts += 1;
    const wait = Math.round(this.backoffMs * (0.5 + Math.random()));
    this.backoffMs = Math.min(this.backoffMs * 2, 30 * 60_000);
    this.log('restart_scheduled', { in_ms: wait });
    setTimeout(() => { if (!this.stopping) this.launch(this.sessionId ? 'restart' : 'start'); }, wait);
  }

  /** Wake and continue decisions and inputs happen only in this tick, one at a time — signal handlers only change state (overlapping would race the input). */
  private async tick(): Promise<void> {
    if (this.busy || this.stopping) return;
    this.busy = true;
    try {
      const t = this.now();
      const feed = this.feed!;
      if (feed.state.denied) { await this.stop(`denied: ${feed.state.denied}`); return; }
      if (t - this.lastPing >= this.c.livenessMs) {
        this.lastPing = t;
        void this.api('/api/agents/liveness', { method: 'POST', body: '{}' }).catch(() => { /* next time */ });
      }
      if (!this.session) return;
      const s = this.tracker;
      if (s.state !== 'resting' && s.state !== 'unavailable' && t - s.lastSignalAt > this.c.hangMs) {
        this.log('hang_kill', { state: s.state });
        this.session.kill();
        return;
      }
      if (s.state === 'resting') this.backoffMs = this.c.backoffMs;
      const held = this.paused || t < this.pauseUntil;
      if (s.state === 'resting' && s.lastOutcome === 'max_turns' && !s.inputPending()) {
        const calls = s.callsInLastHour(t);
        if (calls > this.c.breakerPerHour) {
          if (!this.breakerLogged) { this.breakerLogged = true; this.stats.breakerOpens += 1; this.log('breaker_open', { calls }); }
          return;
        }
        if (held) return;
        this.breakerLogged = false;
        if (this.send(RUNNER_TEXT.continued, 'max_turns_continue', { calls })) this.stats.continues += 1;
        return;
      }
      // The state and new-event filters just below are only a pre-filter that reduces calls reading the server cursor — the rule for whether to wake lives in wakeDecision alone.
      if (s.state !== 'resting' || s.inputPending()) return;
      const fresh = feed.pending(this.lastWokenSeq).filter((e) => released(e, t));
      if (fresh.length === 0) return;
      if (held) return;
      if (s.callsInLastHour(t) > this.c.breakerPerHour) return;
      const residentReturned = await this.residentReturned();
      if (residentReturned === null) { this.log('wake_suppressed', { why: 'resident cursor unreadable' }); return; }
      const d = wakeDecision({ state: s.state, inputPending: s.inputPending(), residentReturned, lastWokenSeq: this.lastWokenSeq, events: feed.pending(residentReturned), t: this.now() });
      if (!d.wake) {
        // If the resident has already received everything, do not look again up to that seq — this is told apart by wakeDecision's why text ('not received'), so change it together with that text.
        if (/not received/.test(d.why)) this.lastWokenSeq = Math.max(this.lastWokenSeq, ...fresh.map((e) => e.seq));
        return;
      }
      if (!this.budget.allows(d.urgent, this.now())) {
        if (this.deferredUpto < d.upto) {
          this.deferredUpto = d.upto; this.stats.deferred += 1;
          this.log('wake_deferred', { upto: d.upto, urgent: d.urgent, used: this.budget.used(this.now()) });
          if (d.batch.some((e) => e.kind === 'wake')) {
            await this.api('/api/wake-intents/defer', { method: 'POST', body: JSON.stringify({ agent_id: this.c.resident, note: 'the resident runner\'s wake budget for this hour is used up' }) }).catch(() => undefined);
          }
        }
        return;
      }
      let claimed: string[] = [];
      if (d.batch.some((e) => e.kind === 'wake')) {
        const r = await this.api('/api/wake-intents/claim', { method: 'POST', body: JSON.stringify({ agent_id: this.c.resident, lease_sec: this.c.leaseSec }) }).catch(() => null);
        if (r?.ok) { const j = await r.json() as { claim: { intents: Array<{ id: string }> } | null }; claimed = (j.claim?.intents ?? []).map((i) => i.id); if (claimed.length) this.stats.claims += 1; }
      }
      // The state may have changed while waiting — check again just before sending the input
      if (this.tracker.state !== 'resting' || this.tracker.inputPending() || !this.session) { this.log('wake_suppressed', { why: `resident became ${this.tracker.state}` }); return; }
      if (this.send(wakeInput(d.batch), 'wake', { upto: d.upto, n: d.batch.length, kinds: [...new Set(d.batch.map((e) => e.kind))], urgent: d.urgent, claimed })) {
        this.lastWokenSeq = d.upto;
        this.budget.note(d.urgent, this.now());
        this.stats.wakes += 1;
      }
    } finally { this.busy = false; }
  }

  async stop(why: string): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.stopWhy = why;
    this.log('shutdown', { why });
    if (this.timer) clearInterval(this.timer);
    const sess = this.session;
    if (sess) {
      if (!['resting', 'unavailable'].includes(this.tracker.state)) { if (sess.interrupt()) { this.stats.interrupts += 1; this.log('interrupt', { why: 'shutdown' }); } }
      const settle = this.now() + SHUTDOWN_SETTLE_MS;
      while (this.session && !['resting', 'unavailable'].includes(this.tracker.state) && this.now() < settle) await new Promise((r) => setTimeout(r, 200));
      this.session?.end();
      const exitBy = this.now() + SHUTDOWN_EXIT_MS;
      while (this.session && this.now() < exitBy) await new Promise((r) => setTimeout(r, 200));
      if (this.session) { this.session.kill(); this.log('killed_at_shutdown'); }
    }
    this.feed?.stop();
    // Release its own hold on the event stream — so the next runner (restart, token swap) does not wait for the lease (it is released only for the same holder)
    await this.api('/api/events/stream/release', { method: 'POST', body: JSON.stringify({ consumer: 'runner', holder: this.holder }) }).catch(() => undefined);
    this.log('stopped', { why, stats: this.stats });
    this.done({ why });
  }
}
