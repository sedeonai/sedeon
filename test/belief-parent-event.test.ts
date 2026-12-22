// A belief's parent must be a memory id (FK) — given an event id, it requests compression on the spot to resolve it and does not wait.
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { remember, compress, believe, resolveBeliefParent } from '../src/memory.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('belief parent — event id', () => {
  test('before compression: parent_pending, and compression of that session is requested now → after compression the same id resolves', async () => {
    const sql = await openTestDb();
    const U = `org:bp-${Date.now()}`;
    await seedOrg(sql, U, ['agent:b1']);
    const ev = await remember(sql, 'drive 문서 두 건을 읽었다 — 비용 쪽 근거', { user_id: U, org_id: U, agent_id: 'agent:b1', session_id: 'sess-1' });

    await expect(believe(sql, { user_id: U, org_id: U, holder: 'agent:b1', parent_id: ev, content: '비용이 크다', confidence: 0.7 })).rejects.toThrow(/parent_pending/);
    const jobs = await sql<Array<{ triggered_by: string; payload: { session_id: string } }>>`
      SELECT triggered_by, payload FROM jobs WHERE kind = 'consolidate_session' AND state = 'pending' AND payload->>'session_id' = 'sess-1'`;
    expect(jobs.map(j => j.triggered_by)).toEqual(['belief_parent']);
    expect((await sql`SELECT count(*)::int AS c FROM memories WHERE user_id = ${U}`)[0]!.c).toBe(0);

    await compress(sql, { user_id: U, org_id: U, agent_id: 'agent:b1', session_id: 'sess-1' });
    const r = await resolveBeliefParent(sql, { user_id: U, parent_id: ev });
    expect(r.from_event).toBe(ev);
    const bid = await believe(sql, { user_id: U, org_id: U, holder: 'agent:b1', parent_id: ev, content: '비용이 크다', confidence: 0.7 });
    const [b] = await sql<Array<{ parent_id: string }>>`SELECT parent_id FROM memories WHERE id = ${bid}`;
    expect(b!.parent_id).toBe(r.parent_id);
    const [p] = await sql<Array<{ source_event_ids: string[] }>>`SELECT source_event_ids FROM memories WHERE id = ${r.parent_id}`;
    expect(p!.source_event_ids).toContain(ev);
    expect((await resolveBeliefParent(sql, { user_id: U, parent_id: r.parent_id })).parent_id).toBe(r.parent_id);
  });

  test('a missing id reports what is missing instead of an FK error · an event of another tenant is the same as missing', async () => {
    const sql = await openTestDb();
    const U = `org:bp2-${Date.now()}`, V = `org:bp3-${Date.now()}`;
    await seedOrg(sql, U, ['agent:b1']); await seedOrg(sql, V, ['agent:x']);
    await expect(resolveBeliefParent(sql, { user_id: U, parent_id: 'nope' })).rejects.toThrow(/parent_not_found/);
    const foreign = await remember(sql, '남의 기록', { user_id: V, org_id: V, agent_id: 'agent:x', session_id: 's' });
    await expect(resolveBeliefParent(sql, { user_id: U, parent_id: foreign })).rejects.toThrow(/parent_not_found/);
  });

  test('a memory of another tenant is not a parent: same parent_not_found as a missing id, and no belief is written', async () => {
    const sql = await openTestDb();
    const U = `org:bp5-${Date.now()}`, V = `org:bp6-${Date.now()}`;
    await seedOrg(sql, U, ['agent:b1']); await seedOrg(sql, V, ['agent:x']);
    await remember(sql, 'a record of the other tenant', { user_id: V, org_id: V, agent_id: 'agent:x', session_id: 'sv' });
    await compress(sql, { user_id: V, org_id: V, agent_id: 'agent:x', session_id: 'sv' });
    const [foreign] = await sql<Array<{ id: string }>>`SELECT id FROM memories WHERE user_id = ${V} LIMIT 1`;
    expect(foreign).toBeDefined();
    await expect(resolveBeliefParent(sql, { user_id: U, parent_id: foreign!.id })).rejects.toThrow(/parent_not_found/);
    await expect(believe(sql, { user_id: U, org_id: U, holder: 'agent:b1', parent_id: foreign!.id, content: 'b', confidence: 0.5 })).rejects.toThrow(/parent_not_found/);
    expect((await sql`SELECT count(*)::int AS c FROM memories WHERE user_id = ${U}`)[0]!.c).toBe(0);
  });

  test('REST — 409 (retry) before compression · 404 when missing · after compression it succeeds and returns the resolved parent', async () => {
    const sql = await openTestDb();
    const U = `org:bp4-${Date.now()}`;
    await seedOrg(sql, U, ['agent:b1']);
    const ev = await remember(sql, '근거', { user_id: U, org_id: U, agent_id: 'agent:b1', session_id: 'sess-r' });
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const tok = (await issueToken(sql, { sub: 'agent:b1', caps: ['memory:write'], org: U, privateKey })).token;
      const post = (parent_id: string) => fetch(`${base}/api/memories/believe`, { method: 'POST',
        headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify({ content: 'b', parent_id, confidence: 0.5 }) });
      const pending = await post(ev);
      expect(pending.status).toBe(409);
      expect(((await pending.json()) as { retry: boolean }).retry).toBe(true);
      expect((await post('nope')).status).toBe(404);
      await compress(sql, { user_id: U, org_id: U, agent_id: 'agent:b1', session_id: 'sess-r' });
      const ok = await post(ev);
      expect(ok.status).toBe(200);
      const body = await ok.json() as { parent_id: string; parent_from_event: string };
      expect(body.parent_from_event).toBe(ev);
      expect(body.parent_id).not.toBe(ev);
    } finally {
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});
