import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, setPrimaryOwner, alignObjective } from '../src/okr.ts';
import { createOrgNode, endorseObjective } from '../src/org-node.ts';
import { injectBudget, getObjectiveCostByNode } from '../src/budget.ts';
import { finishExecution } from '../src/resource-consumption.ts';
import { enqueueTask } from '../src/execqueue.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });
beforeEach(async () => { await openTestDb(); });

async function chargeVia(sql: never, org: string, obj: string, ref: string, node: string, amount: number) {
  const t = await enqueueTask(sql, { org_id: org, kind: 'k', ref, objective_id: obj, execution_purpose: 'OBJECTIVE', commissioning_node_id: node });
  await finishExecution(sql, 'task', t.id, [{ currency: 'provider_tokens', amount }]);
}

describe('Split budget projection (cost-by-node)', () => {
  test('one objective co-funded by two nodes → per-node breakdown and share', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cbn';
    await seedOrg(sql, ORG, ['a']);
    const nodeA = await createOrgNode(sql, { trust_domain_id: ORG, label: 'A' });
    const nodeB = await createOrgNode(sql, { trust_domain_id: ORG, label: 'B' });
    await injectBudget(sql, nodeA, 'provider_tokens', 1_000_000);
    await injectBudget(sql, nodeB, 'provider_tokens', 1_000_000);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    await chargeVia(sql as never, ORG, obj, 'a-work', nodeA, 600);
    await chargeVia(sql as never, ORG, obj, 'b-work', nodeB, 400);

    const byNode = Object.fromEntries((await getObjectiveCostByNode(sql, obj)).map(x => [x.node_id, x]));
    expect(byNode[nodeA]!.cost).toEqual({ provider_tokens: 600 });
    expect(byNode[nodeA]!.share['provider_tokens']).toBeCloseTo(0.6, 5);
    expect(byNode[nodeB]!.share['provider_tokens']).toBeCloseTo(0.4, 5);
  });

  test('rollup — breaks down to the other owner nodes of child objectives', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cbn-rollup';
    await seedOrg(sql, ORG, ['a']);
    const nodeCo = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Company' });
    const nodeTeam = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, nodeCo, 'provider_tokens', 1_000_000);
    await injectBudget(sql, nodeTeam, 'provider_tokens', 1_000_000);
    const company = await setObjective(sql, { org_id: ORG, objective_ref: 'CO', title: 'co' });
    const team = await setObjective(sql, { org_id: ORG, objective_ref: 'TEAM', title: 'team' });
    await alignObjective(sql, team, company);
    await chargeVia(sql as never, ORG, company, 'co-work', nodeCo, 200);
    await chargeVia(sql as never, ORG, team, 'team-work', nodeTeam, 300);

    const byNode = Object.fromEntries((await getObjectiveCostByNode(sql, company, { rollup: true }).then(r => r.map(x => [x.node_id, x]))));
    expect(byNode[nodeCo]!.cost).toEqual({ provider_tokens: 200 });
    expect(byNode[nodeTeam]!.cost).toEqual({ provider_tokens: 300 });
    expect(byNode[nodeCo]!.share['provider_tokens']).toBeCloseTo(0.4, 5);
  });

  test('a single owner gives one node, share 100%', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cbn-single';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Solo' });
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O', title: 'o' });
    await endorseObjective(sql, node, obj);
    await setPrimaryOwner(sql, obj, node);
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    await finishExecution(sql, 'task', t.id, [{ currency: 'provider_tokens', amount: 500 }]);
    const res = await getObjectiveCostByNode(sql, obj);
    expect(res.length).toBe(1);
    expect(res[0]!.share['provider_tokens']).toBe(1);
  });
});
