import { test, expect, describe, afterAll, beforeAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { generateTestKeyPair, issueToken } from '../../src/auth.ts';
import { setCanonTier } from '../../src/org.ts';
import { seedOrg, insertFact, insertBelief, startTestServer } from '../adversarial/_helpers.ts';

const ORG = 'org:chrest';
const prevReq = process.env['SEDEON_API_REQUIRE_TOKEN'];
beforeAll(() => { process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on'; });
afterAll(async () => {
  if (prevReq === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevReq;
  await closeTestDb();
});


describe('epistemic: challenge REST', () => {
  test('open (canon:promote), list, resolve (canon:ratify) — wiring and gating', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'market direction' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'market is growing', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'market is shrinking' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'market is flat and stalling' });

    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const mk = async (caps: string[]) => (await issueToken(sql, { sub: 'agent:x', caps, privateKey, org: ORG })).token;
    const reader = await mk(['memory:read']);
    const promoter = await mk(['canon:promote', 'memory:read']);
    const ratifier = await mk(['canon:ratify', 'memory:read']);
    const H = (t: string) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });

    try {
      let q: any = await (await fetch(`${base}/api/challenges`, { headers: H(reader) })).json();
      expect(q.rows).toHaveLength(0);

      let res = await fetch(`${base}/api/challenges/open`, { method: 'POST', headers: H(reader), body: JSON.stringify({ canon_id: canon }) });
      expect(res.status).toBe(403);

      res = await fetch(`${base}/api/challenges/open`, { method: 'POST', headers: H(promoter), body: JSON.stringify({ canon_id: canon }) });
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).independent_divergence).toBe(2);

      q = await (await fetch(`${base}/api/challenges`, { headers: H(reader) })).json();
      expect(q.rows).toHaveLength(1);
      expect(q.rows[0].id).toBe(canon);

      res = await fetch(`${base}/api/challenges/resolve`, { method: 'POST', headers: H(promoter), body: JSON.stringify({ canon_id: canon, resolution: 'upheld' }) });
      expect(res.status).toBe(403);

      res = await fetch(`${base}/api/challenges/resolve`, { method: 'POST', headers: H(ratifier), body: JSON.stringify({ canon_id: canon, resolution: 'upheld' }) });
      expect(res.status).toBe(200);

      q = await (await fetch(`${base}/api/challenges`, { headers: H(reader) })).json();
      expect(q.rows).toHaveLength(0);
    } finally {
      await handle.stop();
    }
  });

  test('GET /api/challenges/clusters — wiring, capability gating and campaign folding', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'sock1', 'sock2']);
    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const mk = async (caps: string[]) => (await issueToken(sql, { sub: 'agent:x', caps, privateKey, org: ORG })).token;
    const reader = await mk(['memory:read']);
    const nocap = await mk(['messages:none' as never]);
    const H = (t: string) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });
    try {
      const { openChallenge } = await import('../../src/challenge.ts');
      for (let i = 0; i < 2; i++) {
        const p = await insertFact(sql, { org_id: ORG, topic: `t${i}` });
        const canon = await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: `canon ${i}`, canon: true });
        await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:sock1', topic: `false one ${i}` });
        await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:sock2', topic: `false two ${i}` });
        expect((await openChallenge(sql, { canon_id: canon, actor: 'agent:x', org_id: ORG })).ok).toBe(true);
      }
      expect((await fetch(`${base}/api/challenges/clusters`, { headers: H(nocap) })).status).toBe(403);
      const res = await fetch(`${base}/api/challenges/clusters`, { headers: H(reader) });
      expect(res.status).toBe(200);
      const body: any = await res.json();
      expect(body.clusters).toHaveLength(1);
      expect(body.clusters[0].size).toBe(2);
    } finally {
      await handle.stop();
    }
  });

  test('burden of proof not met returns 422', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'X', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'same dissent' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'same dissent' });

    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const promoter = (await issueToken(sql, { sub: 'agent:x', caps: ['canon:promote'], privateKey, org: ORG })).token;
    try {
      const res = await fetch(`${base}/api/challenges/open`, {
        method: 'POST', headers: { Authorization: `Bearer ${promoter}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ canon_id: canon }),
      });
      expect(res.status).toBe(422);
      const b: any = await res.json();
      expect(b.independent_divergence).toBe(1);
      expect(b.required).toBe(2);
    } finally {
      await handle.stop();
    }
  });

  test('critical stakes — resolve refuses canon:ratify and needs governance:critical', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c', 'd', 'e']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'crit' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'critical claim', canon: true });
    // The open burden of critical is 2×2 = 4 — 4 independent counter-positions.
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: '반박 하나' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: '반박 둘' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:d', topic: '반박 셋' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:e', topic: '반박 넷' });
    await setCanonTier(sql, canon, { stakes: 'critical' });

    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const mk = async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, privateKey, org: ORG })).token;
    const promoter = await mk('agent:p', ['canon:promote']);
    const ratifier = await mk('agent:r', ['canon:ratify']);
    const crit = [await mk('gov:1', ['governance:critical']), await mk('gov:2', ['governance:critical']), await mk('gov:3', ['governance:critical'])];
    const H = (t: string) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });
    const resolve = (t: string) => fetch(`${base}/api/challenges/resolve`, { method: 'POST', headers: H(t), body: JSON.stringify({ canon_id: canon, resolution: 'revoked' }) });
    try {
      expect((await fetch(`${base}/api/challenges/open`, { method: 'POST', headers: H(promoter), body: JSON.stringify({ canon_id: canon }) })).status).toBe(200);
      expect((await resolve(ratifier)).status).toBe(403);
      const v1: any = await (await resolve(crit[0]!)).json();
      expect(v1.executed).toBe(false); expect(v1.approvals).toBe(1); expect(v1.required).toBe(3);
      const v1b: any = await (await resolve(crit[0]!)).json();
      expect(v1b.approvals).toBe(1);
      const v2: any = await (await resolve(crit[1]!)).json();
      expect(v2.executed).toBe(false); expect(v2.approvals).toBe(2);
      const v3: any = await (await resolve(crit[2]!)).json();
      expect(v3.executed).toBe(true); expect(v3.approvals).toBe(3);
    } finally {
      await handle.stop();
    }
  });
});
