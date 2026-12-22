import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { recordAnomaly, computeAttentionMetrics } from '../../src/anomaly.ts';
import { openChallenge, resolveChallenge } from '../../src/challenge.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:attn-metrics';

async function seedAnomaly(sql: any, org: string, topic: string, ts?: number): Promise<string> {
  await seedOrg(sql, org, ['a', 'b', 'c']);
  const parent = await insertFact(sql, { org_id: org, topic });
  const canon = await insertBelief(sql, { org_id: org, parent_id: parent, holder: 'agent:a', topic: `${topic}-canon`, canon: true });
  await insertBelief(sql, { org_id: org, parent_id: parent, holder: 'agent:b', topic: `${topic}-dissent1` });
  await insertBelief(sql, { org_id: org, parent_id: parent, holder: 'agent:c', topic: `${topic}-dissent2` });
  await recordAnomaly(sql, { org_id: org, parent_id: parent, ...(ts !== undefined ? { ts } : {}) });
  return canon;
}

describe('epistemic: attention metrics aggregate', () => {
  test('empty state = all 0, neglect null', async () => {
    const sql = await openTestDb();
    const m = await computeAttentionMetrics(sql, { org_id: ORG });
    expect(m).toEqual({
      suspected: 0, charged: 0, resolved: 0, total: 0,
      promotion_rate: 0, resolution: { upheld: 0, revoked: 0 },
      overturn_rate: 0, oldest_suspected_age_ms: null,
    });
  });

  test('only suspected → promotion rate 0 (inertia signal)', async () => {
    const sql = await openTestDb();
    await seedAnomaly(sql, ORG, 'm1');
    await seedAnomaly(sql, ORG, 'm2');
    const m = await computeAttentionMetrics(sql, { org_id: ORG });
    expect(m.suspected).toBe(2);
    expect(m.total).toBe(2);
    expect(m.promotion_rate).toBe(0);
    expect(m.oldest_suspected_age_ms).not.toBeNull();
  });

  test('a mix of charged/resolved → promotion rate and overturn rate aggregated separately', async () => {
    const sql = await openTestDb();
    const c1 = await seedAnomaly(sql, ORG, 'r1');
    await openChallenge(sql, { canon_id: c1, actor: 'agent:b', org_id: ORG });
    await resolveChallenge(sql, { canon_id: c1, resolution: 'revoked', actor: 'human:ceo', org_id: ORG });
    const c2 = await seedAnomaly(sql, ORG, 'r2');
    await openChallenge(sql, { canon_id: c2, actor: 'agent:b', org_id: ORG });
    await resolveChallenge(sql, { canon_id: c2, resolution: 'upheld', actor: 'human:ceo', org_id: ORG });
    const c3 = await seedAnomaly(sql, ORG, 'r3');
    await openChallenge(sql, { canon_id: c3, actor: 'agent:b', org_id: ORG });
    await seedAnomaly(sql, ORG, 'r4');

    const m = await computeAttentionMetrics(sql, { org_id: ORG });
    expect(m.suspected).toBe(1);
    expect(m.charged).toBe(1);
    expect(m.resolved).toBe(2);
    expect(m.total).toBe(4);
    expect(m.promotion_rate).toBeCloseTo(3 / 4);
    expect(m.resolution).toEqual({ upheld: 1, revoked: 1 });
    expect(m.overturn_rate).toBeCloseTo(1 / 2);
    expect(m.oldest_suspected_age_ms).not.toBeNull();
  });

  test('oldest_suspected_age_ms = age of the oldest unpromoted anomaly', async () => {
    const sql = await openTestDb();
    const t0 = 1_000_000;
    await seedAnomaly(sql, ORG, 'old', t0);
    await seedAnomaly(sql, ORG, 'new', t0 + 5000);
    const m = await computeAttentionMetrics(sql, { org_id: ORG, ts: t0 + 8000 });
    expect(m.oldest_suspected_age_ms).toBe(8000);
  });

  test('org scope — another org\'s metrics are not mixed in', async () => {
    const sql = await openTestDb();
    await seedAnomaly(sql, ORG, 'mine');
    await seedAnomaly(sql, 'org:attn-other', 'theirs');
    const mine = await computeAttentionMetrics(sql, { org_id: ORG });
    const theirs = await computeAttentionMetrics(sql, { org_id: 'org:attn-other' });
    expect(mine.total).toBe(1);
    expect(theirs.total).toBe(1);
  });
});
