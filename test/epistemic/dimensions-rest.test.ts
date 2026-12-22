import { test, expect, describe, afterAll, beforeAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { generateTestKeyPair, issueToken } from '../../src/auth.ts';
import { runRealityScout } from '../../src/scout.ts';
import { listCandidateDimensions } from '../../src/cluster.ts';
import { EMBED_DIM_DEFAULT } from '../../src/embedder.ts';
import { seedOrg, insertFact, insertBelief, startTestServer } from '../adversarial/_helpers.ts';

const ORG = 'org:dimrest';
const prevReq = process.env['SEDEON_API_REQUIRE_TOKEN'];
beforeAll(() => { process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on'; });
afterAll(async () => {
  if (prevReq === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevReq;
  await closeTestDb();
});

function vec(axis: number, jitter: number): number[] {
  const v = new Array<number>(EMBED_DIM_DEFAULT).fill(0);
  v[axis] = 1; v[50 + jitter] = 0.05;
  return v;
}
async function offFrontier(sql: any, axis: number, holders: string[]): Promise<void> {
  const p = await insertFact(sql, { org_id: ORG, topic: `off-${axis}` });
  let i = 0;
  for (const h of holders) {
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: h, topic: `topic-${axis} from ${h}`, warrant: 'direct_observation', embedding: vec(axis, i++) });
  }
}

describe('epistemic: dimensions + allocator REST', () => {
  test('list (samples), accept/veto (dimension:veto gating) and telemetry wiring', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c', 'd', 'e', 'f']);
    await offFrontier(sql, 1, ['agent:a', 'agent:b', 'agent:c']);
    await offFrontier(sql, 2, ['agent:d', 'agent:e', 'agent:f']);
    const cp = await insertFact(sql, { org_id: ORG, topic: 'canon-frontier' });
    await insertBelief(sql, { org_id: ORG, parent_id: cp, holder: 'agent:a', topic: 'cf canon', canon: true });
    await runRealityScout(sql, { org_id: ORG });

    const queue = await listCandidateDimensions(sql, { org_id: ORG, status: 'awaiting_veto' });
    expect(queue).toHaveLength(2);

    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const mk = async (caps: string[]) => (await issueToken(sql, { sub: 'agent:x', caps, privateKey, org: ORG })).token;
    const reader = await mk(['memory:read']);
    const voter = await mk(['dimension:veto', 'memory:read']);
    const H = (t: string) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });

    try {
      let res = await fetch(`${base}/api/dimensions?status=awaiting_veto`, { headers: H(reader) });
      expect(res.status).toBe(200);
      let body: any = await res.json();
      expect(body.rows).toHaveLength(2);
      expect(body.rows[0].warrant).toBe('direct_observation');
      expect(body.rows[0].independent_actors).toBe(3);
      expect(Array.isArray(body.rows[0].samples)).toBe(true);
      expect(body.rows[0].samples.length).toBeGreaterThan(0);

      const id0 = body.rows[0].id;
      const id1 = body.rows[1].id;

      res = await fetch(`${base}/api/dimensions/${id0}/accept`, { method: 'POST', headers: H(reader) });
      expect(res.status).toBe(403);

      res = await fetch(`${base}/api/dimensions/${id0}/accept`, { method: 'POST', headers: H(voter) });
      expect(res.status).toBe(200);

      res = await fetch(`${base}/api/dimensions/${id1}/veto`, { method: 'POST', headers: H(voter) });
      expect(res.status).toBe(200);

      res = await fetch(`${base}/api/dimensions/${id1}/accept`, { method: 'POST', headers: H(voter) });
      expect(res.status).toBe(404);

      const active: any = await (await fetch(`${base}/api/dimensions?status=active`, { headers: H(reader) })).json();
      expect(active.rows.some((r: any) => r.id === id0)).toBe(true);

      res = await fetch(`${base}/api/allocator/telemetry`, { headers: H(reader) });
      expect(res.status).toBe(200);
      const tele: any = await res.json();
      expect(tele.plan).toBeDefined();
      expect(tele.plan.epsilon).toBeGreaterThanOrEqual(0.05);
      expect(tele.plan.epsilon).toBeLessThanOrEqual(0.25);
      expect(tele.telemetry).toBeDefined();
      expect(typeof tele.telemetry.exploit_gini).toBe('number');
      expect(typeof tele.telemetry.explore_exploit_ratio).toBe('number');
    } finally {
      handle.server.stop(true);
    }
  });

  test('suppress-ratify with the gate on: the proposer gets 403 and the suppression stays pending; another holder of dimension:veto ratifies', async () => {
    const sql = await openTestDb();
    const { seedCandidateDimension } = await import('../../src/cluster.ts');
    const id = (await seedCandidateDimension(sql, { org_id: ORG, label: 'self-ratify-rest' }))!;
    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const tok = async (sub: string) => (await issueToken(sql, { sub, caps: ['dimension:veto', 'memory:read'], privateKey, org: ORG })).token;
    const proposer = await tok('agent:p'), other = await tok('agent:q');
    const H = (t: string) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });
    const prevGate = process.env['SEDEON_FRONTIER_GATE'];
    process.env['SEDEON_FRONTIER_GATE'] = 'on';
    try {
      expect((await fetch(`${base}/api/dimensions/${id}/suppress`, { method: 'POST', headers: H(proposer), body: '{}' })).status).toBe(200);
      const self = await fetch(`${base}/api/dimensions/${id}/suppress-ratify`, { method: 'POST', headers: H(proposer) });
      expect(self.status).toBe(403);
      expect((await listCandidateDimensions(sql, { org_id: ORG })).find((d) => d.id === id)!.status).toBe('suppress_pending');
      expect((await fetch(`${base}/api/dimensions/${id}/suppress-ratify`, { method: 'POST', headers: H(other) })).status).toBe(200);
      expect((await listCandidateDimensions(sql, { org_id: ORG })).find((d) => d.id === id)!.status).toBe('suppressed');
    } finally {
      if (prevGate === undefined) delete process.env['SEDEON_FRONTIER_GATE']; else process.env['SEDEON_FRONTIER_GATE'] = prevGate;
      handle.server.stop(true);
    }
  });
});
