import { test, expect, describe, afterAll, beforeAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { generateTestKeyPair, issueToken } from '../../src/auth.ts';
import { promoteToCanon } from '../../src/org.ts';
import { seedOrg, insertFact, insertBelief, startTestServer } from '../adversarial/_helpers.ts';

const ORG = 'org:canoncorr';
const prevReq = process.env['SEDEON_API_REQUIRE_TOKEN'];
beforeAll(() => { process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on'; });
afterAll(async () => {
  if (prevReq === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevReq;
  await closeTestDb();
});

describe('epistemic: pending canon corroboration REST', () => {
  test('GET /api/canon/pending — shows independent sources and fake-consensus sockpuppets', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c', 'd']);

    const pFake = await insertFact(sql, { org_id: ORG, topic: 'growth claim' });
    const fakeCanon = await insertBelief(sql, { org_id: ORG, parent_id: pFake, holder: 'agent:a', topic: 'market is booming' });
    await insertBelief(sql, { org_id: ORG, parent_id: pFake, holder: 'agent:b', topic: 'market is booming' });
    await insertBelief(sql, { org_id: ORG, parent_id: pFake, holder: 'agent:c', topic: 'market is booming' });
    await promoteToCanon(sql, fakeCanon, 'chair', { pending: true });

    const pReal = await insertFact(sql, { org_id: ORG, topic: 'pricing claim' });
    const realCanon = await insertBelief(sql, { org_id: ORG, parent_id: pReal, holder: 'agent:a', topic: 'price should rise 10pct' });
    await insertBelief(sql, { org_id: ORG, parent_id: pReal, holder: 'agent:d', topic: 'a modest price increase is warranted' });
    await promoteToCanon(sql, realCanon, 'chair', { pending: true });

    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const reader = (await issueToken(sql, { sub: 'agent:x', caps: ['memory:read'], privateKey, org: ORG })).token;
    const H = { Authorization: `Bearer ${reader}`, 'Content-Type': 'application/json' };

    try {
      const res = await fetch(`${base}/api/canon/pending`, { headers: H });
      expect(res.status).toBe(200);
      const rows = ((await res.json()) as { rows: Array<{ id: string; corroboration: { holder_count: number; source_count: number; sockpuppet_suspected: boolean } | null }> }).rows;
      const byId = new Map(rows.map(r => [r.id, r]));

      const fake = byId.get(fakeCanon)!.corroboration!;
      expect(fake.holder_count).toBe(3);
      expect(fake.source_count).toBe(1);
      expect(fake.sockpuppet_suspected).toBe(true);

      const real = byId.get(realCanon)!.corroboration!;
      expect(real.holder_count).toBe(2);
      expect(real.source_count).toBe(2);
      expect(real.sockpuppet_suspected).toBe(false);
    } finally {
      await handle.stop();
    }
  });
});
