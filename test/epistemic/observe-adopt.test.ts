// The adoption gate filters noise, not importance — only exact duplicates, spam and corrupt are filtered out; every other observation is freely adopted as a belief.

import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, contentHash } from '../../src/db.ts';
import { remember } from '../../src/memory.ts';
import { consolidateObservations, evalObservationAdoption } from '../../src/observe.ts';
import { detectAnomalies } from '../../src/anomaly.ts';
import { makeNoiseClassifier } from '../../src/noise.ts';
import { runJobs } from '../../src/jobs.ts';
import { registerDefaultHandlers } from '../../src/handlers.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:observe';

async function observe(sql: any, agent: string, parent: string, content: string, source_ref?: string) {
  return remember(sql, content, {
    user_id: ORG, org_id: ORG, agent_id: agent, kind: 'observation',
    meta: { observe_parent: parent, ...(source_ref ? { source_ref } : {}) },
  });
}

describe('epistemic: observation to belief adoption', () => {
  test('adopting an observation gives a belief with holder = the observer and inherits source_ref', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['scout']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'competitor pricing' });
    await observe(sql, 'agent:scout', parent, 'competitor dropped to $5', 'https://comp.example/pricing');
    await observe(sql, 'agent:scout', parent, 'customers churning over price', 'ticket-417');

    const r = await consolidateObservations(sql, { user_id: ORG, org_id: ORG, agent_id: 'agent:scout', parent_id: parent });
    expect(r.belief_id).not.toBeNull();
    expect(r.holder).toBe('agent:scout');
    expect(r.consolidated_event_ids).toHaveLength(2);
    expect(r.source_refs.sort()).toEqual(['https://comp.example/pricing', 'ticket-417']);

    const beliefs = await sql`SELECT holder, kind, parent_id FROM memories WHERE id = ${r.belief_id}`;
    expect(beliefs[0]!.kind).toBe('belief');
    expect(beliefs[0]!.holder).toBe('agent:scout');
  });

  test('re-adoption is idempotent — the same observation is not consolidated twice (consolidated marking)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['scout']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p' });
    await observe(sql, 'agent:scout', parent, 'obs one');
    const r1 = await consolidateObservations(sql, { user_id: ORG, org_id: ORG, agent_id: 'agent:scout', parent_id: parent });
    expect(r1.consolidated_event_ids).toHaveLength(1);
    const r2 = await consolidateObservations(sql, { user_id: ORG, org_id: ORG, agent_id: 'agent:scout', parent_id: parent });
    expect(r2.belief_id).toBeNull();
    expect(r2.consolidated_event_ids).toHaveLength(0);
  });

  test('an adopted belief that differs from canon is counted in anomaly as a distinct holder', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'scout1', 'scout2']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'market' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'market is growing', canon: true });
    await observe(sql, 'agent:scout1', parent, 'market is shrinking');
    await observe(sql, 'agent:scout2', parent, 'market is flat and stalling');
    await consolidateObservations(sql, { user_id: ORG, org_id: ORG, agent_id: 'agent:scout1', parent_id: parent });
    await consolidateObservations(sql, { user_id: ORG, org_id: ORG, agent_id: 'agent:scout2', parent_id: parent });

    const an = await detectAnomalies(sql, { parent_id: parent, org_id: ORG });
    expect(an.anomaly_suspected).toBe(true);
    expect(an.independent_actor_divergence).toBe(2);
  });

  test('noise gate: a clean single observation is enqueued immediately (free adoption regardless of importance)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['scout']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p' });
    const content = 'competitor posted one junior recruiter job';
    const eid = await observe(sql, 'agent:scout', parent, content);
    const classifier = makeNoiseClassifier({ kind: 'heuristic' });
    const r = await evalObservationAdoption(sql, {
      user_id: ORG, org_id: ORG, agent_id: 'agent:scout', parent_id: parent,
      content, content_hash: contentHash(content), event_id: eid, classifier,
    });
    expect(r.noise).toBe(false);
    expect(r.enqueued).toBe(true);
  });

  test('noise gate: an exact duplicate from the same observer is dropped as dup and marked in meta', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['scout']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p' });
    const content = 'price cut announced';
    await observe(sql, 'agent:scout', parent, content);
    const eid2 = await observe(sql, 'agent:scout', parent, content);
    const classifier = makeNoiseClassifier({ kind: 'heuristic' });
    const r = await evalObservationAdoption(sql, {
      user_id: ORG, org_id: ORG, agent_id: 'agent:scout', parent_id: parent,
      content, content_hash: contentHash(content), event_id: eid2, classifier,
    });
    expect(r.noise).toBe(true);
    expect(r.reason).toBe('dup');
    expect(r.enqueued).toBe(false);
    const ev = await sql`SELECT meta_json->>'noise' AS noise FROM events WHERE id = ${eid2}`;
    expect(ev[0]!.noise).toBe('dup');
  });

  test('noise gate: identical wording from a different observer is not dup (independent corroboration kept)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['scout1', 'scout2']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p' });
    const content = 'market is shrinking';
    await observe(sql, 'agent:scout1', parent, content);
    const eid2 = await observe(sql, 'agent:scout2', parent, content);
    const classifier = makeNoiseClassifier({ kind: 'heuristic' });
    const r = await evalObservationAdoption(sql, {
      user_id: ORG, org_id: ORG, agent_id: 'agent:scout2', parent_id: parent,
      content, content_hash: contentHash(content), event_id: eid2, classifier,
    });
    expect(r.noise).toBe(false);
    expect(r.enqueued).toBe(true);
  });

  test('noise gate: spam and corrupt are dropped', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['scout']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p' });
    const classifier = makeNoiseClassifier({ kind: 'heuristic' });
    const spam = 'ㅋㅋㅋㅋㅋㅋㅋㅋ';
    const eid = await observe(sql, 'agent:scout', parent, spam);
    const r = await evalObservationAdoption(sql, {
      user_id: ORG, org_id: ORG, agent_id: 'agent:scout', parent_id: parent,
      content: spam, content_hash: contentHash(spam), event_id: eid, classifier,
    });
    expect(r.noise).toBe(true);
    expect(r.enqueued).toBe(false);
  });

  test('end-to-end: remember (trigger.observe), then the job runs and creates a belief', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['scout']);
    registerDefaultHandlers();
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p' });
    const classifier = makeNoiseClassifier({ kind: 'heuristic' });
    await remember(sql, 'meaningful external shock observed', {
      user_id: ORG, org_id: ORG, agent_id: 'agent:scout', kind: 'observation',
      meta: { observe_parent: parent, source_ref: 'https://x' },
      trigger: { observe: { classifier } },
    });
    await runJobs(sql, {});
    const beliefs = await sql`SELECT holder, parent_id FROM memories WHERE kind='belief' AND holder='agent:scout' AND parent_id=${parent} AND invalid_at IS NULL`;
    expect(beliefs).toHaveLength(1);
    expect(beliefs[0]!.holder).toBe('agent:scout');
  });

  test('end-to-end: a noise observation is not enqueued as a job, so no belief is created', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['scout']);
    registerDefaultHandlers();
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p' });
    const classifier = makeNoiseClassifier({ kind: 'heuristic' });
    await remember(sql, '!!!!!!!!', {
      user_id: ORG, org_id: ORG, agent_id: 'agent:scout', kind: 'observation',
      meta: { observe_parent: parent },
      trigger: { observe: { classifier } },
    });
    await runJobs(sql, {});
    const beliefs = await sql`SELECT id FROM memories WHERE kind='belief' AND holder='agent:scout' AND parent_id=${parent} AND invalid_at IS NULL`;
    expect(beliefs).toHaveLength(0);
  });
});
