import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, now } from '../src/db.ts';
import { personalizedPageRank, memoryScoresFromPageRank } from '../src/kg-pagerank.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertNode(
  sql: DB, opts: { user_id: string; normalized: string; doc_freq?: number },
): Promise<string> {
  const id = ulid();
  await sql`
    INSERT INTO kg_nodes (id, user_id, normalized_text, raw_text, doc_freq, created_at)
    VALUES (${id}, ${opts.user_id}, ${opts.normalized}, ${opts.normalized},
            ${opts.doc_freq ?? 1}, ${now()})
  `;
  return id;
}

async function insertEdge(
  sql: DB, opts: { user_id: string; src: string; dst: string; weight?: number; kind?: 'relation' | 'synonymy' },
): Promise<void> {
  await sql`
    INSERT INTO kg_edges (id, user_id, src_node, dst_node, kind, weight, created_at)
    VALUES (${ulid()}, ${opts.user_id}, ${opts.src}, ${opts.dst},
            ${opts.kind ?? 'relation'}, ${opts.weight ?? 1.0}, ${now()})
  `;
}

describe('PageRank: edge cases', () => {
  test('empty graph gives empty scores', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const res = await personalizedPageRank(sql, { userId: u, seedNodeIds: [] });
    expect(res.nodeCount).toBe(0);
    expect(res.scores.size).toBe(0);
  });

  test('no seed gives uniform PageRank', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const a = await insertNode(sql, { user_id: u, normalized: 'a' });
    const b = await insertNode(sql, { user_id: u, normalized: 'b' });
    const c = await insertNode(sql, { user_id: u, normalized: 'c' });
    const res = await personalizedPageRank(sql, { userId: u, seedNodeIds: [] });
    expect(res.scores.size).toBe(3);
    const a_s = res.scores.get(a)!;
    const b_s = res.scores.get(b)!;
    const c_s = res.scores.get(c)!;
    expect(a_s).toBeCloseTo(1 / 3, 3);
    expect(b_s).toBeCloseTo(1 / 3, 3);
    expect(c_s).toBeCloseTo(1 / 3, 3);
  });
});

describe('PageRank: seed propagation', () => {
  test('the seed node scores highest (with no edges)', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const a = await insertNode(sql, { user_id: u, normalized: 'a' });
    const b = await insertNode(sql, { user_id: u, normalized: 'b' });
    const c = await insertNode(sql, { user_id: u, normalized: 'c' });

    const res = await personalizedPageRank(sql, { userId: u, seedNodeIds: [a] });
    expect(res.scores.get(a)!).toBeGreaterThan(res.scores.get(b)!);
    expect(res.scores.get(a)!).toBeGreaterThan(res.scores.get(c)!);
  });

  test('a seed neighbour scores higher than a non-neighbour (propagation)', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const a = await insertNode(sql, { user_id: u, normalized: 'a' });
    const b = await insertNode(sql, { user_id: u, normalized: 'b' });
    const c = await insertNode(sql, { user_id: u, normalized: 'c' });

    await insertEdge(sql, { user_id: u, src: a, dst: b });

    const res = await personalizedPageRank(sql, { userId: u, seedNodeIds: [a], damping: 0.5 });
    expect(res.scores.get(b)!).toBeGreaterThan(res.scores.get(c)!);
  });

  test('chain a→b→c, seed a — score: a > b > c', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const a = await insertNode(sql, { user_id: u, normalized: 'a' });
    const b = await insertNode(sql, { user_id: u, normalized: 'b' });
    const c = await insertNode(sql, { user_id: u, normalized: 'c' });
    await insertEdge(sql, { user_id: u, src: a, dst: b });
    await insertEdge(sql, { user_id: u, src: b, dst: c });

    const res = await personalizedPageRank(sql, { userId: u, seedNodeIds: [a], damping: 0.5 });
    const a_s = res.scores.get(a)!;
    const b_s = res.scores.get(b)!;
    const c_s = res.scores.get(c)!;
    expect(a_s).toBeGreaterThan(b_s);
    expect(b_s).toBeGreaterThan(c_s);
  });
});

describe('PageRank: convergence + IDF', () => {
  test('converges — finalDelta < epsilon', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const a = await insertNode(sql, { user_id: u, normalized: 'a' });
    const b = await insertNode(sql, { user_id: u, normalized: 'b' });
    await insertEdge(sql, { user_id: u, src: a, dst: b });
    await insertEdge(sql, { user_id: u, src: b, dst: a });

    const res = await personalizedPageRank(sql, {
      userId: u, seedNodeIds: [a], damping: 0.5, epsilon: 1e-5,
    });
    expect(res.finalDelta).toBeLessThan(1e-4);
    expect(res.iterations).toBeLessThan(20);
  });

  test('IDF mode — a rare seed weighs more', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const rare = await insertNode(sql, { user_id: u, normalized: 'rare', doc_freq: 1 });
    const common = await insertNode(sql, { user_id: u, normalized: 'common', doc_freq: 100 });

    const res = await personalizedPageRank(sql, {
      userId: u, seedNodeIds: [rare, common], useIdf: true,
    });
    expect(res.scores.get(rare)!).toBeGreaterThan(res.scores.get(common)!);
  });
});

describe('memoryScoresFromPageRank', () => {
  test('maps scores back through the memory-node mapping', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;

    const t = now();
    const m1 = ulid(); const m2 = ulid();
    await sql`
      INSERT INTO memories (id, user_id, agent_id, type, tmt_level, topic_summary,
        content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
      VALUES (${m1}, ${u}, NULL, 'semantic', 'session', 'mem 1', 'h1',
              ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only'),
             (${m2}, ${u}, NULL, 'semantic', 'session', 'mem 2', 'h2',
              ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')
    `;
    const n1 = await insertNode(sql, { user_id: u, normalized: 'n1' });
    const n2 = await insertNode(sql, { user_id: u, normalized: 'n2' });
    const n3 = await insertNode(sql, { user_id: u, normalized: 'n3' });

    await sql`INSERT INTO kg_memory_nodes (memory_id, node_id, weight) VALUES
      (${m1}, ${n1}, 1.0), (${m1}, ${n2}, 1.0),
      (${m2}, ${n2}, 1.0), (${m2}, ${n3}, 1.0)`;

    const nodeScores = new Map<string, number>([[n1, 0.5], [n2, 0.3], [n3, 0.1]]);
    const memScores = await memoryScoresFromPageRank(sql, { userId: u, nodeScores });
    expect(memScores.length).toBe(2);
    expect(memScores[0]!.memory_id).toBe(m1);
    expect(memScores[0]!.score).toBeCloseTo(0.8, 3);
    expect(memScores[1]!.memory_id).toBe(m2);
    expect(memScores[1]!.score).toBeCloseTo(0.4, 3);
  });

  test('excludes memories whose invalid_at is not NULL', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const t = now();
    const dead = ulid();
    await sql`
      INSERT INTO memories (id, user_id, agent_id, type, tmt_level, topic_summary,
        content_hash, created_at, valid_at, invalid_at, last_accessed, source_event_ids, storage_tier)
      VALUES (${dead}, ${u}, NULL, 'semantic', 'session', 'dead', 'h',
              ${t}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')
    `;
    const n = await insertNode(sql, { user_id: u, normalized: 'n' });
    await sql`INSERT INTO kg_memory_nodes (memory_id, node_id) VALUES (${dead}, ${n})`;

    const memScores = await memoryScoresFromPageRank(sql, {
      userId: u, nodeScores: new Map([[n, 1.0]]),
    });
    expect(memScores.length).toBe(0);
  });
});
