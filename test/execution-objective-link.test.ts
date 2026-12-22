import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective } from '../src/okr.ts';
import { enqueueTask } from '../src/execqueue.ts';
import { createMeeting } from '../src/meetings.ts';
import { createActionItem } from '../src/actions.ts';
import { createTransaction } from '../src/transactions.ts';
import { EXECUTION_PURPOSES, assertPurpose } from '../src/execution.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('Execution ↔ Objective direct FK + execution_purpose', () => {
  test('the three atomic execution kinds (task/action_item/action) store objective_id + purpose', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pb-atomic';
    await seedOrg(sql, ORG, ['a']);
    const objId = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '유료 전환' });

    const task = await enqueueTask(sql, {
      org_id: ORG, kind: 'generic', ref: 'r1', objective_id: objId, execution_purpose: 'OBJECTIVE',
    });
    const aiId = await createActionItem(sql, {
      org_id: ORG, description: '핫픽스 배포', objective_id: objId, execution_purpose: 'OBJECTIVE',
    });
    const actId = await createTransaction(sql, {
      org_id: ORG, adapter: 'github', action_kind: 'create_issue',
      params: { owner: 'o', repo: 'r', title: 't' }, expected: { field: 'state', equals: 'open' } as never,
      objective_id: objId, execution_purpose: 'OBJECTIVE',
    });

    const [t] = await sql`SELECT objective_id, execution_purpose FROM execution_tasks WHERE id = ${task.id}`;
    const [ai] = await sql`SELECT objective_id, execution_purpose FROM action_items WHERE id = ${aiId}`;
    const [ac] = await sql`SELECT objective_id, execution_purpose FROM actions WHERE id = ${actId}`;
    for (const row of [t, ai, ac]) {
      expect(row!['objective_id']).toBe(objId);
      expect(row!['execution_purpose']).toBe('OBJECTIVE');
    }
  });

  test('a meeting links through primary_objective_id (N:M is deferred)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pb-meeting';
    await seedOrg(sql, ORG, ['chair']);
    const objId = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '안정화' });

    const mId = await createMeeting(sql, {
      org_id: ORG, topic: '결제 장애 대응', kind: 'investigation', convener: 'chair',
      primary_objective_id: objId, execution_purpose: 'INCIDENT',
    });
    const [m] = await sql`SELECT primary_objective_id, execution_purpose FROM meetings WHERE id = ${mId}`;
    expect(m!['primary_objective_id']).toBe(objId);
    expect(m!['execution_purpose']).toBe('INCIDENT');
  });

  test('an execution without an objective is valid (exploration = objective_id NULL + purpose EXPLORATION)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pb-explore';
    await seedOrg(sql, ORG, ['a']);
    const task = await enqueueTask(sql, {
      org_id: ORG, kind: 'generic', ref: 'explore-1', lane: 'explore', execution_purpose: 'EXPLORATION',
    });
    const [t] = await sql`SELECT objective_id, execution_purpose FROM execution_tasks WHERE id = ${task.id}`;
    expect(t!['objective_id']).toBeNull();
    expect(t!['execution_purpose']).toBe('EXPLORATION');
  });

  test('an invalid purpose is refused before storing (code gate)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pb-badpurpose';
    await seedOrg(sql, ORG, ['a']);
    await expect(enqueueTask(sql, {
      org_id: ORG, kind: 'generic', ref: 'bad', execution_purpose: 'DELIVERY' as never,
    })).rejects.toThrow(/invalid/);
    expect(() => assertPurpose(null)).not.toThrow();
    expect(() => assertPurpose(undefined)).not.toThrow();
    for (const p of EXECUTION_PURPOSES) expect(() => assertPurpose(p)).not.toThrow();
    expect(() => assertPurpose('BOGUS')).toThrow(/invalid/);
  });

  test('deleting an objective sets the execution\'s objective_id to NULL (execution history is kept)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pb-ondelete';
    await seedOrg(sql, ORG, ['a']);
    const objId = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '삭제될 목표' });
    const aiId = await createActionItem(sql, { org_id: ORG, description: '작업', objective_id: objId, execution_purpose: 'OBJECTIVE' });

    await sql`DELETE FROM objectives WHERE id = ${objId}`;
    const [ai] = await sql`SELECT id, objective_id, execution_purpose FROM action_items WHERE id = ${aiId}`;
    expect(ai!['id']).toBe(aiId);
    expect(ai!['objective_id']).toBeNull();
    expect(ai!['execution_purpose']).toBe('OBJECTIVE');
  });

  test('ROI accounting = GROUP BY objective (works without an envelope)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pb-roi';
    await seedOrg(sql, ORG, ['a']);
    const oA = await setObjective(sql, { org_id: ORG, objective_ref: 'OA', title: 'A' });
    const oB = await setObjective(sql, { org_id: ORG, objective_ref: 'OB', title: 'B' });
    await createActionItem(sql, { org_id: ORG, description: 'a1', objective_id: oA, execution_purpose: 'OBJECTIVE' });
    await createActionItem(sql, { org_id: ORG, description: 'a2', objective_id: oA, execution_purpose: 'OBJECTIVE' });
    await createActionItem(sql, { org_id: ORG, description: 'b1', objective_id: oB, execution_purpose: 'OBJECTIVE' });

    const rows = await sql<Array<{ objective_id: string; n: string }>>`
      SELECT objective_id, count(*) AS n FROM action_items
       WHERE org_id = ${ORG} AND objective_id IS NOT NULL
       GROUP BY objective_id ORDER BY objective_id`;
    const byObj = Object.fromEntries(rows.map((r) => [r.objective_id, Number(r.n)]));
    expect(byObj[oA]).toBe(2);
    expect(byObj[oB]).toBe(1);
  });
});
