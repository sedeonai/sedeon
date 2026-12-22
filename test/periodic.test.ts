import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { ensureOrg } from '../src/perms.ts';
import { startPeriodic, periodicIntervalMs, runJobsChild, type RunResult } from '../src/periodic.ts';
import { startServer } from '../src/server.ts';

let sql: DB;
beforeEach(async () => { sql = await openTestDb(); });
afterAll(async () => { await closeTestDb(); });

const heartbeats = async (): Promise<Array<{ org_id: string | null; state: string }>> =>
  sql<Array<{ org_id: string | null; state: string }>>`SELECT org_id, state FROM jobs WHERE kind = 'org_heartbeat' ORDER BY org_id`;

describe('periodic organization job', () => {
  test('interval env — default 5 minutes · 0 / off disables · floor 10 seconds · an unknown value falls back to the default', () => {
    expect(periodicIntervalMs({})).toBe(300_000);
    expect(periodicIntervalMs({ SEDEON_PERIODIC_INTERVAL_SEC: '0' })).toBe(0);
    expect(periodicIntervalMs({ SEDEON_PERIODIC_INTERVAL_SEC: 'off' })).toBe(0);
    expect(periodicIntervalMs({ SEDEON_PERIODIC_INTERVAL_SEC: '60' })).toBe(60_000);
    expect(periodicIntervalMs({ SEDEON_PERIODIC_INTERVAL_SEC: '3' })).toBe(10_000);
    expect(periodicIntervalMs({ SEDEON_PERIODIC_INTERVAL_SEC: 'soon' })).toBe(300_000);
  });

  test('one cycle = org_heartbeat per organization (no duplicates) + one child run · the result shows in health', async () => {
    for (const o of ['org:pa', 'org:pb']) await ensureOrg(sql, o, o);
    let runs = 0;
    const p = startPeriodic({ sql, intervalMs: 3_600_000, orgs: async () => ['org:pa', 'org:pb'], log: () => {},
      run: async (): Promise<RunResult> => { runs++; return { exit: 0, done: 2, failed: 0 }; } });
    try {
      await p.tick();
      await p.tick();
      expect(runs).toBe(2);
      expect(await heartbeats()).toEqual([{ org_id: 'org:pa', state: 'pending' }, { org_id: 'org:pb', state: 'pending' }]);
      const h = p.health();
      expect(h).toMatchObject({ state: 'on', interval_s: 3600, runs: 2, skipped: 0, running: false, last_exit: 0, last_jobs: { done: 2, failed: 0 }, overdue: false });
      expect(typeof h.last_ok_at).toBe('number');
    } finally { await p.stop(); }
  });

  test('if the previous run has not finished, this cycle is skipped and counted', async () => {
    let release: () => void = () => {};
    let runs = 0;
    const p = startPeriodic({ sql, intervalMs: 3_600_000, orgs: async () => [], log: () => {},
      run: () => { runs++; return new Promise<RunResult>((r) => { release = () => r({ exit: 0 }); }); } });
    try {
      const first = p.tick();
      await Bun.sleep(20);
      expect(p.health().running).toBe(true);
      await p.tick();
      expect(p.health()).toMatchObject({ runs: 1, skipped: 1, running: true });
      release();
      await first;
      expect(p.health()).toMatchObject({ runs: 1, skipped: 1, running: false, last_exit: 0 });
      expect(runs).toBe(1);
    } finally { await p.stop(); }
  });

  test('disabled · failed · lagging states are visible', async () => {
    const off = startPeriodic({ sql, intervalMs: 0, orgs: async () => ['org:x'], log: () => {}, run: async () => ({ exit: 0 }) });
    await off.tick();
    expect(off.health()).toMatchObject({ state: 'off', runs: 0, overdue: false });
    expect(await heartbeats()).toEqual([]);
    await off.stop();

    let t = 1_000_000;
    let exit: RunResult = { exit: 1 };
    const p = startPeriodic({ sql, intervalMs: 60_000, orgs: async () => [], log: () => {}, clock: () => t, run: async () => exit });
    try {
      expect(p.health().overdue).toBe(false);
      t += 3 * 60_000 + 1;
      expect(p.health().overdue).toBe(true);
      await p.tick();
      expect(p.health()).toMatchObject({ last_exit: 1, last_ok_at: null, overdue: true });
      exit = { exit: 0 };
      await p.tick();
      expect(p.health()).toMatchObject({ last_exit: 0, overdue: false });
      const thrower = startPeriodic({ sql, intervalMs: 60_000, orgs: async () => [], log: () => {}, run: async () => { throw new Error('boom'); } });
      await thrower.tick();
      expect(thrower.health().last_exit).toBe('spawn_failed');
      await thrower.stop();
    } finally { await p.stop(); }
  });

  test('the real CLI run-jobs --tick --json runs and its count is read · it is cut off past the deadline', async () => {
    const real = await runJobsChild({ cliPath: join(import.meta.dir, '..', 'src', 'cli.ts'), timeoutMs: 120_000 })();
    expect(real.exit).toBe(0);
    expect(typeof real.done).toBe('number');
    expect(typeof real.failed).toBe('number');
    const dir = mkdtempSync(join(tmpdir(), 'periodic-'));
    try {
      writeFileSync(join(dir, 'slow.ts'), 'await Bun.sleep(5000); console.log(JSON.stringify({ done: 1, failed: 0 }));\n');
      expect(await runJobsChild({ cliPath: join(dir, 'slow.ts'), timeoutMs: 300 })()).toEqual({ exit: 'timeout' });
      writeFileSync(join(dir, 'ok.ts'), 'console.log("noise"); console.log(JSON.stringify({ tick: null, claimed: 3, done: 2, failed: 1 }));\n');
      expect(await runJobsChild({ cliPath: join(dir, 'ok.ts') })()).toEqual({ exit: 0, done: 2, failed: 1 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 150_000);

  test('server /health carries periodic (no error text) · the test default (env 0) is disabled', async () => {
    const offSrv = await startServer({ sql, port: 0 });
    try {
      const h = await (await fetch(`http://localhost:${offSrv.server.port}/health`)).json() as { periodic?: Record<string, unknown> };
      expect(h.periodic).toMatchObject({ state: 'off' });
    } finally { await offSrv.stop(); }
    const onSrv = await startServer({ sql, port: 0, periodic: { intervalMs: 3_600_000, run: async () => ({ exit: 0, done: 0, failed: 0 }) } });
    try {
      const h = await (await fetch(`http://localhost:${onSrv.server.port}/health`)).json() as { periodic?: Record<string, unknown> };
      expect(h.periodic).toMatchObject({ state: 'on', interval_s: 3600, runs: 0, running: false });
      expect(Object.keys(h.periodic!)).not.toContain('last_error');
    } finally { await onSrv.stop(); }
  });
});
