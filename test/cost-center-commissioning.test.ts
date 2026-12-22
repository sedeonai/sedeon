import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, setPrimaryOwner, getPrimaryOwner, resolveCommissioningNode } from '../src/okr.ts';
import { createOrgNode, endorseObjective } from '../src/org-node.ts';
import { enqueueTask } from '../src/execqueue.ts';
import { createActionItem } from '../src/actions.ts';
import { injectBudget, getBalance } from '../src/budget.ts';
import { spendForExecution } from '../src/resource-consumption.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('Phase D-1a — cost center (objective primary_owner → commissioning_node → spend)', () => {
  test('setPrimaryOwner — only a node that endorsed can be set', async () => {
    const sql = await openTestDb();
    const ORG = 'org:d1a-owner';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Research' });
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'goal' });

    await expect(setPrimaryOwner(sql, obj, node)).rejects.toThrow(/endorse/);
    await endorseObjective(sql, node, obj);
    expect(await setPrimaryOwner(sql, obj, node)).toBe(true);
    expect(await getPrimaryOwner(sql, obj)).toBe(node);
    expect(await resolveCommissioningNode(sql, obj)).toBe(node);
    expect(await resolveCommissioningNode(sql, null)).toBeNull();
  });

  test('commissioning is fixed automatically on creation (objective → primary_owner)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:d1a-auto';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Research' });
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'goal' });
    await endorseObjective(sql, node, obj);
    await setPrimaryOwner(sql, obj, node);

    const task = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    const [t] = await sql`SELECT commissioning_node_id FROM execution_tasks WHERE id = ${task.id}`;
    expect(t!['commissioning_node_id']).toBe(node);
  });

  test('spendForExecution — SPEND from the commissioning_node account', async () => {
    const sql = await openTestDb();
    const ORG = 'org:d1a-spend';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Research' });
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'goal' });
    await endorseObjective(sql, node, obj);
    await setPrimaryOwner(sql, obj, node);
    await injectBudget(sql, node, 'money', 1000);

    const task = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    await spendForExecution(sql, 'task', task.id, 'money', 250);
    expect(await getBalance(sql, node, 'money')).toEqual({ allocated: 1000, spent: 250, remaining: 750 });
  });

  test('commissioning not fixed (no primary_owner) → spend throws', async () => {
    const sql = await openTestDb();
    const ORG = 'org:d1a-noowner';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'goal' });
    const task = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    const [t] = await sql`SELECT commissioning_node_id FROM execution_tasks WHERE id = ${task.id}`;
    expect(t!['commissioning_node_id']).toBeNull();
    await expect(spendForExecution(sql, 'task', task.id, 'money', 100)).rejects.toThrow(/no commissioning_node/);
  });

  test('invariant — the cost center is the purpose (objective owner), not the executor (agent)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:d1a-accountability';
    await seedOrg(sql, ORG, ['researcher', 'infra_eng']);
    const research = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Research' });
    const infra = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Infra' });
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'RESEARCH-O', title: 'research goal' });
    await endorseObjective(sql, research, obj);
    await setPrimaryOwner(sql, obj, research);
    await injectBudget(sql, research, 'money', 500);
    await injectBudget(sql, infra, 'money', 500);

    // Infra's action_item implements the Research objective → Research bears the cost (accountability).
    const ai = await createActionItem(sql, { org_id: ORG, description: 'infra가 구현', owner: 'infra_eng', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    await spendForExecution(sql, 'action_item', ai, 'money', 300);

    expect((await getBalance(sql, research, 'money')).remaining).toBe(200);
    expect((await getBalance(sql, infra, 'money')).remaining).toBe(500);
  });

  test('override — commissioning_node_id given explicitly', async () => {
    const sql = await openTestDb();
    const ORG = 'org:d1a-override';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    const task = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r1', commissioning_node_id: node });
    const [t] = await sql`SELECT commissioning_node_id FROM execution_tasks WHERE id = ${task.id}`;
    expect(t!['commissioning_node_id']).toBe(node);
  });
});
