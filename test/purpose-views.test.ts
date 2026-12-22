import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { createOrgNode } from '../src/org-node.ts';
import { injectBudget, recordSpend } from '../src/budget.ts';
import { createActionItem, completeActionItem } from '../src/actions.ts';
import { getExplorationCoverage, getMaintenanceDebt } from '../src/purpose-views.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('Coverage(EXPLORATION) / Debt(MAINTENANCE) projection', () => {
  test('Coverage — share of the frontier covered + EXPLORATION cost', async () => {
    const sql = await openTestDb();
    const ORG = 'org:coverage';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    for (let i = 0; i < 4; i++) {
      const aid = await createActionItem(sql, { org_id: ORG, description: `탐색 ${i}`, owner: 'a', execution_purpose: 'EXPLORATION', commissioning_node_id: node, actor: 'a' });
      if (i < 3) await completeActionItem(sql, aid, { actor: 'a', resources: [{ currency: 'provider_tokens', amount: 100 }], contributor: 'a' });
    }
    const cov = await getExplorationCoverage(sql, ORG);
    expect(cov.frontier).toBe(4);
    expect(cov.explored).toBe(3);
    expect(cov.pending).toBe(1);
    expect(cov.coverage_rate).toBeCloseTo(0.75);
    expect(cov.exploration_cost).toEqual({ provider_tokens: 300 });
  });

  test('Debt — accumulated open backlog + MAINTENANCE cost', async () => {
    const sql = await openTestDb();
    const ORG = 'org:debt';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'human_minutes', 1_000_000);
    for (let i = 0; i < 5; i++) {
      const aid = await createActionItem(sql, { org_id: ORG, description: `유지 ${i}`, owner: 'a', execution_purpose: 'MAINTENANCE', commissioning_node_id: node, actor: 'a' });
      if (i < 2) await completeActionItem(sql, aid, { actor: 'a', resources: [{ currency: 'human_minutes', amount: 20 }], contributor: 'a' });
    }
    const debt = await getMaintenanceDebt(sql, ORG);
    expect(debt.open).toBe(3);
    expect(debt.serviced).toBe(2);
    expect(debt.maintenance_cost).toEqual({ human_minutes: 40 });
  });

  test('purpose isolation — EXPLORATION cost does not leak into Debt (tags are separate)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:purpose-iso';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    await recordSpend(sql, node, 'provider_tokens', 500, 'e1', { cost_category: 'execution', reported_by: 'agent', execution_purpose: 'EXPLORATION' });
    await recordSpend(sql, node, 'provider_tokens', 200, 'e2', { cost_category: 'execution', reported_by: 'agent', execution_purpose: 'MAINTENANCE' });
    expect((await getExplorationCoverage(sql, ORG)).exploration_cost).toEqual({ provider_tokens: 500 });
    expect((await getMaintenanceDebt(sql, ORG)).maintenance_cost).toEqual({ provider_tokens: 200 });
  });

  test('empty org → frontier 0 / rate null', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pv-empty';
    await seedOrg(sql, ORG, ['a']);
    const cov = await getExplorationCoverage(sql, ORG);
    expect(cov.frontier).toBe(0);
    expect(cov.coverage_rate).toBeNull();
    expect((await getMaintenanceDebt(sql, ORG)).open).toBe(0);
  });
});
