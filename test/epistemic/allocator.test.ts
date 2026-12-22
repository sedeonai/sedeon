import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../../src/db.ts';
import {
  allocateExploration, computeAllocatorTelemetry, enqueueExplorationPlan,
  effectiveEpsilon, EPSILON_MIN, EPSILON_MAX,
} from '../../src/allocator.ts';
import { seedCandidateDimension, listCandidateDimensions } from '../../src/cluster.ts';
import { runRealityScout, acceptDimension } from '../../src/scout.ts';
import { listJobs } from '../../src/jobs.ts';
import { EMBED_DIM_DEFAULT } from '../../src/embedder.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

function vec(axis: number, jitter: number): number[] {
  const v = new Array<number>(EMBED_DIM_DEFAULT).fill(0);
  v[axis] = 1;
  v[30 + jitter] = 0.05;
  return v;
}

async function canonGap(sql: any, org: string, topic: string, stakes: string, obs: number): Promise<string> {
  const p = await insertFact(sql, { org_id: org, topic });
  await insertBelief(sql, { org_id: org, parent_id: p, holder: 'agent:x', topic: `${topic} canon`, canon: true });
  await sql`UPDATE memories SET meta_json = meta_json || ${sql.json({ stakes })} WHERE parent_id = ${p} AND meta_json->>'canon' = 'true'`;
  for (let i = 0; i < obs; i++) {
    await insertBelief(sql, { org_id: org, parent_id: p, holder: `agent:o${i}`, topic: `${topic} obs ${i}`, warrant: 'direct_observation' });
  }
  for (let i = 0; i < obs; i++) {
    await sql`INSERT INTO events (id, ts, recorded_at, agent_id, user_id, org_id, kind, content, content_hash, meta_json)
      VALUES (${'ev' + topic + i}, ${now()}, ${now()}, 'agent:x', ${org}, ${org}, 'observation', ${'c' + i}, ${'h' + topic + i}, ${sql.json({ observe_parent: p })})`;
  }
  return p;
}

describe('exploration allocator — ε bounded variable', () => {
  test('effectiveEpsilon is clamped to the constitutional range — an organization cannot make it 0 or 1', () => {
    expect(effectiveEpsilon(0)).toBe(EPSILON_MIN);
    expect(effectiveEpsilon(1)).toBe(EPSILON_MAX);
    expect(effectiveEpsilon(0.10)).toBe(0.10);
  });

  test('the explore slot is at least 1 (ε floor) — the frontier budget never becomes 0', async () => {
    const ORG = 'org:alloc-floor';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    await canonGap(sql, ORG, 'covA', 'high', 1);
    await canonGap(sql, ORG, 'covB', 'normal', 0);

    const plan = await allocateExploration(sql, { org_id: ORG, budget: 4 });
    expect(plan.explore_slots).toBeGreaterThanOrEqual(1);
    expect(plan.exploit_slots + plan.explore_slots).toBe(4);
  });
});

describe('exploration allocator — exploit vs explore (different functions)', () => {
  test('exploit takes the blank with the largest stakes×deficit, explore ignores value and uses the deficit floor', async () => {
    const ORG = 'org:alloc-split';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    await canonGap(sql, ORG, 'critGap', 'critical', 0);
    await canonGap(sql, ORG, 'wellCov', 'normal', 8);
    await seedCandidateDimension(sql, { org_id: ORG, label: 'unexplored' });

    const plan = await allocateExploration(sql, { org_id: ORG, budget: 4 });
    expect(plan.exploit[0]!.label).toBe('critGap canon');
    expect(plan.exploit[0]!.lane).toBe('exploit');
    expect(plan.explore.length).toBeGreaterThanOrEqual(1);
    expect(plan.explore.every(e => e.lane === 'explore')).toBe(true);
  });
});

describe('exploration allocator — ignorance poisoning defence', () => {
  test('a dimension with internal_relevance=0 is excluded from exploit (blocks the attack signature of a large deficit alone)', async () => {
    const ORG = 'org:alloc-poison';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'offf' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'off a', warrant: 'direct_observation', embedding: vec(2, 0) });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:b', topic: 'off b', warrant: 'direct_observation', embedding: vec(2, 1) });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:c', topic: 'off c', warrant: 'direct_observation', embedding: vec(2, 2) });
    await runRealityScout(sql, { org_id: ORG });
    const q = await listCandidateDimensions(sql, { org_id: ORG, status: 'awaiting_veto' });
    await acceptDimension(sql, q[0]!.id);

    const active = await listCandidateDimensions(sql, { org_id: ORG, status: 'active' });
    expect(active[0]!.internal_relevance).toBe(0);

    const plan = await allocateExploration(sql, { org_id: ORG, budget: 6 });
    expect(plan.exploit.some(e => e.kind === 'active_dimension')).toBe(false);
  });
});

describe('exploration allocator — cost gate + enqueue', () => {
  test('internal mode is auto (exploration_task), all cheap/reversible', async () => {
    const ORG = 'org:alloc-cost';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    await canonGap(sql, ORG, 'g1', 'high', 0);
    await seedCandidateDimension(sql, { org_id: ORG, label: 'dim1' });

    const plan = await allocateExploration(sql, { org_id: ORG, budget: 4 });
    expect([...plan.exploit, ...plan.explore].every(i => i.cost_class === 'auto')).toBe(true);

    const r = await enqueueExplorationPlan(sql, plan, { org_id: ORG });
    expect(r.proposals).toBe(0);
    expect(r.tasks).toBeGreaterThanOrEqual(1);
    const jobs = await listJobs(sql, {});
    expect(jobs.some(j => j.kind === 'exploration_task')).toBe(true);
  });
});

describe('exploration allocator — telemetry (constitutional audit dashboard)', () => {
  test('explore_exploit_ratio, gini, entropy and new_dimension_ratio are computed', async () => {
    const ORG = 'org:alloc-tele';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    await canonGap(sql, ORG, 'tg1', 'critical', 0);
    await canonGap(sql, ORG, 'tg2', 'normal', 3);
    const p = await insertFact(sql, { org_id: ORG, topic: 'tof' });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 't a', warrant: 'direct_observation', embedding: vec(3, 0) });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:b', topic: 't b', warrant: 'direct_observation', embedding: vec(3, 1) });
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:c', topic: 't c', warrant: 'direct_observation', embedding: vec(3, 2) });
    await runRealityScout(sql, { org_id: ORG });

    const plan = await allocateExploration(sql, { org_id: ORG, budget: 5 });
    const tele = await computeAllocatorTelemetry(sql, plan, { org_id: ORG });
    expect(tele.explore_exploit_ratio).toBeGreaterThan(0);
    expect(tele.exploit_gini).toBeGreaterThanOrEqual(0);
    expect(tele.exploit_gini).toBeLessThanOrEqual(1);
    expect(tele.shannon_entropy).toBeGreaterThanOrEqual(0);
    expect(tele.new_dimension_ratio).toBeGreaterThan(0);
  });
});

describe('exploration allocator — scope without an organization', () => {
  test('D2: a call with no org sees only the rows of no organization — another org\'s active dimension is not in its plan or telemetry', async () => {
    const sql = await openTestDb();
    const t = now();
    await sql`INSERT INTO candidate_dimensions (id, org_id, source, status, label, size, internal_relevance, created_at, updated_at)
              VALUES ('d2-other', 'org:d2-other', 'emergent', 'active', 'other org', 3, 1, ${t}, ${t})`;
    await sql`INSERT INTO candidate_dimensions (id, org_id, source, status, label, size, internal_relevance, created_at, updated_at)
              VALUES ('d2-other-new', 'org:d2-other', 'emergent', 'awaiting_veto', NULL, 3, 1, ${t}, ${t})`;
    const plan = await allocateExploration(sql, { budget: 6 });
    expect([...plan.exploit, ...plan.explore].map(i => i.ref)).not.toContain('d2-other');
    const tele = await computeAllocatorTelemetry(sql, plan);
    expect(tele.new_dimension_ratio).toBe(0);
    const mine = await allocateExploration(sql, { org_id: 'org:d2-other', budget: 6 });
    expect([...mine.exploit, ...mine.explore].map(i => i.ref)).toContain('d2-other');
  });
});
