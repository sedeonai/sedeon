// initSchema must succeed in one go on an empty DB — an existing DB already has the earlier tables and hides declaration-order defects.
import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { openDb, initSchema } from '../src/db.ts';

const SCHEMA_TABLES = new Set(
  readFileSync(new URL('../src/schema.sql', import.meta.url).pathname, 'utf8').split('\n')
    .filter(l => !/^\s*--/.test(l))
    .map(l => /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?([a-z_][a-z0-9_]*)/i.exec(l)?.[1])
    .filter((x): x is string => !!x),
);

function withDatabase(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

describe('initializing a new DB', () => {
  test('initSchema on an empty DB — every table of schema.sql is created · a second run leaves it unchanged (idempotent)', async () => {
    const base = process.env['SEDEON_DATABASE_URL'];
    expect(base, 'SEDEON_DATABASE_URL must be set (test DB server)').toBeTruthy();
    const name = `sedeon_fresh_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(withDatabase(base!, 'postgres'), { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const sql = openDb(withDatabase(base!, name));
    try {
      for (const pass of [1, 2]) {
        await initSchema(sql);   // if this throws, a fresh install is impossible
        const got = new Set((await sql<Array<{ table_name: string }>>`
          SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`).map(r => r.table_name));
        const missing = [...SCHEMA_TABLES].filter(t => !got.has(t));
        expect(missing, `pass ${pass}: missing tables`).toEqual([]);
      }
      expect(SCHEMA_TABLES.size).toBeGreaterThan(50);   // if 0, the assertion above is vacuous
    } finally {
      await sql.end({ timeout: 2 });
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end({ timeout: 2 });
    }
  }, 120_000);

  test('a DB whose pieces hold only the grep body is widened by initSchema — the expression, the index and the pieces of a row already stored', async () => {
    const base = process.env['SEDEON_DATABASE_URL'];
    expect(base, 'SEDEON_DATABASE_URL must be set (test DB server)').toBeTruthy();
    const name = `sedeon_widen_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const admin = postgres(withDatabase(base!, 'postgres'), { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${name}`);
    const sql = openDb(withDatabase(base!, name));
    try {
      await initSchema(sql);
      // The column as the previous release built it.
      await sql.unsafe(`ALTER TABLE memories DROP COLUMN search_bigrams;
        ALTER TABLE memories ADD COLUMN search_bigrams text[]
          GENERATED ALWAYS AS (sedeon_bigrams(COALESCE(raw_dialogue, topic_summary || COALESCE(E'\\n' || compiled_truth, '')))) STORED;
        CREATE INDEX idx_mem_bigrams ON memories USING gin (search_bigrams);`).simple();
      await sql`
        INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, content_hash, source_event_ids,
                              storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
        VALUES ('m-old', 'u', 'u', 'agent:w', 'episodic', 'session', '현대미술관 방문 계획', '여동생이 놀러 와요', 'h-old', ${sql.json([])},
                'db_only', 0.5, 0.5, 1, 1, 1, 'passage', 'fact')`;
      const pieces = async () => (await sql<Array<{ p: string[] }>>`SELECT search_bigrams AS p FROM memories WHERE id = 'm-old'`)[0]!.p;
      expect(await pieces()).not.toContain('방문');
      await initSchema(sql);
      const [c] = await sql<Array<{ expr: string }>>`
        SELECT generation_expression AS expr FROM information_schema.columns WHERE table_name = 'memories' AND column_name = 'search_bigrams'`;
      expect(c!.expr).toContain('|| raw_dialogue');
      expect(await pieces()).toEqual(expect.arrayContaining(['방문', '놀러']));
      const [ix] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'idx_mem_bigrams'`;
      expect(ix!.n).toBe(1);
    } finally {
      await sql.end({ timeout: 2 });
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end({ timeout: 2 });
    }
  }, 120_000);
});
