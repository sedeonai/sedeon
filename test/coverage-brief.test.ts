// Coverage states the dimensions it could not observe (incidents are indirect via meetings, external is none) instead of hiding them, preventing a false impression of completeness. It is a snapshot taken at open, so later data changes do not affect it.

import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid } from '../src/db.ts';
import { setObjective, registerMetric, setMetricValue, defineKR } from '../src/okr.ts';
import { computeObjectiveBrief, openObjectiveReview, getObjectiveReviews } from '../src/objective-review.ts';
import { createMeeting } from '../src/meetings.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.parse('2026-07-15T12:00:00Z');

async function kr(sql: Awaited<ReturnType<typeof openTestDb>>, org: string, ref: string, metric: string, value: number, target: number): Promise<void> {
  await registerMetric(sql, { org_id: org, name: metric, unit: 'count' });
  await setMetricValue(sql, { org_id: org, name: metric, value });
  await defineKR(sql, { org_id: org, objective_ref: ref, description: `kr ${metric}`, metric, target, baseline: 0, direction: 'increase' });
}

describe('computeObjectiveBrief — Coverage is required (blocks false completeness)', () => {
  test('even with no data all six coverage dimensions exist, with honest labels (incidents=indirect, external=none)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cb-empty';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '빈 목표' });

    const brief = await computeObjectiveBrief(sql, ORG, obj);
    const dims = brief.coverage.map(c => c.dimension).sort();
    expect(dims).toEqual(['cost', 'execution', 'external', 'incidents', 'kr', 'meetings']);

    const byDim = Object.fromEntries(brief.coverage.map(c => [c.dimension, c.coverage]));
    // Issues have no direct FK so they are indirect, and external reality is none — never filled in as direct.
    expect(byDim['incidents']).toBe('indirect');
    expect(byDim['external']).toBe('none');
    expect(byDim['kr']).toBe('direct');
    expect(byDim['execution']).toBe('direct');
    expect(byDim['meetings']).toBe('direct');
    expect(byDim['cost']).toBe('none');

    expect(brief.observed.actions.total).toBe(0);
    expect(brief.observed.meetings.total).toBe(0);
    expect(brief.observed.steward_reviews).toBe(0);
    expect(brief.observed.krs.length).toBe(0);
  });

  test('KRs, action items and meetings are aggregated into observed, and the KR coverage note shows measured/total', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cb-observed';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '관측 목표' });
    await kr(sql, ORG, 'O1', 'm_a', 5, 10);

    for (const [i, st] of [['1', 'done'], ['2', 'pending']] as const) {
      await sql`INSERT INTO action_items (id, org_id, description, status, objective_id, created_at)
                VALUES (${ulid(T)}, ${ORG}, ${'ai ' + i}, ${st}, ${obj}, ${T})`;
    }
    await createMeeting(sql, { org_id: ORG, topic: 'sync', kind: 'sync', convener: 'a', primary_objective_id: obj, ts: T });

    const brief = await computeObjectiveBrief(sql, ORG, obj);
    expect(brief.observed.krs.length).toBe(1);
    expect(brief.observed.action_items).toMatchObject({ total: 2, done: 1 });
    expect(brief.observed.meetings.total).toBe(1);

    const krCov = brief.coverage.find(c => c.dimension === 'kr')!;
    expect(krCov.note).toContain('1/1');
  });
});

describe('openObjectiveReview — brief snapshot', () => {
  test('on open, the brief (observed + coverage) is snapshotted into the review and carried in the REST query', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cb-snap';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '스냅 목표' });
    await kr(sql, ORG, 'O1', 'm', 10, 10);

    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj, ts: T });
    expect(rev.brief).not.toBeNull();
    expect(rev.brief!.coverage.length).toBe(6);
    expect(rev.brief!.observed.krs.length).toBe(1);
    expect(rev.outcome).toBe('achieved');

    const list = await getObjectiveReviews(sql, { org_id: ORG, objective_id: obj });
    expect(list[0]!.brief!.coverage.find(c => c.dimension === 'external')!.coverage).toBe('none');
  });
});
