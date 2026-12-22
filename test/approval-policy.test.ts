// Three approval axes — Strategy (whether approval is needed) · SLA (from when the promise is broken) · Escalation (the re-surfacing period, independent of SLA).
// resolution_decisions is immutable; only the approver (human ↔ policy) changes.
import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now, setClock } from '../src/db.ts';
import { escalationLevel, slaViolated } from '../src/watchdog.ts';
import {
  approvalKindOf, loadApprovalPolicy, loadEscalationPolicy,
  DEFAULT_APPROVAL_POLICY, DEFAULT_ESCALATION_POLICY,
} from '../src/attention.ts';
import { createResolutionDecision, approvalHealthSummary, ratifyResolution, governanceHealth } from '../src/resolutions.ts';
import { setOrgMemory } from '../src/org.ts';
import { makeWatchdogScanHandler } from '../src/handlers.ts';
import { queryAudit } from '../src/perms.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:appol';
type SQL = Awaited<ReturnType<typeof openTestDb>>;

async function seedPolicy(sql: SQL, kind: 'approval_policy' | 'escalation_policy', value: unknown) {
  await setOrgMemory(sql, { user_id: ORG, org_id: ORG, kind, content: JSON.stringify(value), summary: kind, ts: now() });
}

async function seedStranded(sql: SQL, o: { intent: string; resId: string; firstSeen: number }) {
  await sql`INSERT INTO attention_items (id, org_id, type, ref_kind, ref_id, score, state, consumer, first_seen, last_seen, created_at, updated_at)
            VALUES (${'ai-' + o.resId}, ${ORG}, 'REALITY_TXN', 'intent', ${o.intent}, 0.9, 'consumed', 'processing', ${o.firstSeen}, ${o.firstSeen}, ${o.firstSeen}, ${o.firstSeen})`;
  await sql`INSERT INTO resolution_decisions (id, org_id, meeting_id, intent_id, target_action_id, resolution, status, decided_by, created_at)
            VALUES (${o.resId}, ${ORG}, NULL, ${o.intent}, NULL, 'reconcile', 'pending', 'agent:alice', ${o.firstSeen})`;
}

describe('Approval Policy v1 — pure functions', () => {
  test('escalationLevel — 0 before remind_after, 1 once past it, +1 per repeat_every, capped at max_level', () => {
    const p = { remind_after_ms: 1000, repeat_every_ms: 1000, max_level: 3 };
    expect(escalationLevel(0, p)).toBe(0);
    expect(escalationLevel(999, p)).toBe(0);
    expect(escalationLevel(1000, p)).toBe(1);
    expect(escalationLevel(1500, p)).toBe(1);
    expect(escalationLevel(2000, p)).toBe(2);
    expect(escalationLevel(3000, p)).toBe(3);
    expect(escalationLevel(99_999, p)).toBe(3);
  });

  test('escalationLevel — with repeat_every<=0, fixed at 1 the moment the threshold is passed', () => {
    const p = { remind_after_ms: 500, repeat_every_ms: 0, max_level: 5 };
    expect(escalationLevel(400, p)).toBe(0);
    expect(escalationLevel(500, p)).toBe(1);
    expect(escalationLevel(50_000, p)).toBe(1);
  });

  test('slaViolated — true only after timeout is exceeded (0 = disabled)', () => {
    expect(slaViolated(100, 1000)).toBe(false);
    expect(slaViolated(1000, 1000)).toBe(false);
    expect(slaViolated(1001, 1000)).toBe(true);
    expect(slaViolated(99_999, 0)).toBe(false);
  });

  test('approvalKindOf — reconcile/inverse=recovery, abandon=operation', () => {
    expect(approvalKindOf('reconcile')).toBe('recovery');
    expect(approvalKindOf('inverse')).toBe('recovery');
    expect(approvalKindOf('abandon')).toBe('operation');
  });

  test('DEFAULT policy — recovery=manual (current behaviour, no regression), the rest declaration only', () => {
    expect(DEFAULT_APPROVAL_POLICY.strategy.recovery).toBe('manual');
    expect(DEFAULT_APPROVAL_POLICY.strategy.operation).toBe('auto');
    expect(DEFAULT_APPROVAL_POLICY.strategy.epistemic).toBe('manual');
    expect(DEFAULT_APPROVAL_POLICY.strategy.governance).toBe('manual');
    expect(DEFAULT_APPROVAL_POLICY.approval_timeout_ms).toBeGreaterThan(0);
    expect(DEFAULT_ESCALATION_POLICY.max_level).toBeGreaterThan(0);
  });
});

describe('Approval Policy v1 — loaders', () => {
  beforeEach(async () => { await openTestDb(); });

  test('loadApprovalPolicy — DEFAULT if not seeded, the seeded value if seeded (partial merge of strategy)', async () => {
    const sql = await openTestDb();
    expect((await loadApprovalPolicy(sql, ORG)).strategy.recovery).toBe('manual');
    await seedPolicy(sql, 'approval_policy', { strategy: { recovery: 'auto' }, approval_timeout_ms: 12345 });
    const p = await loadApprovalPolicy(sql, ORG);
    expect(p.strategy.recovery).toBe('auto');
    expect(p.strategy.operation).toBe('auto');
    expect(p.approval_timeout_ms).toBe(12345);
  });

  test('loadApprovalPolicy — SEDEON_APPROVAL_TIMEOUT_MS overrides the time axis', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_APPROVAL_TIMEOUT_MS'] = '777';
    try {
      expect((await loadApprovalPolicy(sql, ORG)).approval_timeout_ms).toBe(777);
    } finally { delete process.env['SEDEON_APPROVAL_TIMEOUT_MS']; }
  });

  test('loadEscalationPolicy — DEFAULT if not seeded, SEDEON_APPROVAL_ESCALATION_MS overrides (remind/repeat together)', async () => {
    const sql = await openTestDb();
    expect((await loadEscalationPolicy(sql, ORG)).remind_after_ms).toBe(DEFAULT_ESCALATION_POLICY.remind_after_ms);
    process.env['SEDEON_APPROVAL_ESCALATION_MS'] = '2000';
    try {
      const p = await loadEscalationPolicy(sql, ORG);
      expect(p.remind_after_ms).toBe(2000);
      expect(p.repeat_every_ms).toBe(2000);
    } finally { delete process.env['SEDEON_APPROVAL_ESCALATION_MS']; }
  });
});

describe('Approval Policy v1 — Strategy(auto/manual) at creation', () => {
  beforeEach(async () => { await openTestDb(); });

  test('default (manual) — reconcile is pending, no automatic-approval audit', async () => {
    const sql = await openTestDb();
    const id = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-m', resolution: 'reconcile', decided_by: 'agent:c' });
    expect((await sql`SELECT status, approved_by FROM resolution_decisions WHERE id=${id}`)[0]!.status).toBe('pending');
    expect((await queryAudit(sql, { op: 'RESOLUTION_RATIFIED' })).length).toBe(0);
  });

  test('recovery=auto seed → reconcile is approved on creation (approver=policy:approval) + RESOLUTION_RATIFIED(auto)', async () => {
    const sql = await openTestDb();
    await seedPolicy(sql, 'approval_policy', { strategy: { recovery: 'auto' } });
    const id = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-a', resolution: 'reconcile', decided_by: 'agent:c' });
    const rd = (await sql`SELECT status, approved_by, approved_at FROM resolution_decisions WHERE id=${id}`)[0]!;
    expect(rd.status).toBe('approved');
    expect(rd.approved_by).toBe('policy:approval');
    expect(rd.approved_at).not.toBeNull();
    const rat = await queryAudit(sql, { op: 'RESOLUTION_RATIFIED' });
    expect(rat.length).toBe(1);
    expect(rat[0]!.actor).toBe('policy:approval');
    expect((rat[0]!.meta_json as { auto?: boolean }).auto).toBe(true);
  });

  test('abandon is independent of strategy — pending even with recovery=auto (internal, no gate lookup)', async () => {
    const sql = await openTestDb();
    await seedPolicy(sql, 'approval_policy', { strategy: { recovery: 'auto', operation: 'auto' } });
    const id = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-ab', resolution: 'abandon', decided_by: 'agent:c' });
    expect((await sql`SELECT status, approved_by FROM resolution_decisions WHERE id=${id}`)[0]!.status).toBe('pending');
    expect((await queryAudit(sql, { op: 'RESOLUTION_RATIFIED' })).length).toBe(0);
  });
});

describe('Approval Policy v1 — SLA diagnostic', () => {
  beforeEach(async () => { await openTestDb(); });

  test('approvalHealthSummary — a manual pending past timeout counts as sla_violated', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_APPROVAL_TIMEOUT_MS'] = '1000';
    try {
      const old = now() - 5_000;
      await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-sla', resolution: 'reconcile', decided_by: 'agent:c', ts: old });
      const h = await approvalHealthSummary(sql, ORG);
      expect(h.pending).toBe(1);
      expect(h.sla_violated).toBe(1);
    } finally { delete process.env['SEDEON_APPROVAL_TIMEOUT_MS']; }
  });

  test('when timeout is not exceeded, sla_violated is 0 (even for the same pending)', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_APPROVAL_TIMEOUT_MS'] = '999999999';
    try {
      await createResolutionDecision(sql, { org_id: ORG, intent_id: 'i-ok', resolution: 'reconcile', decided_by: 'agent:c' });
      const h = await approvalHealthSummary(sql, ORG);
      expect(h.pending).toBe(1);
      expect(h.sla_violated).toBe(0);
    } finally { delete process.env['SEDEON_APPROVAL_TIMEOUT_MS']; }
  });

  test('watchdog handler — a stranded one past timeout emits SLA_VIOLATED (independent of escalation, dedup once)', async () => {
    process.env['SEDEON_APPROVAL_TIMEOUT_MS'] = '1000';
    process.env['SEDEON_APPROVAL_ESCALATION_MS'] = '100000';   // escalation threshold set far away (verify SLA alone in isolation)
    const base = 1_900_000_000_000;
    let simNow = base;
    setClock({ now: () => simNow });
    try {
      const sql = await openTestDb();
      await seedStranded(sql, { intent: 'i-w', resId: 'rd-w', firstSeen: base });

      simNow = base + 500;
      await makeWatchdogScanHandler()(sql, { org_id: ORG });
      expect((await queryAudit(sql, { op: 'SLA_VIOLATED', target_id: 'rd-w' })).length).toBe(0);

      simNow = base + 1_500;
      await makeWatchdogScanHandler()(sql, { org_id: ORG });
      simNow = base + 2_500;
      await makeWatchdogScanHandler()(sql, { org_id: ORG });
      const sla = await queryAudit(sql, { op: 'SLA_VIOLATED', target_id: 'rd-w' });
      expect(sla.length).toBe(1);
      expect((sla[0]!.meta_json as { intent_id: string }).intent_id).toBe('i-w');
    } finally {
      setClock(null);
      delete process.env['SEDEON_APPROVAL_TIMEOUT_MS'];
      delete process.env['SEDEON_APPROVAL_ESCALATION_MS'];
    }
  });
});

describe('Approval Policy v1 — Governance Health Projection (observation only)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('approval concentration — self_ratified_rate / top_ratifier_share / diversity', async () => {
    const sql = await openTestDb();
    const r1 = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'g1', resolution: 'reconcile', decided_by: 'alice' });
    const r2 = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'g2', resolution: 'reconcile', decided_by: 'alice' });
    const r3 = await createResolutionDecision(sql, { org_id: ORG, intent_id: 'g3', resolution: 'reconcile', decided_by: 'carol' });
    await ratifyResolution(sql, r1, { actor: 'alice', org_id: ORG });
    await ratifyResolution(sql, r2, { actor: 'alice', org_id: ORG });
    await ratifyResolution(sql, r3, { actor: 'bob', org_id: ORG });
    const g = await governanceHealth(sql, ORG);
    expect(g.ratified_total).toBe(3);
    expect(g.self_ratified_rate).toBeCloseTo(2 / 3, 5);
    expect(g.top_ratifier).toBe('alice');
    expect(g.top_ratifier_share).toBeCloseTo(2 / 3, 5);
    expect(g.ratifier_diversity).toBe(2);
  });

  test('with 0 approvals everything is 0 (safe when empty)', async () => {
    const sql = await openTestDb();
    const g = await governanceHealth(sql, ORG);
    expect(g.ratified_total).toBe(0);
    expect(g.top_ratifier).toBeNull();
    expect(g.self_ratified_rate).toBe(0);
  });
});
