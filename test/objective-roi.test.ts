import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, setPrimaryOwner, registerMetric, setMetricValue, defineKR, alignObjective } from '../src/okr.ts';
import { createOrgNode, endorseObjective } from '../src/org-node.ts';
import { enqueueTask } from '../src/execqueue.ts';
import { injectBudget } from '../src/budget.ts';
import { finishExecution } from '../src/resource-consumption.ts';
import { getObjectiveROI } from '../src/roi.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function setup(sql: never, org: string) {
  await seedOrg(sql, org, ['a']);
  const node = await createOrgNode(sql, { trust_domain_id: org, label: 'Team' });
  await injectBudget(sql, node, 'provider_tokens', 10_000_000);
  return node;
}
async function ownedObj(sql: never, org: string, node: string, ref: string): Promise<string> {
  const obj = await setObjective(sql, { org_id: org, objective_ref: ref, title: ref });
  await endorseObjective(sql, node, obj);
  await setPrimaryOwner(sql, obj, node);
  return obj;
}
async function kr(sql: never, org: string, ref: string, metric: string, value: number, target: number) {
  await registerMetric(sql, { org_id: org, name: metric, unit: 'count' });
  await setMetricValue(sql, { org_id: org, name: metric, value });
  await defineKR(sql, { org_id: org, objective_ref: ref, description: `kr ${metric}`, metric, target, baseline: 0, direction: 'increase' });
}

describe('Phase G — Objective ROI', () => {
  test('ROI = progress / cost (vector per currency)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pg-basic';
    const node = await setup(sql as never, ORG);
    const obj = await ownedObj(sql as never, ORG, node, 'O1');
    await kr(sql as never, ORG, 'O1', 'm1', 50, 100);
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    await finishExecution(sql, 'task', t.id, [{ currency: 'provider_tokens', amount: 800 }]);

    const r = await getObjectiveROI(sql, obj);
    expect(r.reality).toBeCloseTo(0.5, 5);
    expect(r.cost).toEqual({ provider_tokens: 800 });
    expect(r.roi['provider_tokens']).toBeCloseTo(0.5 / 800, 8);
  });

  test('rollup — ROI combines both reality and cost of descendant objectives', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pg-rollup';
    const node = await setup(sql as never, ORG);
    const company = await ownedObj(sql as never, ORG, node, 'COMPANY');
    const team = await ownedObj(sql as never, ORG, node, 'TEAM');
    await alignObjective(sql, team, company);
    await kr(sql as never, ORG, 'COMPANY', 'mc', 40, 100);
    await kr(sql as never, ORG, 'TEAM', 'mt', 80, 100);
    const ct = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'c', objective_id: company, execution_purpose: 'OBJECTIVE' });
    const tt = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 't', objective_id: team, execution_purpose: 'OBJECTIVE' });
    await finishExecution(sql, 'task', ct.id, [{ currency: 'provider_tokens', amount: 200 }]);
    await finishExecution(sql, 'task', tt.id, [{ currency: 'provider_tokens', amount: 300 }]);

    const r = await getObjectiveROI(sql, company, { rollup: true });
    expect(r.reality).toBeCloseTo(0.6, 5);
    expect(r.cost).toEqual({ provider_tokens: 500 });
    expect(r.roi['provider_tokens']).toBeCloseTo(0.6 / 500, 8);
  });

  test('reality null (no key result) → roi empty, cost remains', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pg-nokr';
    const node = await setup(sql as never, ORG);
    const obj = await ownedObj(sql as never, ORG, node, 'O1');
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    await finishExecution(sql, 'task', t.id, [{ currency: 'provider_tokens', amount: 800 }]);

    const r = await getObjectiveROI(sql, obj);
    expect(r.reality).toBeNull();
    expect(r.cost).toEqual({ provider_tokens: 800 });
    expect(r.roi).toEqual({});
  });

  test('no cost (nothing executed) → roi empty, reality remains', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pg-nocost';
    const node = await setup(sql as never, ORG);
    const obj = await ownedObj(sql as never, ORG, node, 'O1');
    await kr(sql as never, ORG, 'O1', 'm1', 50, 100);
    const r = await getObjectiveROI(sql, obj);
    expect(r.reality).toBeCloseTo(0.5, 5);
    expect(r.cost).toEqual({});
    expect(r.roi).toEqual({});
  });
});
