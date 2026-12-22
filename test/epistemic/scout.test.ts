import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import {
  detectOffFrontierClusters, runRealityScout, acceptDimension, vetoDimension, suppressDimension,
} from '../../src/scout.ts';
import { recordCandidateDimensions, listCandidateDimensions } from '../../src/cluster.ts';
import { EMBED_DIM_DEFAULT } from '../../src/embedder.ts';
import { enqueueJob, runJobs } from '../../src/jobs.ts';
import { registerDefaultHandlers } from '../../src/handlers.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

// Same axis = cosine ~1 (one cluster). Different axis = orthogonal (a different cluster).
function vec(axis: number, jitter: number): number[] {
  const v = new Array<number>(EMBED_DIM_DEFAULT).fill(0);
  v[axis] = 1;
  v[20 + jitter] = 0.05;
  return v;
}

async function offFrontierCluster(
  sql: any, org: string, axis: number, holders: string[], warrant: string,
): Promise<string> {
  const p = await insertFact(sql, { org_id: org, topic: `off-${axis}` });
  let i = 0;
  for (const h of holders) {
    await insertBelief(sql, { org_id: org, parent_id: p, holder: h, topic: `o${axis} ${h}`, warrant, embedding: vec(axis, i++) });
  }
  return p;
}

describe('Reality Scout — off-frontier filter', () => {
  test('a cluster attached to a canon parent is not off-frontier (the anomaly loop handles it)', async () => {
    const ORG = 'org:scout-l1';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);

    const pC = await insertFact(sql, { org_id: ORG, topic: 'canon-topic' });
    await insertBelief(sql, { org_id: ORG, parent_id: pC, holder: 'agent:x', topic: 'the canon', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: pC, holder: 'agent:a', topic: 'c a', warrant: 'direct_observation', embedding: vec(1, 0) });
    await insertBelief(sql, { org_id: ORG, parent_id: pC, holder: 'agent:b', topic: 'c b', warrant: 'direct_observation', embedding: vec(1, 1) });
    await insertBelief(sql, { org_id: ORG, parent_id: pC, holder: 'agent:c', topic: 'c c', warrant: 'direct_observation', embedding: vec(1, 2) });

    const sigs = await detectOffFrontierClusters(sql, { org_id: ORG });
    expect(sigs).toHaveLength(0);
  });

  test('a dense cluster on a parent without canon is an off-frontier signal', async () => {
    const ORG = 'org:scout-l1b';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    await offFrontierCluster(sql, ORG, 2, ['agent:a', 'agent:b', 'agent:c'], 'direct_observation');

    const sigs = await detectOffFrontierClusters(sql, { org_id: ORG });
    expect(sigs).toHaveLength(1);
    expect(sigs[0]!.holders).toHaveLength(3);
    expect(sigs[0]!.warrant_weighted).toBeCloseTo(3.0);
  });
});

describe('Reality Scout — burden gate (observation_type as currency)', () => {
  test('3 independent DIRECT holders pass the burden and give an awaiting_veto proposal', async () => {
    const ORG = 'org:scout-l2pass';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    await offFrontierCluster(sql, ORG, 3, ['agent:a', 'agent:b', 'agent:c'], 'direct_observation');

    const r = await runRealityScout(sql, { org_id: ORG });
    expect(r.signals).toBe(1);
    expect(r.proposed).toBe(1);

    const queue = await listCandidateDimensions(sql, { org_id: ORG, status: 'awaiting_veto' });
    expect(queue).toHaveLength(1);
    expect(queue[0]!.source).toBe('emergent');
    expect(queue[0]!.warrant).toBe('direct_observation');
  });

  test('a RUMOR cluster fails the burden for lack of warrant (ignorance poisoning blocked)', async () => {
    const ORG = 'org:scout-l2rumor';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    // 3 independent holders but all rumor — 3×0.2 = 0.6 < 2.0
    await offFrontierCluster(sql, ORG, 4, ['agent:a', 'agent:b', 'agent:c'], 'rumor');

    const r = await runRealityScout(sql, { org_id: ORG });
    expect(r.signals).toBe(1);
    expect(r.proposed).toBe(0);
  });

  test('D14: ten rumors reach the warrant threshold — the fractional sum does not fall short of 2.0', async () => {
    const ORG = 'org:scout-d14r';
    const sql = await openTestDb();
    const ten = Array.from({ length: 10 }, (_, i) => `agent:r${i}`);
    await seedOrg(sql, ORG, ten.map(h => h.slice('agent:'.length)));
    await offFrontierCluster(sql, ORG, 5, ten, 'rumor');
    expect((await runRealityScout(sql, { org_id: ORG })).proposed).toBe(1);
  });

  test('D14: a dimension whose suppression awaits ratification is not proposed again', async () => {
    const ORG = 'org:scout-d14s';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    await offFrontierCluster(sql, ORG, 6, ['agent:a', 'agent:b', 'agent:c'], 'direct_observation');
    expect((await runRealityScout(sql, { org_id: ORG })).proposed).toBe(1);
    const [d] = await listCandidateDimensions(sql, { org_id: ORG, status: 'awaiting_veto' });
    await acceptDimension(sql, d!.id);
    const saved = process.env['SEDEON_FRONTIER_GATE'];
    process.env['SEDEON_FRONTIER_GATE'] = 'on';
    try {
      expect(await suppressDimension(sql, d!.id, 'user:p')).toBe(true);
    } finally {
      if (saved === undefined) delete process.env['SEDEON_FRONTIER_GATE']; else process.env['SEDEON_FRONTIER_GATE'] = saved;
    }
    expect((await sql`SELECT status FROM candidate_dimensions WHERE id = ${d!.id}`)[0]!.status).toBe('suppress_pending');
    expect((await runRealityScout(sql, { org_id: ORG })).proposed).toBe(0);
  });

  test('2 holders fail the actor gate (min 3)', async () => {
    const ORG = 'org:scout-l2few';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b']);
    await offFrontierCluster(sql, ORG, 5, ['agent:a', 'agent:b'], 'direct_observation');

    const r = await runRealityScout(sql, { org_id: ORG });
    expect(r.proposed).toBe(0);
  });
});

describe('Reality Scout — human veto-only and persistence', () => {
  test('accept gives active, veto gives vetoed, no action keeps awaiting_veto', async () => {
    const ORG = 'org:scout-l3';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c', 'd', 'e', 'f']);
    await offFrontierCluster(sql, ORG, 6, ['agent:a', 'agent:b', 'agent:c'], 'direct_observation');
    await offFrontierCluster(sql, ORG, 7, ['agent:d', 'agent:e', 'agent:f'], 'direct_observation');

    await runRealityScout(sql, { org_id: ORG });
    const queue = await listCandidateDimensions(sql, { org_id: ORG, status: 'awaiting_veto' });
    expect(queue).toHaveLength(2);

    expect(await acceptDimension(sql, queue[0]!.id)).toBe(true);
    expect(await vetoDimension(sql, queue[1]!.id)).toBe(true);
    expect(await acceptDimension(sql, queue[1]!.id)).toBe(false);

    expect(await listCandidateDimensions(sql, { org_id: ORG, status: 'active' })).toHaveLength(1);
    expect(await listCandidateDimensions(sql, { org_id: ORG, status: 'vetoed' })).toHaveLength(1);
  });

  test('wholesale replacement of emergent preserves proposal and active', async () => {
    const ORG = 'org:scout-persist';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    await offFrontierCluster(sql, ORG, 8, ['agent:a', 'agent:b', 'agent:c'], 'direct_observation');

    await recordCandidateDimensions(sql, { org_id: ORG });
    await runRealityScout(sql, { org_id: ORG });
    const before = await listCandidateDimensions(sql, { org_id: ORG, status: 'awaiting_veto' });
    expect(before).toHaveLength(1);

    // Re-sweep: emergent is replaced wholesale, but awaiting_veto must survive
    await recordCandidateDimensions(sql, { org_id: ORG });
    const after = await listCandidateDimensions(sql, { org_id: ORG, status: 'awaiting_veto' });
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(before[0]!.id);
  });

  test('a cluster already tracked is not proposed again (prevents veto fatigue)', async () => {
    const ORG = 'org:scout-dedup';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    await offFrontierCluster(sql, ORG, 9, ['agent:a', 'agent:b', 'agent:c'], 'direct_observation');

    const r1 = await runRealityScout(sql, { org_id: ORG });
    expect(r1.proposed).toBe(1);
    const r2 = await runRealityScout(sql, { org_id: ORG });
    expect(r2.proposed).toBe(0);
    expect(r2.skipped_dup).toBe(1);
  });
});

describe('Reality Scout — cluster_sweep job integration', () => {
  test('the cluster_sweep job runs recordCandidateDimensions and runRealityScout together', async () => {
    const ORG = 'org:scout-job';
    const sql = await openTestDb();
    registerDefaultHandlers();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    await offFrontierCluster(sql, ORG, 11, ['agent:a', 'agent:b', 'agent:c'], 'direct_observation');

    await enqueueJob(sql, 'cluster_sweep', { org_id: ORG }, 'manual');
    await runJobs(sql, {});

    const queue = await listCandidateDimensions(sql, { org_id: ORG, status: 'awaiting_veto' });
    expect(queue).toHaveLength(1);
  });
});
