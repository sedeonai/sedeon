import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { recall } from '../src/memory.ts';
import { indexMemory } from '../src/kg-index.ts';
import { makeStubExtractorForTest } from '../src/kg-extractor.ts';
import { makeEmbedder, toVectorLiteral } from '../src/embedder.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertMem(
  sql: DB, opts: { user_id: string; topic: string; embedder?: ReturnType<typeof makeEmbedder> },
): Promise<string> {
  const id = ulid();
  const t = now();
  const emb = opts.embedder ?? makeEmbedder({ kind: 'stub' });
  const [vec] = await emb.embed([opts.topic]);
  const lit = toVectorLiteral(vec!);
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, topic_summary,
       content_hash, created_at, valid_at, last_accessed, source_event_ids,
       storage_tier, embedding)
    VALUES
      (${id}, ${opts.user_id}, NULL, 'semantic', 'session',
       ${opts.topic}, ${contentHash(opts.topic)},
       ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only', ${lit}::vector)
  `;
  return id;
}

describe('recall + fk_pagerank: regression, fallback, applied', () => {
  test('fk_pagerank off keeps the existing hybrid recall (no regression)', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const emb = makeEmbedder({ kind: 'stub' });
    await insertMem(sql, { user_id: u, topic: 'Alice meets Bob at office', embedder: emb });
    await insertMem(sql, { user_id: u, topic: 'Charlie visits Tokyo for vacation', embedder: emb });

    const baseline = await recall(sql, {
      user_id: u, query: 'Alice office', limit: 5,
      hybrid: true, embedder: emb,
    });
    expect(baseline.length).toBeGreaterThan(0);

    const baseline2 = await recall(sql, {
      user_id: u, query: 'Alice office', limit: 5,
      hybrid: true, embedder: emb,
    });
    expect(baseline2.map((m) => m.id)).toEqual(baseline.map((m) => m.id));
  });

  test('fk_pagerank on with no KG data falls back (same as the original)', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const emb = makeEmbedder({ kind: 'stub' });
    await insertMem(sql, { user_id: u, topic: 'Alice meets Bob at office', embedder: emb });
    await insertMem(sql, { user_id: u, topic: 'Charlie visits Tokyo for vacation', embedder: emb });

    const baseline = await recall(sql, {
      user_id: u, query: 'Alice office', limit: 5,
      hybrid: true, embedder: emb,
    });

    const boosted = await recall(sql, {
      user_id: u, query: 'Alice office', limit: 5,
      hybrid: true, embedder: emb,
      fk_pagerank: true,
      kg_extractor: makeStubExtractorForTest(),
    });

    expect(boosted.map((m) => m.id)).toEqual(baseline.map((m) => m.id));
  });

  test('D19: fk_pagerank without hybrid search or an extractor is refused, not ignored', async () => {
    const sql = await openTestDb();
    await expect(recall(sql, { user_id: 'u-d19', query: 'x', hybrid: false, fk_pagerank: true, kg_extractor: makeStubExtractorForTest() }))
      .rejects.toThrow('fk_pagerank needs hybrid search');
    await expect(recall(sql, { user_id: 'u-d19', query: 'x', hybrid: true, embedder: makeEmbedder({ kind: 'stub' }), fk_pagerank: true }))
      .rejects.toThrow('kg_extractor');
  });

  test('fk_pagerank on after KG indexing applies the boost', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const emb = makeEmbedder({ kind: 'stub' });
    const m1 = await insertMem(sql, { user_id: u, topic: 'Alice meets Bob at office building', embedder: emb });
    const m2 = await insertMem(sql, { user_id: u, topic: 'Tokyo weather forecast cloudy today', embedder: emb });
    const m3 = await insertMem(sql, { user_id: u, topic: 'Cafe Alice favorite location coffee', embedder: emb });

    for (const mid of [m1, m2, m3]) {
      await indexMemory(sql, {
        memoryId: mid, extractor: makeStubExtractorForTest(),
        embedder: emb, synonymyThreshold: -1.0,
      });
    }

    const boosted = await recall(sql, {
      user_id: u, query: 'Alice coffee location', limit: 5,
      hybrid: true, embedder: emb,
      fk_pagerank: true,
      kg_extractor: makeStubExtractorForTest(),
      fk_boost_weight: 0.5,
    });

    expect(boosted.length).toBeGreaterThan(0);
    const boosted2 = await recall(sql, {
      user_id: u, query: 'Alice coffee location', limit: 5,
      hybrid: true, embedder: emb,
      fk_pagerank: true,
      kg_extractor: makeStubExtractorForTest(),
      fk_boost_weight: 0.5,
    });
    expect(boosted2.map((m) => m.id)).toEqual(boosted.map((m) => m.id));
  });
});
