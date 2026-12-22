// Once set, the proposer does not change — a row that was already canon cannot be re-proposed, ratification does not overwrite the proposer, and the proposer cannot change the verdict-regime field.
import { test, expect, describe, afterAll, beforeAll } from 'bun:test';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { promoteToCanon, promoteToCanonDetailed, adoptCanon, ratifyCanon, revokeCanon, getCanonBeliefs } from '../src/org.ts';
import { seedOrg, insertFact, insertBelief, startTestServer } from './adversarial/_helpers.ts';

const prevReq = process.env['SEDEON_API_REQUIRE_TOKEN'];
beforeAll(() => { process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on'; });
afterAll(async () => {
  if (prevReq === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevReq;
  await closeTestDb();
});

async function metaOf(sql: DB, id: string): Promise<Record<string, unknown>> {
  const [r] = await sql<Array<{ m: Record<string, unknown> }>>`SELECT meta_json AS m FROM memories WHERE id = ${id}`;
  return r!.m;
}

describe('canon proposer identity', () => {
  test('re-proposing an adopted canon does not demote it and the proposer stays the same — already_canon', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cpi1';
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const f = await insertFact(sql, { org_id: ORG, topic: 'f' });
    const b = await insertBelief(sql, { org_id: ORG, parent_id: f, holder: 'agent:a', topic: 'premise' });
    expect(await promoteToCanon(sql, b, 'agent:a', { falsification_condition: 'x' })).toBe(true);
    expect((await adoptCanon(sql, b, 'agent:b')).ok).toBe(true);
    const r = await promoteToCanonDetailed(sql, b, 'agent:c', { falsification_condition: 'y' });
    expect(r).toEqual({ ok: false, reason: 'already_canon' });
    const m = await metaOf(sql, b);
    expect(m['canon_by']).toBe('agent:a');
    expect(m['authority_level']).toBe('operational');
    expect((await getCanonBeliefs(sql, ORG)).find(c => c.id === b)?.authority_level).toBe('operational');
    const p = await insertBelief(sql, { org_id: ORG, parent_id: f, holder: 'agent:a', topic: 'pending premise' });
    expect(await promoteToCanon(sql, p, 'agent:a', { pending: true })).toBe(true);
    expect((await promoteToCanonDetailed(sql, p, 'agent:c')).reason).toBe('already_canon');
    expect(await revokeCanon(sql, b, undefined, { actor: 'agent:b' })).toBe(true);
    expect((await promoteToCanonDetailed(sql, b, 'agent:c')).reason).toBe('already_canon');
    expect((await metaOf(sql, b))['canon']).toBe(false);
  });

  test('ratification does not overwrite the proposer — canon_by = proposer · canon_ratified_by = ratifier', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cpi2';
    await seedOrg(sql, ORG, ['a', 'r']);
    const f = await insertFact(sql, { org_id: ORG, topic: 'f' });
    const b = await insertBelief(sql, { org_id: ORG, parent_id: f, holder: 'agent:a', topic: 'premise' });
    expect(await promoteToCanon(sql, b, 'agent:a', { pending: true })).toBe(true);
    expect((await metaOf(sql, b))['canon_by']).toBe('agent:a');
    expect(await ratifyCanon(sql, b, 'agent:r')).toBe(true);
    const m = await metaOf(sql, b);
    expect(m['canon_by']).toBe('agent:a');
    expect(m['canon_ratified_by']).toBe('agent:r');
    expect((await getCanonBeliefs(sql, ORG)).find(c => c.id === b)?.canon_by).toBe('agent:a');
  });

  test('the proposer cannot change the verdict-regime field of their own canon (403) · another member can', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cpi3';
    await seedOrg(sql, ORG, ['a', 'b']);
    const f = await insertFact(sql, { org_id: ORG, topic: 'f' });
    const b = await insertBelief(sql, { org_id: ORG, parent_id: f, holder: 'agent:a', topic: 'premise' });
    expect(await promoteToCanon(sql, b, 'agent:a', { falsification_condition: 'x' })).toBe(true);
    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const mk = async (sub: string) => (await issueToken(sql, { sub, caps: ['canon:promote', 'memory:read'], privateKey, org: ORG })).token;
    const H = (t: string) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });
    try {
      let res = await fetch(`${base}/api/canon/${b}/tier`, { method: 'PUT', headers: H(await mk('agent:a')), body: JSON.stringify({ canon_type: 'normative' }) });
      expect(res.status).toBe(403);
      expect((await metaOf(sql, b))['canon_type']).toBeUndefined();
      res = await fetch(`${base}/api/canon/${b}/tier`, { method: 'PUT', headers: H(await mk('agent:b')), body: JSON.stringify({ stakes: 'high' }) });
      expect(res.status).toBe(200);
      expect((await metaOf(sql, b))['stakes']).toBe('high');
      res = await fetch(`${base}/api/canon/propose`, { method: 'POST', headers: H(await mk('agent:b')), body: JSON.stringify({ memory_id: b, falsification_condition: 'z' }) });
      expect(res.status).toBe(409);
      expect((await metaOf(sql, b))['canon_by']).toBe('agent:a');
    } finally { await handle.stop(); }
  });
});
