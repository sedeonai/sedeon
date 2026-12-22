import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import {
  seedCandidateDimension, recordCandidateDimensions, listCandidateDimensions,
} from '../../src/cluster.ts';
import { EMBED_DIM_DEFAULT } from '../../src/embedder.ts';
import { enqueueJob, runJobs } from '../../src/jobs.ts';
import { registerDefaultHandlers } from '../../src/handlers.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

function vec(axis: number, jitter: number): number[] {
  const v = new Array<number>(EMBED_DIM_DEFAULT).fill(0);
  v[axis] = 1;
  v[10 + jitter] = 0.05;
  return v;
}

describe('candidate_dimensions: seed (bootstrap)', () => {
  test('seed dimensions are preloaded with 0 observations, duplicate labels are ignored', async () => {
    const ORG = 'org:cd-seed';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    const id1 = await seedCandidateDimension(sql, { org_id: ORG, label: 'coordination' });
    const id2 = await seedCandidateDimension(sql, { org_id: ORG, label: 'economics' });
    const dup = await seedCandidateDimension(sql, { org_id: ORG, label: 'coordination' });
    expect(id1).not.toBeNull();
    expect(id2).not.toBeNull();
    expect(dup).toBeNull();

    const seeds = await listCandidateDimensions(sql, { org_id: ORG, source: 'seed' });
    expect(seeds.map(s => s.label).sort()).toEqual(['coordination', 'economics']);
    expect(seeds.every(s => s.size === 0)).toBe(true);
  });
});

describe('candidate_dimensions: emergent (sweep snapshot)', () => {
  test('recordCandidateDimensions persists clusters as emergent and keeps seed', async () => {
    const ORG = 'org:cd-emergent';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    await seedCandidateDimension(sql, { org_id: ORG, label: 'seeded-dim' });

    const p = await insertFact(sql, { org_id: ORG, topic: 'coordination' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'coord a', warrant: 'direct_observation', embedding: vec(0, 0) });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:b', topic: 'coord b', warrant: 'direct_observation', embedding: vec(0, 1) });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:c', topic: 'coord c', warrant: 'external_claim', embedding: vec(0, 2) });

    const n = await recordCandidateDimensions(sql, { org_id: ORG, threshold: 0.85, min_cluster_size: 2 });
    expect(n).toBe(1);

    const emergent = await listCandidateDimensions(sql, { org_id: ORG, source: 'emergent' });
    expect(emergent).toHaveLength(1);
    expect(emergent[0]!.size).toBe(3);
    expect(emergent[0]!.independent_actors).toBe(3);
    expect(emergent[0]!.warrant).toBe('direct_observation');

    const seeds = await listCandidateDimensions(sql, { org_id: ORG, source: 'seed' });
    expect(seeds.map(s => s.label)).toEqual(['seeded-dim']);
  });

  test('a repeated sweep replaces emergent wholesale (snapshot) and keeps seed', async () => {
    const ORG = 'org:cd-resweep';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b']);
    await seedCandidateDimension(sql, { org_id: ORG, label: 'keep-me' });
    const p = await insertFact(sql, { org_id: ORG, topic: 't' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'x a', warrant: 'rumor', embedding: vec(0, 0) });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:b', topic: 'x b', warrant: 'rumor', embedding: vec(0, 1) });

    await recordCandidateDimensions(sql, { org_id: ORG, threshold: 0.85, min_cluster_size: 2 });
    const first = await listCandidateDimensions(sql, { org_id: ORG, source: 'emergent' });
    expect(first).toHaveLength(1);

    await recordCandidateDimensions(sql, { org_id: ORG, threshold: 0.85, min_cluster_size: 2 });
    const second = await listCandidateDimensions(sql, { org_id: ORG, source: 'emergent' });
    expect(second).toHaveLength(1);
    const seeds = await listCandidateDimensions(sql, { org_id: ORG, source: 'seed' });
    expect(seeds).toHaveLength(1);
  });

  test('end-to-end: cluster_sweep job creates candidate_dimensions', async () => {
    const ORG = 'org:cd-job';
    const sql = await openTestDb();
    registerDefaultHandlers();
    await seedOrg(sql, ORG, ['a', 'b']);
    const p = await insertFact(sql, { org_id: ORG, topic: 't' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'j a', warrant: 'inference', embedding: vec(0, 0) });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:b', topic: 'j b', warrant: 'inference', embedding: vec(0, 1) });

    await enqueueJob(sql, 'cluster_sweep', { org_id: ORG, threshold: 0.85, min_cluster_size: 2 }, 'manual');
    await runJobs(sql, {});

    const emergent = await listCandidateDimensions(sql, { org_id: ORG, source: 'emergent' });
    expect(emergent).toHaveLength(1);
    expect(emergent[0]!.warrant).toBe('inference');
  });
});
