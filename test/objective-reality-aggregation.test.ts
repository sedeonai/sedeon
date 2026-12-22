import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, registerMetric, setMetricValue, defineKR, alignObjective, getObjectiveReality } from '../src/okr.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function krWithProgress(sql: never, org: string, objRef: string, metric: string, value: number, target: number, baseline = 0): Promise<void> {
  await registerMetric(sql, { org_id: org, name: metric, unit: 'count' });
  await setMetricValue(sql, { org_id: org, name: metric, value });
  await defineKR(sql, { org_id: org, objective_ref: objRef, description: `kr ${metric}`, metric, target, baseline, direction: 'increase' });
}

describe('Phase F — Reality Aggregation', () => {
  test('objective reality = average progress of metric-backed key results', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pf-basic';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'goal' });
    await krWithProgress(sql as never, ORG, 'O1', 'm1', 50, 100);
    await krWithProgress(sql as never, ORG, 'O1', 'm2', 70, 100);

    const r = await getObjectiveReality(sql, obj);
    expect(r.kr_count).toBe(2);
    expect(r.progress).toBeCloseTo(0.6, 5);
  });

  test('rollup — averages in the key results of descendant objectives in the align tree', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pf-rollup';
    await seedOrg(sql, ORG, ['a']);
    const company = await setObjective(sql, { org_id: ORG, objective_ref: 'COMPANY', title: 'c' });
    const team = await setObjective(sql, { org_id: ORG, objective_ref: 'TEAM', title: 't' });
    await alignObjective(sql, team, company);
    await krWithProgress(sql as never, ORG, 'COMPANY', 'mc', 40, 100);
    await krWithProgress(sql as never, ORG, 'TEAM', 'mt', 80, 100);

    expect((await getObjectiveReality(sql, company)).progress).toBeCloseTo(0.4, 5);
    expect((await getObjectiveReality(sql, company, { rollup: true })).progress).toBeCloseTo(0.6, 5);
    expect((await getObjectiveReality(sql, company, { rollup: true })).kr_count).toBe(2);
  });

  test('no metric-backed key result → progress=null', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pf-empty';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'goal' });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'no metric' });
    const r = await getObjectiveReality(sql, obj);
    expect(r.progress).toBeNull();
    expect(r.kr_count).toBe(0);
  });
});
