import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid } from '../src/db.ts';
import { setObjective, alignObjective, registerMetric, setMetricValue, defineKR } from '../src/okr.ts';
import { computeObjectiveImpact } from '../src/objective-challenge.ts';
import { createMeeting } from '../src/meetings.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.parse('2026-07-15T12:00:00Z');
type SQL = Awaited<ReturnType<typeof openTestDb>>;

async function kr(sql: SQL, org: string, ref: string, metric: string): Promise<void> {
  await registerMetric(sql, { org_id: org, name: metric, unit: 'count' });
  await setMetricValue(sql, { org_id: org, name: metric, value: 5 });
  await defineKR(sql, { org_id: org, objective_ref: ref, description: `kr ${metric}`, metric, target: 10, baseline: 0, direction: 'increase' });
}
async function actionItem(sql: SQL, org: string, obj: string, status: string): Promise<void> {
  await sql`INSERT INTO action_items (id, org_id, description, status, objective_id, created_at)
            VALUES (${ulid(T)}, ${org}, 'ai', ${status}, ${obj}, ${T})`;
}
async function execTask(sql: SQL, org: string, obj: string, status: string): Promise<void> {
  await sql`INSERT INTO execution_tasks (id, org_id, kind, ref, status, objective_id, created_at, updated_at)
            VALUES (${ulid(T)}, ${org}, 'active_dimension', 'r', ${status}, ${obj}, ${T}, ${T})`;
}

describe('computeObjectiveImpact — Impact Diff', () => {
  test('a simple objective without an owner: direct aggregate with open and done told apart', async () => {
    const sql = await openTestDb();
    const ORG = 'org:imp-simple';
    await seedOrg(sql, ORG, ['a']);
    const p = await setObjective(sql, { org_id: ORG, objective_ref: 'P', title: '목표 P', ts: T });
    await kr(sql, ORG, 'P', 'm_p');
    await actionItem(sql, ORG, p, 'done');
    await actionItem(sql, ORG, p, 'in_progress');
    await execTask(sql, ORG, p, 'pending');
    await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: 'a', primary_objective_id: p, ts: T });

    const imp = await computeObjectiveImpact(sql, p);
    expect(imp.descendant_objectives).toEqual([]);
    expect(imp.direct).toMatchObject({ krs: 1, meetings: 1, total_tasks: 3, open_tasks: 2 });
    expect(imp.rollup).toMatchObject({ krs: 1, total_tasks: 3, open_tasks: 2 });
  });

  test('align-tree cascade: the rollup sums in the child objectives\' figures too', async () => {
    const sql = await openTestDb();
    const ORG = 'org:imp-cascade';
    await seedOrg(sql, ORG, ['a']);
    const p = await setObjective(sql, { org_id: ORG, objective_ref: 'P', title: '상위', ts: T });
    const c = await setObjective(sql, { org_id: ORG, objective_ref: 'C', title: '하위', ts: T });
    await alignObjective(sql, c, p);

    await kr(sql, ORG, 'P', 'm_p');
    await actionItem(sql, ORG, p, 'pending');
    await kr(sql, ORG, 'C', 'm_c');
    await actionItem(sql, ORG, c, 'pending');
    await execTask(sql, ORG, c, 'done');

    const imp = await computeObjectiveImpact(sql, p);
    expect(imp.descendant_objectives).toEqual([c]);
    expect(imp.direct).toMatchObject({ krs: 1, total_tasks: 1, open_tasks: 1 });
    expect(imp.rollup).toMatchObject({ krs: 2, total_tasks: 3, open_tasks: 2 });
  });

  test('an empty objective: everything is 0, cost is an empty vector', async () => {
    const sql = await openTestDb();
    const ORG = 'org:imp-empty';
    await seedOrg(sql, ORG, ['a']);
    const p = await setObjective(sql, { org_id: ORG, objective_ref: 'P', title: '빈', ts: T });
    const imp = await computeObjectiveImpact(sql, p);
    expect(imp.direct).toMatchObject({ krs: 0, open_tasks: 0, total_tasks: 0, meetings: 0 });
    expect(imp.direct.cost).toEqual({});
    expect(imp.rollup.cost).toEqual({});
  });
});
