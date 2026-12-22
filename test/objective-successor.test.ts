import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import {
  setObjective, getObjectives, getSupersededObjectives, proposeObjective,
  defineKR, registerMetric, setMetricValue,
} from '../src/okr.ts';
import { openObjectiveChallenge, decideObjectiveChallenge, generateMigrationPlan, decideMigrationPlan, executeMigrationPlan } from '../src/objective-challenge.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.parse('2026-07-15T12:00:00Z');
type SQL = Awaited<ReturnType<typeof openTestDb>>;

describe('setObjective/getObjectives — supersedes link', () => {
  test('supersedes_objective_id is stored + getObjectives returns the joined predecessor ref', async () => {
    const sql = await openTestDb();
    const ORG = 'org:succ-set';
    await seedOrg(sql, ORG, ['a']);
    const old = await setObjective(sql, { org_id: ORG, objective_ref: 'O_OLD', title: '옛 목표', ts: T });
    await setObjective(sql, { org_id: ORG, objective_ref: 'O_NEW', title: '대체 목표', supersedes_objective_id: old, ts: T });

    const all = await getObjectives(sql, ORG, { activeOnly: false });
    const neu = all.find(o => o.objective_ref === 'O_NEW')!;
    expect(neu.supersedes_objective_id).toBe(old);
    expect(neu.supersedes_objective_ref).toBe('O_OLD');
    const oldO = all.find(o => o.objective_ref === 'O_OLD')!;
    expect(oldO.supersedes_objective_id).toBeNull();
  });

  test('proposeObjective also records the supersedes link', async () => {
    const sql = await openTestDb();
    const ORG = 'org:succ-propose';
    await seedOrg(sql, ORG, ['a']);
    const old = await setObjective(sql, { org_id: ORG, objective_ref: 'O_OLD', title: '옛', ts: T });
    await proposeObjective(sql, { org_id: ORG, objective_ref: 'O_NEW', title: '대체 제안', supersedes_objective_id: old, ts: T });
    const neu = (await getObjectives(sql, ORG, { activeOnly: false })).find(o => o.objective_ref === 'O_NEW')!;
    expect(neu.supersedes_objective_id).toBe(old);
    expect(neu.status).toBe('proposed');
  });
});

describe('getSupersededObjectives — only actually revoked objectives, newest first', () => {
  async function supersede(sql: SQL, org: string, ref: string, ts: number): Promise<string> {
    const obj = await setObjective(sql, { org_id: org, objective_ref: ref, title: ref, ts });
    await registerMetric(sql, { org_id: org, name: `m_${ref}`, unit: 'count' });
    await setMetricValue(sql, { org_id: org, name: `m_${ref}`, value: 5 });
    await defineKR(sql, { org_id: org, objective_ref: ref, description: 'kr', metric: `m_${ref}`, target: 10, baseline: 0, direction: 'increase' });
    const ch = await openObjectiveChallenge(sql, { org_id: org, objective_id: obj, argument: '재고', opened_by: 'a', ts });
    await decideObjectiveChallenge(sql, { challenge_id: ch.id, decision: 'supersede', decided_by: 'a', ts });
    const plan = await generateMigrationPlan(sql, { org_id: org, challenge_id: ch.id });
    await decideMigrationPlan(sql, { plan_id: plan.id, decision: 'approved', decided_by: 'a', ts });
    await executeMigrationPlan(sql, { plan_id: plan.id, executed_by: 'a', ts });
    return obj;
  }

  test('only closed objectives with an executed migration are candidates, newest first; normal close and active excluded', async () => {
    const sql = await openTestDb();
    const ORG = 'org:succ-cand';
    await seedOrg(sql, ORG, ['a']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O_ACTIVE', title: 'active', ts: T });
    await setObjective(sql, { org_id: ORG, objective_ref: 'O_PLAINCLOSED', title: 'closed', status: 'closed', ts: T });
    await supersede(sql, ORG, 'O_SUP1', T);
    await supersede(sql, ORG, 'O_SUP2', T + 10_000);

    const cand = await getSupersededObjectives(sql, ORG);
    expect(cand.map(c => c.objective_ref)).toEqual(['O_SUP2', 'O_SUP1']);
  });
});
