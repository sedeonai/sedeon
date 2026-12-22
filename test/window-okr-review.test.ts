import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, registerMetric, setMetricValue, defineKR, retireKR, decideKROutcome } from '../src/okr.ts';
import {
  requestObjectiveReview, rejectObjectiveReviewRequest, listObjectiveReviewRequests, listObjectiveReviewRequestsWindow,
  openObjectiveReview, authorObjectiveReview, validateObjectiveReview, getPlanningMemoryItems, getPlanningMemoryWindow,
  computeJudgedOutcome, computeInForceOutcome, isReviewOverdue, overdueDays, PLANNING_MEMORY_MAX_LIMIT,
} from '../src/objective-review.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.parse('2026-07-15T12:00:00Z');
type SQL = Awaited<ReturnType<typeof openTestDb>>;

async function metricKR(sql: SQL, org: string, ref: string, metric: string, value: number, target: number, ts: number): Promise<string> {
  await registerMetric(sql, { org_id: org, name: metric, unit: 'count', ts });
  await setMetricValue(sql, { org_id: org, name: metric, value, ts });
  return defineKR(sql, { org_id: org, objective_ref: ref, description: `kr ${metric}`, metric, target, baseline: 0, direction: 'increase', ts });
}

describe('retrospective requests: all pending ones, a cap only on decided ones', () => {
  test('the oldest pending one is not pushed behind decided requests and lost · the number left out is stated', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-rr';
    await seedOrg(sql, ORG, ['agent:a']);
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const obj = await setObjective(sql, { org_id: ORG, objective_ref: `O${i}`, title: `objective ${i}` });
      ids.push((await requestObjectiveReview(sql, { org_id: ORG, objective_id: obj, requested_by: 'agent:a', reason: `why ${i}`, ts: T + i * 1000 })).id);
    }
    for (let i = 1; i < 4; i++) await rejectObjectiveReviewRequest(sql, { org_id: ORG, request_id: ids[i]!, actor: 'user:auth', reason: 'not yet', ts: T + 10_000 + i });

    const w = await listObjectiveReviewRequestsWindow(sql, { org_id: ORG, decided_limit: 2 });
    expect(w.rows.map(r => r.id)).toEqual([ids[0]!, ids[3]!, ids[2]!]);
    expect(w.pending_total).toBe(1);
    expect(w.decided_total).toBe(3);
    expect(w.omitted_decided).toBe(1);
    expect(w.window).toMatchObject({ shown: 3, total: 4, omitted: 1, more: true, limit: 2 });
    expect(w.window.order).toContain('pending first');
    expect((await listObjectiveReviewRequests(sql, { org_id: ORG, decided_limit: 2 })).map(r => r.id)).toEqual([ids[0]!, ids[3]!, ids[2]!]);

    const pendingOnly = await listObjectiveReviewRequestsWindow(sql, { org_id: ORG, state: 'pending' });
    expect(pendingOnly.rows.map(r => r.id)).toEqual([ids[0]!]);
    expect(pendingOnly.window.more).toBe(false);
    const rejected = await listObjectiveReviewRequestsWindow(sql, { org_id: ORG, state: 'rejected', decided_limit: 1 });
    expect(rejected.rows.map(r => r.id)).toEqual([ids[3]!]);
    expect(rejected.window).toMatchObject({ total: 3, omitted: 2, more: true });
  });
});

describe('planning memory — one page + the total', () => {
  test('total counted with the same condition · offset of the next page · a lowered cap is reported in window.limit · an item is one round', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-mem';
    await seedOrg(sql, ORG, ['agent:owner']);
    for (let i = 0; i < 3; i++) {
      const obj = await setObjective(sql, { org_id: ORG, objective_ref: `M${i}`, title: `memory ${i}`, ts: T + i * 10_000 });
      await metricKR(sql, ORG, `M${i}`, `mm${i}`, 10, 10, T + i * 10_000);
      const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj, ts: T + i * 10_000 + 1 });
      await authorObjectiveReview(sql, { review_id: rev.id, explanation: 'e', lessons: [`lesson ${i}`], authored_by: 'agent:owner', ts: T + i * 10_000 + 2 });
      await validateObjectiveReview(sql, { review_id: rev.id, validation: i === 0 ? 'needs_replan' : 'validated', validated_by: 'user:auth', ts: T + i * 10_000 + 3 });
    }
    const p1 = await getPlanningMemoryWindow(sql, { org_id: ORG, limit: 2 });
    expect(p1.rows.map(r => r.lessons[0])).toEqual(['lesson 2', 'lesson 1']);
    expect(p1.window).toMatchObject({ shown: 2, total: 3, omitted: 1, more: true, limit: 2 });
    expect(p1.next_offset).toBe(2);
    const p2 = await getPlanningMemoryWindow(sql, { org_id: ORG, limit: 2, offset: 2 });
    expect(p2.rows.map(r => r.lessons[0])).toEqual(['lesson 0']);
    expect(p2.next_offset).toBeNull();
    // one item = one retrospective round — it also holds the lessons of a round sent back with needs_replan.
    expect(p2.rows[0]!.validation).toBe('needs_replan');
    expect(p2.rows[0]!.round).toBe(1);
    expect(p1.rows[0]!.validation).toBe('validated');
    expect(typeof p1.rows[0]!.objective_id).toBe('string');
    const big = await getPlanningMemoryWindow(sql, { org_id: ORG, limit: 1000 });
    expect(big.window.limit).toBe(PLANNING_MEMORY_MAX_LIMIT);
    expect(big.window.more).toBe(false);
    expect((await getPlanningMemoryItems(sql, { org_id: ORG, limit: 1, offset: 1 })).map(r => r.lessons[0])).toEqual(['lesson 1']);
  });
});

describe('a datetime deadline is also retrospective debt', () => {
  test('ISO datetime · slash date are judged by the written date · a quarter notation is still outside judgement', () => {
    expect(isReviewOverdue('2026-06-30T23:59:59Z', T)).toBe(true);
    expect(isReviewOverdue('2026/06/30', T)).toBe(true);
    expect(isReviewOverdue('2026-07-15T00:00:00Z', T)).toBe(false);
    expect(isReviewOverdue('2026-q2', T)).toBe(false);
    expect(overdueDays('2026-06-30T10:00:00+09:00', T)).toBe(15);
  });
});

describe('a retired KR does not disappear from the retrospective', () => {
  test('it stays in the KR list with its value at retirement, and the result counted over all KRs that were in effect is given separately', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wokr-retired';
    await seedOrg(sql, ORG, ['agent:b1', 'user:auth']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'retire before review', ts: T });
    await metricKR(sql, ORG, 'O1', 'win', 10, 10, T);
    const losing = await metricKR(sql, ORG, 'O1', 'lose', 2, 10, T);
    expect(await retireKR(sql, losing, 'user:auth', { reason: 'quarter end — was going to miss', ts: T + 1000 })).toBe(true);
    await setMetricValue(sql, { org_id: ORG, name: 'lose', value: 10, ts: T + 2000 });
    // retirement caused by an objective transition (no retired_at) — there is no record of whether it was in effect, so it is left out of the count.
    const untracked = await metricKR(sql, ORG, 'O1', 'migr', 0, 10, T);
    await sql`UPDATE key_results SET review_status = 'retired' WHERE id = ${untracked}`;

    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj, ts: T + 3000 });
    expect(rev.outcome).toBe('achieved');
    const inForce = rev.outcome_detail.in_force!;
    expect(inForce.outcome).toBe('partial');
    expect(inForce).toMatchObject({ kr_total: 2, achieved: 1, missed: 1, retired_counted: 1, retired_replaced_by_active: 0 });
    const krs = rev.brief!.observed.krs;
    const retired = krs.find(k => k.review_status === 'retired')!;
    expect(retired.kr_id).toBe(losing);
    expect(retired.progress).toBeCloseTo(0.2);
    expect(retired.retire_reason).toContain('quarter end');
    expect(krs.some(k => k.kr_id === untracked)).toBe(false);
    expect(rev.brief!.observed.retired_untracked).toBe(1);
    const note = rev.brief!.coverage.find(c => c.dimension === 'kr')!.note;
    expect(note).toContain('1/1');
    expect(note).toContain('retired 1');
    expect(note).toContain('1 retired by an objective migration');
  });

  test('a retired KR replaced by an active successor KR is not counted twice', () => {
    const r = computeInForceOutcome([
      { description: 'new', progress: 1, status: 'metric_backed', kr_id: 'kr-new', review_status: 'active' },
      { description: 'old', progress: 0.1, status: 'metric_backed', kr_id: 'kr-old', review_status: 'retired', superseded_by: 'kr-new' },
      { description: 'gone', progress: 0.2, status: 'metric_backed', kr_id: 'kr-gone', review_status: 'retired', superseded_by: null },
    ])!;
    expect(r.retired_replaced_by_active).toBe(1);
    expect(r.retired_counted).toBe(1);
    expect(r).toMatchObject({ outcome: 'partial', kr_total: 2, achieved: 1, missed: 1 });
    expect(computeInForceOutcome([{ description: 'a', progress: 1, status: 'metric_backed', review_status: 'active' }])).toBeNull();
  });

  test('a verdict given on a retired KR reaches judged_outcome · a retired KR without a verdict does not block the conclusion', async () => {
    const k = (outcome_state: string, review_status: string, outcome_basis: string | null = 'authority') => ({ outcome_state, outcome_basis, review_status });
    expect(computeJudgedOutcome([k('satisfied', 'active'), k('not_satisfied', 'retired')]))
      .toEqual({ judged_outcome: 'mixed', judged: { satisfied: 1, not_satisfied: 1, unknown: 0, by_basis: { authority: 2 }, retired_included: 1 } });
    expect(computeJudgedOutcome([k('satisfied', 'active'), k('unknown', 'retired', null)]))
      .toEqual({ judged_outcome: 'satisfied', judged: { satisfied: 1, not_satisfied: 0, unknown: 0, by_basis: { authority: 1 }, retired_unjudged: 1 } });
    expect(computeJudgedOutcome([k('unknown', 'retired', null)]).judged_outcome).toBe('unjudged');
    expect(computeJudgedOutcome([k('satisfied', 'active'), k('unknown', 'active', null)]).judged_outcome).toBe('unjudged');

    const sql = await openTestDb();
    const ORG = 'org:wokr-retired-judged';
    await seedOrg(sql, ORG, ['agent:b1', 'user:auth']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'judged', ts: T });
    const keep = await metricKR(sql, ORG, 'O1', 'jk', 10, 10, T);
    const gone = await metricKR(sql, ORG, 'O1', 'jg', 1, 10, T);
    await decideKROutcome(sql, { org_id: ORG, kr_id: keep, outcome: 'satisfied', note: 'n', actor: 'user:auth' });
    expect(await retireKR(sql, gone, 'user:auth', { reason: 'ended', ts: T + 1000 })).toBe(true);
    await decideKROutcome(sql, { org_id: ORG, kr_id: gone, outcome: 'not_satisfied', note: 'n', actor: 'user:auth' });
    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj, ts: T + 2000 });
    expect(rev.judged_outcome).toBe('mixed');
  });
});
