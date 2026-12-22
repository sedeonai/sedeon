import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid } from '../src/db.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { toVectorLiteral } from '../src/embedder.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

function basis(i: number): number[] { const v = new Array<number>(384).fill(0); v[i] = 1; return v; }
type SQL = Awaited<ReturnType<typeof openTestDb>>;
async function insertCase(sql: SQL, org: string, ref: string, outcome: string, emb: number[]): Promise<void> {
  await sql`INSERT INTO planning_cases (id, org_id, objective_id, objective_ref, title, outcome, lessons, failure_repetition, embed_text, embedding, created_at, updated_at)
            VALUES (${ulid()}, ${org}, ${ulid()}, ${ref}, ${ref}, ${outcome}, ${sql.json(['교훈'] as never)}, 0, ${ref}, ${toVectorLiteral(emb)}::vector, 1, 1)`;
}

describe('POST /api/planning/precedents — server is retrieval-only (no embedding)', () => {
  test('threshold retrieval by query_vec + capability gate + vector validation', async () => {
    const sql = await openTestDb();
    const ORG = 'org:prec-rest';
    await seedOrg(sql, ORG, ['steward']);
    await insertCase(sql, ORG, 'C_NEAR', 'achieved', basis(0));
    await insertCase(sql, ORG, 'C_FAR', 'missed', basis(1));

    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const steward = (await issueToken(sql, { sub: 'steward', caps: ['planning:review', 'memory:read'], org: ORG, privateKey })).token;
      const nocap = (await issueToken(sql, { sub: 'x', caps: ['messages:read'], org: ORG, privateKey })).token;
      const H = (t: string) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });

      const forbidden = await fetch(`${base}/api/planning/precedents`, { method: 'POST', headers: H(nocap), body: JSON.stringify({ query_vec: basis(0) }) });
      expect(forbidden.status).toBe(403);

      const badVec = await fetch(`${base}/api/planning/precedents`, { method: 'POST', headers: H(steward), body: JSON.stringify({ query_vec: [1, 2, 3] }) });
      expect(badVec.status).toBe(400);

      const ok = await fetch(`${base}/api/planning/precedents`, { method: 'POST', headers: H(steward), body: JSON.stringify({ query_vec: basis(0), min_similarity: 0.45 }) });
      expect(ok.status).toBe(200);
      const r = await ok.json() as { positive: Array<{ objective_ref: string }>; negative: Array<{ objective_ref: string }>; searched: boolean };
      expect(r.searched).toBe(true);
      expect(r.positive.map(c => c.objective_ref)).toEqual(['C_NEAR']);
      expect(r.negative).toEqual([]);

      const [far] = await sql<Array<{ objective_id: string }>>`SELECT objective_id FROM planning_cases WHERE org_id=${ORG} AND objective_ref='C_FAR'`;
      const pinned = await fetch(`${base}/api/planning/precedents`, { method: 'POST', headers: H(steward), body: JSON.stringify({ query_vec: basis(0), min_similarity: 0.45, supersedes_objective_id: far!.objective_id }) });
      const pr = await pinned.json() as { negative: Array<{ objective_ref: string }> };
      expect(pr.negative.map(c => c.objective_ref)).toEqual(['C_FAR']);
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });
});
