import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { createOrgNode } from '../src/org-node.ts';
import { injectBudget, allocateBudget, spendBudget, getBalance } from '../src/budget.ts';
import { evaluateBudget } from '../src/budget-policy.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });
beforeEach(async () => { await openTestDb(); });

const overspendAudits = async (sql: DB) =>
  (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM audit_log WHERE op = 'BUDGET_OVERSPEND'`)[0]!.n;

describe('Budget policy', () => {
  test('evaluateBudget pure judgement: ok/warn/block + deficit', () => {
    expect(evaluateBudget(100, 30, 'spend').status).toBe('ok');
    expect(evaluateBudget(100, 120, 'spend')).toMatchObject({ status: 'warn', deficit: 20, remaining_after: -20 });
    expect(evaluateBudget(100, 120, 'spend', { spend: 'block', allocate: 'block' }).status).toBe('block');
    expect(evaluateBudget(100, 120, 'spend', { spend: 'allow', allocate: 'allow' }).status).toBe('ok');
  });

  test('default WARN: overspend is recorded (negative remaining) and made visible by a BUDGET_OVERSPEND audit', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bp-warn';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'provider_tokens', 100);
    await spendBudget(sql, node, 'provider_tokens', 'task:1', 120);
    expect((await getBalance(sql, node, 'provider_tokens')).remaining).toBe(-20);
    expect(await overspendAudits(sql as never)).toBe(1);
  });

  test('SPEND cannot be blocked by default (consumption already happened) — opt-in block is still possible for a hard sandbox', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bp-spendblock';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'provider_tokens', 100);
    await spendBudget(sql, node, 'provider_tokens', 't', 150);
    expect((await getBalance(sql, node, 'provider_tokens')).remaining).toBe(-50);
    await injectBudget(sql, node, 'provider_tokens', 200);
    await expect(spendBudget(sql, node, 'provider_tokens', 't2', 999, undefined, { spend: 'block', allocate: 'block' }))
      .rejects.toThrow(/budget block/);
  });

  test('ALLOCATE over-allocate: can be prevented with block (justified, it is a future commitment)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bp-alloc';
    await seedOrg(sql, ORG, ['a']);
    const parent = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Parent' });
    const child = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Child', parent_node_id: parent });
    await injectBudget(sql, parent, 'money', 100);
    await allocateBudget(sql, parent, child, 'money', 150);
    expect((await getBalance(sql, parent, 'money')).remaining).toBe(-50);
    expect(await overspendAudits(sql as never)).toBe(1);
    await injectBudget(sql, parent, 'money', 200);
    await expect(allocateBudget(sql, parent, child, 'money', 999, undefined, { spend: 'block', allocate: 'block' }))
      .rejects.toThrow(/budget block/);
    expect((await getBalance(sql, child, 'money')).allocated).toBe(150);
  });

  test('spending within range leaves no audit (quiet)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bp-ok';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'provider_tokens', 1000);
    await spendBudget(sql, node, 'provider_tokens', 't', 300);
    expect(await overspendAudits(sql as never)).toBe(0);
  });
});
