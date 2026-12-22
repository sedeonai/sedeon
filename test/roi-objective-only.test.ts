import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, setPrimaryOwner, registerMetric, setMetricValue, defineKR } from '../src/okr.ts';
import { createOrgNode, endorseObjective } from '../src/org-node.ts';
import { enqueueTask } from '../src/execqueue.ts';
import { injectBudget, getObjectiveCost, getBalance } from '../src/budget.ts';
import { finishExecution } from '../src/resource-consumption.ts';
import { getObjectiveROI } from '../src/roi.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });
beforeEach(async () => { await openTestDb(); });

async function ownedObj(sql: never, org: string, ref: string): Promise<{ obj: string; node: string }> {
  await seedOrg(sql, org, ['a']);
  const node = await createOrgNode(sql, { trust_domain_id: org, label: 'Team' });
  await injectBudget(sql, node, 'provider_tokens', 10_000_000);
  const obj = await setObjective(sql, { org_id: org, objective_ref: ref, title: ref });
  await endorseObjective(sql, node, obj);
  await setPrimaryOwner(sql, obj, node);
  return { obj, node };
}
async function charge(sql: never, org: string, obj: string, ref: string, purpose: 'OBJECTIVE' | 'EXPLORATION' | 'INCIDENT' | 'MAINTENANCE', amount: number) {
  const t = await enqueueTask(sql, { org_id: org, kind: 'k', ref, objective_id: obj, execution_purpose: purpose });
  await finishExecution(sql, 'task', t.id, [{ currency: 'provider_tokens', amount }]);
}

describe('ROI negative guarantee (only OBJECTIVE counts in the ROI denominator)', () => {
  test('EXPLORATION cost counts in the budget but is left out of the ROI denominator', async () => {
    const sql = await openTestDb();
    const ORG = 'org:roi-neg';
    const { obj, node } = await ownedObj(sql as never, ORG, 'O1');
    await registerMetric(sql, { org_id: ORG, name: 'm1', unit: 'count' });
    await setMetricValue(sql, { org_id: ORG, name: 'm1', value: 50 });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'kr', metric: 'm1', target: 100, baseline: 0, direction: 'increase' });

    await charge(sql as never, ORG, obj, 'obj-work', 'OBJECTIVE', 200);
    await charge(sql as never, ORG, obj, 'explore', 'EXPLORATION', 800);

    // The ROI denominator is OBJECTIVE cost (200) only — mixing in cost of other purposes would distort ROI.
    expect(await getObjectiveCost(sql, obj)).toEqual({ provider_tokens: 200 });
    const roi = await getObjectiveROI(sql, obj);
    expect(roi.reality).toBeCloseTo(0.5, 5);
    expect(roi.roi['provider_tokens']).toBeCloseTo(0.5 / 200, 8);

    expect((await getBalance(sql, node, 'provider_tokens')).spent).toBe(1000);
  });

  test('all EXPLORATION → ROI cost=0 → roi empty (the formerly starved case is now "not subject to ROI")', async () => {
    const sql = await openTestDb();
    const ORG = 'org:roi-allexp';
    const { obj, node } = await ownedObj(sql as never, ORG, 'O1');
    await charge(sql as never, ORG, obj, 'e1', 'EXPLORATION', 500);
    await charge(sql as never, ORG, obj, 'e2', 'INCIDENT', 300);

    expect(await getObjectiveCost(sql, obj)).toEqual({});
    expect((await getBalance(sql, node, 'provider_tokens')).spent).toBe(800);
  });

  test('NULL purpose (legacy/unset) is leniently included in ROI', async () => {
    const sql = await openTestDb();
    const ORG = 'org:roi-null';
    const { obj } = await ownedObj(sql as never, ORG, 'O1');
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'legacy', objective_id: obj });
    await finishExecution(sql, 'task', t.id, [{ currency: 'provider_tokens', amount: 400 }]);
    expect(await getObjectiveCost(sql, obj)).toEqual({ provider_tokens: 400 });
  });
});
