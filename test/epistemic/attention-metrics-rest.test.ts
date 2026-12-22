import { test, expect, describe, afterAll, beforeAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { generateTestKeyPair, issueToken } from '../../src/auth.ts';
import { recordAnomaly } from '../../src/anomaly.ts';
import { openChallenge } from '../../src/challenge.ts';
import { seedOrg, insertFact, insertBelief, startTestServer } from '../adversarial/_helpers.ts';

const ORG = 'org:attnrest';
const prevReq = process.env['SEDEON_API_REQUIRE_TOKEN'];
beforeAll(() => { process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on'; });
afterAll(async () => {
  if (prevReq === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevReq;
  await closeTestDb();
});

describe('epistemic: attention metrics REST', () => {
  test('GET /api/anomalies/metrics — memory:read gating + promotion aggregate', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'market' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'market is growing', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'market is shrinking' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'market is flat and stalling' });
    await recordAnomaly(sql, { org_id: ORG, parent_id: parent });

    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const mk = async (caps: string[]) => (await issueToken(sql, { sub: 'agent:x', caps, privateKey, org: ORG })).token;
    const noRead = await mk(['messages:read']);
    const reader = await mk(['memory:read']);
    const H = (t: string) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });

    try {
      let res = await fetch(`${base}/api/anomalies/metrics`, { headers: H(noRead) });
      expect(res.status).toBe(403);

      res = await fetch(`${base}/api/anomalies/metrics`, { headers: H(reader) });
      expect(res.status).toBe(200);
      let m = ((await res.json()) as any).metrics;
      expect(m.suspected).toBe(1);
      expect(m.total).toBe(1);
      expect(m.promotion_rate).toBe(0);
      expect(m.oldest_suspected_age_ms).toBeGreaterThanOrEqual(0);

      await openChallenge(sql, { canon_id: canon, actor: 'agent:b', org_id: ORG });
      res = await fetch(`${base}/api/anomalies/metrics`, { headers: H(reader) });
      m = ((await res.json()) as any).metrics;
      expect(m.suspected).toBe(0);
      expect(m.charged).toBe(1);
      expect(m.promotion_rate).toBe(1);
      expect(m.oldest_suspected_age_ms).toBeNull();
    } finally {
      await handle.stop();
    }
  });
});
