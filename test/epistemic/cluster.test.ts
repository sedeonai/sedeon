// Embeddings are set by hand — the stub embedder is non-semantic, so no clusters form.

import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { clusterObservationBeliefs } from '../../src/cluster.ts';
import { EMBED_DIM_DEFAULT } from '../../src/embedder.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:cluster';

// 384-dimension unit vector: 1.0 on the axis, a small value at the jitter index — same-axis cosine ≈ 1, different axes ≈ 0.
function vec(axis: number, jitter: number): number[] {
  const v = new Array<number>(EMBED_DIM_DEFAULT).fill(0);
  v[axis] = 1;
  v[10 + jitter] = 0.05;   // make members slightly different (avoid identical vectors) while keeping cosine at 0.85 or above
  return v;
}

describe('cluster: warrant-aware (Reality Scout v0)', () => {
  test('embedding similarity separates 2 clusters and aggregates warrant', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c', 'd', 'e']);
    const p1 = await insertFact(sql, { org_id: ORG, topic: 'coordination' });
    const p2 = await insertFact(sql, { org_id: ORG, topic: 'memory' });

    await insertBelief(sql, { org_id: ORG, parent_id: p1, holder: 'agent:a', topic: 'coord latency up', warrant: 'direct_observation', embedding: vec(0, 0) });
    await insertBelief(sql, { org_id: ORG, parent_id: p1, holder: 'agent:b', topic: 'handoff count up', warrant: 'direct_observation', embedding: vec(0, 1) });
    await insertBelief(sql, { org_id: ORG, parent_id: p1, holder: 'agent:c', topic: 'rework up', warrant: 'direct_observation', embedding: vec(0, 2) });
    await insertBelief(sql, { org_id: ORG, parent_id: p2, holder: 'agent:d', topic: 'heard memory issue', warrant: 'rumor', embedding: vec(1, 0) });
    await insertBelief(sql, { org_id: ORG, parent_id: p2, holder: 'agent:e', topic: 'maybe memory slow', warrant: 'rumor', embedding: vec(1, 1) });

    const clusters = await clusterObservationBeliefs(sql, { org_id: ORG, threshold: 0.85, min_cluster_size: 2 });
    expect(clusters).toHaveLength(2);

    const [big, small] = clusters;
    expect(big!.size).toBe(3);
    expect(big!.holders).toEqual(['agent:a', 'agent:b', 'agent:c']);
    expect(big!.warrant).toBe('direct_observation');
    expect(big!.warrant_weighted).toBeCloseTo(3.0, 5);   // 3 holder × 1.0

    expect(small!.size).toBe(2);
    expect(small!.warrant).toBe('rumor');
    expect(small!.warrant_weighted).toBeCloseTo(0.4, 5);  // 2 holder × 0.2
  });

  test('one holder adding several beliefs to a cluster still has actor independence 1 (flooding blocked)', async () => {
    const ORG2 = 'org:cluster-dup';
    const sql = await openTestDb();
    await seedOrg(sql, ORG2, ['spammer']);
    const p = await insertFact(sql, { org_id: ORG2, topic: 'x' });
    for (let i = 0; i < 3; i++) {
      await insertBelief(sql, { org_id: ORG2, parent_id: p, holder: 'agent:spammer', topic: `dup ${i}`, warrant: 'direct_observation', embedding: vec(0, i) });
    }
    const clusters = await clusterObservationBeliefs(sql, { org_id: ORG2, threshold: 0.85, min_cluster_size: 2 });
    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.size).toBe(3);
    expect(clusters[0]!.holders).toEqual(['agent:spammer']);
    expect(clusters[0]!.warrant_weighted).toBeCloseTo(1.0, 5);
  });

  test('a belief without warrant (not from observation adoption) is excluded from candidates', async () => {
    const ORG3 = 'org:cluster-nowarrant';
    const sql = await openTestDb();
    await seedOrg(sql, ORG3, ['a', 'b']);
    const p = await insertFact(sql, { org_id: ORG3, topic: 'y' });
    await insertBelief(sql, { org_id: ORG3, parent_id: p, holder: 'agent:a', topic: 'no warrant 1', embedding: vec(0, 0) });
    await insertBelief(sql, { org_id: ORG3, parent_id: p, holder: 'agent:b', topic: 'no warrant 2', embedding: vec(0, 1) });
    const clusters = await clusterObservationBeliefs(sql, { org_id: ORG3 });
    expect(clusters).toHaveLength(0);
  });
});
