// If the generated expression and the query-side FTS_CONFIG disagree, stems differ with no error and results silently drop to 0 — so compare against the definition stored in the DB.
import { describe, test, expect, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { FTS_CONFIG } from '../src/memory.ts';

afterAll(async () => { await closeTestDb(); });

describe('FTS configuration', () => {
  test('the configuration of the search_tsv generated expression equals FTS_CONFIG', async () => {
    const sql = await openTestDb();
    const [row] = await sql<Array<{ expr: string | null }>>`
      SELECT generation_expression AS expr FROM information_schema.columns
      WHERE table_name = 'memories' AND column_name = 'search_tsv'`;
    expect(row?.expr).toBeTruthy();
    const used = [...(row!.expr!.matchAll(/to_tsvector\(\s*'([a-z_]+)'/g))].map(m => m[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const c of used) expect(c).toBe(FTS_CONFIG);
  });

  test('Korean does not work with this configuration — the particle stays attached and forms one word', async () => {
    const sql = await openTestDb();
    const [r] = await sql<Array<{ v: string }>>`
      SELECT to_tsvector(${FTS_CONFIG}::regconfig, ${'회의를 다음 주로 미뤘습니다'})::text AS v`;
    expect(r!.v).toContain('회의를');
    const [m] = await sql<Array<{ hit: boolean }>>`
      SELECT to_tsvector(${FTS_CONFIG}::regconfig, ${'회의를 다음 주로 미뤘습니다'})
             @@ plainto_tsquery(${FTS_CONFIG}::regconfig, ${'회의'}) AS hit`;
    expect(m!.hit).toBe(false);   // why recall sends a query with CJK characters to the two-character pieces instead (test/recall-cjk.test.ts)
  });
});
