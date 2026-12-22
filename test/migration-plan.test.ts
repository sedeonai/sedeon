import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid } from '../src/db.ts';
import { setObjective, alignObjective, getObjectives } from '../src/okr.ts';
import {
  openObjectiveChallenge, decideObjectiveChallenge,
  generateMigrationPlan, setMigrationTaskDisposition, decideMigrationPlan,
  getMigrationPlanById, getMigrationPlanByChallenge,
} from '../src/objective-challenge.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.parse('2026-07-15T12:00:00Z');
type SQL = Awaited<ReturnType<typeof openTestDb>>;

async function superseded(sql: SQL, org: string, ref = 'P'): Promise<{ objId: string; chId: string }> {
  const objId = await setObjective(sql, { org_id: org, objective_ref: ref, title: `목표 ${ref}`, ts: T });
  const ch = await openObjectiveChallenge(sql, { org_id: org, objective_id: objId, argument: '재고', opened_by: 'alice', ts: T });
  await decideObjectiveChallenge(sql, { challenge_id: ch.id, decision: 'supersede', decided_by: 'boss', ts: T });
  return { objId, chId: ch.id };
}

describe('generateMigrationPlan — supersede challenge → draft plan (mutation 0)', () => {
  test('aggregates KRs, unfinished tasks and meetings; budget sunk is kept and release is empty; tasks default to continue', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mp-gen';
    await seedOrg(sql, ORG, ['a']);
    const { objId, chId } = await superseded(sql, ORG);
    await sql`INSERT INTO action_items (id, org_id, description, status, objective_id, created_at) VALUES (${ulid(T)}, ${ORG}, 'live', 'in_progress', ${objId}, ${T})`;
    await sql`INSERT INTO action_items (id, org_id, description, status, objective_id, created_at) VALUES (${ulid(T)}, ${ORG}, 'done1', 'done', ${objId}, ${T})`;

    const plan = await generateMigrationPlan(sql, { org_id: ORG, challenge_id: chId });
    expect(plan.status).toBe('draft');
    expect(plan.plan.close_objective).toBe(true);
    expect(plan.plan.tasks.length).toBe(1);
    expect(plan.plan.tasks[0]).toMatchObject({ disposition: 'continue', kind: 'action_item' });
    expect(plan.plan.budget.release).toEqual({});
    const [obj] = await getObjectives(sql, ORG);
    expect(obj!.status).toBe('active');
    expect(obj!.id).toBe(objId);
  });

  test('a challenge that is not a supersede is refused (keep and pending have no migration)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mp-notsup';
    await seedOrg(sql, ORG, ['a']);
    const objId = await setObjective(sql, { org_id: ORG, objective_ref: 'P', title: 'P', ts: T });
    const ch = await openObjectiveChallenge(sql, { org_id: ORG, objective_id: objId, argument: 'x', opened_by: 'a', ts: T });
    await expect(generateMigrationPlan(sql, { org_id: ORG, challenge_id: ch.id })).rejects.toThrow('supersede');
    await decideObjectiveChallenge(sql, { challenge_id: ch.id, decision: 'keep', decided_by: 'boss', ts: T });
    await expect(generateMigrationPlan(sql, { org_id: ORG, challenge_id: ch.id })).rejects.toThrow('supersede');
  });

  test('one plan per challenge (idempotent: regenerating returns the existing one)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mp-idem';
    await seedOrg(sql, ORG, ['a']);
    const { chId } = await superseded(sql, ORG);
    const p1 = await generateMigrationPlan(sql, { org_id: ORG, challenge_id: chId });
    const p2 = await generateMigrationPlan(sql, { org_id: ORG, challenge_id: chId });
    expect(p2.id).toBe(p1.id);
  });

  test('a descendant objective appears only as orphan information (not direct)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mp-orphan';
    await seedOrg(sql, ORG, ['a']);
    const { objId, chId } = await superseded(sql, ORG, 'P');
    const child = await setObjective(sql, { org_id: ORG, objective_ref: 'C', title: '하위', ts: T });
    await alignObjective(sql, child, objId);
    const plan = await generateMigrationPlan(sql, { org_id: ORG, challenge_id: chId });
    expect(plan.plan.descendant_objectives).toEqual([child]);
  });
});

describe('setMigrationTaskDisposition — draft only', () => {
  test('continue → cancel can be changed in draft, and is locked after approval', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mp-disp';
    await seedOrg(sql, ORG, ['a']);
    const { objId, chId } = await superseded(sql, ORG);
    await sql`INSERT INTO action_items (id, org_id, description, status, objective_id, created_at) VALUES ('ai-x', ${ORG}, 'live', 'pending', ${objId}, ${T})`;
    const plan = await generateMigrationPlan(sql, { org_id: ORG, challenge_id: chId });

    expect(await setMigrationTaskDisposition(sql, { plan_id: plan.id, task_id: 'ai-x', disposition: 'cancel' })).toBe(true);
    expect((await getMigrationPlanById(sql, plan.id))!.plan.tasks[0]!.disposition).toBe('cancel');
    expect(await setMigrationTaskDisposition(sql, { plan_id: plan.id, task_id: 'nope', disposition: 'cancel' })).toBe(false);

    await decideMigrationPlan(sql, { plan_id: plan.id, decision: 'approved', decided_by: 'boss', ts: T });
    expect(await setMigrationTaskDisposition(sql, { plan_id: plan.id, task_id: 'ai-x', disposition: 'continue' })).toBe(false);
    expect((await getMigrationPlanById(sql, plan.id))!.plan.tasks[0]!.disposition).toBe('cancel');
  });
});

describe('decideMigrationPlan — Authority approve/reject, mutation 0', () => {
  test('approval is recorded and the objective status is unchanged (execution is a separate step)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mp-approve';
    await seedOrg(sql, ORG, ['a']);
    const { chId } = await superseded(sql, ORG);
    const plan = await generateMigrationPlan(sql, { org_id: ORG, challenge_id: chId });
    expect(await decideMigrationPlan(sql, { plan_id: plan.id, decision: 'approved', decided_by: 'boss', ts: T })).toBe(true);
    const got = await getMigrationPlanByChallenge(sql, chId);
    expect(got!.status).toBe('approved');
    expect(got!.decided_by).toBe('boss');
    const [obj] = await getObjectives(sql, ORG);
    expect(obj!.status).toBe('active');
  });

  test('no re-decision after confirmation (locked)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mp-lock';
    await seedOrg(sql, ORG, ['a']);
    const { chId } = await superseded(sql, ORG);
    const plan = await generateMigrationPlan(sql, { org_id: ORG, challenge_id: chId });
    expect(await decideMigrationPlan(sql, { plan_id: plan.id, decision: 'rejected', decided_by: 'boss', ts: T })).toBe(true);
    expect(await decideMigrationPlan(sql, { plan_id: plan.id, decision: 'approved', decided_by: 'boss2', ts: T })).toBe(false);
    expect((await getMigrationPlanById(sql, plan.id))!.status).toBe('rejected');
  });
});
