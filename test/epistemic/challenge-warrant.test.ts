// Warrant-weighted burden: unspecified and claim evidence count as the raw count (baseline 0.6), rumor needs more (0.33x) and direct needs less (1.67x).

import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { openChallenge } from '../../src/challenge.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function setup(sql: any, org: string, warrant: string | undefined, n: number) {
  await seedOrg(sql, org, Array.from({ length: n + 1 }, (_, i) => `h${i}`));
  const p = await insertFact(sql, { org_id: org, topic: 'market' });
  const canon = await insertBelief(sql, { org_id: org, parent_id: p, holder: 'agent:h0', topic: 'market growing', canon: true });
  for (let i = 0; i < n; i++) {
    // A DIRECT warrant is accepted only when grounded — grounded: true is given to mimic a legitimate observation.
    await insertBelief(sql, { org_id: org, parent_id: p, holder: `agent:h${i + 1}`, topic: `against ${i}`, ...(warrant ? { warrant } : {}), ...(warrant === 'direct_observation' ? { grounded: true } : {}) });
  }
  return canon;
}

describe('challenge burden: warrant weighting', () => {
  test('2 unspecified (= external_claim) pass minIndependent=2 (no regression)', async () => {
    const ORG = 'org:cw-default';
    const sql = await openTestDb();
    const canon = await setup(sql, ORG, undefined, 2);
    const r = await openChallenge(sql, { canon_id: canon, actor: 'agent:h1', org_id: ORG, minIndependent: 2 });
    expect(r.ok).toBe(true);
    expect(r.warrant_weighted_corroboration).toBeCloseTo(2.0, 5);
  });

  test('3 rumors fall short of minIndependent=2 and are refused', async () => {
    const ORG = 'org:cw-rumor';
    const sql = await openTestDb();
    const canon = await setup(sql, ORG, 'rumor', 3);
    const r = await openChallenge(sql, { canon_id: canon, actor: 'agent:h1', org_id: ORG, minIndependent: 2 });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('insufficient_independent_evidence');
    expect(r.independent_divergence).toBe(3);
    expect(r.warrant_weighted_corroboration).toBeCloseTo(1.0, 5);   // 3 × (0.2/0.6)=1.0 < 2
  });

  test('2 direct measurements pass minIndependent=2 with a weight boost', async () => {
    const ORG = 'org:cw-direct';
    const sql = await openTestDb();
    const canon = await setup(sql, ORG, 'direct_observation', 2);
    const r = await openChallenge(sql, { canon_id: canon, actor: 'agent:h1', org_id: ORG, minIndependent: 2 });
    expect(r.ok).toBe(true);
    expect(r.warrant_weighted_corroboration).toBeCloseTo(2 * (1.0 / 0.6), 5);  // ≈3.33
  });

  test('1 direct measurement counts as about minIndependent=1.5 — rumor would fall short', async () => {
    // 2 direct = 3.33 ≥ 3 passes / the same number of rumors = 0.67 < 3 is refused (quality difference confirmed)
    const ORGd = 'org:cw-q-direct';
    const ORGr = 'org:cw-q-rumor';
    const sql = await openTestDb();
    const cd = await setup(sql, ORGd, 'direct_observation', 2);
    const cr = await setup(sql, ORGr, 'rumor', 2);
    const rd = await openChallenge(sql, { canon_id: cd, actor: 'agent:h1', org_id: ORGd, minIndependent: 3 });
    const rr = await openChallenge(sql, { canon_id: cr, actor: 'agent:h1', org_id: ORGr, minIndependent: 3 });
    expect(rd.ok).toBe(true);
    expect(rr.ok).toBe(false);
  });
});
