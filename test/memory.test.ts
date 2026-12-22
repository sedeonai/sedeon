import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, now } from '../src/db.ts';
import { remember, recall, compress, forget, trySetLocal } from '../src/memory.ts';
import { makeEmbedder } from '../src/embedder.ts';

afterAll(async () => { await closeTestDb(); });

describe('remember/recall — basic', () => {
  test('remember inserts event row', async () => {
    const sql = await openTestDb();
    const id = await remember(sql, 'hello world', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1',
    });
    expect(id).toMatch(/^[0-9A-Z]{26}$/);
    const rows = await sql<Array<{ content: string }>>`SELECT content FROM events WHERE id = ${id}`;
    expect(rows[0]!.content).toBe('hello world');
  });

  test('recall returns nothing if no memories yet (events not searched directly)', async () => {
    const sql = await openTestDb();
    await remember(sql, 'temperature is 22', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    const hits = await recall(sql, { user_id: 'alice', query: 'temperature' });
    expect(hits.length).toBe(0);
  });
});

describe('compress — events → session memory', () => {
  test('compresses one session into one episodic/session memory', async () => {
    const sql = await openTestDb();
    await remember(sql, 'hi', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await remember(sql, 'temperature is 22', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1', kind: 'observation',
    });
    const res = await compress(sql, { user_id: 'alice' });
    expect(res.sessions_processed).toBe(1);
    expect(res.memories_created).toBe(1);
    expect(res.events_consumed).toBe(2);

    const hits = await recall(sql, { user_id: 'alice', query: 'temperature' });
    expect(hits.length).toBe(1);
    expect(hits[0]!.tmt_level).toBe('session');
    expect(hits[0]!.type).toBe('episodic');
    expect(hits[0]!.source_event_ids.length).toBe(2);
  });

  test('idempotent — second compress does nothing for same session', async () => {
    const sql = await openTestDb();
    await remember(sql, 'hi', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    const r1 = await compress(sql, { user_id: 'alice' });
    const r2 = await compress(sql, { user_id: 'alice' });
    expect(r1.memories_created).toBe(1);
    expect(r2.memories_created).toBe(0);
  });

  test('two different sessions → two memories', async () => {
    const sql = await openTestDb();
    await remember(sql, 'hi from s1', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await remember(sql, 'hi from s2', { user_id: 'alice', agent_id: 'codex', session_id: 's2' });
    const res = await compress(sql, { user_id: 'alice' });
    expect(res.memories_created).toBe(2);
  });
});

describe('forget — bi-temporal invalidate', () => {
  test('forgotten memory disappears from default recall but visible AS OF past', async () => {
    const sql = await openTestDb();
    const T_EVENT = 1700000000000;
    await remember(sql, 'temperature is 22', {
      user_id: 'alice', agent_id: 'codex', session_id: 's1', ts: T_EVENT,
    });
    await compress(sql, { user_id: 'alice' });
    const before = await recall(sql, { user_id: 'alice', query: 'temperature' });
    expect(before.length).toBe(1);

    const memId = before[0]!.id;
    expect(await forget(sql, memId)).toBe(true);

    const afterCurrent = await recall(sql, { user_id: 'alice', query: 'temperature' });
    expect(afterCurrent.length).toBe(0);

    const asOfPast = await recall(sql, { user_id: 'alice', query: 'temperature', as_of: T_EVENT });
    expect(asOfPast.length).toBe(1);
  });

  test('forget on already-forgotten returns false', async () => {
    const sql = await openTestDb();
    await remember(sql, 'x', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await compress(sql, { user_id: 'alice' });
    const hit = (await recall(sql, { user_id: 'alice', query: 'x' }))[0]!;
    expect(await forget(sql, hit.id)).toBe(true);
    expect(await forget(sql, hit.id)).toBe(false);
  });
});

describe('recall — filters', () => {
  test('type filter', async () => {
    const sql = await openTestDb();
    await remember(sql, 'fact one', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await compress(sql, { user_id: 'alice' });
    const epi = await recall(sql, { user_id: 'alice', query: 'fact', type: 'episodic' });
    const sem = await recall(sql, { user_id: 'alice', query: 'fact', type: 'semantic' });
    expect(epi.length).toBe(1);
    expect(sem.length).toBe(0);
  });

  test('agent filter — null agent_id is shared (visible to all)', async () => {
    const sql = await openTestDb();
    await remember(sql, 'shared fact', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await compress(sql, { user_id: 'alice' });
    const codex = await recall(sql, { user_id: 'alice', query: 'shared', agent_id: 'codex' });
    const claude = await recall(sql, { user_id: 'alice', query: 'shared', agent_id: 'claude' });
    expect(codex.length).toBe(1);
    expect(claude.length).toBe(0);
  });
});

describe('recall — the hybrid default follows whether an embedder exists', () => {
  test('without an embedder it is FTS-only (works without throwing)', async () => {
    const sql = await openTestDb();
    await remember(sql, 'quarterly planning notes', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await compress(sql, { user_id: 'alice' });
    const rows = await recall(sql, { user_id: 'alice', query: 'planning' });
    expect(rows.length).toBeGreaterThan(0);
  });

  test('with an embedder it goes hybrid — even when hybrid is not stated', async () => {
    const sql = await openTestDb();
    await remember(sql, 'quarterly planning notes', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await compress(sql, { user_id: 'alice' });
    const embedder = makeEmbedder({ kind: 'stub' });
    let embedCalls = 0;
    const spy = { ...embedder, async embed(texts: string[]) { embedCalls++; return embedder.embed(texts); } };
    await recall(sql, { user_id: 'alice', query: 'planning', embedder: spy });
    // only the hybrid path embeds the query → if it was called, the vector branch ran
    expect(embedCalls).toBeGreaterThan(0);
  });

  test('an explicit hybrid=false is FTS-only even with an embedder', async () => {
    const sql = await openTestDb();
    await remember(sql, 'quarterly planning notes', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await compress(sql, { user_id: 'alice' });
    const embedder = makeEmbedder({ kind: 'stub' });
    let embedCalls = 0;
    const spy = { ...embedder, async embed(texts: string[]) { embedCalls++; return embedder.embed(texts); } };
    await recall(sql, { user_id: 'alice', query: 'planning', embedder: spy, hybrid: false });
    expect(embedCalls).toBe(0);
  });
});

describe('recall — recency_weight', () => {
  async function seedTwo(sql: Awaited<ReturnType<typeof openTestDb>>, u: string) {
    const day = 86400000, base = now() - 40 * day;
    // Same topic, different times — the FTS scores are similar and only the time differs.
    await remember(sql, 'personal best race time was 27:12', { user_id: u, agent_id: 'a', session_id: 'old', ts: base });
    await compress(sql, { user_id: u });
    await remember(sql, 'personal best race time improved to 25:50', { user_id: u, agent_id: 'a', session_id: 'new', ts: base + 30 * day });
    await compress(sql, { user_id: u });
  }

  test('the default (0) keeps the existing behaviour — time does not change the ranking', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    await seedTwo(sql, u);
    const a = await recall(sql, { user_id: u, query: 'personal best race time', limit: 2 });
    const b = await recall(sql, { user_id: u, query: 'personal best race time', limit: 2, recency_weight: 0 });
    expect(a.map(r => r.id)).toEqual(b.map(r => r.id));
  });

  test('a large weight puts the newest memory first', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    await seedTwo(sql, u);
    const rows = await recall(sql, { user_id: u, query: 'personal best race time', limit: 2, recency_weight: 0.9 });
    expect(rows.length).toBe(2);
    expect(Number(rows[0]!.valid_at)).toBeGreaterThan(Number(rows[1]!.valid_at));
  });

  test('a single candidate is returned as is (nothing to sort)', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    await remember(sql, 'single memory about yoga', { user_id: u, agent_id: 'a', session_id: 's1' });
    await compress(sql, { user_id: u });
    const rows = await recall(sql, { user_id: u, query: 'yoga', limit: 5, recency_weight: 0.5 });
    expect(rows.length).toBe(1);
  });
});

describe('recall — query safety (PG websearch_to_tsquery)', () => {
  test('punctuation-heavy queries (=, ., -)', async () => {
    const sql = await openTestDb();
    await remember(sql, '분석 결과 R=0.87 (p<0.05)',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await compress(sql, { user_id: 'alice' });
    // websearch tokenizes R, 0, 87 — at least one token matches
    const hits = await recall(sql, { user_id: 'alice', query: 'R=0.87' });
    expect(hits.length).toBe(1);
  });

  test('quotes and parens do not crash', async () => {
    const sql = await openTestDb();
    await remember(sql, 'said "hello" loudly',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await compress(sql, { user_id: 'alice' });
    expect((await recall(sql, { user_id: 'alice', query: '"hello"' })).length).toBe(1);
    expect((await recall(sql, { user_id: 'alice', query: '(hello)' })).length).toBe(1);
  });

  test('all-punctuation query returns no hits without crash', async () => {
    const sql = await openTestDb();
    await remember(sql, 'something',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await compress(sql, { user_id: 'alice' });
    expect((await recall(sql, { user_id: 'alice', query: '!@#$%' })).length).toBe(0);
  });
});

describe('ulid — sortable', () => {
  test('ids generated later sort higher', () => {
    const a = ulid(1700000000000);
    const b = ulid(1800000000000);
    expect(a < b).toBe(true);
  });
})

describe('rerank silent-failure instrumentation', () => {
  test('when the reranker fails it is marked as failed and the ranking stays as it was', async () => {
    // Does not hit an external API — it goes to a closed local port and is refused at once (a real service would drag on to a 60 s timeout during an outage).
    const { rerank } = await import('../src/rerank.ts');
    const saved = process.env['SEDEON_RERANK_URL'];
    process.env['SEDEON_RERANK_URL'] = 'http://127.0.0.1:1';
    try {
      const items = [{ id: 'a', text: 'x' }, { id: 'b', text: 'y' }];
      const res = await rerank('q', items, { provider: 'local', timeoutMs: 3_000 });
      expect(res.applied).toBe(false);
      expect(res.order).toEqual(['a', 'b']);
      expect(res.error).toBeTruthy();
    } finally {
      if (saved != null) process.env['SEDEON_RERANK_URL'] = saved;
      else delete process.env['SEDEON_RERANK_URL'];
    }
  }, 10_000);

  test("local reranking sends no top_n and keeps the server's order, as the memory system was measured", async () => {
    const { rerank } = await import('../src/rerank.ts');
    let sent: Record<string, unknown> = {};
    // A server that scores every document and lists them in index order.
    const srv = Bun.serve({ port: 0, fetch: async (req) => {
      sent = await req.json() as Record<string, unknown>;
      const docs = sent['documents'] as string[];
      return Response.json({ results: docs.map((_, index) => ({ index, relevance_score: index / 10 })) });
    } });
    const saved = process.env['SEDEON_RERANK_URL'];
    process.env['SEDEON_RERANK_URL'] = `http://127.0.0.1:${srv.port}`;
    try {
      const items = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, text: id }));
      const res = await rerank('q', items, { provider: 'local', topN: 2, timeoutMs: 3_000 });
      expect('top_n' in sent).toBe(false);
      expect(res.order).toEqual(['a', 'b', 'c', 'd', 'e']);
      expect([...res.scores.keys()]).toEqual(['a', 'b', 'c', 'd', 'e']);
    } finally {
      srv.stop(true);
      if (saved != null) process.env['SEDEON_RERANK_URL'] = saved;
      else delete process.env['SEDEON_RERANK_URL'];
    }
  }, 10_000);

  test('the counter is reset', async () => {
    const { rerankStats, resetRerankStats } = await import('../src/memory.ts');
    rerankStats.attempted = 7; rerankStats.failed = 7; rerankStats.firstError = 'x';
    resetRerankStats();
    expect(rerankStats.attempted).toBe(0);
    expect(rerankStats.failed).toBe(0);
    expect(rerankStats.firstError).toBeNull();
  });

  test('without a key it returns the original ranking without a call', async () => {
    const { rerank } = await import('../src/rerank.ts');
    const saved = process.env['JINA_API_KEY'];
    delete process.env['JINA_API_KEY'];
    try {
      const res = await rerank('q', [{ id: 'a', text: 'x' }, { id: 'b', text: 'y' }], {});
      expect(res.applied).toBe(false);
      expect(res.order).toEqual(['a', 'b']);
      expect(res.error).toContain('JINA_API_KEY');
    } finally {
      if (saved != null) process.env['JINA_API_KEY'] = saved;
    }
  });
});
;

describe('transaction-local settings', () => {
  test('B10: a refused setting does not abort the transaction — the next query still runs', async () => {
    const sql = await openTestDb();
    const out = await sql.begin(async (tx) => {
      const refused = await trySetLocal(tx, 'statement_timeout', 'not-a-duration');
      const [row] = await tx<Array<{ one: number }>>`SELECT 1 AS one`;
      const applied = await trySetLocal(tx, 'hnsw.iterative_scan', 'strict_order');
      const [shown] = await tx<Array<{ v: string }>>`SELECT current_setting('hnsw.iterative_scan', true) AS v`;
      return { refused, one: row!.one, applied, v: shown!.v };
    });
    expect(out).toEqual({ refused: false, one: 1, applied: true, v: 'strict_order' });
    const [after] = await sql<Array<{ v: string | null }>>`SELECT current_setting('hnsw.iterative_scan', true) AS v`;
    expect(after!.v).not.toBe('strict_order');
  });
});
