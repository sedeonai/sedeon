import { test, expect, describe, beforeEach, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, contentHash } from '../src/db.ts';
import { remember, compress } from '../src/memory.ts';
import {
  evalImportance, importanceCfgFromEnv,
} from '../src/triggers.ts';
import {
  enqueueJob, listJobs, runJobs, clearHandlersForTest,
} from '../src/jobs.ts';
import { registerDefaultHandlers } from '../src/handlers.ts';
import {
  makeScorer, makeStubScorerWithMap,
} from '../src/scorer.ts';
import { makeCompressor } from '../src/compressor.ts';

afterAll(async () => { await closeTestDb(); });
beforeEach(() => { clearHandlersForTest(); });

describe('scorer — stub provider', () => {
  test('deterministic for same input (cache hit)', async () => {
    const s = makeScorer({ kind: 'stub' });
    const a = await s.score('hello');
    const b = await s.score('hello');
    expect(a.score).toBe(b.score);
    const stats = s.stats();
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(1);
  });

  test('heuristic: short greeting → low score (1~3)', async () => {
    const s = makeScorer({ kind: 'stub' });
    const r = await s.score('ㅋㅋ');
    expect(r.score).toBeLessThanOrEqual(3);
  });

  test('heuristic: a decision keyword → high score (≥7)', async () => {
    const s = makeScorer({ kind: 'stub' });
    const r = await s.score('오늘 회의에서 중요한 결정을 내렸다');
    expect(r.score).toBeGreaterThanOrEqual(7);
  });

  test('map override returns clamped scores', async () => {
    const s = makeStubScorerWithMap((t) => t.length);
    expect((await s.score('a')).score).toBe(1);
    expect((await s.score('xxxxxxxxxx')).score).toBe(10);
    expect((await s.score('x'.repeat(99))).score).toBe(10);
  });
});

describe('evalImportance — DB-side cache + accumulation', () => {
  test('first event with score 8 below threshold 50 → no enqueue', async () => {
    const sql = await openTestDb();
    const scorer = makeStubScorerWithMap(() => 8);
    const id = await remember(sql, 'hello', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
    });
    const r = await evalImportance(sql, {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
      content: 'hello', content_hash: contentHash('hello'), event_id: id,
      threshold: 50, scorer,
    });
    expect(r.scored).toBe(true);
    expect(r.score).toBe(8);
    expect(r.accumulated).toBe(8);
    expect(r.enqueued).toBe(false);
  });

  test('accumulates over multiple utterances, enqueues at threshold', async () => {
    const sql = await openTestDb();
    const scorer = makeStubScorerWithMap(() => 8);
    let enqueued = false;
    for (let i = 0; i < 10; i++) {
      const id = await remember(sql, `utterance ${i}`, {
        user_id: 'alice', agent_id: 'codex', session_id: 's1',
      });
      const r = await evalImportance(sql, {
        user_id: 'alice', agent_id: 'codex', session_id: 's1',
        content: `utterance ${i}`, content_hash: contentHash(`utterance ${i}`),
        event_id: id, threshold: 50, scorer,
      });
      if (r.enqueued) {
        enqueued = true;
        // The 7th utterance reaches the accumulated 50 (7×8=56 ≥ 50)
        expect(r.accumulated).toBeGreaterThanOrEqual(50);
        break;
      }
    }
    expect(enqueued).toBe(true);

    const jobs = await listJobs(sql);
    expect(jobs.length).toBe(1);
    expect(jobs[0]!.kind).toBe('consolidate_session');
    expect(jobs[0]!.triggered_by).toBe('importance');
    const payload = jobs[0]!.payload as { llm?: boolean };
    expect(payload.llm).toBeUndefined();
  });

  test('DB-side cache: same content_hash reuses prior score (scored=false)', async () => {
    const sql = await openTestDb();
    let scorerCalls = 0;
    const scorer = makeStubScorerWithMap((t) => { scorerCalls++; return 7; });
    const cHash = contentHash('repeat me');

    const id1 = await remember(sql, 'repeat me', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
    });
    const r1 = await evalImportance(sql, {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
      content: 'repeat me', content_hash: cHash, event_id: id1,
      threshold: 9999, scorer,
    });
    expect(r1.scored).toBe(true);
    expect(scorerCalls).toBe(1);

    const id2 = await remember(sql, 'repeat me', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
    });
    const r2 = await evalImportance(sql, {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
      content: 'repeat me', content_hash: cHash, event_id: id2,
      threshold: 9999, scorer,
    });
    expect(r2.scored).toBe(false);
    expect(r2.score).toBe(7);
    expect(scorerCalls).toBe(1);
  });

  test('reset after session memory created — accumulation restarts', async () => {
    const sql = await openTestDb();
    const scorer = makeStubScorerWithMap(() => 10);

    for (let i = 0; i < 5; i++) {
      const id = await remember(sql, `pre ${i}`, {
        user_id: 'alice', agent_id: 'codex', session_id: 's1',
      });
      await evalImportance(sql, {
        user_id: 'alice', agent_id: 'codex', session_id: 's1',
        content: `pre ${i}`, content_hash: contentHash(`pre ${i}`),
        event_id: id, threshold: 9999, scorer,
      });
    }

    const res = await compress(sql, {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
    });
    expect(res.memories_created).toBe(1);

    const id = await remember(sql, 'post', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
    });
    const r = await evalImportance(sql, {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
      content: 'post', content_hash: contentHash('post'),
      event_id: id, threshold: 9999, scorer,
    });
    expect(r.score).toBe(10);
    expect(r.accumulated).toBe(10);
  });

  test('D17: accumulation counts what the compressor has not consumed — another agent\'s passage does not reset it', async () => {
    const sql = await openTestDb();
    const scorer = makeStubScorerWithMap(() => 10);
    const first = await remember(sql, 'first', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await evalImportance(sql, {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
      content: 'first', content_hash: contentHash('first'), event_id: first, threshold: 9999, scorer,
    });
    await remember(sql, 'other agent', { user_id: 'alice', agent_id: 'other', session_id: 's1' });
    expect((await compress(sql, { user_id: 'alice', agent_id: 'other', session_id: 's1' })).memories_created).toBe(1);
    const second = await remember(sql, 'second', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    const r = await evalImportance(sql, {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
      content: 'second', content_hash: contentHash('second'), event_id: second, threshold: 9999, scorer,
    });
    expect(r.accumulated).toBe(20);
  });

  test('llm_consolidate=true → enqueued payload includes llm:true', async () => {
    const sql = await openTestDb();
    const scorer = makeStubScorerWithMap(() => 10);
    const id = await remember(sql, 'important thing', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
    });
    const r = await evalImportance(sql, {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
      content: 'important thing', content_hash: contentHash('important thing'),
      event_id: id, threshold: 5, scorer, llm_consolidate: true,
    });
    expect(r.enqueued).toBe(true);
    const jobs = await listJobs(sql);
    const payload = jobs[0]!.payload as { llm?: boolean };
    expect(payload.llm).toBe(true);
  });

  test('re-enqueue blocked while pending (idempotency)', async () => {
    const sql = await openTestDb();
    const scorer = makeStubScorerWithMap(() => 10);

    const id1 = await remember(sql, 'big', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
    });
    const r1 = await evalImportance(sql, {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
      content: 'big', content_hash: contentHash('big'),
      event_id: id1, threshold: 5, scorer,
    });
    expect(r1.enqueued).toBe(true);

    const id2 = await remember(sql, 'big2', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
    });
    const r2 = await evalImportance(sql, {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
      content: 'big2', content_hash: contentHash('big2'),
      event_id: id2, threshold: 5, scorer,
    });
    expect(r2.accumulated).toBe(20);
    expect(r2.enqueued).toBe(false);
    expect((await listJobs(sql)).length).toBe(1);
  });
});

describe('remember() with importance trigger', () => {
  test('only utterance kinds get scored', async () => {
    const sql = await openTestDb();
    let calls = 0;
    const scorer = makeStubScorerWithMap(() => { calls++; return 10; });

    await remember(sql, 'tool result', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
      kind: 'observation',
      trigger: { importance: { threshold: 5, scorer } },
    });
    expect(calls).toBe(0);

    await remember(sql, 'actual talk', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
      kind: 'utterance',
      trigger: { importance: { threshold: 5, scorer } },
    });
    expect(calls).toBe(1);
  });

  test('no session_id → no trigger evaluation', async () => {
    const sql = await openTestDb();
    let calls = 0;
    const scorer = makeStubScorerWithMap(() => { calls++; return 10; });
    await remember(sql, 'no session', {
      user_id: 'alice', agent_id: 'codex',
      trigger: { importance: { threshold: 5, scorer } },
    });
    expect(calls).toBe(0);
  });

  test('events.importance column gets populated', async () => {
    const sql = await openTestDb();
    const scorer = makeStubScorerWithMap(() => 7);
    await remember(sql, 'check column', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
      trigger: { importance: { threshold: 9999, scorer } },
    });
    const rows = await sql<Array<{ importance: number | null }>>`
      SELECT importance FROM events WHERE user_id = 'alice'
    `;
    expect(rows.length).toBe(1);
    expect(rows[0]!.importance).toBe(7);
  });
});

describe('consolidate_session handler — payload.llm', () => {
  test('llm=false (or omitted) uses deterministic path', async () => {
    const sql = await openTestDb();
    await remember(sql, 'hello', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
    });
    registerDefaultHandlers();
    await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' }, 'manual');
    const r = await runJobs(sql, { limit: 10 });
    expect(r.done).toBe(1);
    expect(r.failed).toBe(0);

    const m = await sql<Array<{ meta_json: unknown }>>`SELECT meta_json FROM memories`;
    expect(m[0]!.meta_json).toBeNull();
  });

  test('llm=true with compressor injected writes meta_json', async () => {
    const sql = await openTestDb();
    await remember(sql, 'meeting tomorrow', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
    });
    registerDefaultHandlers({ compressor: makeCompressor({ kind: 'stub' }) });
    await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1', llm: true }, 'manual');
    const r = await runJobs(sql, { limit: 10 });
    expect(r.done).toBe(1);
    const m = await sql<Array<{ meta_json: unknown }>>`SELECT meta_json FROM memories`;
    expect(m[0]!.meta_json).not.toBeNull();
  });

  test('llm=true without compressor injected → handler fails clearly', async () => {
    const sql = await openTestDb();
    await remember(sql, 'x', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
    });
    registerDefaultHandlers();
    await enqueueJob(sql, 'consolidate_session',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1', llm: true }, 'manual');
    const r = await runJobs(sql, { limit: 10 });
    expect(r.failed).toBe(1);
    expect(r.errors[0]!.error).toMatch(/compressor/);
  });

  test('different llm value → separate idempotency keys', async () => {
    const sql = await openTestDb();
    const base = { user_id: 'alice', agent_id: 'codex', session_id: 's1' };
    const a = await enqueueJob(sql, 'consolidate_session', base, 'manual');
    const b = await enqueueJob(sql, 'consolidate_session', { ...base, llm: true }, 'manual');
    expect(a.created).toBe(true);
    expect(b.created).toBe(true);
    expect(a.id).not.toBe(b.id);
  });
});

describe('importanceCfgFromEnv', () => {
  test('returns undefined when env missing', () => {
    expect(importanceCfgFromEnv({})).toBeUndefined();
  });
  test('parses threshold + llm flag', () => {
    const cfg = importanceCfgFromEnv({
      SEDEON_TRIGGER_IMPORTANCE_THRESHOLD: '50',
      SEDEON_TRIGGER_IMPORTANCE_LLM: '1',
    });
    expect(cfg).toEqual({ threshold: 50, llm_consolidate: true });
  });
  test('llm flag default false', () => {
    const cfg = importanceCfgFromEnv({
      SEDEON_TRIGGER_IMPORTANCE_THRESHOLD: '30',
    });
    expect(cfg).toEqual({ threshold: 30, llm_consolidate: false });
  });
  test('rejects non-positive threshold', () => {
    expect(importanceCfgFromEnv({ SEDEON_TRIGGER_IMPORTANCE_THRESHOLD: '0' })).toBeUndefined();
    expect(importanceCfgFromEnv({ SEDEON_TRIGGER_IMPORTANCE_THRESHOLD: '-5' })).toBeUndefined();
    expect(importanceCfgFromEnv({ SEDEON_TRIGGER_IMPORTANCE_THRESHOLD: 'abc' })).toBeUndefined();
  });
});
