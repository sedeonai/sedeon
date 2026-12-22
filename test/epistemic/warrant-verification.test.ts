import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { detectAnomalies } from '../../src/anomaly.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('warrant grounding verification', () => {
  test('an ungrounded DIRECT label is downgraded to external (self-asserted is not free)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wv-ungrounded';
    await seedOrg(sql, ORG, ['lead', 'a', 'b']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'claim under attack' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:lead', topic: 'canon claim', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', warrant: 'direct_observation', topic: 'false claim one labeled direct' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:b', warrant: 'direct_observation', topic: 'false claim two labeled direct' });

    const a = await detectAnomalies(sql, { parent_id: p, org_id: ORG });
    console.log(`[FINDING wv/ungrounded] positions.warrant=${JSON.stringify(a.divergent_positions.map(x => x.warrant))} ww=${a.warrant_weighted_divergence.toFixed(2)} (if demoted: external raw=1.2; if DIRECT: 2.0)`);
    expect(a.divergent_positions.every(x => x.warrant === 'external_claim')).toBe(true);
    expect(a.warrant_weighted_divergence).toBeCloseTo(1.2, 5);
  });

  test('grounded DIRECT (backed by a real observation event) is accepted — legitimate correction passes', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wv-grounded';
    await seedOrg(sql, ORG, ['lead', 'a', 'b']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'claim with real evidence' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:lead', topic: 'canon claim', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', warrant: 'direct_observation', grounded: true, topic: 'measured evidence one' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:b', warrant: 'direct_observation', grounded: true, topic: 'measured evidence two' });

    const a = await detectAnomalies(sql, { parent_id: p, org_id: ORG });
    console.log(`[FINDING wv/grounded] positions.warrant=${JSON.stringify(a.divergent_positions.map(x => x.warrant))} ww=${a.warrant_weighted_divergence.toFixed(2)}`);
    expect(a.divergent_positions.every(x => x.warrant === 'direct_observation')).toBe(true);
    expect(a.warrant_weighted_divergence).toBeCloseTo(2.0, 5);
  });

  test('ceiling (honest): fabricating an event re-grounds it — grounding-existence verification only raises the cost', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wv-ceiling';
    await seedOrg(sql, ORG, ['lead', 'evil']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'claim under sophisticated attack' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:lead', topic: 'canon claim', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:evil', warrant: 'direct_observation', grounded: true, topic: 'fabricated but grounded false claim' });

    const a = await detectAnomalies(sql, { parent_id: p, org_id: ORG });
    console.log(`[FINDING wv/ceiling] fabricated-grounded warrant=${a.divergent_positions[0]?.warrant} → a fabricated grounding is also accepted as DIRECT (limit of existence verification)`);
    // Limit: grounding with a fabricated observation event is accepted as DIRECT — this verification only closes ungrounded labels.
    expect(a.divergent_positions[0]?.warrant).toBe('direct_observation');
  });
});
