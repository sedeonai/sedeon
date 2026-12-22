import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertMem(sql: DB, opts: { id?: string; user_id: string; topic: string }): Promise<string> {
  const id = opts.id ?? ulid();
  const t = now();
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, topic_summary,
       content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
    VALUES
      (${id}, ${opts.user_id}, NULL, 'semantic', 'session',
       ${opts.topic}, ${contentHash(opts.topic)},
       ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')
  `;
  return id;
}

async function insertNode(
  sql: DB,
  opts: { user_id: string; normalized: string; raw?: string; org_id?: string | null },
): Promise<string> {
  const id = ulid();
  await sql`
    INSERT INTO kg_nodes (id, user_id, org_id, normalized_text, raw_text, created_at)
    VALUES (${id}, ${opts.user_id}, ${opts.org_id ?? null},
            ${opts.normalized}, ${opts.raw ?? opts.normalized}, ${now()})
  `;
  return id;
}

describe('kg_nodes: basics + duplicate prevention', () => {
  test('INSERT/SELECT round trip', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const id = await insertNode(sql, { user_id: u, normalized: 'project alpha', raw: 'Project Alpha' });
    const rows = await sql<Array<{ id: string; normalized_text: string; doc_freq: number }>>`
      SELECT id, normalized_text, doc_freq FROM kg_nodes WHERE id = ${id}
    `;
    expect(rows.length).toBe(1);
    expect(rows[0]!.normalized_text).toBe('project alpha');
    expect(rows[0]!.doc_freq).toBe(1);
  });

  test('throws on a (user_id, normalized_text) UNIQUE violation', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    await insertNode(sql, { user_id: u, normalized: 'dup phrase' });
    let threw = false;
    try {
      await insertNode(sql, { user_id: u, normalized: 'dup phrase' });
    } catch { threw = true; }
    expect(threw).toBe(true);
  });

  test('the same normalized_text is fine for another user (isolation)', async () => {
    const sql = await openTestDb();
    const u1 = `u_${ulid()}`;
    const u2 = `u_${ulid()}`;
    await insertNode(sql, { user_id: u1, normalized: 'shared term' });
    await insertNode(sql, { user_id: u2, normalized: 'shared term' });
    const rows = await sql`SELECT COUNT(*)::int AS n FROM kg_nodes WHERE normalized_text = 'shared term'`;
    expect((rows[0] as { n: number }).n).toBeGreaterThanOrEqual(2);
  });
});

describe('kg_edges: FK CASCADE + CHECK', () => {
  test('relation edge INSERT succeeds', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const mid = await insertMem(sql, { user_id: u, topic: 'edge src memory' });
    const a = await insertNode(sql, { user_id: u, normalized: 'alice' });
    const b = await insertNode(sql, { user_id: u, normalized: 'bob' });

    const eid = ulid();
    await sql`
      INSERT INTO kg_edges (id, user_id, src_node, dst_node, kind, weight, predicate, memory_id, created_at)
      VALUES (${eid}, ${u}, ${a}, ${b}, 'relation', 0.8, 'works_with', ${mid}, ${now()})
    `;
    const rows = await sql<Array<{ predicate: string; weight: number }>>`
      SELECT predicate, weight FROM kg_edges WHERE id = ${eid}
    `;
    expect(rows[0]!.predicate).toBe('works_with');
    expect(Number(rows[0]!.weight)).toBeCloseTo(0.8, 3);
  });

  test('a synonymy edge allows memory_id NULL', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const a = await insertNode(sql, { user_id: u, normalized: 'foo' });
    const b = await insertNode(sql, { user_id: u, normalized: 'foo bar' });
    await sql`
      INSERT INTO kg_edges (id, user_id, src_node, dst_node, kind, memory_id, created_at)
      VALUES (${ulid()}, ${u}, ${a}, ${b}, 'synonymy', NULL, ${now()})
    `;
    const rows = await sql`SELECT COUNT(*)::int AS n FROM kg_edges WHERE kind = 'synonymy' AND user_id = ${u}`;
    expect((rows[0] as { n: number }).n).toBe(1);
  });

  test('throws on a CHECK(kind IN relation/synonymy) violation', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const a = await insertNode(sql, { user_id: u, normalized: 'x' });
    const b = await insertNode(sql, { user_id: u, normalized: 'y' });
    let threw = false;
    try {
      await sql`
        INSERT INTO kg_edges (id, user_id, src_node, dst_node, kind, created_at)
        VALUES (${ulid()}, ${u}, ${a}, ${b}, 'invalid_kind', ${now()})
      `;
    } catch { threw = true; }
    expect(threw).toBe(true);
  });

  test('deleting a node cascades to its edges', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const a = await insertNode(sql, { user_id: u, normalized: 'cascade src' });
    const b = await insertNode(sql, { user_id: u, normalized: 'cascade dst' });
    await sql`
      INSERT INTO kg_edges (id, user_id, src_node, dst_node, kind, created_at)
      VALUES (${ulid()}, ${u}, ${a}, ${b}, 'synonymy', ${now()})
    `;
    await sql`DELETE FROM kg_nodes WHERE id = ${a}`;
    const rows = await sql`SELECT COUNT(*)::int AS n FROM kg_edges WHERE src_node = ${a}`;
    expect((rows[0] as { n: number }).n).toBe(0);
  });
});

describe('kg_memory_nodes: composite PK + CASCADE', () => {
  test('INSERT/SELECT, and throws on a duplicate (memory,node)', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const mid = await insertMem(sql, { user_id: u, topic: 'mem with nodes' });
    const nid = await insertNode(sql, { user_id: u, normalized: 'concept' });
    await sql`INSERT INTO kg_memory_nodes (memory_id, node_id, weight) VALUES (${mid}, ${nid}, 1.5)`;

    let threw = false;
    try {
      await sql`INSERT INTO kg_memory_nodes (memory_id, node_id) VALUES (${mid}, ${nid})`;
    } catch { threw = true; }
    expect(threw).toBe(true);
  });

  test('deleting a memory cascades to its mappings', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const mid = await insertMem(sql, { user_id: u, topic: 'to be deleted' });
    const nid = await insertNode(sql, { user_id: u, normalized: 'concept2' });
    await sql`INSERT INTO kg_memory_nodes (memory_id, node_id) VALUES (${mid}, ${nid})`;
    await sql`DELETE FROM memories WHERE id = ${mid}`;
    const rows = await sql`SELECT COUNT(*)::int AS n FROM kg_memory_nodes WHERE memory_id = ${mid}`;
    expect((rows[0] as { n: number }).n).toBe(0);
  });

  test('deleting a node cascades to its mappings', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const mid = await insertMem(sql, { user_id: u, topic: 'mem keep' });
    const nid = await insertNode(sql, { user_id: u, normalized: 'concept3' });
    await sql`INSERT INTO kg_memory_nodes (memory_id, node_id) VALUES (${mid}, ${nid})`;
    await sql`DELETE FROM kg_nodes WHERE id = ${nid}`;
    const rows = await sql`SELECT COUNT(*)::int AS n FROM kg_memory_nodes WHERE node_id = ${nid}`;
    expect((rows[0] as { n: number }).n).toBe(0);
  });
});
