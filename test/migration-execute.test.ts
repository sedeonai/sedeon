import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid } from '../src/db.ts';
import { setObjective, defineKR, registerMetric, setMetricValue, getObjectives, getKRsWithProgress } from '../src/okr.ts';
import { createMeeting } from '../src/meetings.ts';
import {
  openObjectiveChallenge, decideObjectiveChallenge,
  generateMigrationPlan, setMigrationTaskDisposition, decideMigrationPlan, executeMigrationPlan,
  getMigrationPlanById,
} from '../src/objective-challenge.ts';
import { seedOrg } from './adversarial/_helpers.ts';
import { computeObjectiveBrief } from '../src/objective-review.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.parse('2026-07-15T12:00:00Z');
type SQL = Awaited<ReturnType<typeof openTestDb>>;

async function approvedPlan(sql: SQL, org: string): Promise<{ objId: string; planId: string; krId: string; aiCancel: string; aiKeep: string }> {
  const objId = await setObjective(sql, { org_id: org, objective_ref: 'P', title: 'P', ts: T });
  await registerMetric(sql, { org_id: org, name: 'm', unit: 'count' });
  await setMetricValue(sql, { org_id: org, name: 'm', value: 5 });
  await defineKR(sql, { org_id: org, objective_ref: 'P', description: 'kr', metric: 'm', target: 10, baseline: 0, direction: 'increase' });
  const [kr] = await getKRsWithProgress(sql, org);
  const aiCancel = ulid(T), aiKeep = ulid(T);
  await sql`INSERT INTO action_items (id, org_id, description, status, objective_id, created_at) VALUES (${aiCancel}, ${org}, 'cancel-me', 'in_progress', ${objId}, ${T})`;
  await sql`INSERT INTO action_items (id, org_id, description, status, objective_id, created_at) VALUES (${aiKeep}, ${org}, 'keep-me', 'pending', ${objId}, ${T})`;
  await createMeeting(sql, { org_id: org, topic: 'sync', kind: 'sync', convener: seedMember, primary_objective_id: objId, ts: T });

  const ch = await openObjectiveChallenge(sql, { org_id: org, objective_id: objId, argument: '재고', opened_by: 'alice', ts: T });
  await decideObjectiveChallenge(sql, { challenge_id: ch.id, decision: 'supersede', decided_by: 'boss', ts: T });
  const plan = await generateMigrationPlan(sql, { org_id: org, challenge_id: ch.id });
  await setMigrationTaskDisposition(sql, { plan_id: plan.id, task_id: aiCancel, disposition: 'cancel' });
  await decideMigrationPlan(sql, { plan_id: plan.id, decision: 'approved', decided_by: 'boss', ts: T });
  return { objId, planId: plan.id, krId: kr!.id, aiCancel, aiKeep };
}
const seedMember = 'a';

describe('executeMigrationPlan — irreversible execution', () => {
  test('close objective + retire KR + cancel/continue task + notify meeting', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mx-exec';
    await seedOrg(sql, ORG, [seedMember]);
    const { objId, planId, krId, aiCancel, aiKeep } = await approvedPlan(sql, ORG);

    const res = await executeMigrationPlan(sql, { plan_id: planId, executed_by: 'boss', ts: T });
    expect(res).toMatchObject({ objective_closed: true, krs_retired: 1, tasks_cancelled: 1, tasks_continued: 1, meetings_notified: 1 });
    expect(res.budget_released).toEqual({});

    const [obj] = await getObjectives(sql, ORG);
    expect(obj!.status).toBe('closed');
    expect((await getKRsWithProgress(sql, ORG)).length).toBe(0);
    const [krRow] = await sql`SELECT review_status FROM key_results WHERE id = ${krId}`;
    expect(krRow!.review_status).toBe('retired');
    const [c] = await sql`SELECT status FROM action_items WHERE id = ${aiCancel}`;
    const [k] = await sql`SELECT status FROM action_items WHERE id = ${aiKeep}`;
    expect(c!.status).toBe('abandoned');
    expect(k!.status).toBe('pending');
    expect((await getMigrationPlanById(sql, planId))!.status).toBe('executed');
    void objId;
  });

  test('refused unless approved (a draft cannot be executed)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mx-notapproved';
    await seedOrg(sql, ORG, [seedMember]);
    const objId = await setObjective(sql, { org_id: ORG, objective_ref: 'P', title: 'P', ts: T });
    const ch = await openObjectiveChallenge(sql, { org_id: ORG, objective_id: objId, argument: 'x', opened_by: 'a', ts: T });
    await decideObjectiveChallenge(sql, { challenge_id: ch.id, decision: 'supersede', decided_by: 'boss', ts: T });
    const plan = await generateMigrationPlan(sql, { org_id: ORG, challenge_id: ch.id });
    await expect(executeMigrationPlan(sql, { plan_id: plan.id, executed_by: 'boss', ts: T })).rejects.toThrow('approved');
    expect((await getObjectives(sql, ORG))[0]!.status).toBe('active');
  });

  test('re-execution lock — an executed plan cannot be executed again', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mx-lock';
    await seedOrg(sql, ORG, [seedMember]);
    const { planId } = await approvedPlan(sql, ORG);
    await executeMigrationPlan(sql, { plan_id: planId, executed_by: 'boss', ts: T });
    await expect(executeMigrationPlan(sql, { plan_id: planId, executed_by: 'boss', ts: T })).rejects.toThrow(/approved|executed/);
  });

  test('D12: a proposed KR retired by the migration was never in force — the retrospective does not count it', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mx-d12';
    await seedOrg(sql, ORG, [seedMember]);
    const objId = await setObjective(sql, { org_id: ORG, objective_ref: 'P', title: 'P', ts: T });
    await registerMetric(sql, { org_id: ORG, name: 'm', unit: 'count' });
    await setMetricValue(sql, { org_id: ORG, name: 'm', value: 5 });
    await defineKR(sql, { org_id: ORG, objective_ref: 'P', description: 'kr live', metric: 'm', target: 10, baseline: 0, direction: 'increase' });
    await defineKR(sql, { org_id: ORG, objective_ref: 'P', description: 'kr proposed', metric: 'm', target: 10, baseline: 0, direction: 'increase' });
    await sql`UPDATE key_results SET review_status = 'proposed' WHERE org_id = ${ORG} AND description = 'kr proposed'`;
    const ch = await openObjectiveChallenge(sql, { org_id: ORG, objective_id: objId, argument: 'rethink', opened_by: 'alice', ts: T });
    await decideObjectiveChallenge(sql, { challenge_id: ch.id, decision: 'supersede', decided_by: 'boss', ts: T });
    const plan = await generateMigrationPlan(sql, { org_id: ORG, challenge_id: ch.id });
    await decideMigrationPlan(sql, { plan_id: plan.id, decision: 'approved', decided_by: 'boss', ts: T });
    expect((await executeMigrationPlan(sql, { plan_id: plan.id, executed_by: 'boss', ts: T })).krs_retired).toBe(2);
    const rows = await sql<Array<{ description: string; review_status: string; retired_at: string | null }>>`
      SELECT description, review_status, retired_at FROM key_results WHERE org_id = ${ORG} ORDER BY description`;
    expect(rows.map(r => [r.description, r.review_status, r.retired_at === null])).toEqual([['kr live', 'retired', false], ['kr proposed', 'retired', true]]);
    const brief = await computeObjectiveBrief(sql, ORG, objId);
    expect(brief.observed.krs.map(k => k.description)).toEqual(['kr live']);
    expect(brief.observed.retired_untracked).toBe(1);
  });
});

