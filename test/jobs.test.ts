import { test, expect, describe, beforeEach, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash } from '../src/db.ts';
import { remember, recall } from '../src/memory.ts';
import {
  enqueueJob, claimNextJob, finishJob, listJobs, runJobs,
  registerHandler, clearHandlersForTest,
} from '../src/jobs.ts';
import { registerDefaultHandlers } from '../src/handlers.ts';
import {
  evalTurnModulo, evalSessionEnd, evalIdle, findIdleSessions,
  runTick, tickOptsFromEnv, turnModuloThresholdFromEnv,
} from '../src/triggers.ts';

afterAll(async () => { await closeTestDb(); });

beforeEach(() => {
  clearHandlersForTest();
});

describe('enqueueJob — idempotency', () => {
  test('first enqueue creates, second with same kind+payload returns existing', async () => {
    const sql = await openTestDb();
    const payload = { user_id: 'alice', agent_id: 'codex', session_id: 's1' };
    const a = await enqueueJob(sql, 'consolidate_session', payload, 'manual');
    const b = await enqueueJob(sql, 'consolidate_session', payload, 'session_end');
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.id).toBe(a.id);
    const rows = await listJobs(sql);
    expect(rows.length).toBe(1);
    expect(rows[0]!.triggered_by).toBe('manual');
  });

  test('B7: a job that finishes between the conflict and the read-back frees the slot — the id returned is a real job', async () => {
    const sql = await openTestDb();
    const payload = { user_id: 'alice', agent_id: 'codex', session_id: 's-b7' };
    const first = await enqueueJob(sql, 'consolidate_session', payload, 'manual');
    let finished = false;
    // Finishes the first job just before the read-back — the narrow window the retry covers.
    const racing = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (!finished && /^\s*SELECT id FROM jobs/.test(strings[0] ?? '')) {
          finished = true;
          await sql`UPDATE jobs SET state = 'done' WHERE id = ${first.id}`;
        }
        return sql(strings, ...(values as never[]));
      },
      { json: (v: unknown) => sql.json(v as never) },
    ) as unknown as typeof sql;
    const second = await enqueueJob(racing, 'consolidate_session', payload, 'session_end');
    expect(finished).toBe(true);
    expect(second.created).toBe(true);
    expect((await sql`SELECT state FROM jobs WHERE id = ${second.id}`).map(r => r.state)).toEqual(['pending']);
  });

  test('different session → different job', async () => {
    const sql = await openTestDb();
    const r1 = await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' }, 'manual');
    const r2 = await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's2' }, 'manual');
    expect(r1.created).toBe(true);
    expect(r2.created).toBe(true);
    expect(r1.id).not.toBe(r2.id);
  });

  test('idempotency only blocks pending/running — done allows re-enqueue', async () => {
    const sql = await openTestDb();
    const payload = { user_id: 'alice', agent_id: 'codex', session_id: 's1' };
    const a = await enqueueJob(sql, 'consolidate_session', payload, 'manual');
    const job = await claimNextJob(sql);
    expect(job!.id).toBe(a.id);
    await finishJob(sql, job!.id);

    const b = await enqueueJob(sql, 'consolidate_session', payload, 'manual');
    expect(b.created).toBe(true);
    expect(b.id).not.toBe(a.id);
  });
});

describe('claimNextJob — FSM', () => {
  test('claims oldest pending and marks running', async () => {
    const sql = await openTestDb();
    await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' }, 'manual');
    const claimed = await claimNextJob(sql);
    expect(claimed).not.toBeNull();
    expect(claimed!.state).toBe('running');
    expect(Number(claimed!.started_at)).toBeGreaterThan(0);
  });

  test('returns null when no pending jobs', async () => {
    const sql = await openTestDb();
    expect(await claimNextJob(sql)).toBeNull();
  });

  test('FIFO order — oldest pending claimed first', async () => {
    const sql = await openTestDb();
    const a = await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' }, 'manual');
    await Bun.sleep(5);
    const b = await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's2' }, 'manual');
    const first = await claimNextJob(sql);
    const second = await claimNextJob(sql);
    expect(first!.id).toBe(a.id);
    expect(second!.id).toBe(b.id);
  });
});

describe('finishJob — done/failed', () => {
  test('finishJob() without error → done', async () => {
    const sql = await openTestDb();
    const r = await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' }, 'manual');
    await claimNextJob(sql);
    await finishJob(sql, r.id);
    const row = (await listJobs(sql))[0]!;
    expect(row.state).toBe('done');
    expect(row.error).toBeNull();
    expect(Number(row.finished_at)).toBeGreaterThan(0);
  });

  test('finishJob(error) → failed + error msg', async () => {
    const sql = await openTestDb();
    const r = await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' }, 'manual');
    await claimNextJob(sql);
    await finishJob(sql, r.id, 'boom');
    const row = (await listJobs(sql))[0]!;
    expect(row.state).toBe('failed');
    expect(row.error).toBe('boom');
  });
});

describe('runJobs — handler dispatch', () => {
  test('no handler registered → failed with clear msg', async () => {
    const sql = await openTestDb();
    await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' }, 'manual');
    const r = await runJobs(sql);
    expect(r.claimed).toBe(1);
    expect(r.failed).toBe(1);
    expect(r.errors[0]!.error).toBe('no handler');
  });

  test('handler throws → failed; other jobs still processed', async () => {
    const sql = await openTestDb();
    let calls = 0;
    registerHandler('consolidate_session', () => {
      calls++;
      if (calls === 1) throw new Error('first one fails');
    });
    await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' }, 'manual');
    await Bun.sleep(2);
    await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's2' }, 'manual');
    const r = await runJobs(sql);
    expect(r.claimed).toBe(2);
    expect(r.done).toBe(1);
    expect(r.failed).toBe(1);
    expect(calls).toBe(2);
  });

  test('limit caps processed count', async () => {
    const sql = await openTestDb();
    registerHandler('consolidate_session', () => {});
    for (let i = 0; i < 5; i++) {
      await enqueueJob(sql, 'consolidate_session',
        { user_id: 'alice', agent_id: 'codex', session_id: `s${i}` }, 'manual');
      await Bun.sleep(1);
    }
    const r = await runJobs(sql, { limit: 3 });
    expect(r.claimed).toBe(3);
    expect(r.done).toBe(3);
    const pending = await listJobs(sql, { state: 'pending' });
    expect(pending.length).toBe(2);
  });
});

describe('consolidateSession handler — end-to-end', () => {
  test('enqueue → runJobs → memory created, retrievable via recall', async () => {
    const sql = await openTestDb();
    registerDefaultHandlers();

    await remember(sql, 'temperature is 22',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' }, 'manual');

    const r = await runJobs(sql);
    expect(r.done).toBe(1);
    expect(r.failed).toBe(0);

    const hits = await recall(sql, { user_id: 'alice', query: 'temperature' });
    expect(hits.length).toBe(1);
    expect(hits[0]!.tmt_level).toBe('session');
  });

  test('handler with malformed payload → failed (validation)', async () => {
    const sql = await openTestDb();
    registerDefaultHandlers();
    await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice' } as object, 'manual');
    const r = await runJobs(sql);
    expect(r.failed).toBe(1);
    expect(r.errors[0]!.error).toMatch(/invalid/);
  });
});

describe('evalTurnModulo', () => {
  test('enqueues only on Nth utterance', async () => {
    const sql = await openTestDb();
    const opts = { user_id: 'alice', agent_id: 'codex', session_id: 's1', threshold: 3 };
    await remember(sql, 'u1', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    expect((await evalTurnModulo(sql, opts)).enqueued).toBe(false);
    await remember(sql, 'u2', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    expect((await evalTurnModulo(sql, opts)).enqueued).toBe(false);
    await remember(sql, 'u3', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    expect((await evalTurnModulo(sql, opts)).enqueued).toBe(true);
    await remember(sql, 'u4', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    expect((await evalTurnModulo(sql, opts)).enqueued).toBe(false);
  });

  test('non-utterance kinds excluded from count', async () => {
    const sql = await openTestDb();
    const opts = { user_id: 'alice', agent_id: 'codex', session_id: 's1', threshold: 2 };
    await remember(sql, 'u1', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await remember(sql, 'tool',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1', kind: 'tool_call' });
    expect((await evalTurnModulo(sql, opts)).enqueued).toBe(false);
    await remember(sql, 'u2', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    expect((await evalTurnModulo(sql, opts)).enqueued).toBe(true);
  });

  test('threshold 0 → never triggers', async () => {
    const sql = await openTestDb();
    await remember(sql, 'u1', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    expect((await evalTurnModulo(sql, {
      user_id: 'alice', agent_id: 'codex', session_id: 's1', threshold: 0,
    })).enqueued).toBe(false);
  });

  test('in-band hook: remember(opts.trigger.turn_modulo) wires through', async () => {
    const sql = await openTestDb();
    const o = { user_id: 'alice', agent_id: 'codex', session_id: 's1', trigger: { turn_modulo: 2 } };
    await remember(sql, 'u1', o);
    expect((await listJobs(sql, { state: 'pending' })).length).toBe(0);
    await remember(sql, 'u2', o);
    const pending = await listJobs(sql, { state: 'pending' });
    expect(pending.length).toBe(1);
    expect(pending[0]!.triggered_by).toBe('turn_modulo');
  });
});

describe('evalSessionEnd', () => {
  test('enqueues with triggered_by=session_end', async () => {
    const sql = await openTestDb();
    await remember(sql, 'u1', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    const r = await evalSessionEnd(sql,
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    expect(r.enqueued).toBe(true);
    expect((await listJobs(sql))[0]!.triggered_by).toBe('session_end');
  });

  test('idempotent — second signal no-op while pending', async () => {
    const sql = await openTestDb();
    await remember(sql, 'u1', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    const opts = { user_id: 'alice', agent_id: 'codex', session_id: 's1' };
    expect((await evalSessionEnd(sql, opts)).enqueued).toBe(true);
    expect((await evalSessionEnd(sql, opts)).enqueued).toBe(false);
    expect((await listJobs(sql)).length).toBe(1);
  });
});

describe('evalIdle / findIdleSessions', () => {
  test('finds session whose last event is older than idle_minutes', async () => {
    const sql = await openTestDb();
    const T_OLD = 1700000000000;
    await remember(sql, 'old', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1', ts: T_OLD,
    });
    const found = await findIdleSessions(sql, {
      idle_minutes: 30,
      asOf: T_OLD + 31 * 60_000,
    });
    expect(found.length).toBe(1);
    expect(found[0]!.session_id).toBe('s1');
  });

  test('skips already-compacted session', async () => {
    const sql = await openTestDb();
    registerDefaultHandlers();
    const T_OLD = 1700000000000;
    await remember(sql, 'old', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1', ts: T_OLD,
    });
    await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' }, 'manual');
    await runJobs(sql);

    const found = await findIdleSessions(sql, {
      idle_minutes: 30,
      asOf: T_OLD + 31 * 60_000,
    });
    expect(found.length).toBe(0);
  });

  test('D17: the idle trigger reads consumption the way the compressor does', async () => {
    const sql = await openTestDb();
    const T_OLD = 1700000000000;
    const asOf = T_OLD + 31 * 60_000;
    const passage = async (agent_id: string, level: string, events: string[], at: number) => {
      const id = ulid();
      await sql`
        INSERT INTO memories (id, user_id, agent_id, type, tmt_level, topic_summary, content_hash, source_event_ids, context,
                              storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
        VALUES (${id}, 'alice', ${agent_id}, 'episodic', ${level}, 'p', ${contentHash(id)}, ${sql.json(events)}, 's1',
                'db_only', 0.5, 0.5, ${at}, ${at}, ${at}, 'passage', 'fact')`;
    };
    const a = await remember(sql, 'from a', { user_id: 'alice', agent_id: 'a', session_id: 's1', ts: T_OLD });
    const b = await remember(sql, 'from b', { user_id: 'alice', agent_id: 'b', session_id: 's1', ts: T_OLD });
    const rec = Number((await sql<Array<{ rec: string }>>`SELECT MAX(recorded_at)::text AS rec FROM events WHERE id IN (${a}, ${b})`)[0]!.rec);
    // Another agent's passage in the same session does not hide a's event.
    await passage('b', 'session', [b], rec + 60 * 60_000);
    expect((await findIdleSessions(sql, { idle_minutes: 30, asOf })).map(s => s.agent_id)).toEqual(['a']);
    // A passage at a level other than session consumes the event — the trigger stops firing for it.
    await passage('a', 'daily', [a], rec + 60 * 60_000);
    expect(await findIdleSessions(sql, { idle_minutes: 30, asOf })).toEqual([]);
    // An event that committed after the passage but was stamped just before it is still picked up.
    const late = await remember(sql, 'late', { user_id: 'alice', agent_id: 'a', session_id: 's1', ts: T_OLD + 1000 });
    await sql`UPDATE events SET recorded_at = ${rec + 60 * 60_000 - 1000} WHERE id = ${late}`;
    expect((await findIdleSessions(sql, { idle_minutes: 30, asOf })).map(s => s.agent_id)).toEqual(['a']);
  });

  test('evalIdle enqueues with triggered_by=idle', async () => {
    const sql = await openTestDb();
    const T_OLD = 1700000000000;
    await remember(sql, 'old', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1', ts: T_OLD,
    });
    const r = await evalIdle(sql, { idle_minutes: 30, asOf: T_OLD + 31 * 60_000 });
    expect(r.enqueued).toBe(1);
    expect((await listJobs(sql))[0]!.triggered_by).toBe('idle');
  });
});

describe('runTick', () => {
  test('default opts → no idle eval (env off semantics)', async () => {
    const sql = await openTestDb();
    await remember(sql, 'x', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    expect((await runTick(sql)).enqueued_idle).toBe(0);
  });

  test('idle_minutes=0 → all uncompacted enqueued', async () => {
    const sql = await openTestDb();
    await remember(sql, 'x', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await remember(sql, 'y', { user_id: 'alice', agent_id: 'codex', session_id: 's2' });
    const r = await runTick(sql, { idle_minutes: 0, asOf: Date.now() + 1000 });
    expect(r.enqueued_idle).toBe(2);
  });
});

describe('env helpers', () => {
  test('tickOptsFromEnv — undefined env → undefined idle', () => {
    const o = tickOptsFromEnv({});
    expect(o.idle_minutes).toBeUndefined();
  });
  test('tickOptsFromEnv — N → N', () => {
    const o = tickOptsFromEnv({ SEDEON_TRIGGER_IDLE_MINUTES: '15' });
    expect(o.idle_minutes).toBe(15);
  });
  test('tickOptsFromEnv — non-numeric → undefined (safe default)', () => {
    const o = tickOptsFromEnv({ SEDEON_TRIGGER_IDLE_MINUTES: 'banana' });
    expect(o.idle_minutes).toBeUndefined();
  });
  test('turnModuloThresholdFromEnv — N gives N, absent gives the default 1 (public default), off or 0 turns it off', () => {
    expect(turnModuloThresholdFromEnv({ SEDEON_TRIGGER_TURN_MODULO: '5' })).toBe(5);
    expect(turnModuloThresholdFromEnv({})).toBe(1);
    expect(turnModuloThresholdFromEnv({ SEDEON_TRIGGER_TURN_MODULO: '' })).toBe(1);
    expect(turnModuloThresholdFromEnv({ SEDEON_TRIGGER_TURN_MODULO: 'off' })).toBeUndefined();
    expect(turnModuloThresholdFromEnv({ SEDEON_TRIGGER_TURN_MODULO: '0' })).toBeUndefined();
  });
});
