import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import {
  setObjective, proposeKR, ratifyKR, retireKR, getKRsWithProgress,
  registerMetric, bindMetricSource, ratifyMetric, rejectMetric, listMetrics,
} from '../src/okr.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('KR retire (retired is not rejected)', () => {
  test('retires an active KR with a reason and a replacement link · it leaves the active view', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rk-1';
    await seedOrg(sql, ORG, ['a']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    const old = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O1', description: '옛 KR', kr_type: 'learning' });
    const neu = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O1', description: '새 KR', kr_type: 'learning' });
    expect(await ratifyKR(sql, old.id, { org_id: ORG })).toBe(true);
    expect(await ratifyKR(sql, neu.id, { org_id: ORG })).toBe(true);
    expect((await getKRsWithProgress(sql, ORG)).length).toBe(2);

    expect(await retireKR(sql, old.id, 'user:owner',
      { reason: '측정할 수단이 없어 대체한다', superseded_by: neu.id })).toBe(true);

    const [row] = await sql<Array<{ review_status: string; retire_reason: string; superseded_by: string; retired_by: string }>>`
      SELECT review_status, retire_reason, superseded_by, retired_by FROM key_results WHERE id = ${old.id}`;
    expect(row!.review_status).toBe('retired');                  // not rejected — a normal ending
    expect(row!.retire_reason).toContain('측정할 수단');
    expect(row!.superseded_by).toBe(neu.id);
    expect(row!.retired_by).toBe('user:owner');
    expect((await getKRsWithProgress(sql, ORG)).map(k => k.id)).toEqual([neu.id]);
  });

  test('cannot retire a KR that is not active · a reason is required', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rk-2';
    await seedOrg(sql, ORG, ['a']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    const p = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O1', description: '제안 상태', kr_type: 'learning' });
    expect(await retireKR(sql, p.id, 'user:g', { reason: 'x' })).toBe(false);
    await ratifyKR(sql, p.id, { org_id: ORG });
    let err: Error | null = null;
    try { await retireKR(sql, p.id, 'user:g', { reason: '  ' }); } catch (e) { err = e as Error; }
    expect(err?.message).toMatch(/reason required/);
  });
});

describe('metric reject (rejected is not deprecated)', () => {
  test('rejects a proposed metric with a reason · the list carries the reason', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rm-1';
    await seedOrg(sql, ORG, ['a']);
    process.env['SEDEON_METRIC_GATE'] = 'on';                      // so it comes in as proposed
    try {
      const m = await registerMetric(sql, { org_id: ORG, name: 'weird', unit: ' unit', proposed_by: 'agent:a' });
      const r = await rejectMetric(sql, m, 'user:owner', { reason: '이 정의를 잴 커넥터가 없다' });
      expect(r).toBe(true);
      const listed = (await listMetrics(sql, ORG)).find(x => x.name === 'weird');
      expect(listed!.status).toBe('rejected');
      expect(listed!.reject_reason).toContain('커넥터가 없다');
      expect(await rejectMetric(sql, m, 'user:owner', { reason: '또' })).toBe(false);
    } finally { delete process.env['SEDEON_METRIC_GATE']; }
  });

  test('blocks and says so when an active KR is linked — it does not silently kill the measurement', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rm-2';
    await seedOrg(sql, ORG, ['a']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    const m = await registerMetric(sql, { org_id: ORG, name: 'used', unit: ' c' });
    await bindMetricSource(sql, { org_id: ORG, name: 'used', source_kind: 'canon_count' });
    await ratifyMetric(sql, m, 'user:g');
    const kr = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:proposer', org_id: ORG, objective_ref: 'O1', description: '이 metric을 쓴다', metric: 'used', target: 5, kr_type: 'learning' });
    await ratifyKR(sql, kr.id, { org_id: ORG });
    // it is not proposed, so it is not rejectable in the first place, but the blocking judgement comes first (it shows what is in the way).
    const blocked = await rejectMetric(sql, m, 'user:g', { reason: 'x' });
    expect(typeof blocked === 'object' && blocked.blocked).toBe(true);
    if (typeof blocked === 'object') expect(blocked.krs.map(k => k.id)).toContain(kr.id);
  });

  test('refuses without a reason — a refusal must give material to fix', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rm-3';
    await seedOrg(sql, ORG, ['a']);
    const m = await registerMetric(sql, { org_id: ORG, name: 'x', unit: ' c' });
    let err: Error | null = null;
    try { await rejectMetric(sql, m, 'user:g', { reason: '' }); } catch (e) { err = e as Error; }
    expect(err?.message).toMatch(/reason required/);
  });
});
