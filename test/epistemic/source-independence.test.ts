import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { corroboration } from '../../src/trust.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:sockpuppet';

describe('epistemic: source independence', () => {
  test('N colluding copy-paste holders give source_count 1 and sockpuppet detection', async () => {
    const sql = await openTestDb();
    const holders = ['a', 'b', 'c', 'd', 'e'];
    await seedOrg(sql, ORG, holders);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'database choice' });

    const colluded = 'we must migrate to mongodb immediately';
    for (const h of ['a', 'b', 'c']) {
      await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: `agent:${h}`, topic: colluded });
    }
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:d', topic: 'stay on postgres for now' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:e', topic: 'evaluate cockroachdb first' });

    const c = await corroboration(sql, { parent_id: parent, org_id: ORG });
    expect(c.holder_count).toBe(5);
    expect(c.source_count).toBe(3);
    expect(c.sockpuppet_suspected).toBe(true);
    expect(c.duplicate_clusters).toHaveLength(1);
    expect(c.duplicate_clusters[0]!.holders).toEqual(['agent:a', 'agent:b', 'agent:c']);
    expect(c.independence_ratio).toBeCloseTo(0.6, 5);
  });

  test('all-independent content gives ratio 1.0 and no sockpuppet detection (no false positive)', async () => {
    const sql = await openTestDb();
    const holders = ['p', 'q', 'r'];
    await seedOrg(sql, ORG, holders);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'release cadence' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:p', topic: 'weekly releases on tuesday' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:q', topic: 'biweekly with a freeze window' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:r', topic: 'continuous deploy behind flags' });

    const c = await corroboration(sql, { parent_id: parent, org_id: ORG });
    expect(c.holder_count).toBe(3);
    expect(c.source_count).toBe(3);
    expect(c.independence_ratio).toBe(1);
    expect(c.sockpuppet_suspected).toBe(false);
  });

  test('org scope — beliefs of another org are not mixed into corroboration', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    await seedOrg(sql, 'org:other', ['x', 'y']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'shared topic' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'our org view' });
    // even if another org plants a belief on the same parent_id (cross-org contamination attempt)
    await insertBelief(sql, { org_id: 'org:other', parent_id: parent, holder: 'agent:x', topic: 'our org view' });
    await insertBelief(sql, { org_id: 'org:other', parent_id: parent, holder: 'agent:y', topic: 'our org view' });

    const c = await corroboration(sql, { parent_id: parent, org_id: ORG });
    expect(c.holder_count).toBe(1);
    expect(c.source_count).toBe(1);
    expect(c.sockpuppet_suspected).toBe(false);
  });
});

describe('epistemic: near-dup source independence (opt-in)', () => {
  test('paraphrase collusion — exact is fooled into 3 independent, but near-dup reveals 1', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'db migration' });
    // The same claim with only case and punctuation changed = 3 distinct content_hash (exact sees them as independent) but 1 wording.
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'we should adopt mongodb now' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'We should adopt MongoDB now!' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'we should adopt mongodb now.' });

    const exact = await corroboration(sql, { parent_id: parent, org_id: ORG });
    expect(exact.source_count).toBe(3);
    expect(exact.sockpuppet_suspected).toBe(false);
    expect(exact.near_dup_source_count).toBeNull();

    const nd = await corroboration(sql, { parent_id: parent, org_id: ORG, near_dup: true });
    expect(nd.source_count).toBe(3);
    expect(nd.near_dup_source_count).toBe(1);
    expect(nd.near_dup_suspected).toBe(true);
  });

  test('truly independent content — not reduced even with near-dup on (no false positive)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['p', 'q', 'r']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'release cadence' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:p', topic: 'weekly releases on tuesday' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:q', topic: 'biweekly with a freeze window' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:r', topic: 'continuous deploy behind flags' });

    const nd = await corroboration(sql, { parent_id: parent, org_id: ORG, near_dup: true });
    expect(nd.source_count).toBe(3);
    expect(nd.near_dup_source_count).toBe(3);
    expect(nd.near_dup_suspected).toBe(false);
  });

  test('threshold — lowering it groups more aggressively (tunable)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'pricing' });
    // Jaccard = 4/6 ≈ 0.67 — separate at the default 0.8, merged at 0.5.
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'raise prices by ten percent now' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'raise prices by ten' });

    const strict = await corroboration(sql, { parent_id: parent, org_id: ORG, near_dup: true, near_dup_threshold: 0.8 });
    expect(strict.near_dup_source_count).toBe(2);
    const loose = await corroboration(sql, { parent_id: parent, org_id: ORG, near_dup: true, near_dup_threshold: 0.5 });
    expect(loose.near_dup_source_count).toBe(1);
  });
});

describe('epistemic: controller identity (provenance node 1)', () => {
  test('one token stamps 3 holders with different wording — even near-dup misses it, but the controller shows it', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c', 'd']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'vendor choice' });
    // sockpuppet farm: one token (jti:T1) stamps 3 holders with *completely different content*.
    //   → content_hash 3 distinct, near-dup also 3 (wording differs) — both signals are fooled.
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'vendor alpha is clearly the best choice here', minted_by: 'T1' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'go with alpha, their support team is excellent', minted_by: 'T1' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'alpha pricing beats every competitor we evaluated', minted_by: 'T1' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:d', topic: 'beta is the safer long-term bet', minted_by: 'T2' });

    const c = await corroboration(sql, { parent_id: parent, org_id: ORG, near_dup: true });
    expect(c.holder_count).toBe(4);
    expect(c.source_count).toBe(4);
    expect(c.near_dup_source_count).toBe(4);
    expect(c.controller_count).toBe(2);
    expect(c.controller_collusion_suspected).toBe(true);
  });

  test('legacy belief without provenance — each counts as its own controller (absence does not reduce independence, no regression)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['p', 'q', 'r']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'legacy topic' });
    // No minted_by = a belief written without a token — each self:id is its own controller, so controller_count == holder_count.
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:p', topic: 'view one' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:q', topic: 'view two' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:r', topic: 'view three' });

    const c = await corroboration(sql, { parent_id: parent, org_id: ORG });
    expect(c.holder_count).toBe(3);
    expect(c.controller_count).toBe(3);
    expect(c.controller_collusion_suspected).toBe(false);
  });

  test('truly independent with different tokens — no controller collusion detected (no false positive)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['x', 'y']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'roadmap' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:x', topic: 'ship feature A first', minted_by: 'Tx' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:y', topic: 'ship feature B first', minted_by: 'Ty' });

    const c = await corroboration(sql, { parent_id: parent, org_id: ORG });
    expect(c.controller_count).toBe(2);
    expect(c.controller_collusion_suspected).toBe(false);
  });
});

describe('D18: near-dup tokenizes every script', () => {
  test('paraphrases in other scripts are grouped, and texts with no words are not', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['d', 'e', 'f', 'g', 'h']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'storage choice' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:d', topic: 'мы должны перейти на постгрес' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:e', topic: 'Мы должны перейти на Постгрес!' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:f', topic: 'нужно остаться на текущей базе' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:g', topic: '+++' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:h', topic: '???' });
    const nd = await corroboration(sql, { parent_id: parent, org_id: ORG, near_dup: true });
    expect(nd.source_count).toBe(5);
    expect(nd.near_dup_source_count).toBe(4);
  });
});
