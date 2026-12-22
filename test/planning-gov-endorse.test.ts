import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { proposeObjective, getObjectives } from '../src/okr.ts';
import { submitPlanningReview, getPlanningReviews, getObjectiveProposals, decidePlanningGov,
  type PlanningReviewSeverity } from '../src/planning.ts';
import { getOrCreateAuthorityRoot, endorseObjective } from '../src/org-node.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const STEWARD = 'agent:planning-steward';

describe('decidePlanningGov — pure policy (deterministic)', () => {
  test('unreviewed (latest=null) → needsReview, no endorse (no fresh severity)', () => {
    const d = decidePlanningGov({ latestSeverity: null, latestReviewedAt: null, objectiveUpdatedAt: 100 });
    expect(d.needsReview).toBe(true);
    expect(d.endorse).toBe(false);
  });

  test('info + review as recent as the objective → endorse', () => {
    const d = decidePlanningGov({ latestSeverity: 'info', latestReviewedAt: 200, objectiveUpdatedAt: 100 });
    expect(d.needsReview).toBe(false);
    expect(d.endorse).toBe(true);
  });

  test('warn → held (no endorse)', () => {
    const d = decidePlanningGov({ latestSeverity: 'warn', latestReviewedAt: 200, objectiveUpdatedAt: 100 });
    expect(d.needsReview).toBe(false);
    expect(d.endorse).toBe(false);
  });

  test('critical → held (no endorse) — this branch had no deterministic verification before', () => {
    const d = decidePlanningGov({ latestSeverity: 'critical', latestReviewedAt: 200, objectiveUpdatedAt: 100 });
    expect(d.needsReview).toBe(false);
    expect(d.endorse).toBe(false);
  });

  test('revision detection: objective modified after the latest review (updated>reviewed) → re-review, no endorse even with stale info', () => {
    const d = decidePlanningGov({ latestSeverity: 'info', latestReviewedAt: 200, objectiveUpdatedAt: 300 });
    expect(d.needsReview).toBe(true);
    expect(d.endorse).toBe(false);
  });
});

// Uses the same decidePlanningGov, submit and endorse as the production path; the reviewer fixes severity per objective_ref.
async function govPass(
  sql: Awaited<ReturnType<typeof openTestDb>>, ORG: string,
  reviewerFn: (ref: string) => PlanningReviewSeverity, nowTs: number,
): Promise<void> {
  for (const p of await getObjectiveProposals(sql, ORG)) {
    const existing = await getPlanningReviews(sql, { org_id: ORG, target_id: p.id });
    const latest = existing.find(r => r.author === STEWARD);   // newest first → first match = newest
    let sev: PlanningReviewSeverity | null = latest?.severity ?? null;
    if (decidePlanningGov({ latestSeverity: sev, latestReviewedAt: latest?.created_at ?? null, objectiveUpdatedAt: p.updated_at }).needsReview) {
      sev = reviewerFn(p.objective_ref);
      await submitPlanningReview(sql, { org_id: ORG, target_id: p.id, author: STEWARD, severity: sev,
        sections: [{ kind: 'reviewed', note: `stub ${sev}` }], ts: nowTs });
    }
    // Just reviewed, so reviewedAt=nowTs → needsReview=false → endorse only when the fresh severity is info.
    if (!decidePlanningGov({ latestSeverity: sev, latestReviewedAt: nowTs, objectiveUpdatedAt: p.updated_at }).endorse) continue;
    const root = await getOrCreateAuthorityRoot(sql, ORG, { label: ORG, ts: nowTs });
    await endorseObjective(sql, root, p.id, { ts: nowTs });
  }
}

const statusOf = async (sql: Awaited<ReturnType<typeof openTestDb>>, ORG: string, ref: string): Promise<string | undefined> =>
  (await getObjectives(sql, ORG, { activeOnly: false })).find(o => o.objective_ref === ref)?.status;

describe('planningGovPass mirror — critical=held integration (live-equivalent, deterministic)', () => {
  test('info→active / warn→proposed(held) / critical→proposed(held)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pg-sev';
    await seedOrg(sql, ORG, ['a']);
    await proposeObjective(sql, { org_id: ORG, objective_ref: 'O_info', title: '안정적 수렴 품질 달성', ts: 100 });
    await proposeObjective(sql, { org_id: ORG, objective_ref: 'O_warn', title: '전반적 개선 폭넓게', ts: 100 });
    await proposeObjective(sql, { org_id: ORG, objective_ref: 'O_crit', title: '자기참조 지표 극대화', ts: 100 });

    const sevMap: Record<string, PlanningReviewSeverity> = { O_info: 'info', O_warn: 'warn', O_crit: 'critical' };
    await govPass(sql, ORG, ref => sevMap[ref]!, 200);

    expect(await statusOf(sql, ORG, 'O_info')).toBe('active');
    expect(await statusOf(sql, ORG, 'O_warn')).toBe('proposed');
    expect(await statusOf(sql, ORG, 'O_crit')).toBe('proposed');
    const refs = (await getObjectiveProposals(sql, ORG)).map(p => p.objective_ref).sort();
    expect(refs).toEqual(['O_crit', 'O_warn']);
  });

  test('critical → held → proposer revises → re-review (info) → endorse (feedback loop completes)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pg-loop';
    await seedOrg(sql, ORG, ['a']);
    await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '활동을 많이 실행', ts: 100 });

    await govPass(sql, ORG, () => 'critical', 200);
    expect(await statusOf(sql, ORG, 'O1')).toBe('proposed');
    expect((await getPlanningReviews(sql, { org_id: ORG, target_id: (await getObjectiveProposals(sql, ORG))[0]!.id })).length).toBe(1);

    const rev = await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '고객 유지율 개선이라는 성과 달성', ts: 300 });
    expect(rev.revised).toBe(true);

    await govPass(sql, ORG, () => 'info', 400);
    expect(await statusOf(sql, ORG, 'O1')).toBe('active');
    const objId = (await getObjectives(sql, ORG, { activeOnly: false })).find(o => o.objective_ref === 'O1')!.id;
    expect((await getPlanningReviews(sql, { org_id: ORG, target_id: objId })).length).toBe(2);
  });

  test('stale-info safeguard: modified after review but before re-review → not endorsed', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pg-stale';
    await seedOrg(sql, ORG, ['a']);
    await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '초기 성과 목표 확립', ts: 100 });
    const objId = (await getObjectiveProposals(sql, ORG))[0]!.id;
    await submitPlanningReview(sql, { org_id: ORG, target_id: objId, author: STEWARD, severity: 'info', sections: [{ kind: 'reviewed', note: 'ok' }], ts: 200 });
    await proposeObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '수정된 성과 목표', ts: 300 });

    const p = (await getObjectiveProposals(sql, ORG))[0]!;
    const d = decidePlanningGov({ latestSeverity: 'info', latestReviewedAt: 200, objectiveUpdatedAt: p.updated_at });
    expect(d.needsReview).toBe(true);
    expect(d.endorse).toBe(false);
  });
});
