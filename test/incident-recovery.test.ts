import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid } from '../src/db.ts';
import { createOrgNode } from '../src/org-node.ts';
import { injectBudget, recordSpend } from '../src/budget.ts';
import { getIncidentRecovery } from '../src/recovery.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function raiseIncident(sql: never, org: string, intent: string, raisedAt: number): Promise<void> {
  await (sql as any)`INSERT INTO attention_items (id, org_id, type, ref_kind, ref_id, score, state, first_seen, last_seen, created_at, updated_at)
    VALUES (${ulid(raisedAt)}, ${org}, 'REALITY_TXN', 'intent', ${intent}, 0.9, 'open', ${raisedAt}, ${raisedAt}, ${raisedAt}, ${raisedAt})`;
}
async function resolveIncident(sql: never, org: string, intent: string, resolution: string, decidedAt: number): Promise<void> {
  await (sql as any)`INSERT INTO resolution_decisions (id, org_id, intent_id, resolution, status, decided_by, created_at)
    VALUES (${ulid(decidedAt)}, ${org}, ${intent}, ${resolution}, 'pending', 'chair', ${decidedAt})`;
}

describe('Incident recovery (INCIDENT projection)', () => {
  test('raised/resolved/rate + MTTR + outcome distribution + cost', async () => {
    const sql = await openTestDb();
    const ORG = 'org:recovery';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Ops' });
    await injectBudget(sql, node, 'human_minutes', 1_000_000);

    await raiseIncident(sql as never, ORG, 'i1', 1000);
    await resolveIncident(sql as never, ORG, 'i1', 'reconcile', 1100);
    await raiseIncident(sql as never, ORG, 'i2', 1000);
    await resolveIncident(sql as never, ORG, 'i2', 'abandon', 1300);
    await raiseIncident(sql as never, ORG, 'i3', 1000);

    await recordSpend(sql, node, 'human_minutes', 45, 'm1', { cost_category: 'coordination', reported_by: 'agent', execution_purpose: 'INCIDENT' });

    const r = await getIncidentRecovery(sql, ORG);
    expect(r.raised).toBe(3);
    expect(r.resolved).toBe(2);
    expect(r.resolution_rate).toBeCloseTo(2 / 3);
    expect(r.by_resolution).toEqual({ abandon: 1, reconcile: 1, inverse: 0 });
    expect(r.mttr_ms).toBe(200);
    expect(r.recovery_cost).toEqual({ human_minutes: 45 });
  });

  test('abandon and reconcile are distinguished (a high abandon count is not misread as "recovery")', async () => {
    const sql = await openTestDb();
    const ORG = 'org:recovery-abandon';
    await seedOrg(sql, ORG, ['a']);
    for (const i of ['a1', 'a2', 'a3']) { await raiseIncident(sql as never, ORG, i, 1000); await resolveIncident(sql as never, ORG, i, 'abandon', 1200); }
    const r = await getIncidentRecovery(sql, ORG);
    expect(r.resolution_rate).toBe(1);
    expect(r.by_resolution.abandon).toBe(3);
    expect(r.by_resolution.reconcile + r.by_resolution.inverse).toBe(0);
  });

  test('zero incidents → rate/MTTR null (avoids division by zero), provider cost excluded', async () => {
    const sql = await openTestDb();
    const ORG = 'org:recovery-empty';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Ops' });
    await injectBudget(sql, node, 'human_minutes', 1_000_000);
    // Provider entries are excluded from recovery_cost — the same cost is not counted twice.
    await recordSpend(sql, node, 'human_minutes', 99, 'p1', { cost_category: 'coordination', reported_by: 'provider', execution_purpose: 'INCIDENT' });
    const r = await getIncidentRecovery(sql, ORG);
    expect(r.raised).toBe(0);
    expect(r.resolution_rate).toBeNull();
    expect(r.mttr_ms).toBeNull();
    expect(r.recovery_cost).toEqual({});
  });
});
