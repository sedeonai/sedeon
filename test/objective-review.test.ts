import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, registerMetric, setMetricValue, defineKR } from '../src/okr.ts';
import {
  computeObjectiveOutcome, openObjectiveReview, authorObjectiveReview, validateObjectiveReview,
  getObjectiveReviews, getObjectiveReviewById, getPlanningMemoryItems,
} from '../src/objective-review.ts';
import { buildStewardPrompt } from '../src/planning-steward-lib.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function kr(sql: Awaited<ReturnType<typeof openTestDb>>, org: string, ref: string, metric: string, value: number, target: number): Promise<void> {
  await registerMetric(sql, { org_id: org, name: metric, unit: 'count' });
  await setMetricValue(sql, { org_id: org, name: metric, value });
  await defineKR(sql, { org_id: org, objective_ref: ref, description: `kr ${metric}`, metric, target, baseline: 0, direction: 'increase' });
}

describe('computeObjectiveOutcome — pure (System layer)', () => {
  test('all achieved → achieved', () => {
    const { outcome, detail } = computeObjectiveOutcome([1, 1, 1]);
    expect(outcome).toBe('achieved');
    expect(detail).toMatchObject({ measurable: 3, achieved: 3, partial: 0, missed: 0, unmeasured: 0 });
  });
  test('all below target (<0.5) → missed', () => {
    expect(computeObjectiveOutcome([0.1, 0.4]).outcome).toBe('missed');
  });
  test('mixed (2/3 achieved) → partial (more legible than avg 0.67)', () => {
    const { outcome, detail } = computeObjectiveOutcome([1, 1, 0.2]);
    expect(outcome).toBe('partial');
    expect(detail.achieved).toBe(2); expect(detail.missed).toBe(1);
    expect(detail.avg_progress).toBeCloseTo((1 + 1 + 0.2) / 3, 5);
  });
  test('middle values (0.5 to 1) → partial', () => {
    expect(computeObjectiveOutcome([0.6, 0.7]).outcome).toBe('partial');
  });
  test('no measurable KR (all null) → unmeasured (metric blindness made explicit)', () => {
    const { outcome, detail } = computeObjectiveOutcome([null, null]);
    expect(outcome).toBe('unmeasured');
    expect(detail).toMatchObject({ measurable: 0, unmeasured: 2, avg_progress: null, kr_total: 2 });
  });
  test('no KR → unmeasured', () => {
    expect(computeObjectiveOutcome([]).outcome).toBe('unmeasured');
  });
  test('only measurable KRs count toward the verdict (null counts as unmeasured but is excluded from the outcome verdict)', () => {
    const { outcome, detail } = computeObjectiveOutcome([1, 1, null]);
    expect(outcome).toBe('achieved');
    expect(detail).toMatchObject({ measurable: 2, achieved: 2, unmeasured: 1, kr_total: 3 });
  });
});

describe('openObjectiveReview — automatic Outcome derivation (System)', () => {
  test('both KRs achieved → outcome=achieved, KR progress snapshot', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orv-ach';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '리텐션 개선' });
    await kr(sql, ORG, 'O1', 'm_a', 10, 10);
    await kr(sql, ORG, 'O1', 'm_b', 20, 20);
    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj });
    expect(rev.outcome).toBe('achieved');
    expect(rev.outcome_detail).toMatchObject({ measurable: 2, achieved: 2 });
    expect(rev.explanation).toBeNull();
    expect(rev.validation).toBe('pending');
  });

  test('mixed KRs (achieved + missed) → outcome=partial', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orv-mix';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '성장' });
    await kr(sql, ORG, 'O1', 'm_a', 10, 10);
    await kr(sql, ORG, 'O1', 'm_b', 2, 10);
    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj });
    expect(rev.outcome).toBe('partial');
    expect(rev.outcome_detail).toMatchObject({ achieved: 1, missed: 1 });
  });

  test('objective without KRs → unmeasured (automatic verdict impossible, stated explicitly)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orv-none';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '무측정' });
    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj });
    expect(rev.outcome).toBe('unmeasured');
  });
});

describe('Role Separation — Owner then Authority order and lock', () => {
  test('an empty review cannot be validated (no verdict without an Explanation)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orv-guard';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'g' });
    await kr(sql, ORG, 'O1', 'm', 5, 10);
    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj });

    expect(await validateObjectiveReview(sql, { review_id: rev.id, validation: 'validated', validated_by: 'node:root' })).toBe(false);
    expect((await getObjectiveReviewById(sql, rev.id))!.validation).toBe('pending');

    expect(await authorObjectiveReview(sql, { review_id: rev.id, explanation: 'KR2가 마케팅 지연으로 미달', lessons: ['다음엔 채널 먼저 확보'], authored_by: 'agent:owner' })).toBe(true);

    expect(await validateObjectiveReview(sql, { review_id: rev.id, validation: 'needs_replan', validated_by: 'node:root' })).toBe(true);
    const after = (await getObjectiveReviewById(sql, rev.id))!;
    expect(after.validation).toBe('needs_replan');
    expect(after.explanation).toContain('마케팅 지연');
    expect(after.lessons).toEqual(['다음엔 채널 먼저 확보']);
    expect(after.authored_by).toBe('agent:owner');
    expect(after.validated_by).toBe('node:root');
  });

  test('Owner rewrite is locked after validation — prevents tampering with a judged review', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orv-lock';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'l' });
    await kr(sql, ORG, 'O1', 'm', 10, 10);
    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj });
    await authorObjectiveReview(sql, { review_id: rev.id, explanation: '초안', authored_by: 'agent:owner' });
    await validateObjectiveReview(sql, { review_id: rev.id, validation: 'validated', validated_by: 'node:root' });
    expect(await authorObjectiveReview(sql, { review_id: rev.id, explanation: '몰래 수정', authored_by: 'agent:owner' })).toBe(false);
    expect((await getObjectiveReviewById(sql, rev.id))!.explanation).toBe('초안');
  });
});

describe('Planning Memory — getObjectiveReviews (input to the next Proposal)', () => {
  test('whole org newest first + objective_id filter', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orv-mem';
    await seedOrg(sql, ORG, ['a']);
    const o1 = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'a' });
    const o2 = await setObjective(sql, { org_id: ORG, objective_ref: 'O2', title: 'b' });
    await openObjectiveReview(sql, { org_id: ORG, objective_id: o1, ts: 100 });
    await openObjectiveReview(sql, { org_id: ORG, objective_id: o2, ts: 200 });
    const all = await getObjectiveReviews(sql, { org_id: ORG });
    expect(all.length).toBe(2);
    expect(all[0]!.objective_id).toBe(o2);
    const only1 = await getObjectiveReviews(sql, { org_id: ORG, objective_id: o1 });
    expect(only1.length).toBe(1);
    expect(only1[0]!.objective_id).toBe(o1);
  });
});

describe('getPlanningMemoryItems — learning items the Steward consumes', () => {
  test('only validated reviews with lessons (pending and lesson-less excluded), title joined', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orv-pm';
    await seedOrg(sql, ORG, ['a']);
    const oA = await setObjective(sql, { org_id: ORG, objective_ref: 'OA', title: 'A 목표' });
    const oB = await setObjective(sql, { org_id: ORG, objective_ref: 'OB', title: 'B 목표' });
    const oC = await setObjective(sql, { org_id: ORG, objective_ref: 'OC', title: 'C 목표' });
    const rA = await openObjectiveReview(sql, { org_id: ORG, objective_id: oA, ts: 100 });
    await authorObjectiveReview(sql, { review_id: rA.id, explanation: 'A설명', lessons: ['A교훈'], authored_by: 'agent:owner' });
    await validateObjectiveReview(sql, { review_id: rA.id, validation: 'validated', validated_by: 'node:root' });
    const rB = await openObjectiveReview(sql, { org_id: ORG, objective_id: oB, ts: 200 });
    await authorObjectiveReview(sql, { review_id: rB.id, explanation: 'B설명', lessons: ['B교훈'], authored_by: 'agent:owner' });
    const rC = await openObjectiveReview(sql, { org_id: ORG, objective_id: oC, ts: 300 });
    await authorObjectiveReview(sql, { review_id: rC.id, explanation: 'C설명', lessons: [], authored_by: 'agent:owner' });
    await validateObjectiveReview(sql, { review_id: rC.id, validation: 'validated', validated_by: 'node:root' });

    const mem = await getPlanningMemoryItems(sql, { org_id: ORG });
    expect(mem.length).toBe(1);
    expect(mem[0]).toMatchObject({ title: 'A 목표', outcome: 'unmeasured', lessons: ['A교훈'] });
  });
});

describe('learning closed loop — Review → Planning Memory → next Steward prompt (deterministic)', () => {
  test('a review lesson is reflected in the Steward prompt of the next proposal', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orv-loop';
    await seedOrg(sql, ORG, ['a']);
    const o1 = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'SMB 확장' });
    await kr(sql, ORG, 'O1', 'm', 2, 10);
    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: o1 });
    expect(rev.outcome).toBe('missed');
    await authorObjectiveReview(sql, { review_id: rev.id, explanation: '채널 미확보로 미달', lessons: ['다음엔 유통 채널을 먼저 확보'], authored_by: 'agent:owner' });
    await validateObjectiveReview(sql, { review_id: rev.id, validation: 'needs_replan', validated_by: 'node:root' });

    const memory = await getPlanningMemoryItems(sql, { org_id: ORG, limit: 5 });
    const { user } = buildStewardPrompt(
      { objective_ref: 'O2', title: '엔터프라이즈 확장' }, 'Heartbeat 미션', undefined, [], memory,
    );
    expect(user).toContain('Planning memory');
    expect(user).toContain('[missed] SMB 확장: 다음엔 유통 채널을 먼저 확보');
  });
});

describe('validateObjectiveReview — note + needs_replan new round', () => {
  test('note is stored on validated', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orv-note';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'g' });
    await kr(sql, ORG, 'O1', 'm', 10, 10);
    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj });
    await authorObjectiveReview(sql, { review_id: rev.id, explanation: '달성', authored_by: 'agent:owner' });
    expect(await validateObjectiveReview(sql, { review_id: rev.id, validation: 'validated', validated_by: 'node:root', note: '근거 충분, 승인' })).toBe(true);
    const after = (await getObjectiveReviewById(sql, rev.id))!;
    expect(after.validation_note).toBe('근거 충분, 승인');
    expect(after.round).toBe(1);
  });

  test('needs_replan → note stored + round 2 pending review created (fresh outcome, prior link)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orv-round';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'g' });
    await kr(sql, ORG, 'O1', 'm', 3, 10);
    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj });
    await authorObjectiveReview(sql, { review_id: rev.id, explanation: '초안 설명', lessons: ['l'], authored_by: 'agent:owner' });
    expect(await validateObjectiveReview(sql, { review_id: rev.id, validation: 'needs_replan', validated_by: 'node:root', note: 'Explanation에 KR별 원인 분리해 다시 써주세요' })).toBe(true);

    const all = await getObjectiveReviews(sql, { org_id: ORG, objective_id: obj });
    expect(all.length).toBe(2);
    const r1 = all.find(r => r.round === 1)!, r2 = all.find(r => r.round === 2)!;
    expect(r1.validation).toBe('needs_replan');
    expect(r1.validation_note).toContain('KR별 원인');
    expect(r2.validation).toBe('pending');
    expect(r2.explanation).toBeNull();
    expect(r2.prior_review_id).toBe(r1.id);
    expect(r2.outcome).toBe(r1.outcome);
  });

  test('Owner rewrites round 2, Authority validates → closed (no round 3)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:orv-round2';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'g' });
    await kr(sql, ORG, 'O1', 'm', 3, 10);
    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj });
    await authorObjectiveReview(sql, { review_id: rev.id, explanation: '초안', authored_by: 'agent:owner' });
    await validateObjectiveReview(sql, { review_id: rev.id, validation: 'needs_replan', validated_by: 'node:root', note: '다시' });
    const r2 = (await getObjectiveReviews(sql, { org_id: ORG, objective_id: obj })).find(r => r.round === 2)!;
    expect(await authorObjectiveReview(sql, { review_id: r2.id, explanation: '수정본: 원인 분리', lessons: ['교훈'], authored_by: 'agent:owner' })).toBe(true);
    expect(await validateObjectiveReview(sql, { review_id: r2.id, validation: 'validated', validated_by: 'node:root' })).toBe(true);
    const all = await getObjectiveReviews(sql, { org_id: ORG, objective_id: obj });
    expect(all.length).toBe(2);
    expect(all.find(r => r.round === 2)!.validation).toBe('validated');
  });
});

describe('ObjectiveBrief — kr_mix (§9.2)', () => {
  test('no_committed is flagged when there is no committed KR, and cleared once there is one', async () => {
    const sql = await openTestDb();
    const ORG = 'org:brief-krmix';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    await registerMetric(sql, { org_id: ORG, name: 'm' });
    await setMetricValue(sql, { org_id: ORG, name: 'm', value: 5, updated_by: 'source:test' });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: '탐색한다', metric: 'm', target: 10, kr_type: 'learning' });

    const { computeObjectiveBrief } = await import('../src/objective-review.ts');
    const b1 = await computeObjectiveBrief(sql, ORG, obj);
    expect(b1.observed.kr_mix).toEqual({ committed: 0, aspirational: 0, learning: 1, no_committed: true });

    await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: '지표가 오른다', metric: 'm', target: 10, kr_type: 'committed' });
    const b2 = await computeObjectiveBrief(sql, ORG, obj);
    expect(b2.observed.kr_mix.committed).toBe(1);
    expect(b2.observed.kr_mix.no_committed).toBe(false);
  });
});

describe('meetings coverage — honest boundary', () => {

  test('a child decision meeting inherits the parent\'s objective (otherwise no review would pick it up)', async () => {
    const { createMeeting, spawnDecisionMeeting, getMeeting } = await import('../src/meetings.ts');
    const sql = await openTestDb();
    const org = 'org:mcov1';
    await seedOrg(sql, org, ['agent:a', 'agent:b']);
    await setObjective(sql, { org_id: org, objective_ref: 'O1', title: 'obj', description: 'obj' });
    const [o] = await sql<Array<{ id: string }>>`SELECT id FROM objectives WHERE org_id = ${org} LIMIT 1`;
    const parent = await createMeeting(sql, {
      org_id: org, topic: 'parent', kind: 'discussion', convener: 'agent:a',
      primary_objective_id: o!.id, participants: [{ agent_id: 'agent:b' }],
    });
    const child = await spawnDecisionMeeting(sql, { source_meeting_id: parent, actor: 'agent:a' });
    expect((await getMeeting(sql, child))!.primary_objective_id).toBe(o!.id);
  });

  test('coverage is not direct when a meeting is reached only by derivation, without an FK', async () => {
    const { createMeeting, getMeeting } = await import('../src/meetings.ts');
    const sql = await openTestDb();
    const org = 'org:mcov2';
    await seedOrg(sql, org, ['agent:a', 'agent:b']);
    await setObjective(sql, { org_id: org, objective_ref: 'O1', title: 'obj', description: 'obj' });
    const [o] = await sql<Array<{ id: string }>>`SELECT id FROM objectives WHERE org_id = ${org} LIMIT 1`;
    const parent = await createMeeting(sql, {
      org_id: org, topic: 'parent', kind: 'discussion', convener: 'agent:a',
      primary_objective_id: o!.id, participants: [{ agent_id: 'agent:b' }],
    });
    // A child with only spawned_from and no FK — imitates an old row.
    const orphan = await createMeeting(sql, {
      org_id: org, topic: 'orphan child', kind: 'decision', convener: 'agent:a',
      spawned_from: parent, participants: [{ agent_id: 'agent:b' }],
    });
    expect((await getMeeting(sql, orphan))!.primary_objective_id ?? null).toBeNull();

    const rev = await openObjectiveReview(sql, { org_id: org, objective_id: o!.id });
    const mc = rev.brief!.coverage.find(c => c.dimension === 'meetings')!;
    expect(mc.coverage).toBe('indirect');
    expect(mc.note).toContain('1 meeting(s) reached only by derivation');
  });

  test('coverage stays direct when everything is reached by FK (no false alarm)', async () => {
    const { createMeeting, spawnDecisionMeeting } = await import('../src/meetings.ts');
    const sql = await openTestDb();
    const org = 'org:mcov3';
    await seedOrg(sql, org, ['agent:a', 'agent:b']);
    await setObjective(sql, { org_id: org, objective_ref: 'O1', title: 'obj', description: 'obj' });
    const [o] = await sql<Array<{ id: string }>>`SELECT id FROM objectives WHERE org_id = ${org} LIMIT 1`;
    const parent = await createMeeting(sql, {
      org_id: org, topic: 'parent', kind: 'discussion', convener: 'agent:a',
      primary_objective_id: o!.id, participants: [{ agent_id: 'agent:b' }],
    });
    await spawnDecisionMeeting(sql, { source_meeting_id: parent, actor: 'agent:a' });
    const rev = await openObjectiveReview(sql, { org_id: org, objective_id: o!.id });
    const mc = rev.brief!.coverage.find(c => c.dimension === 'meetings')!;
    expect(mc.coverage).toBe('direct');
    expect(mc.note).toContain('linked directly by primary_objective_id — 2');
  });
});
