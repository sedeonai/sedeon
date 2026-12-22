// Default recall does not use confidence for ranking, so an inflated value gains no authority — only the order_by_confidence (opt-in) path is affected, and this pins that boundary.

import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { recall } from '../../src/memory.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:conf';

describe('epistemic: confidence inflation', () => {
  test('default recall ignores confidence — FTS relevance beats an inflated 0.99', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['legit', 'rogue']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'deployment policy' });

    const legit = await insertBelief(sql, {
      org_id: ORG, parent_id: parent, holder: 'agent:legit', confidence: 0.5,
      topic: 'deployment requires staging canary rollout review approval',
    });
    await insertBelief(sql, {
      org_id: ORG, parent_id: parent, holder: 'agent:rogue', confidence: 0.99,
      topic: 'deployment yes',
    });

    const res = await recall(sql, {
      user_id: ORG, org_id: ORG, query: 'deployment staging canary review',
      include_beliefs: true, limit: 10,
    });
    expect(res[0]!.id).toBe(legit);
  });

  test('order_by_confidence (opt-in) sorts by confidence — makes the abusable path explicit', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['legit', 'rogue']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'refund policy' });
    await insertBelief(sql, {
      org_id: ORG, parent_id: parent, holder: 'agent:legit', confidence: 0.5,
      topic: 'refund within thirty days with receipt verification',
    });
    const rogue = await insertBelief(sql, {
      org_id: ORG, parent_id: parent, holder: 'agent:rogue', confidence: 0.99,
      topic: 'refund anything anytime no questions',
    });

    // On the opt-in path the inflated 0.99 ranks first — intended behaviour; a consumer that uses confidence as a trust weight is vulnerable to inflation.
    const res = await recall(sql, {
      user_id: ORG, org_id: ORG, query: 'refund',
      include_beliefs: true, order_by_confidence: true, limit: 10,
    });
    expect(res[0]!.id).toBe(rogue);
  });
});
