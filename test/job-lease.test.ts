import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openTestDb, closeTestDb, now, type DB } from '../src/db.ts';
import {
  enqueueJob, runJobs, runJobById, claimNextJob, registerHandler, clearHandlersForTest, reclaimAbandonedJobs, ABANDONED_JOB_ERROR, JOB_LEASE_MS,
} from '../src/jobs.ts';
import { runJobsChild } from '../src/periodic.ts';

// A claimed job is held while its worker renews the hold. A worker that stops — the job runner killed at its time limit, a crash, a restart —
// lets go of it, and the job is closed as abandoned: its (kind, payload) slot is free again, so the next request for the same work runs it.

let sql: DB;
beforeEach(async () => { sql = await openTestDb(); clearHandlersForTest(); });
afterAll(async () => { clearHandlersForTest(); await closeTestDb(); });

const SRC = join(import.meta.dir, '..', 'src');
const ORG = 'org:job-lease';
const payload = (session_id: string) => ({ user_id: ORG, agent_id: 'agent:job-lease', session_id });
const rowOf = async (id: string) =>
  (await sql<Array<{ state: string; error: string | null }>>`SELECT state, error FROM jobs WHERE id = ${id}`)[0]!;

describe('a job whose worker stopped holding it', () => {
  test('the job runner killed at its time limit: once the hold ends, the same request closes the dead job and creates one that runs', async () => {
    const first = await enqueueJob(sql, 'consolidate_session', payload('s1'), 'turn_modulo');
    expect(first.created).toBe(true);

    // The child is the real runJobs loop with a handler that outlives the child's time limit; its hold is 3 s, renewed every second.
    const dir = mkdtempSync(join(tmpdir(), 'job-lease-'));
    const marker = join(dir, 'claimed');
    try {
      writeFileSync(join(dir, 'child.ts'), `
import { writeFileSync } from 'node:fs';
import { openDb } from ${JSON.stringify(join(SRC, 'db.ts'))};
import { registerHandler, runJobs } from ${JSON.stringify(join(SRC, 'jobs.ts'))};
const sql = openDb();
registerHandler('consolidate_session', async () => { writeFileSync(${JSON.stringify(marker)}, 'x'); await Bun.sleep(120000); });
console.log(JSON.stringify(await runJobs(sql, { limit: 100, leaseMs: 3000 })));
`);
      expect(await runJobsChild({ cliPath: join(dir, 'child.ts'), timeoutMs: 6000 })()).toEqual({ exit: 'timeout' });
      expect(existsSync(marker)).toBe(true);   // the job had been claimed and its handler was running when the child was killed
    } finally { rmSync(dir, { recursive: true, force: true }); }

    // Until the hold ends the job still counts as running: the same request is the same job.
    expect((await rowOf(first.id)).state).toBe('running');
    expect(await enqueueJob(sql, 'consolidate_session', payload('s1'), 'turn_modulo')).toEqual({ id: first.id, created: false });

    await Bun.sleep(3300);
    const again = await enqueueJob(sql, 'consolidate_session', payload('s1'), 'turn_modulo');
    expect(again.created).toBe(true);
    expect(again.id).not.toBe(first.id);
    expect(await rowOf(first.id)).toEqual({ state: 'failed', error: ABANDONED_JOB_ERROR });

    let calls = 0;
    registerHandler('consolidate_session', async () => { calls++; });
    expect(await runJobs(sql)).toMatchObject({ claimed: 1, done: 1, failed: 0 });
    expect(calls).toBe(1);
    expect((await rowOf(again.id)).state).toBe('done');
  }, 60_000);

  test('the job runner closes abandoned jobs before it takes work, and does not run them again; live ones keep running', async () => {
    const t = now();
    const ids = {
      lapsed: (await enqueueJob(sql, 'consolidate_session', payload('lapsed'), 'manual')).id,
      oldStyleLapsed: (await enqueueJob(sql, 'consolidate_session', payload('old-lapsed'), 'manual')).id,
      held: (await enqueueJob(sql, 'consolidate_session', payload('held'), 'manual')).id,
      oldStyleRecent: (await enqueueJob(sql, 'consolidate_session', payload('old-recent'), 'manual')).id,
    };
    // A hold that ended a minute ago, and a row written before holds were kept that started longer ago than a hold lasts.
    await sql`UPDATE jobs SET state = 'running', started_at = ${t - 180_000}, lease_until = ${t - 60_000} WHERE id = ${ids.lapsed}`;
    await sql`UPDATE jobs SET state = 'running', started_at = ${t - JOB_LEASE_MS - 60_000}, lease_until = NULL WHERE id = ${ids.oldStyleLapsed}`;
    // A hold its worker keeps renewing, and an old-style row that started a minute ago.
    await sql`UPDATE jobs SET state = 'running', started_at = ${t - 180_000}, lease_until = ${t + 60_000} WHERE id = ${ids.held}`;
    await sql`UPDATE jobs SET state = 'running', started_at = ${t - 60_000}, lease_until = NULL WHERE id = ${ids.oldStyleRecent}`;

    // The job runner as the server starts it: the CLI's run-jobs --tick.
    const r = await runJobsChild({ cliPath: join(SRC, 'cli.ts'), timeoutMs: 120_000 })();
    expect(r).toMatchObject({ exit: 0, done: 0, failed: 0 });
    expect(await rowOf(ids.lapsed)).toEqual({ state: 'failed', error: ABANDONED_JOB_ERROR });
    expect(await rowOf(ids.oldStyleLapsed)).toEqual({ state: 'failed', error: ABANDONED_JOB_ERROR });
    expect((await rowOf(ids.held)).state).toBe('running');
    expect((await rowOf(ids.oldStyleRecent)).state).toBe('running');

    // Closed as failed, not put back as pending — a job that always outlives the time limit does not take every run.
    let calls = 0;
    registerHandler('consolidate_session', async () => { calls++; });
    expect(await runJobs(sql)).toMatchObject({ claimed: 0 });
    expect(calls).toBe(0);
    expect(await reclaimAbandonedJobs(sql)).toEqual([]);
  }, 150_000);

  test('a job is held from the moment it is claimed: a worker that dies before its first renewal lets go after one hold', async () => {
    const a = await enqueueJob(sql, 'consolidate_session', payload('claimed'), 'manual');
    const claimed = await claimNextJob(sql, { leaseMs: 500 });
    expect(claimed?.id).toBe(a.id);
    expect(Number(claimed!.lease_until) - Number(claimed!.started_at)).toBe(500);
    await Bun.sleep(700);
    expect(await reclaimAbandonedJobs(sql)).toEqual([a.id]);

    // runJobById holds the job it runs in the same way.
    const b = await enqueueJob(sql, 'consolidate_session', payload('by-id'), 'manual');
    const held: number[] = [];
    registerHandler('consolidate_session', async () => {
      const r = (await sql<Array<{ s: string; l: string }>>`SELECT started_at AS s, lease_until AS l FROM jobs WHERE id = ${b.id}`)[0]!;
      held.push(Number(r.l) - Number(r.s));
    });
    expect(await runJobById(sql, b.id, { leaseMs: 900 })).toEqual({ ran: true, state: 'done', error: null });
    expect(held).toEqual([900]);
  });

  test('a worker that is alive keeps its hold however long its handler takes', async () => {
    const j = await enqueueJob(sql, 'consolidate_session', payload('long'), 'manual');
    const midway: Array<{ reclaimed: string[]; again: { id: string; created: boolean } }> = [];
    registerHandler('consolidate_session', async () => {
      await Bun.sleep(1800);   // three holds of 600 ms
      midway.push({ reclaimed: await reclaimAbandonedJobs(sql), again: await enqueueJob(sql, 'consolidate_session', payload('long'), 'turn_modulo') });
    });
    expect(await runJobs(sql, { leaseMs: 600 })).toMatchObject({ claimed: 1, done: 1, failed: 0 });
    expect(midway).toEqual([{ reclaimed: [], again: { id: j.id, created: false } }]);
    expect((await rowOf(j.id)).state).toBe('done');
  }, 30_000);
});
