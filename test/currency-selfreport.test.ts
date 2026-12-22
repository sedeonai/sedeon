import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { setObjective, setPrimaryOwner } from '../src/okr.ts';
import { createOrgNode, endorseObjective } from '../src/org-node.ts';
import { injectBudget, getObjectiveCost } from '../src/budget.ts';
import { enqueueTask, claimTask, submitTask } from '../src/execqueue.ts';
import { describeCurrencyRegistry } from '../src/currency.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });
beforeEach(async () => { await openTestDb(); });

async function ownedObjTask(sql: never, org: string): Promise<{ obj: string; taskId: string }> {
  await seedOrg(sql, org, ['a']);
  const node = await createOrgNode(sql, { trust_domain_id: org, label: 'Team' });
  await injectBudget(sql, node, 'provider_tokens', 10_000_000);
  const obj = await setObjective(sql, { org_id: org, objective_ref: 'O1', title: 'O1' });
  await endorseObjective(sql, node, obj);
  await setPrimaryOwner(sql, obj, node);
  const t = await enqueueTask(sql, { org_id: org, kind: 'k', ref: 'r1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
  await claimTask(sql, { id: t.id, worker_id: 'a' });
  return { obj, taskId: t.id };
}
const taskStatus = async (sql: DB, id: string) =>
  (await sql<Array<{ status: string }>>`SELECT status FROM execution_tasks WHERE id = ${id}`)[0]?.status;

describe('Currency self-report closed loop', () => {
  test('bad currency is rejected before the task commits (retryable) with guidance', async () => {
    const sql = await openTestDb();
    const ORG = 'org:sr-retry';
    const { obj, taskId } = await ownedObjTask(sql as never, ORG);

    let err: Error | null = null;
    try {
      await submitTask(sql, { id: taskId, agent_id: 'a', observations: [{ content: 'found', observation_type: 'external_claim' }], resources: [{ currency: 'gpu_hours', amount: 100 }] });
    } catch (e) { err = e as Error; }
    expect(err?.message).toMatch(/unknown currency 'gpu_hours'/);
    expect(err?.message).toMatch(/provider_tokens/);
    expect(await taskStatus(sql as never, taskId)).not.toBe('submitted');
    expect(await getObjectiveCost(sql, obj)).toEqual({});

    const n = await submitTask(sql, { id: taskId, agent_id: 'a', observations: [{ content: 'found', observation_type: 'external_claim' }], resources: [{ currency: 'provider_tokens', amount: 500 }] });
    expect(n).toBe(1);
    expect(await taskStatus(sql as never, taskId)).toBe('submitted');
    expect(await getObjectiveCost(sql, obj)).toEqual({ provider_tokens: 500 });
  });

  test('alias passes (no retry needed)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:sr-alias';
    const { obj, taskId } = await ownedObjTask(sql as never, ORG);
    const n = await submitTask(sql, { id: taskId, agent_id: 'a', observations: [{ content: 'x', observation_type: 'external_claim' }], resources: [{ currency: 'llm_tokens', amount: 200 }] });
    expect(n).toBe(1);
    expect(await getObjectiveCost(sql, obj)).toEqual({ provider_tokens: 200 });
  });

  test('discoverability: describeCurrencyRegistry + GET /api/currencies', async () => {
    const sql = await openTestDb();
    const ORG = 'org:sr-disco';
    await seedOrg(sql, ORG, ['a']);
    const reg = describeCurrencyRegistry();
    expect(reg.canonical).toContain('provider_tokens');
    expect(reg.aliases['llm_tokens']).toBe('provider_tokens');
    const { publicKey, privateKey } = await generateTestKeyPair();
    const { base } = await startTestServer(sql, publicKey);
    const tok = (await issueToken(sql, { sub: 'agent:a', caps: ['exploration:respond'], privateKey, org: ORG })).token;
    const res = await (await fetch(`${base}/api/currencies`, { headers: { Authorization: `Bearer ${tok}` } })).json() as any;
    expect(res.canonical).toContain('human_minutes');
    expect(res.aliases['tokens']).toBe('provider_tokens');
  });
});
