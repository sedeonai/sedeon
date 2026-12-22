import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { injectBudget, allocateBudget, spendBudget, getBalance } from '../src/budget.ts';
import { createOrgNode } from '../src/org-node.ts';
import { setObjective } from '../src/okr.ts';
import { enqueueTask } from '../src/execqueue.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('Budget ledger', () => {
  test('inject → balance projection (allocated/spent/remaining, not a stored column)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pd-inject';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Root' });
    await injectBudget(sql, node, 'money', 1000);
    expect(await getBalance(sql, node, 'money')).toEqual({ allocated: 1000, spent: 0, remaining: 1000 });
    expect(await getBalance(sql, node, 'provider_tokens')).toEqual({ allocated: 0, spent: 0, remaining: 0 });
  });

  test('allocate parent→child is conserving (parent balance decreases, total unchanged)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pd-alloc';
    await seedOrg(sql, ORG, ['a']);
    const parent = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Company' });
    const child = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Research', parent_node_id: parent });
    await injectBudget(sql, parent, 'money', 1000);
    await allocateBudget(sql, parent, child, 'money', 300);

    const p = await getBalance(sql, parent, 'money');
    const c = await getBalance(sql, child, 'money');
    expect(p.remaining).toBe(700);
    expect(c.remaining).toBe(300);
    expect(p.remaining + c.remaining).toBe(1000);
  });

  test('spend → spent increases, remaining decreases (execution_id attached)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pd-spend';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'money', 500);
    const task = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r1' });
    await spendBudget(sql, node, 'money', task.id, 120);

    expect(await getBalance(sql, node, 'money')).toEqual({ allocated: 500, spent: 120, remaining: 380 });
  });

  test('the budget is a vector — currencies are independent (never summed into one currency)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pd-vector';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'money', 1000);
    await injectBudget(sql, node, 'human_minutes', 40);
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);

    expect((await getBalance(sql, node, 'money')).remaining).toBe(1000);
    expect((await getBalance(sql, node, 'human_minutes')).remaining).toBe(40);
    expect((await getBalance(sql, node, 'provider_tokens')).remaining).toBe(1_000_000);
  });

  test('append-only — one execution can be charged several times (several entries, SUM projection)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pd-multi';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'human_minutes', 100);
    const task = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r-multi' });
    await spendBudget(sql, node, 'human_minutes', task.id, 10);
    await spendBudget(sql, node, 'human_minutes', task.id, 12);
    await spendBudget(sql, node, 'human_minutes', task.id, 8);
    expect((await getBalance(sql, node, 'human_minutes'))).toEqual({ allocated: 100, spent: 30, remaining: 70 });
  });

  test('objective cost bridge — aggregated via spend.execution_id → execution.objective_id', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pd-bridge';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'goal' });
    await injectBudget(sql, node, 'money', 1000);
    const t1 = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'b1', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    const t2 = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'b2', objective_id: obj, execution_purpose: 'OBJECTIVE' });
    await spendBudget(sql, node, 'money', t1.id, 100);
    await spendBudget(sql, node, 'money', t2.id, 150);

    const rows = await sql<Array<{ objective_id: string; cost: string }>>`
      SELECT et.objective_id, SUM(le.amount) AS cost
        FROM budget_ledger_entries le
        JOIN execution_tasks et ON et.id = le.execution_id
       WHERE le.entry_type = 'SPEND' AND et.objective_id = ${obj}
       GROUP BY et.objective_id`;
    expect(Number(rows[0]!.cost)).toBe(250);
  });

  test('inject takes only new money — zero, negative and non-finite amounts are refused', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pd-inject-neg';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Root' });
    for (const bad of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(injectBudget(sql, node, 'money', bad)).rejects.toThrow(/positive number/);
    }
    expect(await getBalance(sql, node, 'money')).toEqual({ allocated: 0, spent: 0, remaining: 0 });
  });

  test('an allocation is all or nothing — a failed credit leaves no debit behind', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pd-alloc-atomic';
    await seedOrg(sql, ORG, ['a']);
    const parent = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Company' });
    const child = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Research', parent_node_id: parent });
    await injectBudget(sql, parent, 'money', 1000);
    await sql.unsafe(`CREATE OR REPLACE FUNCTION pd_fail_credit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.entry_type = 'ALLOCATE' AND NEW.amount = 300 THEN RAISE EXCEPTION 'credit refused'; END IF; RETURN NEW; END $$`);
    await sql.unsafe('CREATE TRIGGER pd_fail_credit BEFORE INSERT ON budget_ledger_entries FOR EACH ROW EXECUTE FUNCTION pd_fail_credit()');
    try {
      await expect(allocateBudget(sql, parent, child, 'money', 300)).rejects.toThrow(/credit refused/);
    } finally {
      await sql.unsafe('DROP TRIGGER IF EXISTS pd_fail_credit ON budget_ledger_entries');
      await sql.unsafe('DROP FUNCTION IF EXISTS pd_fail_credit()');
    }
    expect((await getBalance(sql, parent, 'money')).remaining).toBe(1000);
    expect((await getBalance(sql, child, 'money')).remaining).toBe(0);
  });

  test('under a block policy two concurrent allocations cannot both pass the balance check', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pd-alloc-race';
    await seedOrg(sql, ORG, ['a']);
    const parent = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Company' });
    const a = await createOrgNode(sql, { trust_domain_id: ORG, label: 'A', parent_node_id: parent });
    const b = await createOrgNode(sql, { trust_domain_id: ORG, label: 'B', parent_node_id: parent });
    await injectBudget(sql, parent, 'money', 100);
    const policy = { spend: 'block', allocate: 'block' } as const;
    // Hold the parent's account row until both allocations wait on it: each must read the balance only after it holds the row.
    let release!: () => void;
    const released = new Promise<void>((r) => { release = r; });
    let held!: () => void;
    const isHeld = new Promise<void>((r) => { held = r; });
    const holder = sql.begin(async (tx) => {
      await tx`SELECT id FROM budget_accounts WHERE org_node_id = ${parent} FOR UPDATE`;
      held();
      await released;
    });
    await isHeld;
    const runs = Promise.allSettled([
      allocateBudget(sql, parent, a, 'money', 70, undefined, policy),
      allocateBudget(sql, parent, b, 'money', 70, undefined, policy),
    ]);
    for (let i = 0; i < 300; i++) {
      const [w] = await sql<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%INSERT INTO budget_accounts%'`;
      if (w!.n >= 2) break;
      await Bun.sleep(10);
    }
    release();
    await holder;
    const r = await runs;
    expect(r.filter(x => x.status === 'fulfilled').length).toBe(1);
    expect(String((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason)).toContain('budget block');
    expect((await getBalance(sql, parent, 'money')).remaining).toBe(30);
  });
});
