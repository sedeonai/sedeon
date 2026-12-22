import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, setObjectiveStatus, registerMetric, setMetricValue, defineKR } from '../src/okr.ts';
import {
  isReviewOverdue, overdueDays, findObjectivesNeedingReview, getReviewQueue,
  openObjectiveReview, authorObjectiveReview, validateObjectiveReview,
} from '../src/objective-review.ts';
import { scanAttention } from '../src/attention.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.parse('2026-07-15T12:00:00Z');

describe('isReviewOverdue — pure judgement', () => {
  test('end_date earlier than today → overdue', () => {
    expect(isReviewOverdue('2026-06-30', T)).toBe(true);
  });
  test('end_date in the future → not overdue', () => {
    expect(isReviewOverdue('2026-12-31', T)).toBe(false);
  });
  test('end_date == today → not overdue (the day itself has not passed yet)', () => {
    expect(isReviewOverdue('2026-07-15', T)).toBe(false);
  });
  test('null / non-ISO (quarter notation etc.) → false (YAGNI, explicit deadlines only)', () => {
    expect(isReviewOverdue(null, T)).toBe(false);
    expect(isReviewOverdue('2026-q2', T)).toBe(false);
    expect(isReviewOverdue('  ', T)).toBe(false);
  });
});

describe('overdueDays — elapsed days', () => {
  test('15 days past', () => { expect(overdueDays('2026-06-30', T)).toBe(15); });
  test('future / same day / non-ISO → 0', () => {
    expect(overdueDays('2026-12-31', T)).toBe(0);
    expect(overdueDays('2026-07-15', T)).toBe(0);
    expect(overdueDays('2026-q2', T)).toBe(0);
  });
});

describe('findObjectivesNeedingReview — detection', () => {
  test('an overdue active objective without a review is detected; future, non-active and no end_date are excluded', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-detect';
    await seedOrg(sql, ORG, ['a']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O_OVERDUE', title: '지난 목표', end_date: '2026-06-30' });
    await setObjective(sql, { org_id: ORG, objective_ref: 'O_FUTURE', title: '미래 목표', end_date: '2026-12-31' });
    await setObjective(sql, { org_id: ORG, objective_ref: 'O_NODATE', title: '마감 없음' });
    await setObjective(sql, { org_id: ORG, objective_ref: 'O_DRAFT', title: '초안', end_date: '2026-06-30', status: 'draft' });

    const needing = await findObjectivesNeedingReview(sql, ORG, T);
    expect(needing.map(n => n.objective_ref).sort()).toEqual(['O_OVERDUE']);
  });

  test('discharged only once a validated review exists (pending is still detected)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-discharge';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '리텐션', end_date: '2026-06-30' });
    await registerMetric(sql, { org_id: ORG, name: 'm', unit: 'count' });
    await setMetricValue(sql, { org_id: ORG, name: 'm', value: 10 });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'kr', metric: 'm', target: 10, baseline: 0, direction: 'increase' });

    expect((await findObjectivesNeedingReview(sql, ORG, T)).length).toBe(1);

    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj, ts: T });
    expect((await findObjectivesNeedingReview(sql, ORG, T)).length).toBe(1);

    await authorObjectiveReview(sql, { review_id: rev.id, explanation: '달성함', lessons: ['배운 점'], authored_by: 'a', ts: T });
    await validateObjectiveReview(sql, { review_id: rev.id, validation: 'validated', validated_by: 'a', ts: T });
    expect((await findObjectivesNeedingReview(sql, ORG, T)).length).toBe(0);
  });

  test('needs_replan does not discharge — the new round is pending so the debt stays, it clears only when validated', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-replan';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '리텐션', end_date: '2026-06-30' });
    await registerMetric(sql, { org_id: ORG, name: 'm', unit: 'count' });
    await setMetricValue(sql, { org_id: ORG, name: 'm', value: 3 });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'kr', metric: 'm', target: 10, baseline: 0, direction: 'increase' });

    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj, ts: T });
    await authorObjectiveReview(sql, { review_id: rev.id, explanation: '초안', authored_by: 'a', ts: T });
    await validateObjectiveReview(sql, { review_id: rev.id, validation: 'needs_replan', validated_by: 'a', ts: T, note: '다시 써주세요' });
    expect((await findObjectivesNeedingReview(sql, ORG, T)).length).toBe(1);

    const r2 = (await getReviewQueue(sql, ORG, T)); void r2;
    const rev2 = (await (await import('../src/objective-review.ts')).getObjectiveReviews(sql, { org_id: ORG, objective_id: obj })).find(r => r.round === 2)!;
    await authorObjectiveReview(sql, { review_id: rev2.id, explanation: '수정본', lessons: ['l'], authored_by: 'a', ts: T });
    await validateObjectiveReview(sql, { review_id: rev2.id, validation: 'validated', validated_by: 'a', ts: T });
    expect((await findObjectivesNeedingReview(sql, ORG, T)).length).toBe(0);
  });
});

describe('scanAttention — REVIEW_REQUIRED loading + resolution', () => {
  test('scan loads an overdue objective as REVIEW_REQUIRED, closed at the next scan after the review is validated', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-scan';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '지난 목표', end_date: '2026-06-30' });

    const s1 = await scanAttention(sql, ORG, { ts: T });
    expect(s1.created).toBeGreaterThanOrEqual(1);
    const q1 = await getReviewQueue(sql, ORG, T);
    expect(q1.length).toBe(1);
    expect(q1[0]).toMatchObject({ objective_id: obj, objective_ref: 'O1', title: '지난 목표', overdue_days: 15 });

    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj, ts: T });
    await authorObjectiveReview(sql, { review_id: rev.id, explanation: '설명', lessons: ['l'], authored_by: 'a', ts: T });
    await validateObjectiveReview(sql, { review_id: rev.id, validation: 'validated', validated_by: 'a', ts: T });

    const s2 = await scanAttention(sql, ORG, { ts: T + 1000 });
    expect(s2.resolved).toBeGreaterThanOrEqual(1);
    expect((await getReviewQueue(sql, ORG, T)).length).toBe(0);
  });

  test('when the objective is deactivated (closed) the requirement closes (human Close path)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-close';
    await seedOrg(sql, ORG, ['a']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '지난 목표', end_date: '2026-06-30' });

    await scanAttention(sql, ORG, { ts: T });
    expect((await getReviewQueue(sql, ORG, T)).length).toBe(1);

    await setObjectiveStatus(sql, ORG, 'O1', 'closed', T);
    await scanAttention(sql, ORG, { ts: T + 1000 });
    expect((await getReviewQueue(sql, ORG, T)).length).toBe(0);
  });

  test('idempotent: rescanning keeps age (first_seen) — accumulates as the same issue (Planning Debt)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rr-idem';
    await seedOrg(sql, ORG, ['a']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '지난 목표', end_date: '2026-06-30' });

    await scanAttention(sql, ORG, { ts: T });
    const first = (await getReviewQueue(sql, ORG, T))[0]!.first_seen;
    const s2 = await scanAttention(sql, ORG, { ts: T + 5000 });
    expect(s2.created).toBe(0);
    const q = await getReviewQueue(sql, ORG, T + 5000);
    expect(q.length).toBe(1);
    expect(q[0]!.first_seen).toBe(first);
  });
});
