import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now, ulid, contentHash } from '../../src/db.ts';
import { maybeTriggerClusterSweep, runRealityScout, acceptDimension } from '../../src/scout.ts';
import { scanExplorationAllocator, runTick } from '../../src/triggers.ts';
import { listCandidateDimensions } from '../../src/cluster.ts';
import { listJobs, runJobs } from '../../src/jobs.ts';
import { registerDefaultHandlers } from '../../src/handlers.ts';
import { EMBED_DIM_DEFAULT } from '../../src/embedder.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

function vec(axis: number, jitter: number): number[] {
  const v = new Array<number>(EMBED_DIM_DEFAULT).fill(0);
  v[axis] = 1;
  v[40 + jitter] = 0.05;
  return v;
}

async function obsEvent(sql: any, org: string, parent: string, ts: number, noise = false): Promise<void> {
  const id = ulid(ts);
  const meta = noise ? { observe_parent: parent, noise: 'spam' } : { observe_parent: parent };
  await sql`
    INSERT INTO events (id, ts, recorded_at, agent_id, user_id, org_id, kind, content, content_hash, meta_json)
    VALUES (${id}, ${ts}, ${ts}, 'agent:a', ${org}, ${org}, 'observation', ${'c' + id}, ${contentHash('c' + id)}, ${sql.json(meta)})
  `;
}

describe('clustering information wake — observation-adoption ΔN (not time)', () => {
  test('below the threshold cluster_sweep is not woken, at the threshold it is', async () => {
    const ORG = 'org:tick-cluster';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    const t = now();
    const p = await insertFact(sql, { org_id: ORG, topic: 'tt' });

    await obsEvent(sql, ORG, p, t);
    await obsEvent(sql, ORG, p, t + 1);
    expect(await maybeTriggerClusterSweep(sql, ORG, 3)).toBe(false);

    await obsEvent(sql, ORG, p, t + 2);
    expect(await maybeTriggerClusterSweep(sql, ORG, 3)).toBe(true);
    const jobs = await listJobs(sql, { kind: 'cluster_sweep' });
    expect(jobs).toHaveLength(1);

    expect(await maybeTriggerClusterSweep(sql, ORG, 3)).toBe(false);
  });

  test('an observation marked as noise does not count toward ΔN (adoption count)', async () => {
    const ORG = 'org:tick-noise';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    const t = now();
    const p = await insertFact(sql, { org_id: ORG, topic: 'tn' });
    await obsEvent(sql, ORG, p, t, true);
    await obsEvent(sql, ORG, p, t + 1, true);
    await obsEvent(sql, ORG, p, t + 2);
    expect(await maybeTriggerClusterSweep(sql, ORG, 2)).toBe(false);
  });
});

describe('allocator time wake — heartbeat (runTick)', () => {
  test('wakes allocate_exploration for each org with a frontier, and the handler produces an exploration_task', async () => {
    const ORG = 'org:tick-alloc';
    const sql = await openTestDb();
    registerDefaultHandlers();
    await seedOrg(sql, ORG, ['a']);
    // A canon parent with 0 observations is a frontier and has a large deficit, so it becomes an exploration target.
    const p = await insertFact(sql, { org_id: ORG, topic: 'canon-frontier' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'cf canon', canon: true });

    const n = await scanExplorationAllocator(sql);
    expect(n).toBeGreaterThanOrEqual(1);
    const alloc = await listJobs(sql, { kind: 'allocate_exploration' });
    expect(alloc.some(j => (j.payload as any).org_id === ORG)).toBe(true);

    await runJobs(sql, {});
    const tasks = await listJobs(sql, { kind: 'exploration_task' });
    expect(tasks.length).toBeGreaterThanOrEqual(1);
  });

  test('runTick (scan_exploration) returns enqueued_exploration', async () => {
    const ORG = 'org:tick-runtick';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'rt' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'rt canon', canon: true });

    const r = await runTick(sql, { scan_exploration: true });
    expect(r.enqueued_exploration).toBeGreaterThanOrEqual(1);
    const r2 = await runTick(sql, {});
    expect(r2.enqueued_exploration).toBe(0);
  });
});

describe('allocator information wake — accept to allocate_exploration', () => {
  test('a dimension accept wakes allocate_exploration through the frontier change', async () => {
    const ORG = 'org:tick-accept';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'acc' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'a a', warrant: 'direct_observation', embedding: vec(2, 0) });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:b', topic: 'a b', warrant: 'direct_observation', embedding: vec(2, 1) });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:c', topic: 'a c', warrant: 'direct_observation', embedding: vec(2, 2) });
    await runRealityScout(sql, { org_id: ORG });

    const q = await listCandidateDimensions(sql, { org_id: ORG, status: 'awaiting_veto' });
    expect(await acceptDimension(sql, q[0]!.id)).toBe(true);

    const alloc = await listJobs(sql, { kind: 'allocate_exploration' });
    expect(alloc.some(j => (j.payload as any).org_id === ORG)).toBe(true);
  });
});
