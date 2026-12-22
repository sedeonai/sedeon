import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, setObjectiveStatus, defineKR, registerMetric, setMetricValue } from '../src/okr.ts';
import { createMeeting, postTurn, cancelMeeting, spawnDecisionMeeting, getMeeting } from '../src/meetings.ts';
import { openObjectiveChallenge, decideObjectiveChallenge, generateMigrationPlan, decideMigrationPlan, executeMigrationPlan } from '../src/objective-challenge.ts';
import { inbox } from '../src/messages.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.parse('2026-07-15T12:00:00Z');
type SQL = Awaited<ReturnType<typeof openTestDb>>;

async function meetingOnObjective(sql: SQL, org: string, chair: string): Promise<{ obj: string; mid: string }> {
  const obj = await setObjective(sql, { org_id: org, objective_ref: 'O_PIVOT', title: 'P', ts: T });
  const mid = await createMeeting(sql, { org_id: org, topic: 'sync', kind: 'sync', convener: chair, primary_objective_id: obj, ts: T });
  return { obj, mid };
}

describe('objective supersede → freeze of meeting by-products', () => {
  test('a turn is accepted while the objective is active; postTurn is refused once it is closed (freeze)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mf-freeze';
    await seedOrg(sql, ORG, ['chair']);
    const { mid } = await meetingOnObjective(sql, ORG, 'chair');

    const r = await postTurn(sql, { meeting_id: mid, from_agent: 'chair', text: '진행 상황 공유', ts: T });
    expect(r).toBeTruthy();

    await setObjectiveStatus(sql, ORG, 'O_PIVOT', 'closed', T);
    await expect(postTurn(sql, { meeting_id: mid, from_agent: 'chair', text: '한 마디 더', ts: T + 1 }))
      .rejects.toThrow('meeting_objective_closed');
  });

  test('spawning a child decision meeting is refused when the objective is closed', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mf-spawn';
    await seedOrg(sql, ORG, ['chair']);
    const { mid } = await meetingOnObjective(sql, ORG, 'chair');
    await setObjectiveStatus(sql, ORG, 'O_PIVOT', 'closed', T);
    await expect(spawnDecisionMeeting(sql, { source_meeting_id: mid, actor: 'chair', topic: 'Decision', ts: T }))
      .rejects.toThrow('meeting_objective_closed');
  });

  test('cancelMeeting ends the meeting as dropped, later postTurn is blocked (state is not in_session), and a second cancel is a no-op', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mf-cancel';
    await seedOrg(sql, ORG, ['chair']);
    const { mid } = await meetingOnObjective(sql, ORG, 'chair');

    expect(await cancelMeeting(sql, { meeting_id: mid, actor: 'chair', reason: 'objective 폐기', ts: T })).toBe(true);
    const m = await getMeeting(sql, mid);
    expect(m!.state).toBe('closed');
    expect(m!.outcome).toBe('dropped');
    await expect(postTurn(sql, { meeting_id: mid, from_agent: 'chair', text: 'x', ts: T + 1 })).rejects.toThrow(/not in_session|superseded/);
    expect(await cancelMeeting(sql, { meeting_id: mid, actor: 'chair', ts: T + 2 })).toBe(false);
  });
});

describe('migration execution → closing-review notice to the chair', () => {
  test('executeMigrationPlan sends a supersede notice message to the chair\'s mailbox', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mf-notify';
    await seedOrg(sql, ORG, ['boss', 'chair']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O_PIVOT', title: 'P', ts: T });
    await registerMetric(sql, { org_id: ORG, name: 'm', unit: 'count' });
    await setMetricValue(sql, { org_id: ORG, name: 'm', value: 5 });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O_PIVOT', description: 'kr', metric: 'm', target: 10, baseline: 0, direction: 'increase' });
    await createMeeting(sql, { org_id: ORG, topic: '리텐션 sync', kind: 'sync', convener: 'chair', primary_objective_id: obj, ts: T });

    const ch = await openObjectiveChallenge(sql, { org_id: ORG, objective_id: obj, argument: '재고', opened_by: 'boss', ts: T });
    await decideObjectiveChallenge(sql, { challenge_id: ch.id, decision: 'supersede', decided_by: 'boss', ts: T });
    const plan = await generateMigrationPlan(sql, { org_id: ORG, challenge_id: ch.id });
    await decideMigrationPlan(sql, { plan_id: plan.id, decision: 'approved', decided_by: 'boss', ts: T });

    const res = await executeMigrationPlan(sql, { plan_id: plan.id, executed_by: 'boss', ts: T });
    expect(res.meetings_notified).toBe(1);

    const msgs = await inbox(sql, { agent_id: 'chair' });
    const notify = msgs.find(mm => (mm.payload as { kind?: string } | null)?.kind === 'meeting_objective_superseded');
    expect(notify).toBeTruthy();
    expect(notify!.subject).toContain('consider closing the meeting');
  });
});
