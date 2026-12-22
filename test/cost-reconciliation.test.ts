import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { createOrgNode } from '../src/org-node.ts';
import { injectBudget, recordSpend, getBalance, getObjectiveCost } from '../src/budget.ts';
import { reconcileCosts } from '../src/reconcile.ts';
import { queryAudit } from '../src/perms.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('Cost reconciliation', () => {
  test('agent under-report vs provider truth → COST_ANOMALY detected, balance uses the agent value (provider excluded)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:recon-underreport';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    const exec = 'exec:1';
    await recordSpend(sql, node, 'provider_tokens', 300, exec, { cost_category: 'execution', reported_by: 'agent', objective_id: 'O1' });
    await recordSpend(sql, node, 'provider_tokens', 1000, exec, { cost_category: 'execution', reported_by: 'provider', objective_id: 'O1' });

    expect((await getBalance(sql, node, 'provider_tokens')).spent).toBe(300);
    expect(await getObjectiveCost(sql, 'O1')).toEqual({ provider_tokens: 300 });

    const anomalies = await reconcileCosts(sql, { org_id: ORG });
    expect(anomalies.length).toBe(1);
    expect(anomalies[0]!.agent_amount).toBe(300);
    expect(anomalies[0]!.provider_amount).toBe(1000);
    expect(anomalies[0]!.discrepancy).toBeCloseTo(0.7);
    const audits = await queryAudit(sql, { op: 'COST_ANOMALY' });
    expect(audits.length).toBe(1);
  });

  test('honest report (agent ≈ provider) → no anomaly', async () => {
    const sql = await openTestDb();
    const ORG = 'org:recon-honest';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    await recordSpend(sql, node, 'provider_tokens', 980, 'e2', { cost_category: 'execution', reported_by: 'agent' });
    await recordSpend(sql, node, 'provider_tokens', 1000, 'e2', { cost_category: 'execution', reported_by: 'provider' });
    expect((await reconcileCosts(sql, { org_id: ORG })).length).toBe(0);
  });

  test('no provider entry means no comparison (outside verification coverage) → anomaly 0', async () => {
    const sql = await openTestDb();
    const ORG = 'org:recon-noprovider';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    // only the agent reported (no provider bill yet) → no independent basis to verify.
    await recordSpend(sql, node, 'provider_tokens', 50, 'e3', { cost_category: 'execution', reported_by: 'agent' });
    expect((await reconcileCosts(sql, { org_id: ORG })).length).toBe(0);
  });

  test('threshold tuning — a strict threshold also detects small mismatches', async () => {
    const sql = await openTestDb();
    const ORG = 'org:recon-thresh';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'provider_tokens', 1_000_000);
    await recordSpend(sql, node, 'provider_tokens', 950, 'e4', { cost_category: 'execution', reported_by: 'agent' });
    await recordSpend(sql, node, 'provider_tokens', 1000, 'e4', { cost_category: 'execution', reported_by: 'provider' });
    expect((await reconcileCosts(sql, { org_id: ORG, threshold: 0.1 })).length).toBe(0);
    expect((await reconcileCosts(sql, { org_id: ORG, threshold: 0.01 })).length).toBe(1);
  });
});
