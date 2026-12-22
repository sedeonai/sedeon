import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../../src/db.ts';
import {
  boundaryScan, recordCoverageGaps, listCoverageGaps, markGapServiced, reviewIntervalDays,
} from '../../src/boundary.ts';
import { allocateExploration, enqueueExplorationPlan } from '../../src/allocator.ts';
import { makeExplorationTaskHandler } from '../../src/handlers.ts';
import { enqueueTask, claimTask, submitTask } from '../../src/execqueue.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const DAY = 86_400_000;

async function canon(sql: any, org: string, topic: string, opts: { volatility?: string; stakes?: string; ageDays?: number } = {}): Promise<string> {
  const p = await insertFact(sql, { org_id: org, topic });
  await insertBelief(sql, { org_id: org, parent_id: p, holder: 'agent:a', topic: `${topic} canon`, canon: true });
  const meta: Record<string, string> = {};
  if (opts.volatility) meta['volatility'] = opts.volatility;
  if (opts.stakes) meta['stakes'] = opts.stakes;
  if (Object.keys(meta).length) await sql`UPDATE memories SET meta_json = meta_json || ${sql.json(meta)} WHERE parent_id = ${p} AND meta_json->>'canon' = 'true'`;
  if (opts.ageDays) await sql`UPDATE memories SET valid_at = ${now() - opts.ageDays * DAY} WHERE parent_id = ${p} AND meta_json->>'canon' = 'true'`;
  return p;
}

describe('cadence — review_interval = volatility base × stakes modulator', () => {
  test('volatility base plus stakes shortening', () => {
    expect(reviewIntervalDays('stable', 'normal')).toBe(365);
    expect(reviewIntervalDays('volatile', 'normal')).toBe(7);
    expect(reviewIntervalDays('steady', null)).toBe(30);
    expect(reviewIntervalDays('stable', 'critical')).toBe(183);   // 365 × 0.5 ≈ 183
    expect(reviewIntervalDays(null, null)).toBe(30);
  });

  test('boundaryScan computes overdue live (unchallenged canon by age)', async () => {
    const ORG = 'org:cad-overdue';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    await canon(sql, ORG, 'volatile-stale', { volatility: 'volatile', ageDays: 60 }); // interval 7, age 60 → overdue 53
    await canon(sql, ORG, 'stable-fresh', { volatility: 'stable', ageDays: 60 });     // interval 365, age 60 → overdue 0

    const gaps = await boundaryScan(sql, { org_id: ORG });
    const stale = gaps.find(g => g.label === 'volatile-stale canon')!;
    const fresh = gaps.find(g => g.label === 'stable-fresh canon')!;
    expect(stale.review_interval_days).toBe(7);
    expect(stale.overdue_days).toBeGreaterThan(40);
    expect(fresh.overdue_days).toBe(0);
  });

  test('the allocator boosts overdue canon in exploit priority', async () => {
    const ORG = 'org:cad-alloc';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    await canon(sql, ORG, 'overdue', { volatility: 'volatile', ageDays: 90 });
    await canon(sql, ORG, 'ontime', { volatility: 'stable', ageDays: 5 });
    const plan = await allocateExploration(sql, { org_id: ORG, budget: 4 });
    expect(plan.exploit[0]!.label).toBe('overdue canon');
  });
});

describe('coverage_gap persistence', () => {
  test('recordCoverageGaps upserts, keeps servicing and prunes', async () => {
    const ORG = 'org:cg-persist';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    const pA = await canon(sql, ORG, 'gapA', { volatility: 'steady' });
    await canon(sql, ORG, 'gapB', { volatility: 'volatile' });

    expect(await recordCoverageGaps(sql, { org_id: ORG })).toBe(2);
    let rows = await listCoverageGaps(sql, { org_id: ORG });
    expect(rows).toHaveLength(2);
    expect(rows.every(r => r.kind === 'canon_parent')).toBe(true);
    expect(rows.every(r => r.times_serviced === 0)).toBe(true);

    expect(await markGapServiced(sql, { org_id: ORG, kind: 'canon_parent', ref: pA })).toBe(true);

    expect(await recordCoverageGaps(sql, { org_id: ORG })).toBe(2);
    rows = await listCoverageGaps(sql, { org_id: ORG });
    expect(rows).toHaveLength(2);
    const a = rows.find(r => r.ref === pA)!;
    expect(a.times_serviced).toBe(1);
    expect(a.last_serviced_at).not.toBeNull();

    await sql`UPDATE memories SET invalid_at = ${now()} WHERE topic_summary = 'gapB canon'`;
    await recordCoverageGaps(sql, { org_id: ORG });
    rows = await listCoverageGaps(sql, { org_id: ORG });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ref).toBe(pA);
  });

  test('B4: an org-less scan keeps one row per gap — its age and service record carry over', async () => {
    const ORG = 'org:cg-noorg';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    const pA = await canon(sql, ORG, 'gapA', { volatility: 'steady' });
    const t1 = now();
    expect(await recordCoverageGaps(sql, { ts: t1 })).toBe(1);
    expect(await markGapServiced(sql, { kind: 'canon_parent', ref: pA })).toBe(true);
    expect(await recordCoverageGaps(sql, { ts: t1 + 1000 })).toBe(1);
    const rows = await sql<Array<{ first_detected_at: string; times_serviced: number }>>`
      SELECT first_detected_at, times_serviced FROM coverage_gaps WHERE org_id IS NULL AND ref = ${pA}`;
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.first_detected_at)).toBe(t1);
    expect(rows[0]!.times_serviced).toBe(1);
  });

  test('seed dimensions are also persisted with the dimension kind', async () => {
    const ORG = 'org:cg-seed';
    const sql = await openTestDb();
    const { seedCandidateDimension } = await import('../../src/cluster.ts');
    await seedOrg(sql, ORG, ['a']);
    await seedCandidateDimension(sql, { org_id: ORG, label: 'untapped' });
    await recordCoverageGaps(sql, { org_id: ORG });
    const rows = await listCoverageGaps(sql, { org_id: ORG });
    expect(rows.some(r => r.kind === 'dimension' && r.label === 'untapped')).toBe(true);
  });
});

describe('external_probe execution — Execution Queue integration (directly claimable task)', () => {
  const probedObs = async (sql: any, org: string, parent: string) =>
    sql`SELECT content, meta_json->>'observation_type' AS ot, meta_json->>'source_ref' AS src
          FROM events WHERE kind = 'observation' AND meta_json->>'observe_parent' = ${parent} AND org_id = ${org}`;

  test('an external_probe obligation is a directly claimable task: the probe agent claims and submits, giving an observation and gap servicing', async () => {
    const ORG = 'org:probe-on';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    const p = await canon(sql, ORG, 'needs-external', { volatility: 'volatile' });
    await recordCoverageGaps(sql, { org_id: ORG });

    const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'canon_parent', ref: p, lane: 'explore', mode: 'external_probe', producer: 'allocator' });
    expect(await claimTask(sql, { id, worker_id: 'agent:probe' })).not.toBeNull();
    const n = await submitTask(sql, { id, agent_id: 'agent:probe', observations: [
      { content: 'external signal 1', source_ref: 'https://ex/1', observation_type: 'external_claim' },
      { content: 'external signal 2', source_ref: 'https://ex/2' },
    ]});
    expect(n).toBe(2);

    const obs = await probedObs(sql, ORG, p);
    expect(obs).toHaveLength(2);
    expect(obs[0]!.ot).toBe('external_claim');     // An external message is not DIRECT — the server confines it to external_claim.
    expect(obs.map((o: any) => o.src).sort()).toEqual(['https://ex/1', 'https://ex/2']);

    const gap = (await listCoverageGaps(sql, { org_id: ORG })).find(g => g.ref === p)!;
    expect(gap.times_serviced).toBe(1);
  });

  test('without a claim there are 0 observations — the OS does not force execution (unfulfilled stays as Debt)', async () => {
    const ORG = 'org:probe-off';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    const p = await canon(sql, ORG, 'no-worker');
    await enqueueTask(sql, { org_id: ORG, kind: 'canon_parent', ref: p, lane: 'explore', mode: 'external_probe' });
    const obs = await probedObs(sql, ORG, p);
    expect(obs).toHaveLength(0);   // If no worker picks it up it stays unfulfilled — the OS does not force it
  });

  test('enqueueExplorationPlan gives external_probe a context brief and fan-out (slot copies)', async () => {
    const ORG = 'org:fanout';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    const p = await canon(sql, ORG, 'fanout-canon', { volatility: 'volatile' });
    await recordCoverageGaps(sql, { org_id: ORG });
    const plan = { epsilon: 0.2, budget: 10, exploit_slots: 0, explore_slots: 1, items_considered: 1,
      exploit: [], explore: [{ kind: 'canon_parent', ref: p, label: 'fanout-canon canon', lane: 'explore' as const, mode: 'external_probe', cost_class: 'escalate' as const, priority: 1 }] };
    const prev = process.env['SEDEON_PROBE_FANOUT'];
    process.env['SEDEON_PROBE_FANOUT'] = '3';
    try {
      await enqueueExplorationPlan(sql, plan as any, { org_id: ORG });
    } finally {
      if (prev === undefined) delete process.env['SEDEON_PROBE_FANOUT']; else process.env['SEDEON_PROBE_FANOUT'] = prev;
    }
    const rows = await sql`SELECT slot, context FROM execution_tasks WHERE org_id=${ORG} AND ref=${p} AND mode='external_probe' ORDER BY slot`;
    expect(rows.length).toBe(3);
    expect(rows.map((r: any) => r.slot)).toEqual([0, 1, 2]);
    expect((rows[0] as any).context).toContain('needs external corroboration');
  });
});

describe('exploration_task — gap servicing record', () => {
  test('the task handler calls markGapServiced', async () => {
    const ORG = 'org:task-svc';
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    const p = await canon(sql, ORG, 'svc');
    await recordCoverageGaps(sql, { org_id: ORG });
    const handler = makeExplorationTaskHandler();
    await handler(sql, { org_id: ORG, ref: p, kind: 'canon_parent', mode: 'boundary_rescan' });
    const gap = (await listCoverageGaps(sql, { org_id: ORG })).find(g => g.ref === p)!;
    expect(gap.times_serviced).toBe(1);
  });
});
