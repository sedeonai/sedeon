import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { remember } from '../../src/memory.ts';
import { consolidateObservations } from '../../src/observe.ts';
import { detectAnomalies } from '../../src/anomaly.ts';
import {
  warrantWeight, strongestWarrant, isObservationType,
  WARRANT_WEIGHT, DEFAULT_OBSERVATION_TYPE,
} from '../../src/warrant.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:warrant';

describe('warrant: unit', () => {
  test('weight order direct > claim > inference > rumor', () => {
    expect(WARRANT_WEIGHT.direct_observation).toBeGreaterThan(WARRANT_WEIGHT.external_claim);
    expect(WARRANT_WEIGHT.external_claim).toBeGreaterThan(WARRANT_WEIGHT.inference);
    expect(WARRANT_WEIGHT.inference).toBeGreaterThan(WARRANT_WEIGHT.rumor);
  });

  test('unspecified and unknown types get the default (external_claim) weight', () => {
    expect(warrantWeight(undefined)).toBe(WARRANT_WEIGHT[DEFAULT_OBSERVATION_TYPE]);
    expect(warrantWeight(null)).toBe(WARRANT_WEIGHT.external_claim);
    expect(warrantWeight('garbage')).toBe(WARRANT_WEIGHT.external_claim);
    expect(warrantWeight('rumor')).toBe(WARRANT_WEIGHT.rumor);
  });

  test('strongestWarrant is the strongest warrant (DIRECT if even one is DIRECT)', () => {
    expect(strongestWarrant(['rumor', 'direct_observation', 'rumor'])).toBe('direct_observation');
    expect(strongestWarrant(['rumor', 'inference'])).toBe('inference');
    expect(strongestWarrant([null, undefined])).toBe(DEFAULT_OBSERVATION_TYPE);
    expect(strongestWarrant(['rumor'])).toBe('rumor');
  });

  test('isObservationType', () => {
    expect(isObservationType('direct_observation')).toBe(true);
    expect(isObservationType('rumor')).toBe(true);
    expect(isObservationType('nope')).toBe(false);
    expect(isObservationType(undefined)).toBe(false);
  });
});

describe('warrant: observation_type inherited by the belief', () => {
  test('consolidate passes the strongest warrant of its observations to the belief meta', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['scout']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p' });
    await remember(sql, 'heard a rumor about pricing', {
      user_id: ORG, org_id: ORG, agent_id: 'agent:scout', kind: 'observation',
      meta: { observe_parent: parent, observation_type: 'rumor' },
    });
    await remember(sql, 'measured pricing directly from their site', {
      user_id: ORG, org_id: ORG, agent_id: 'agent:scout', kind: 'observation',
      meta: { observe_parent: parent, observation_type: 'direct_observation' },
    });
    const r = await consolidateObservations(sql, { user_id: ORG, org_id: ORG, agent_id: 'agent:scout', parent_id: parent });
    expect(r.belief_id).not.toBeNull();
    const b = await sql`SELECT meta_json->>'warrant' AS warrant FROM memories WHERE id = ${r.belief_id}`;
    expect(b[0]!.warrant).toBe('direct_observation');
  });

  test('an observation with no warrant inherits the default (external_claim)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['scout']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p2' });
    await remember(sql, 'some untyped observation', {
      user_id: ORG, org_id: ORG, agent_id: 'agent:scout', kind: 'observation',
      meta: { observe_parent: parent },
    });
    const r = await consolidateObservations(sql, { user_id: ORG, org_id: ORG, agent_id: 'agent:scout', parent_id: parent });
    const b = await sql`SELECT meta_json->>'warrant' AS warrant FROM memories WHERE id = ${r.belief_id}`;
    expect(b[0]!.warrant).toBe('external_claim');
  });
});

describe('warrant: anomaly burden weighting', () => {
  test('divergence backed by 3 rumors < 3 direct measurements (same count, different quality)', async () => {
    const rumorOrg = 'org:warrant-rumor';
    const directOrg = 'org:warrant-direct';
    const sql = await openTestDb();
    await seedOrg(sql, rumorOrg, ['a', 'r1', 'r2', 'r3']);
    await seedOrg(sql, directOrg, ['a', 'd1', 'd2', 'd3']);

    const pR = await insertFact(sql, { org_id: rumorOrg, topic: 'market' });
    const pD = await insertFact(sql, { org_id: directOrg, topic: 'market' });
    await insertBelief(sql, { org_id: rumorOrg, parent_id: pR, holder: 'agent:a', topic: 'market is growing', canon: true });
    await insertBelief(sql, { org_id: directOrg, parent_id: pD, holder: 'agent:a', topic: 'market is growing', canon: true });

    for (const [i, h] of [['shrinking fast', 'r1'], ['shrinking slow', 'r2'], ['flat', 'r3']] as const) {
      await insertBelief(sql, { org_id: rumorOrg, parent_id: pR, holder: `agent:${h}`, topic: i, warrant: 'rumor' });
    }
    for (const [i, h] of [['shrinking fast', 'd1'], ['shrinking slow', 'd2'], ['flat', 'd3']] as const) {
      // DIRECT is accepted only when grounded in a real observation event, hence grounded: true.
      await insertBelief(sql, { org_id: directOrg, parent_id: pD, holder: `agent:${h}`, topic: i, warrant: 'direct_observation', grounded: true });
    }

    const aR = await detectAnomalies(sql, { parent_id: pR, org_id: rumorOrg });
    const aD = await detectAnomalies(sql, { parent_id: pD, org_id: directOrg });

    expect(aR.independent_divergence).toBe(3);
    expect(aD.independent_divergence).toBe(3);
    expect(aR.warrant_weighted_divergence).toBeCloseTo(0.6, 5);
    expect(aD.warrant_weighted_divergence).toBeCloseTo(3.0, 5);
    expect(aD.warrant_weighted_divergence).toBeGreaterThan(aR.warrant_weighted_divergence);
    expect(aR.divergent_positions.every(p => p.warrant === 'rumor')).toBe(true);
    expect(aD.divergent_positions.every(p => p.warrant === 'direct_observation')).toBe(true);
  });
});
