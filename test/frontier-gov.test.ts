import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { seedCandidateDimension, listCandidateDimensions } from '../src/cluster.ts';
import { suppressDimension, restoreDimension, listSuppressedDimensions, ratifySuppression } from '../src/scout.ts';
import { allocateExploration, computeAllocatorTelemetry } from '../src/allocator.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:frontier-gov';

describe('frontier governance (dimension suppression governance)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('suppress = tombstone (active→suppressed, row kept + provenance), false when not active', async () => {
    const sql = await openTestDb();
    const id = (await seedCandidateDimension(sql, { org_id: ORG, label: 'inconvenient' }))!;
    expect(await suppressDimension(sql, id, 'agent:ceo', { reason: '보기 싫음' })).toBe(true);
    const all = await listCandidateDimensions(sql, { org_id: ORG });
    expect(all.length).toBe(1);
    expect(all[0]!.status).toBe('suppressed');
    expect(await suppressDimension(sql, id, 'agent:ceo')).toBe(false);
  });

  test('a suppressed dimension drops out of the frontier (allocator)', async () => {
    const sql = await openTestDb();
    const id = (await seedCandidateDimension(sql, { org_id: ORG, label: 'unexplored' }))!;
    const before = await allocateExploration(sql, { org_id: ORG, budget: 6 });
    expect([...before.exploit, ...before.explore].some(i => i.ref === id)).toBe(true);
    await suppressDimension(sql, id, 'agent:ceo', { reason: 'capture' });
    const after = await allocateExploration(sql, { org_id: ORG, budget: 6 });
    expect([...after.exploit, ...after.explore].some(i => i.ref === id)).toBe(false);
  });

  test('listSuppressedDimensions shows who, when and why (visibility)', async () => {
    const sql = await openTestDb();
    const id = (await seedCandidateDimension(sql, { org_id: ORG, label: 'risk-axis' }))!;
    await suppressDimension(sql, id, 'agent:ceo', { reason: '분기 목표와 무관' });
    const sup = await listSuppressedDimensions(sql, ORG);
    expect(sup.length).toBe(1);
    expect(sup[0]!.suppressed_by).toBe('agent:ceo');
    expect(sup[0]!.suppress_reason).toBe('분기 목표와 무관');
    expect(sup[0]!.suppressed_at).not.toBeNull();
  });

  test('restore = suppressed→active, back on the frontier', async () => {
    const sql = await openTestDb();
    const id = (await seedCandidateDimension(sql, { org_id: ORG, label: 'd' }))!;
    await suppressDimension(sql, id, 'agent:ceo');
    expect(await restoreDimension(sql, id, 'agent:alice')).toBe(true);
    expect((await listCandidateDimensions(sql, { org_id: ORG }))[0]!.status).toBe('active');
    const plan = await allocateExploration(sql, { org_id: ORG, budget: 6 });
    expect([...plan.exploit, ...plan.explore].some(i => i.ref === id)).toBe(true);
    expect((await listSuppressedDimensions(sql, ORG)).length).toBe(0);
  });

  test('allocator telemetry exposes suppressed_count (constitutional audit)', async () => {
    const sql = await openTestDb();
    const id = (await seedCandidateDimension(sql, { org_id: ORG, label: 'd' }))!;
    await seedCandidateDimension(sql, { org_id: ORG, label: 'd2' });
    await suppressDimension(sql, id, 'agent:ceo');
    const plan = await allocateExploration(sql, { org_id: ORG, budget: 6 });
    const tele = await computeAllocatorTelemetry(sql, plan, { org_id: ORG });
    expect(tele.suppressed_count).toBe(1);
  });

  test('suppression is recorded in audit_log as DIM_SUPPRESSED (it cannot be done silently)', async () => {
    const sql = await openTestDb();
    const id = (await seedCandidateDimension(sql, { org_id: ORG, label: 'd' }))!;
    await suppressDimension(sql, id, 'agent:ceo', { reason: 'x' });
    const rows = await sql<Array<{ op: string; actor: string }>>`
      SELECT op, actor FROM audit_log WHERE target_id = ${id} AND op = 'DIM_SUPPRESSED'`;
    expect(rows.length).toBe(1);
    expect(rows[0]!.actor).toBe('agent:ceo');
  });
});

describe('frontier ratify gate (SEDEON_FRONTIER_GATE)', () => {
  beforeEach(async () => { await openTestDb(); });
  const withGate = async (on: boolean, fn: () => Promise<void>) => {
    const prev = process.env['SEDEON_FRONTIER_GATE'];
    process.env['SEDEON_FRONTIER_GATE'] = on ? 'on' : 'off';
    try { await fn(); } finally {
      if (prev === undefined) delete process.env['SEDEON_FRONTIER_GATE']; else process.env['SEDEON_FRONTIER_GATE'] = prev;
    }
  };

  test('gate off → suppress takes effect immediately (regression: earlier behaviour kept)', async () => {
    const sql = await openTestDb();
    await withGate(false, async () => {
      const id = (await seedCandidateDimension(sql, { org_id: ORG, label: 'd' }))!;
      await suppressDimension(sql, id, 'agent:ceo');
      expect((await listCandidateDimensions(sql, { org_id: ORG }))[0]!.status).toBe('suppressed');
    });
  });

  test('gate on → suppress is only a proposal (pending), the frontier is kept while pending', async () => {
    const sql = await openTestDb();
    await withGate(true, async () => {
      const id = (await seedCandidateDimension(sql, { org_id: ORG, label: 'unexplored' }))!;
      const ok = await suppressDimension(sql, id, 'agent:ceo', { reason: '제안' });
      expect(ok).toBe(true);
      expect((await listCandidateDimensions(sql, { org_id: ORG }))[0]!.status).toBe('suppress_pending');
      const plan = await allocateExploration(sql, { org_id: ORG, budget: 6 });
      expect([...plan.exploit, ...plan.explore].some(i => i.ref === id)).toBe(true);
    });
  });

  test('gate on → takes effect (suppressed) only on ratify, drops off the frontier', async () => {
    const sql = await openTestDb();
    await withGate(true, async () => {
      const id = (await seedCandidateDimension(sql, { org_id: ORG, label: 'unexplored' }))!;
      await suppressDimension(sql, id, 'agent:pat', { reason: '제안' });
      expect(await ratifySuppression(sql, id, 'agent:alice')).toBe(true);
      expect((await listCandidateDimensions(sql, { org_id: ORG }))[0]!.status).toBe('suppressed');
      const plan = await allocateExploration(sql, { org_id: ORG, budget: 6 });
      expect([...plan.exploit, ...plan.explore].some(i => i.ref === id)).toBe(false);
      const ops = (await sql<Array<{ op: string; actor: string }>>`
        SELECT op, actor FROM audit_log WHERE target_id = ${id} ORDER BY ts`).map(r => `${r.op}:${r.actor}`);
      expect(ops).toContain('DIM_SUPPRESS_PROPOSED:agent:pat');
      expect(ops).toContain('DIM_SUPPRESSED:agent:alice');
    });
  });

  test('gate on → the proposal is withdrawn with restore (pending→active)', async () => {
    const sql = await openTestDb();
    await withGate(true, async () => {
      const id = (await seedCandidateDimension(sql, { org_id: ORG, label: 'd' }))!;
      await suppressDimension(sql, id, 'agent:pat');
      expect(await restoreDimension(sql, id, 'agent:alice')).toBe(true);
      expect((await listCandidateDimensions(sql, { org_id: ORG }))[0]!.status).toBe('active');
      expect(await ratifySuppression(sql, id, 'agent:alice')).toBe(false);
    });
  });

  test('FRAT-5: gate on → the proposer cannot ratify their own suppression; another holder can', async () => {
    const sql = await openTestDb();
    await withGate(true, async () => {
      const id = (await seedCandidateDimension(sql, { org_id: ORG, label: 'self-ratify' }))!;
      await suppressDimension(sql, id, 'agent:pat', { reason: 'proposal' });
      expect(await ratifySuppression(sql, id, 'agent:pat')).toBe(false);
      expect((await listCandidateDimensions(sql, { org_id: ORG }))[0]!.status).toBe('suppress_pending');
      expect(await ratifySuppression(sql, id, 'agent:alice')).toBe(true);
      expect((await listCandidateDimensions(sql, { org_id: ORG }))[0]!.status).toBe('suppressed');
    });
  });
});
