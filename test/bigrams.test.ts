// The index function body must scale with length (the old body was quadratic) — the result must be the same set, and since the index is a necessary condition that narrows candidates, anything missing from it is missed by grep.
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash } from '../src/db.ts';
import { grepMemories } from '../src/context.ts';

afterAll(async () => { await closeTestDb(); });

const OLD_BODY = `SELECT CASE WHEN t IS NULL OR length(t) < 2 THEN ARRAY[]::text[]
    ELSE ARRAY(SELECT DISTINCT substring(lower(t) FROM i FOR 2)
               FROM generate_series(1, length(t) - 1) AS i
               WHERE substring(t FROM i FOR 2) !~ '\\s')
  END`;

function rng(seed: number): () => number {
  let x = seed >>> 0;
  return () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 2 ** 32; };
}
const ALPHA = [' ', '\t', '\n', 'a', 'B', 'c', 'Z', '가', '나', '힣', '日', 'ア', '😀', 'é', 'É', 'ß', '1', '.', '　', ' ', 'İ', 'Σ'];

describe('sedeon_bigrams', () => {
  test('same set as the old body — fixed cases + 400 random', async () => {
    const sql = await openTestDb();
    const ref = `sedeon_bigrams_ref_${Date.now()}`;
    await sql.unsafe(`CREATE FUNCTION ${ref}(t text) RETURNS text[] AS $f$ ${OLD_BODY} $f$ LANGUAGE sql IMMUTABLE STRICT`);
    try {
      const fixed = ['', 'a', 'ab', 'AB', 'a b', ' ab ', '\t\na b\r\n', '가나다라', '가 나다', 'Hello World', '日本語のテキスト',
        '😀😃 smile😀', 'é combining', 'nbsp here', 'ideo　space', 'ÄÖÜ äöü ẞß', 'İstanbul', 'ΣΑΣ σας', 'ababab', 'aaaa'];
      const r = rng(20261021);
      const random = Array.from({ length: 400 }, (_, k) => Array.from({ length: 1 + ((k * 37) % 300) }, () => ALPHA[Math.floor(r() * ALPHA.length)]).join(''));
      const all = [...fixed, ...random];
      const rows = await sql<Array<{ i: number; same: boolean; n_old: number; n_new: number }>>`
        SELECT i::int, (o @> n AND n @> o) AS same, cardinality(o)::int AS n_old, cardinality(n)::int AS n_new
          FROM (SELECT i, ${sql.unsafe(ref)}(s) AS o, sedeon_bigrams(s) AS n
                  FROM unnest(${all}::text[]) WITH ORDINALITY AS u(s, i)) x`;
      expect(rows.length).toBe(all.length);
      const bad = rows.filter(x => !x.same || x.n_old !== x.n_new).map(x => ({ s: all[x.i - 1], ...x }));
      expect(bad).toEqual([]);
      expect(rows.some(x => x.n_new > 50)).toBe(true);   // the comparison is not vacuous (some sets are large)
    } finally { await sql.unsafe(`DROP FUNCTION IF EXISTS ${ref}(text)`); }
  });

  test('50,000-character Korean passage — INSERT and index computation are fast (the old INSERT took 14.9 s) · grep finds it through the index', async () => {
    const sql = await openTestDb();
    const U = `bigram-${Date.now()}`;
    const body = '예산 항목을 하나씩 검토했다. '.repeat(3200) + '마지막에 납품 일정을 확정했다.';
    expect(body.length).toBeGreaterThan(50_000);
    const id = ulid();
    const t0 = performance.now();
    await sql`
      INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, content_hash, source_event_ids,
                            storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
      VALUES (${id}, ${U}, ${U}, 'agent:w', 'episodic', 'session', 'big', ${body}, ${contentHash(id)}, ${sql.json([])},
              'db_only', 0.5, 0.5, ${Date.now()}, ${Date.now()}, ${Date.now()}, 'passage', 'fact')`;
    const insertMs = performance.now() - t0;
    expect(insertMs, `INSERT ${Math.round(insertMs)}ms`).toBeLessThan(3_000);
    const [st] = await sql<Array<{ n: number }>>`SELECT cardinality(search_bigrams)::int AS n FROM memories WHERE id = ${id}`;
    expect(st!.n).toBeGreaterThan(10);
    const g = await grepMemories(sql, { user_id: U, pattern: '납품 일정' });
    expect(g.hits).toBe(1);
    expect(g.text).toContain(`memory=${id}`);
  }, 30_000);
});
