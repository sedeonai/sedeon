import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, setPrimaryOwner, alignObjective } from '../src/okr.ts';
import { createOrgNode, endorseObjective } from '../src/org-node.ts';
import { enqueueTask, claimTask, submitTask } from '../src/execqueue.ts';
import { injectBudget, getObjectiveContribution } from '../src/budget.ts';
import { finishExecution } from '../src/resource-consumption.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function ownedObj(sql: never, org: string, node: string, ref: string): Promise<string> {
  const obj = await setObjective(sql, { org_id: org, objective_ref: ref, title: ref });
  await endorseObjective(sql, node, obj);
  await setPrimaryOwner(sql, obj, node);
  return obj;
}

describe('Phase H — Objective Contribution', () => {
  test('per-agent cost + share (alice 600 / bob 400 → 0.6 / 0.4)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ph-basic';
    await seedOrg(sql, ORG, ['alice', 'bob']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    const obj = await ownedObj(sql as never, ORG, node, 'O1');
    await injectBudget(sql, node, 'provider_tokens', 10_000_000);
    const t1 = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    const t2 = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r2', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    await finishExecution(sql, 'task', t1.id, [{ currency: 'provider_tokens', amount: 600 }], { contributor: 'alice' });
    await finishExecution(sql, 'task', t2.id, [{ currency: 'provider_tokens', amount: 400 }], { contributor: 'bob' });

    const contrib = await getObjectiveContribution(sql, obj);
    const byId = Object.fromEntries(contrib.map(c => [c.agent_id, c]));
    expect(byId['alice']!.cost).toEqual({ provider_tokens: 600 });
    expect(byId['alice']!.share['provider_tokens']).toBeCloseTo(0.6, 5);
    expect(byId['bob']!.share['provider_tokens']).toBeCloseTo(0.4, 5);
    // An agent gets no progress/ROI, only its cost share (Goodhart defence).
    expect(byId['alice']).not.toHaveProperty('reality');
    expect(byId['alice']).not.toHaveProperty('roi');
  });

  test('the agent_id of a submitTask self-report is recorded as contributor', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ph-submit';
    await seedOrg(sql, ORG, ['carol']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    const obj = await ownedObj(sql as never, ORG, node, 'O1');
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    const task = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'd1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    await claimTask(sql, { id: task.id, worker_id: 'carol' });
    await submitTask(sql, { id: task.id, agent_id: 'carol', observations: [{ content: 'x' }], resources: [{ currency: 'provider_tokens', amount: 500 }] });

    const contrib = await getObjectiveContribution(sql, obj);
    expect(contrib).toHaveLength(1);
    expect(contrib[0]!.agent_id).toBe('carol');
    expect(contrib[0]!.share['provider_tokens']).toBeCloseTo(1.0, 5);
  });

  test('rollup — contributors of descendant objectives in the align tree are included', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ph-rollup';
    await seedOrg(sql, ORG, ['alice', 'bob']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    const company = await ownedObj(sql as never, ORG, node, 'COMPANY');
    const team = await ownedObj(sql as never, ORG, node, 'TEAM');
    await alignObjective(sql, team, company);
    await injectBudget(sql, node, 'provider_tokens', 10_000_000);
    const ct = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'c', objective_id: company, execution_purpose: 'OBJECTIVE' });
    const tt = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 't', objective_id: team, execution_purpose: 'OBJECTIVE' });
    await finishExecution(sql, 'task', ct.id, [{ currency: 'provider_tokens', amount: 300 }], { contributor: 'alice' });
    await finishExecution(sql, 'task', tt.id, [{ currency: 'provider_tokens', amount: 100 }], { contributor: 'bob' });

    const rolled = await getObjectiveContribution(sql, company, { rollup: true });
    const byId = Object.fromEntries(rolled.map(c => [c.agent_id, c]));
    expect(byId['alice']!.share['provider_tokens']).toBeCloseTo(0.75, 5);
    expect(byId['bob']!.share['provider_tokens']).toBeCloseTo(0.25, 5);
  });
});
