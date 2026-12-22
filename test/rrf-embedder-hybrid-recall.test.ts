import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { remember, recall, compress, embedBackfill } from '../src/memory.ts';
import { makeEmbedder, toVectorLiteral } from '../src/embedder.ts';
import { rrfMerge } from '../src/rrf.ts';

afterAll(async () => { await closeTestDb(); });

describe('rrf — pure logic', () => {
  test('single list passthrough', () => {
    const merged = rrfMerge([[{ id: 'a' }, { id: 'b' }, { id: 'c' }]]);
    expect(merged.map((x) => x.id)).toEqual(['a', 'b', 'c']);
  });

  test('two lists boost overlapping ids', () => {
    const merged = rrfMerge([
      [{ id: 'a' }, { id: 'b' }, { id: 'c' }],  // a > b > c
      [{ id: 'c' }, { id: 'd' }, { id: 'a' }],  // c > d > a
    ]);
    const top2 = merged.slice(0, 2).map((x) => x.id).sort();
    expect(top2).toEqual(['a', 'c']);
  });

  test('limit clamps output', () => {
    const merged = rrfMerge([[{ id: 'a' }, { id: 'b' }, { id: 'c' }]], { limit: 2 });
    expect(merged.length).toBe(2);
  });
});

describe('embedder — stub determinism', () => {
  test('same input → same vector', async () => {
    const e = makeEmbedder({ kind: 'stub' });
    const [v1] = await e.embed(['hello']);
    const [v2] = await e.embed(['hello']);
    expect(v1).toEqual(v2!);
    expect(v1!.length).toBe(384);
  });

  test('different input → different vector', async () => {
    const e = makeEmbedder({ kind: 'stub' });
    const [v1, v2] = await e.embed(['hello', 'world']);
    expect(v1).not.toEqual(v2!);
  });

  test('toVectorLiteral format', () => {
    expect(toVectorLiteral([1, 2, 3])).toBe('[1,2,3]');
  });
});

describe('embedBackfill — stub end-to-end', () => {
  test('fills embedding for compacted memories', async () => {
    const sql = await openTestDb();
    await remember(sql, 'temperature is 22',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await compress(sql, { user_id: 'alice' });

    const before = await sql<Array<{ embedding: unknown }>>`SELECT embedding FROM memories`;
    expect(before[0]!.embedding).toBeNull();

    const e = makeEmbedder({ kind: 'stub' });
    const res = await embedBackfill(sql, { embedder: e });
    expect(res.scanned).toBe(1);
    expect(res.embedded).toBe(1);
    expect(res.errors).toBe(0);

    const after = await sql<Array<{ has_emb: boolean }>>`
      SELECT (embedding IS NOT NULL) AS has_emb FROM memories
    `;
    expect(after[0]!.has_emb).toBe(true);
  });

  test('idempotent — second backfill skips already-embedded', async () => {
    const sql = await openTestDb();
    await remember(sql, 'x', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await compress(sql, { user_id: 'alice' });
    const e = makeEmbedder({ kind: 'stub' });
    await embedBackfill(sql, { embedder: e });
    const r2 = await embedBackfill(sql, { embedder: e });
    expect(r2.scanned).toBe(0);
  });
});

describe('recall — hybrid (stub embedder + RRF)', () => {
  test('hybrid mode returns results combining FTS + vector', async () => {
    const sql = await openTestDb();
    await remember(sql, 'temperature reading',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await remember(sql, 'unrelated content here',
      { user_id: 'alice', agent_id: 'codex', session_id: 's2' });
    await compress(sql, { user_id: 'alice' });

    const e = makeEmbedder({ kind: 'stub' });
    await embedBackfill(sql, { embedder: e });

    const hits = await recall(sql, {
      user_id: 'alice', query: 'temperature',
      hybrid: true, embedder: e, limit: 5,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.topic_summary.includes('temperature'))).toBe(true);
  });

  test('hybrid without embedded memories still returns FTS results', async () => {
    const sql = await openTestDb();
    await remember(sql, 'hello',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await compress(sql, { user_id: 'alice' });

    const e = makeEmbedder({ kind: 'stub' });
    const hits = await recall(sql, {
      user_id: 'alice', query: 'hello',
      hybrid: true, embedder: e,
    });
    expect(hits.length).toBe(1);
  });

  test('hybrid mode respects bi-temporal as_of filter', async () => {
    const sql = await openTestDb();
    const T = 1700000000000;
    await remember(sql, 'old fact',
      { user_id: 'alice', agent_id: 'codex', session_id: 's1', ts: T });
    await compress(sql, { user_id: 'alice' });
    const e = makeEmbedder({ kind: 'stub' });
    await embedBackfill(sql, { embedder: e });

    const hits = await recall(sql, {
      user_id: 'alice', query: 'fact',
      hybrid: true, embedder: e,
      as_of: T - 1000,
    });
    expect(hits.length).toBe(0);
  });

  test('hybrid=true without embedder throws clear error', async () => {
    const sql = await openTestDb();
    await remember(sql, 'x', { user_id: 'alice', agent_id: 'codex', session_id: 's1' });
    await compress(sql, { user_id: 'alice' });
    expect(recall(sql, { user_id: 'alice', query: 'x', hybrid: true })).rejects.toThrow(/embedder/);
  });
});
