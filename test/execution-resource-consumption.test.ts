import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, setPrimaryOwner } from '../src/okr.ts';
import { createOrgNode, endorseObjective } from '../src/org-node.ts';
import { enqueueTask, claimTask, submitTask, deliverTask } from '../src/execqueue.ts';
import { createMeeting } from '../src/meetings.ts';
import { injectBudget, getBalance } from '../src/budget.ts';
import { finishExecution } from '../src/resource-consumption.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function ownedObjective(sql: never, org: string, node: string, ref: string): Promise<string> {
  const obj = await setObjective(sql, { org_id: org, objective_ref: ref, title: ref });
  await endorseObjective(sql, node, obj);
  await setPrimaryOwner(sql, obj, node);
  return obj;
}

describe('Phase D-1c — Execution Resource Consumption', () => {
  test('finishExecution — SPEND the task resource vector from the commissioning account (category=execution)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:d1c-fin';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    const obj = await ownedObjective(sql as never, ORG, node, 'O1');
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    await injectBudget(sql, node, 'human_minutes', 1000);

    const task = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    await finishExecution(sql, 'task', task.id, [
      { currency: 'provider_tokens', amount: 530 },
      { currency: 'human_minutes', amount: 45 },
    ]);
    expect((await getBalance(sql, node, 'provider_tokens')).spent).toBe(530);
    expect((await getBalance(sql, node, 'human_minutes')).spent).toBe(45);

    const [e] = await sql`SELECT cost_category, reported_by FROM budget_ledger_entries WHERE execution_id = ${task.id} LIMIT 1`;
    expect(e!['cost_category']).toBe('execution');
    expect(e!['reported_by']).toBe('agent');
  });

  test('meeting → cost_category=coordination (outside ROI)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:d1c-meet';
    await seedOrg(sql, ORG, ['chair']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    const obj = await ownedObjective(sql as never, ORG, node, 'O1');
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    const mId = await createMeeting(sql, { org_id: ORG, topic: '회의', kind: 'decision', convener: 'chair', primary_objective_id: obj });
    await finishExecution(sql, 'meeting', mId, [{ currency: 'provider_tokens', amount: 200 }]);
    const [e] = await sql`SELECT cost_category FROM budget_ledger_entries WHERE execution_id = ${mId} LIMIT 1`;
    expect(e!['cost_category']).toBe('coordination');
  });

  test('submitTask self-report — reporting resources charges via finishExecution', async () => {
    const sql = await openTestDb();
    const ORG = 'org:d1c-submit';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    const obj = await ownedObjective(sql as never, ORG, node, 'O1');
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    const task = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'd1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    await claimTask(sql, { id: task.id, worker_id: 'a' });

    await submitTask(sql, { id: task.id, agent_id: 'a', observations: [{ content: 'found X' }], resources: [{ currency: 'provider_tokens', amount: 800 }] });
    expect((await getBalance(sql, node, 'provider_tokens')).spent).toBe(800);
  });

  test('deliverTask self-report — a deliverable task also reports resources + a bad currency is refused before commit', async () => {
    const sql = await openTestDb();
    const ORG = 'org:d1c-deliver';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    const obj = await ownedObjective(sql as never, ORG, node, 'O1');
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    const task = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'doc1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    await claimTask(sql, { id: task.id, worker_id: 'a' });
    // Invalid currency → throw. The task must not be done yet so it can be corrected and resubmitted (same as submit).
    let err: Error | null = null;
    try { await deliverTask(sql, { id: task.id, worker_id: 'a', output: 'x', resources: [{ currency: 'gpu_hours', amount: 1 }] }); }
    catch (e) { err = e as Error; }
    expect(err?.message).toMatch(/unknown currency/);
    const [row] = await sql`SELECT status FROM execution_tasks WHERE id = ${task.id}`;
    expect((row as { status: string }).status).toBe('claimed');
    expect(await deliverTask(sql, { id: task.id, worker_id: 'a', output: '문서 초안', resources: [{ currency: 'provider_tokens', amount: 700 }] })).toBe(true);
    expect((await getBalance(sql, node, 'provider_tokens')).spent).toBe(700);
  });

  test('task without fixed commissioning → submitTask skips resources (harmless, submit succeeds)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:d1c-noowner';
    await seedOrg(sql, ORG, ['a']);
    const task = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'd1' });
    await claimTask(sql, { id: task.id, worker_id: 'a' });
    const n = await submitTask(sql, { id: task.id, agent_id: 'a', observations: [{ content: 'x' }], resources: [{ currency: 'provider_tokens', amount: 500 }] });
    expect(n).toBe(1);
  });

  test('ROI projection smoke — only execution is aggregated (coordination excluded)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:d1c-roi';
    await seedOrg(sql, ORG, ['chair']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    const obj = await ownedObjective(sql as never, ORG, node, 'O1');
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    const task = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    const mId = await createMeeting(sql, { org_id: ORG, topic: 'm', kind: 'decision', convener: 'chair', primary_objective_id: obj });
    await finishExecution(sql, 'task', task.id, [{ currency: 'provider_tokens', amount: 300 }]);
    await finishExecution(sql, 'meeting', mId, [{ currency: 'provider_tokens', amount: 200 }]);

    const [roi] = await sql<Array<{ cost: string }>>`
      SELECT COALESCE(SUM(amount),0) AS cost FROM budget_ledger_entries
       WHERE entry_type='SPEND' AND cost_category='execution'`;
    const [all] = await sql<Array<{ cost: string }>>`
      SELECT COALESCE(SUM(amount),0) AS cost FROM budget_ledger_entries WHERE entry_type='SPEND'`;
    expect(Number(roi!.cost)).toBe(300);    // ROI projection: execution only
    expect(Number(all!.cost)).toBe(500);    // Budget projection: everything (coordination included)
  });
});
