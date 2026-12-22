import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid } from '../src/db.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { saveProjection } from '../src/org-projection.ts';

afterAll(async () => { await closeTestDb(); });

type SQL = Awaited<ReturnType<typeof openTestDb>>;
async function insertCase(sql: SQL, org: string, ref: string, outcome: string, ts: number): Promise<void> {
  await sql`INSERT INTO planning_cases (id, org_id, objective_id, objective_ref, title, outcome, lessons, failure_repetition, embed_text, embedding, created_at, updated_at)
            VALUES (${ulid(ts)}, ${org}, ${ulid(ts)}, ${ref}, ${ref}, ${outcome}, ${sql.json(['교훈'] as never)}, 0, ${ref}, NULL, ${ts}, ${ts})`;
}

describe('GET /api/planning/projection', () => {
  test('capability gate + when stale, enqueues a rebuild job and returns the old cache as is', async () => {
    const sql = await openTestDb();
    const ORG = 'org:proj-rest';
    await seedOrg(sql, ORG, ['steward']);
    const now = Date.now();
    for (const ref of ['O1', 'O2', 'O3']) await insertCase(sql, ORG, ref, 'missed', now - 1000);

    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const steward = (await issueToken(sql, { sub: 'steward', caps: ['planning:review', 'memory:read'], org: ORG, privateKey })).token;
      const nocap = (await issueToken(sql, { sub: 'x', caps: ['messages:read'], org: ORG, privateKey })).token;
      const H = (t: string) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });

      expect((await fetch(`${base}/api/planning/projection`, { headers: H(nocap) })).status).toBe(403);

      const first = await fetch(`${base}/api/planning/projection`, { headers: H(steward) });
      expect(first.status).toBe(200);
      const f = await first.json() as { projection: unknown; stale: boolean; reason?: string; case_count: number };
      expect(f.projection).toBeNull();
      expect(f.reason).toBe('not_built');
      expect(f.stale).toBe(true);
      expect(f.case_count).toBe(3);
      const jobs = await sql<Array<{ kind: string }>>`SELECT kind FROM jobs WHERE kind = 'build_org_projection'`;
      expect(jobs.length).toBe(1);

      await saveProjection(sql, ORG, {
        patterns: [{ kind: 'repeated_failure', statement: '측정 없이 착수한다', support: ['O1', 'O2'], counter: [] }],
        source_hash: 'stale-hash', case_count: 3, window_days: 365, window_from: now, window_to: now, model: 'test/model',
      }, now);
      const second = await fetch(`${base}/api/planning/projection`, { headers: H(steward) });
      const s = await second.json() as { projection: { patterns: Array<{ statement: string }>; model: string }; stale: boolean };
      expect(s.stale).toBe(true);
      expect(s.projection.patterns[0]!.statement).toBe('측정 없이 착수한다');
      expect(s.projection.model).toBe('test/model');
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });

  // If the worker does not register a handler, the job fails and the cache does not change, so an enqueue piles up on every read — it stops after 3 failures with the same hash.
  test('after 3 failures with the same source hash, no more rebuilds are enqueued — it retries when the precedents change', async () => {
    const sql = await openTestDb();
    const ORG = 'org:proj-cap';
    await seedOrg(sql, ORG, ['steward']);
    const t = Date.now();
    for (const ref of ['O1', 'O2', 'O3']) await insertCase(sql, ORG, ref, 'missed', t - 1000);
    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const tok = (await issueToken(sql, { sub: 'steward', caps: ['memory:read'], org: ORG, privateKey })).token;
      const get = async () => await (await fetch(`${base}/api/planning/projection`, { headers: { authorization: `Bearer ${tok}` } })).json() as { source_hash: string; stale: boolean };
      const pending = async () => (await sql<Array<{ c: number }>>`SELECT count(*)::int AS c FROM jobs WHERE kind = 'build_org_projection' AND org_id = ${ORG} AND state = 'pending'`)[0]!.c;
      const failAll = async () => { await sql`UPDATE jobs SET state = 'failed', error = 'no handler registered' WHERE kind = 'build_org_projection' AND org_id = ${ORG} AND state = 'pending'`; };

      const { source_hash, stale } = await get();
      expect(stale).toBe(true);
      for (let i = 0; i < 3; i++) { expect(await pending(), `try ${i}`).toBe(1); await failAll(); await get(); }
      expect(await pending()).toBe(0);
      await get(); await get();
      expect(await pending()).toBe(0);
      const rows = await sql<Array<{ h: string }>>`SELECT DISTINCT payload->>'source_hash' AS h FROM jobs WHERE kind = 'build_org_projection' AND org_id = ${ORG}`;
      expect(rows.map(r => r.h)).toEqual([source_hash]);
      await insertCase(sql, ORG, 'O4', 'achieved', t);
      expect((await get()).source_hash).not.toBe(source_hash);
      expect(await pending()).toBe(1);
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });
});
