import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid } from '../src/db.ts';
import { setObjective, alignObjective, getObjectives } from '../src/okr.ts';
import {
  openObjectiveChallenge, decideObjectiveChallenge, getObjectiveChallenges, getObjectiveChallengeById,
} from '../src/objective-challenge.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.parse('2026-07-15T12:00:00Z');
type SQL = Awaited<ReturnType<typeof openTestDb>>;

describe('openObjectiveChallenge — ① Impact snapshot + ② argument', () => {
  test('open snapshots the Impact and records argument and opened_by, decision=pending', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ch-open';
    await seedOrg(sql, ORG, ['a']);
    const p = await setObjective(sql, { org_id: ORG, objective_ref: 'P', title: '상위', ts: T });
    const c = await setObjective(sql, { org_id: ORG, objective_ref: 'C', title: '하위', ts: T });
    await alignObjective(sql, c, p);
    await sql`INSERT INTO action_items (id, org_id, description, status, objective_id, created_at) VALUES (${ulid(T)}, ${ORG}, 'ai', 'pending', ${c}, ${T})`;

    const ch = await openObjectiveChallenge(sql, { org_id: ORG, objective_id: p, argument: '시장이 바뀌어 이 목표는 우선순위가 낮아짐', opened_by: 'alice', ts: T });
    expect(ch.decision).toBe('pending');
    expect(ch.argument).toContain('우선순위');
    expect(ch.opened_by).toBe('alice');
    expect(ch.impact).not.toBeNull();
    expect(ch.impact!.descendant_objectives).toEqual([c]);
    expect(ch.impact!.rollup.open_tasks).toBe(1);
  });

  test('refused without an argument', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ch-noarg';
    await seedOrg(sql, ORG, ['a']);
    const p = await setObjective(sql, { org_id: ORG, objective_ref: 'P', title: 'P', ts: T });
    await expect(openObjectiveChallenge(sql, { org_id: ORG, objective_id: p, argument: '  ', opened_by: 'a', ts: T }))
      .rejects.toThrow('argument required');
  });
});

describe('decideObjectiveChallenge — authority (keep|supersede), status unchanged', () => {
  async function opened(sql: SQL, org: string): Promise<{ objId: string; chId: string }> {
    const objId = await setObjective(sql, { org_id: org, objective_ref: 'P', title: 'P', ts: T });
    const ch = await openObjectiveChallenge(sql, { org_id: org, objective_id: objId, argument: '재고 필요', opened_by: 'alice', ts: T });
    return { objId, chId: ch.id };
  }

  test('a supersede decision is recorded — but objectives.status does not change (that is the migration\'s job)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ch-sup';
    await seedOrg(sql, ORG, ['a']);
    const { objId, chId } = await opened(sql, ORG);
    expect(await decideObjectiveChallenge(sql, { challenge_id: chId, decision: 'supersede', decided_by: 'boss', note: 'pivot', ts: T })).toBe(true);
    const ch = await getObjectiveChallengeById(sql, chId);
    expect(ch!.decision).toBe('supersede');
    expect(ch!.decided_by).toBe('boss');
    const [obj] = await getObjectives(sql, ORG);
    expect(obj!.id).toBe(objId);
    expect(obj!.status).toBe('active');
  });

  test('a keep decision — the commitment stays (challenge dismissed)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ch-keep';
    await seedOrg(sql, ORG, ['a']);
    const { chId } = await opened(sql, ORG);
    expect(await decideObjectiveChallenge(sql, { challenge_id: chId, decision: 'keep', decided_by: 'boss', ts: T })).toBe(true);
    expect((await getObjectiveChallengeById(sql, chId))!.decision).toBe('keep');
  });

  test('no re-decision after confirmation (append-only lock)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ch-lock';
    await seedOrg(sql, ORG, ['a']);
    const { chId } = await opened(sql, ORG);
    expect(await decideObjectiveChallenge(sql, { challenge_id: chId, decision: 'keep', decided_by: 'boss', ts: T })).toBe(true);
    expect(await decideObjectiveChallenge(sql, { challenge_id: chId, decision: 'supersede', decided_by: 'boss2', ts: T })).toBe(false);
    expect((await getObjectiveChallengeById(sql, chId))!.decision).toBe('keep');
  });
});

describe('getObjectiveChallenges — list', () => {
  test('objective_id filter and newest first', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ch-list';
    await seedOrg(sql, ORG, ['a']);
    const p = await setObjective(sql, { org_id: ORG, objective_ref: 'P', title: 'P', ts: T });
    await openObjectiveChallenge(sql, { org_id: ORG, objective_id: p, argument: 'a1', opened_by: 'alice', ts: T });
    await openObjectiveChallenge(sql, { org_id: ORG, objective_id: p, argument: 'a2', opened_by: 'alice', ts: T + 1000 });
    const list = await getObjectiveChallenges(sql, { org_id: ORG, objective_id: p });
    expect(list.length).toBe(2);
    expect(list[0]!.argument).toBe('a2');
  });
});
