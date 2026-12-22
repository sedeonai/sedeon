import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, setPrimaryOwner, alignObjective } from '../src/okr.ts';
import { createOrgNode, endorseObjective } from '../src/org-node.ts';
import { enqueueTask } from '../src/execqueue.ts';
import { createMeeting } from '../src/meetings.ts';
import { injectBudget, getObjectiveCost } from '../src/budget.ts';
import { finishExecution } from '../src/resource-consumption.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function ownedObjective(sql: never, org: string, node: string, ref: string): Promise<string> {
  const obj = await setObjective(sql, { org_id: org, objective_ref: ref, title: ref });
  await endorseObjective(sql, node, obj);
  await setPrimaryOwner(sql, obj, node);
  return obj;
}

describe('Phase E — Objective Cost Aggregation', () => {
  test('direct cost — execution consumption aggregated into a per-objective vector', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pe-basic';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    const obj = await ownedObjective(sql as never, ORG, node, 'O1');
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    await injectBudget(sql, node, 'human_minutes', 1000);

    const t1 = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    const t2 = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r2', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    await finishExecution(sql, 'task', t1.id, [{ currency: 'provider_tokens', amount: 300 }, { currency: 'human_minutes', amount: 20 }]);
    await finishExecution(sql, 'task', t2.id, [{ currency: 'provider_tokens', amount: 500 }]);

    expect(await getObjectiveCost(sql, obj)).toEqual({ provider_tokens: 800, human_minutes: 20 });
  });

  test('coordination (meeting) excluded — not part of the cost used for ROI', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pe-coord';
    await seedOrg(sql, ORG, ['chair']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    const obj = await ownedObjective(sql as never, ORG, node, 'O1');
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    const task = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    const mId = await createMeeting(sql, { org_id: ORG, topic: 'm', kind: 'decision', convener: 'chair', primary_objective_id: obj });
    await finishExecution(sql, 'task', task.id, [{ currency: 'provider_tokens', amount: 300 }]);
    await finishExecution(sql, 'meeting', mId, [{ currency: 'provider_tokens', amount: 200 }]);

    expect(await getObjectiveCost(sql, obj)).toEqual({ provider_tokens: 300 });
  });

  test('rollup — sums the cost of descendant objectives in the align tree', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pe-rollup';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    const company = await ownedObjective(sql as never, ORG, node, 'COMPANY');
    const team = await ownedObjective(sql as never, ORG, node, 'TEAM');
    await alignObjective(sql, team, company);
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);

    const cTask = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'c', objective_id: company, execution_purpose: 'OBJECTIVE' });
    const tTask = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 't', objective_id: team, execution_purpose: 'OBJECTIVE' });
    await finishExecution(sql, 'task', cTask.id, [{ currency: 'provider_tokens', amount: 100 }]);
    await finishExecution(sql, 'task', tTask.id, [{ currency: 'provider_tokens', amount: 400 }]);

    expect(await getObjectiveCost(sql, company)).toEqual({ provider_tokens: 100 });
    expect(await getObjectiveCost(sql, company, { rollup: true })).toEqual({ provider_tokens: 500 });
    expect(await getObjectiveCost(sql, team, { rollup: true })).toEqual({ provider_tokens: 400 });
  });

  test('objective without cost → empty vector', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pe-empty';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    const obj = await ownedObjective(sql as never, ORG, node, 'O1');
    expect(await getObjectiveCost(sql, obj)).toEqual({});
  });
});
