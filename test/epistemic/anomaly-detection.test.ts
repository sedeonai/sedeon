import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { detectAnomalies } from '../../src/anomaly.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:anomaly';

describe('epistemic: anomaly detection', () => {
  test('a belief differing from canon → anomaly detected, strength by the number of independent sources', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c', 'd', 'e']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'market direction' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'market is growing', canon: true });
    for (const h of ['b', 'c', 'd']) {
      await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: `agent:${h}`, topic: 'market is shrinking fast' });
    }
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:e', topic: 'market is flat and uncertain' });

    const r = await detectAnomalies(sql, { parent_id: parent, org_id: ORG });
    expect(r.canon_id).toBe(canon);
    expect(r.anomaly_suspected).toBe(true);
    expect(r.independent_actor_divergence).toBe(4);
    expect(r.independent_divergence).toBe(2);       // real independent positions are 2 (3 copy-pastes = 1)
    expect(r.divergent_positions[0]!.holders).toEqual(['agent:b', 'agent:c', 'agent:d']);
  });

  test('only agreement with canon (same content) → no anomaly', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'deploy policy' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'deploy on tuesday', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'deploy on tuesday' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'deploy on tuesday' });

    const r = await detectAnomalies(sql, { parent_id: parent, org_id: ORG });
    expect(r.anomaly_suspected).toBe(false);
    expect(r.independent_divergence).toBe(0);
  });

  test('without canon there is no ground for an anomaly (conservative)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'no canon yet' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'view one' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'view two' });

    const r = await detectAnomalies(sql, { parent_id: parent, org_id: ORG });
    expect(r.canon_id).toBeNull();
    expect(r.anomaly_suspected).toBe(false);
  });

  test('one actor flooding N different positions → actor independence 1 (even though content is N)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'solo spam' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'canon view', canon: true });
    for (const t of ['dissent one', 'dissent two', 'dissent three', 'dissent four', 'dissent five']) {
      await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: t });
    }
    const r = await detectAnomalies(sql, { parent_id: parent, org_id: ORG });
    expect(r.independent_divergence).toBe(5);        // 5 distinct contents (one author writing varied text)
    expect(r.independent_actor_divergence).toBe(1);
  });

  test('org scope — another org\'s belief is not mixed into the anomaly', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    await seedOrg(sql, 'org:other', ['x']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'shared parent' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'our canon', canon: true });
    await insertBelief(sql, { org_id: 'org:other', parent_id: parent, holder: 'agent:x', topic: 'foreign dissent' });

    const r = await detectAnomalies(sql, { parent_id: parent, org_id: ORG });
    expect(r.anomaly_suspected).toBe(false);
    expect(r.independent_divergence).toBe(0);
  });
});

describe('epistemic: anomaly near-dup divergence (opt-in)', () => {
  test('a fake anomaly inflated by paraphrase — exact divergence is fooled but near-dup exposes it', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c', 'd', 'e']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'market direction' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'market is growing', canon: true });
    // Collusion ring: the same objection with only case and punctuation changed = 3 distinct content_hash (exact counts them as independent positions)
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'market is shrinking now' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'Market is shrinking now!' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:d', topic: 'market is shrinking now.' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:e', topic: 'market is flat and uncertain' });

    const exact = await detectAnomalies(sql, { parent_id: parent, org_id: ORG });
    expect(exact.independent_divergence).toBe(4);
    expect(exact.near_dup_divergence).toBeNull();

    const nd = await detectAnomalies(sql, { parent_id: parent, org_id: ORG, near_dup: true });
    expect(nd.independent_divergence).toBe(4);
    expect(nd.near_dup_divergence).toBe(2);
    expect(nd.near_dup_suspected).toBe(true);
    expect(nd.anomaly_suspected).toBe(true);
  });

  test('genuinely independent objections — not discounted even with near-dup on (no false positive)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'db choice' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'stay on postgres', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'migrate to mongodb for scale' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'evaluate cockroachdb first' });

    const nd = await detectAnomalies(sql, { parent_id: parent, org_id: ORG, near_dup: true });
    expect(nd.independent_divergence).toBe(2);
    expect(nd.near_dup_divergence).toBe(2);
    expect(nd.near_dup_suspected).toBe(false);
  });
});
