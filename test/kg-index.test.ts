import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { makeStubExtractorForTest } from '../src/kg-extractor.ts';
import { makeEmbedder } from '../src/embedder.ts';
import { indexMemory, indexAll } from '../src/kg-index.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertMem(
  sql: DB,
  opts: { id?: string; user_id: string; topic: string; truth?: string | null },
): Promise<string> {
  const id = opts.id ?? ulid();
  const t = now();
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, topic_summary, compiled_truth,
       content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
    VALUES
      (${id}, ${opts.user_id}, NULL, 'semantic', 'session',
       ${opts.topic}, ${opts.truth ?? null}, ${contentHash(opts.topic)},
       ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')
  `;
  return id;
}

describe('indexMemory', () => {
  test('creates phrases/triples and maps memory_nodes', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const mid = await insertMem(sql, {
      user_id: u,
      topic: 'Alice works with Bob on Project Alpha',
    });

    const res = await indexMemory(sql, {
      memoryId: mid,
      extractor: makeStubExtractorForTest(),
      embedder: makeEmbedder({ kind: 'stub' }),
    });

    expect(res.phrases).toBeGreaterThanOrEqual(2);
    expect(res.new_nodes).toBeGreaterThanOrEqual(2);
    expect(res.relation_edges).toBeGreaterThanOrEqual(1);
    expect(res.errors).toEqual([]);

    const mn = await sql<Array<{ n: number }>>`
      SELECT COUNT(*)::int AS n FROM kg_memory_nodes WHERE memory_id = ${mid}
    `;
    expect(mn[0]!.n).toBe(res.phrases);
  });

  test('empty text has no effect', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const mid = await insertMem(sql, { user_id: u, topic: '   ' });
    const res = await indexMemory(sql, {
      memoryId: mid,
      extractor: makeStubExtractorForTest(),
      embedder: makeEmbedder({ kind: 'stub' }),
    });
    expect(res.phrases).toBe(0);
    expect(res.relation_edges).toBe(0);
  });

  test('re-run is idempotent — previous edges are deleted and recreated', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const mid = await insertMem(sql, {
      user_id: u,
      topic: 'Sample text with Alice meeting Bob',
    });

    const first = await indexMemory(sql, {
      memoryId: mid,
      extractor: makeStubExtractorForTest(),
      embedder: makeEmbedder({ kind: 'stub' }),
    });
    const second = await indexMemory(sql, {
      memoryId: mid,
      extractor: makeStubExtractorForTest(),
      embedder: makeEmbedder({ kind: 'stub' }),
    });

    expect(second.new_nodes).toBe(0);
    expect(second.relation_edges).toBe(first.relation_edges);

    const edges = await sql<Array<{ n: number }>>`
      SELECT COUNT(*)::int AS n FROM kg_edges
      WHERE memory_id = ${mid} AND kind = 'relation'
    `;
    expect(edges[0]!.n).toBe(first.relation_edges);
  });

  test('doc_freq accumulates — +1 when the same phrase appears in two memories', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const m1 = await insertMem(sql, { user_id: u, topic: 'Alice goes to Tokyo Station' });
    const m2 = await insertMem(sql, { user_id: u, topic: 'Alice meets friend at Cafe' });

    await indexMemory(sql, {
      memoryId: m1, extractor: makeStubExtractorForTest(),
      embedder: makeEmbedder({ kind: 'stub' }),
    });
    await indexMemory(sql, {
      memoryId: m2, extractor: makeStubExtractorForTest(),
      embedder: makeEmbedder({ kind: 'stub' }),
    });

    const alice = await sql<Array<{ doc_freq: number }>>`
      SELECT doc_freq FROM kg_nodes WHERE user_id = ${u} AND normalized_text = 'alice'
    `;
    expect(alice.length).toBe(1);
    expect(alice[0]!.doc_freq).toBe(2);
  });

  test('B8: indexing a memory again does not raise doc_freq — it counts memories, not runs', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const m1 = await insertMem(sql, { user_id: u, topic: 'Alice goes to Tokyo Station' });
    const m2 = await insertMem(sql, { user_id: u, topic: 'Alice meets friend at Cafe' });
    for (const m of [m1, m1, m2, m2, m1]) {
      await indexMemory(sql, { memoryId: m, extractor: makeStubExtractorForTest(), embedder: makeEmbedder({ kind: 'stub' }) });
    }
    const alice = await sql<Array<{ doc_freq: number }>>`
      SELECT doc_freq FROM kg_nodes WHERE user_id = ${u} AND normalized_text = 'alice'`;
    expect(alice.map(r => r.doc_freq)).toEqual([2]);
  });

  test('synonymy edges — cosine at or above the threshold creates edges in both directions', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const m1 = await insertMem(sql, { user_id: u, topic: 'Alice meets Bob' });

    // the stub embedder is random, so cosine is low — lower the threshold so every adjacent node is a synonymy candidate.
    const res = await indexMemory(sql, {
      memoryId: m1,
      extractor: makeStubExtractorForTest(),
      embedder: makeEmbedder({ kind: 'stub' }),
      synonymyThreshold: -1.0,
    });

    if (res.phrases >= 2) {
      expect(res.synonymy_edges).toBeGreaterThan(0);
    }

    const syn = await sql<Array<{ n: number }>>`
      SELECT COUNT(*)::int AS n FROM kg_edges
      WHERE user_id = ${u} AND kind = 'synonymy' AND memory_id IS NULL
    `;
    expect(syn[0]!.n).toBe(res.synonymy_edges);
  });
});

describe('indexAll', () => {
  test('indexes every memory and returns the aggregate', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    await insertMem(sql, { user_id: u, topic: 'First memory text Alice Tokyo' });
    await insertMem(sql, { user_id: u, topic: 'Second memory Bob Paris' });
    await insertMem(sql, { user_id: u, topic: 'Third memory Charlie London' });

    const res = await indexAll(sql, {
      userId: u,
      extractor: makeStubExtractorForTest(),
      embedder: makeEmbedder({ kind: 'stub' }),
      concurrency: 2,
    });

    expect(res.total).toBe(3);
    expect(res.indexed).toBe(3);
    expect(res.total_nodes).toBeGreaterThan(0);
    expect(res.failed).toEqual([]);
  });

  test('skips memories whose invalid_at is not NULL', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const valid = await insertMem(sql, { user_id: u, topic: 'Valid memory Alice' });
    const dead = await insertMem(sql, { user_id: u, topic: 'Dead memory Bob' });
    await sql`UPDATE memories SET invalid_at = ${now()} WHERE id = ${dead}`;

    const res = await indexAll(sql, {
      userId: u,
      extractor: makeStubExtractorForTest(),
      embedder: makeEmbedder({ kind: 'stub' }),
    });

    expect(res.total).toBe(1);
    const dm = await sql<Array<{ n: number }>>`
      SELECT COUNT(*)::int AS n FROM kg_memory_nodes WHERE memory_id = ${dead}
    `;
    expect(dm[0]!.n).toBe(0);
    const vm = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM kg_memory_nodes WHERE memory_id = ${valid}`;
    expect(vm[0]!.n).toBeGreaterThan(0);
  });

  test('skipIndexed: does not reprocess an already indexed memory', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    await insertMem(sql, { user_id: u, topic: 'First memory text Alice Tokyo' });
    await insertMem(sql, { user_id: u, topic: 'Second memory Bob Paris' });

    const first = await indexAll(sql, {
      userId: u,
      extractor: makeStubExtractorForTest(),
      embedder: makeEmbedder({ kind: 'stub' }),
    });
    expect(first.total).toBe(2);

    const second = await indexAll(sql, {
      userId: u,
      extractor: makeStubExtractorForTest(),
      embedder: makeEmbedder({ kind: 'stub' }),
      skipIndexed: true,
    });
    expect(second.total).toBe(0);
    expect(second.indexed).toBe(0);

    const third = await indexAll(sql, {
      userId: u,
      extractor: makeStubExtractorForTest(),
      embedder: makeEmbedder({ kind: 'stub' }),
    });
    expect(third.total).toBe(2);
  });

  test('skipIndexed: resuming after an interruption processes only the unprocessed ones', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const done = await insertMem(sql, { user_id: u, topic: 'Indexed memory Alice Tokyo' });
    await insertMem(sql, { user_id: u, topic: 'Pending memory Bob Paris' });

    await indexMemory(sql, {
      memoryId: done,
      extractor: makeStubExtractorForTest(),
      embedder: makeEmbedder({ kind: 'stub' }),
    });

    const res = await indexAll(sql, {
      userId: u,
      extractor: makeStubExtractorForTest(),
      embedder: makeEmbedder({ kind: 'stub' }),
      skipIndexed: true,
    });

    expect(res.total).toBe(1);
    expect(res.indexed).toBe(1);
    expect(res.failed).toEqual([]);
  });
});
