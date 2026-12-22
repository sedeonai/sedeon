import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { setObjective, setPrimaryOwner } from '../src/okr.ts';
import { createOrgNode, endorseObjective } from '../src/org-node.ts';
import { injectBudget, getObjectiveCost } from '../src/budget.ts';
import { finishExecution } from '../src/resource-consumption.ts';
import { enqueueTask, claimTask } from '../src/execqueue.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });
beforeEach(async () => { await openTestDb(); });

const commissioningOf = async (sql: DB, id: string) =>
  (await sql<Array<{ commissioning_node_id: string | null }>>`SELECT commissioning_node_id FROM execution_tasks WHERE id = ${id}`)[0]!.commissioning_node_id;

describe('commissioning is re-fixed on claim', () => {
  test('owner unset → enqueue gives null; after the owner is set, claim → re-fixed → charge succeeds', async () => {
    const sql = await openTestDb();
    const ORG = 'org:recom';
    await seedOrg(sql, ORG, ['w']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    expect(await commissioningOf(sql as never, t.id)).toBeNull();

    await endorseObjective(sql, node, obj);
    await setPrimaryOwner(sql, obj, node);

    const claimed = await claimTask(sql, { id: t.id, worker_id: 'w' });
    expect(claimed?.commissioning_node_id).toBe(node);

    await finishExecution(sql, 'task', t.id, [{ currency: 'provider_tokens', amount: 300 }], { contributor: 'w' });
    expect(await getObjectiveCost(sql, obj)).toEqual({ provider_tokens: 300 });
  });

  test('claim does not touch an already fixed commissioning (override preserved)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:recom-keep';
    await seedOrg(sql, ORG, ['w']);
    const owner = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Owner' });
    const override = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Override' });
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    await endorseObjective(sql, owner, obj);
    await setPrimaryOwner(sql, obj, owner);
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r', objective_id: obj, execution_purpose: 'OBJECTIVE', commissioning_node_id: override });
    expect(await commissioningOf(sql as never, t.id)).toBe(override);
    const claimed = await claimTask(sql, { id: t.id, worker_id: 'w' });
    expect(claimed?.commissioning_node_id).toBe(override);   // not overwritten by the owner (re-fix only when null)
  });

  test('a task without an objective keeps commissioning null after claim (harmless)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:recom-noobj';
    await seedOrg(sql, ORG, ['w']);
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r', lane: 'explore', execution_purpose: 'EXPLORATION' });
    const claimed = await claimTask(sql, { id: t.id, worker_id: 'w' });
    expect(claimed?.commissioning_node_id).toBeNull();
  });
});
