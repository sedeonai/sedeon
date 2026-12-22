import type { DB } from './db.ts';
import { now } from './db.ts';
import { enqueueJob } from './jobs.ts';

export type RunExit = number | 'timeout' | 'spawn_failed';
export interface RunResult { exit: RunExit; done?: number; failed?: number }

export interface PeriodicHealth {
  state: 'on' | 'off';
  interval_s: number;
  runs: number;
  /** Number of periods skipped because the previous run had not finished — only one runs at a time so two processes never claim the same job. */
  skipped: number;
  running: boolean;
  last_started_at: number | null;
  last_ok_at: number | null;
  last_exit: RunExit | null;
  last_jobs: { done: number; failed: number } | null;
  overdue: boolean;
}

export interface PeriodicOpts {
  sql: DB;
  intervalMs: number;
  orgs: () => Promise<string[]>;
  run: () => Promise<RunResult>;
  log?: (line: string) => void;
  clock?: () => number;
}

export function periodicIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env['SEDEON_PERIODIC_INTERVAL_SEC'] ?? '').trim();
  if (raw === 'off' || raw === '0') return 0;
  const sec = raw === '' ? 300 : Number(raw);
  if (!Number.isFinite(sec) || sec <= 0) return 300_000;
  return Math.max(10, sec) * 1000;
}

export function startPeriodic(o: PeriodicOpts): { health(): PeriodicHealth; tick(): Promise<void>; stop(): Promise<void> } {
  const clock = o.clock ?? now;
  const log = o.log ?? ((l: string) => console.log(l));
  const startedAt = clock();
  const st = { runs: 0, skipped: 0, last_started_at: null as number | null, last_ok_at: null as number | null,
    last_exit: null as RunExit | null, last_jobs: null as { done: number; failed: number } | null };
  let current: Promise<void> | null = null;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (stopped || o.intervalMs <= 0) return;
    if (current) { st.skipped++; return; }
    current = (async () => {
      st.runs++;
      st.last_started_at = clock();
      try {
        for (const org_id of await o.orgs()) await enqueueJob(o.sql, 'org_heartbeat', { org_id }, 'cron');   // if already waiting, left as is (no duplicate)
        const r = await o.run();
        st.last_exit = r.exit;
        st.last_jobs = typeof r.done === 'number' ? { done: r.done, failed: r.failed ?? 0 } : null;
        if (r.exit === 0) st.last_ok_at = clock();
        log(`[periodic] run exit=${r.exit}${st.last_jobs ? ` done=${st.last_jobs.done} failed=${st.last_jobs.failed}` : ''}`);
      } catch (err) {
        st.last_exit = 'spawn_failed';
        log(`[periodic] run failed: ${err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200)}`);
      } finally { current = null; }
    })();
    await current;
  };

  const timer = o.intervalMs > 0 ? setInterval(() => { void tick(); }, o.intervalMs) : null;   // the first run is one period later (so nothing piles up right after startup)
  if (o.intervalMs <= 0) log('[periodic] off — SEDEON_PERIODIC_INTERVAL_SEC=0 (nothing runs the organization\'s periodic work)');

  return {
    health: (): PeriodicHealth => {
      const on = o.intervalMs > 0;
      const since = st.last_ok_at ?? startedAt;
      return { state: on ? 'on' : 'off', interval_s: Math.round(o.intervalMs / 1000), runs: st.runs, skipped: st.skipped, running: current !== null,
        last_started_at: st.last_started_at, last_ok_at: st.last_ok_at, last_exit: st.last_exit, last_jobs: st.last_jobs,
        overdue: on && clock() - since > 3 * o.intervalMs };
    },
    tick,
    stop: async (): Promise<void> => {
      stopped = true;
      if (timer) clearInterval(timer);
      if (current) await current;
    },
  };
}

/** The server does not call an LLM, so job processing is done by a child process (run-jobs --tick) — the raw log is discarded and only the counts in the final JSON line are read (the result is exposed on the unauthenticated /health). */
export function runJobsChild(o: { cliPath: string; limit?: number; timeoutMs?: number; env?: NodeJS.ProcessEnv }): () => Promise<RunResult> {
  return async () => {
    let p: ReturnType<typeof Bun.spawn>;
    try {
      p = Bun.spawn([process.execPath, 'run', o.cliPath, 'run-jobs', '--tick', '--json', '--limit', String(o.limit ?? 100)],
        { env: o.env ?? process.env, stdout: 'pipe', stderr: 'ignore' });
    } catch { return { exit: 'spawn_failed' }; }
    let timedOut = false;
    const killer = setTimeout(() => { timedOut = true; try { p.kill(); } catch { /* already finished */ } }, o.timeoutMs ?? 240_000);
    const out = await new Response(p.stdout as ReadableStream).text().catch(() => '');
    const code = await p.exited;
    clearTimeout(killer);
    if (timedOut) return { exit: 'timeout' };
    const last = out.trim().split('\n').reverse().find((l) => l.startsWith('{'));
    try {
      const j = last ? JSON.parse(last) as { done?: number; failed?: number } : {};
      return { exit: code, ...(typeof j.done === 'number' ? { done: j.done } : {}), ...(typeof j.failed === 'number' ? { failed: j.failed } : {}) };
    } catch { return { exit: code }; }
  };
}
