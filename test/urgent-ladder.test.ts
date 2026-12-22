import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { sendMessage, inbox } from '../src/messages.ts';
import {
  createUrgentReport, respondUrgentReport, sweepUrgentLadder, sweepUrgentReports, loadUrgentReport, urgentHistory,
  URGENT_ACK_WINDOW_MS, URGENT_ACT_WINDOW_MS, URGENT_SENDER, LADDER_HUMAN_NOTICES,
} from '../src/urgent-reports.ts';
import { pullStopCord, decideStopCord, sweepStopCordLadder, sweepStopCords, CORD_PERIOD_MS } from '../src/stop-cords.ts';
import { createMeeting } from '../src/meetings.ts';
import { listWakeIntents, describeWakeIntents } from '../src/wake-intents.ts';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url).pathname, 'utf8');
afterAll(async () => { await closeTestDb(); });

const ORG = 'org:ld';
async function member(sql: DB, id: string, o: { kind?: 'human' | 'service'; caps?: string[]; org?: string } = {}): Promise<void> {
  const t = now();
  const org = o.org ?? ORG;
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${o.kind ?? 'service'}, ${o.caps ? sql.json({ caps: o.caps } as never) : null}, 'active', ${org}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
  await addOrgMember(sql, org, id);
}
async function fresh(): Promise<DB> {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  await member(sql, 'user:h', { kind: 'human' });
  await member(sql, 'user:h2', { kind: 'human' });
  await member(sql, 'agent:conv', { caps: ['meeting:convene'] });
  await member(sql, 'agent:holder', { caps: ['agent:suspend', 'agent:resume'] });
  for (const a of ['agent:a', 'agent:b']) await member(sql, a, { caps: ['messages:send'] });
  return sql;
}
async function reportOnMessage(sql: DB, t: number, o: { actor?: string; suspects?: string[]; org?: string } = {}) {
  const org = o.org ?? ORG;
  const msg = await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'agent:b', speech_act: 'INFORM', scope: 'chat', org_id: org, ts: t - 1, payload: { body: 'x' } });
  return (await createUrgentReport(sql, { org_id: org, actor: o.actor ?? 'agent:a', actorCaps: [], reason: 'a control failed\nmore', source_ref: `message:${msg}`, t, ...(o.suspects ? { suspects: o.suspects } : {}) })).report;
}
async function ladderNotices(sql: DB, report_id: string): Promise<Record<string, number>> {
  const rows = await sql<Array<{ to_agent: string; n: number }>>`
    SELECT to_agent, count(*)::int AS n FROM messages
     WHERE from_agent = ${URGENT_SENDER} AND speech_act = 'ESCALATE' AND payload->'urgent_report'->>'id' = ${report_id} AND payload ? 'escalation'
     GROUP BY to_agent ORDER BY to_agent`;
  return Object.fromEntries(rows.map(r => [r.to_agent, r.n]));
}
const escalationWakes = async (sql: DB, source_id: string): Promise<string[]> =>
  (await listWakeIntents(sql, { org_id: ORG })).filter(i => i.reason === 'escalation' && i.source_id === source_id).map(i => `${i.agent_id} ${i.dedupe_key.split(':').slice(-2).join(':')}`).sort();

describe('the urgent report ladder', () => {
  test('take-on ladder — convener → human owner ×3 → unacknowledged (open state) · each stage once · not hidden when it ends', async () => {
    const sql = await fresh();
    const t = now();
    const W = URGENT_ACK_WINDOW_MS;
    const r = await reportOnMessage(sql, t);
    expect(r.ladder).toEqual({ kind: 'ack', level: 0, next_at: t + W, end_at: null, escalated_to: [] });
    expect(await sweepUrgentLadder(sql, { t: t + W - 1 })).toEqual({ escalated: 0, ended: 0 });
    expect(await sweepUrgentLadder(sql, { t: t + W })).toEqual({ escalated: 1, ended: 0 });
    expect(await ladderNotices(sql, r.id)).toEqual({ 'agent:conv': 1 });
    expect(await sweepUrgentLadder(sql, { t: t + W })).toEqual({ escalated: 0, ended: 0 });
    for (let k = 2; k <= 1 + LADDER_HUMAN_NOTICES; k++) {
      expect(await sweepUrgentLadder(sql, { t: t + k * W })).toEqual({ escalated: 1, ended: 0 });
    }
    expect(await ladderNotices(sql, r.id)).toEqual({ 'agent:conv': 1, 'user:h': 3, 'user:h2': 3 });
    expect(await escalationWakes(sql, r.id)).toEqual([
      'agent:conv ack:step1', 'user:h ack:step2', 'user:h ack:step3', 'user:h ack:step4', 'user:h2 ack:step2', 'user:h2 ack:step3', 'user:h2 ack:step4',
    ]);
    expect(await sweepUrgentLadder(sql, { t: t + 5 * W })).toEqual({ escalated: 0, ended: 1 });
    const end = (await loadUrgentReport(sql, { org_id: ORG, id: r.id }))!;
    expect([end.state, end.closed_at, end.ladder.end_at, end.ladder.next_at]).toEqual(['unacknowledged', null, t + 5 * W, null]);
    expect(await sweepUrgentLadder(sql, { t: t + 9 * W })).toEqual({ escalated: 0, ended: 0 });
    expect((await ladderNotices(sql, r.id))['user:h']).toBe(3);
    const [ev] = await sql<Array<{ meta_json: Record<string, unknown> }>>`
      SELECT meta_json FROM audit_log WHERE op = 'URGENT_REPORT' AND target_id = ${r.id} AND meta_json->>'action' = 'ladder_end'`;
    expect(ev!.meta_json).toMatchObject({ ladder: 'ack', from: 'unassigned', to: 'unacknowledged' });
    const esc = (await urgentHistory(sql, { org_id: ORG, id: r.id })).filter(h => h.action === 'escalate');
    expect(esc.map(h => [...((h.detail['recipients'] as string[] | undefined) ?? [])].sort())).toEqual([
      ['agent:conv'], ['user:h', 'user:h2'], ['user:h', 'user:h2'], ['user:h', 'user:h2'],
    ]);
    await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'user:h', speech_act: 'INFORM', scope: 'chat', org_id: ORG, ts: t - 10, payload: { body: 'earlier' } });
    const [first] = await inbox(sql, { agent_id: 'user:h', limit: 50 });
    expect([first!.from_agent, (first!.payload as { urgent_report?: { id: string } }).urgent_report?.id]).toEqual([URGENT_SENDER, r.id]);
  });

  test('once taken on, the action ladder — taker → convener → human owner ×3 → unresolved · acting stops it · taking on and acting late work even in the end state', async () => {
    const sql = await fresh();
    const t = now();
    const A = URGENT_ACT_WINDOW_MS;
    const r = await reportOnMessage(sql, t);
    const taken = await respondUrgentReport(sql, { org_id: ORG, actor: 'agent:b', actorCaps: [], id: r.id, action: 'take', t: t + 1000 });
    expect([taken.state, taken.ladder.kind, taken.ladder.next_at]).toEqual(['acknowledged', 'act', t + 1000 + A]);
    expect(await sweepUrgentLadder(sql, { t: t + URGENT_ACK_WINDOW_MS + 1000 })).toEqual({ escalated: 0, ended: 0 });
    for (let k = 1; k <= 2 + LADDER_HUMAN_NOTICES; k++) {
      expect(await sweepUrgentLadder(sql, { t: t + 1000 + k * A })).toEqual({ escalated: 1, ended: 0 });
    }
    expect(await ladderNotices(sql, r.id)).toEqual({ 'agent:b': 1, 'agent:conv': 1, 'user:h': 3, 'user:h2': 3 });
    expect(await sweepUrgentLadder(sql, { t: t + 1000 + 6 * A })).toEqual({ escalated: 0, ended: 1 });
    expect((await loadUrgentReport(sql, { org_id: ORG, id: r.id }))!.state).toBe('unresolved');
    const acted = await respondUrgentReport(sql, { org_id: ORG, actor: 'agent:b', actorCaps: [], id: r.id, action: 'act', t: t + 7 * A });
    expect([acted.state, acted.ladder.kind, acted.ladder.next_at]).toEqual(['acted', null, null]);
    const r3 = await reportOnMessage(sql, t);
    await respondUrgentReport(sql, { org_id: ORG, actor: 'agent:b', actorCaps: [], id: r3.id, action: 'take', t: t + 1000 });
    await sweepUrgentLadder(sql, { t: t + 1000 + A });
    const mit = await respondUrgentReport(sql, { org_id: ORG, actor: 'agent:b', actorCaps: [], id: r3.id, action: 'mitigate', t: t + 1000 + A + 10 });
    expect([mit.state, mit.ladder.kind, mit.ladder.next_at]).toEqual(['mitigated', null, null]);
    expect(await sweepUrgentLadder(sql, { t: t + 1000 + 2 * A })).toEqual({ escalated: 0, ended: 0 });
    expect(await ladderNotices(sql, r3.id)).toEqual({ 'agent:b': 1 });
    const r2 = await reportOnMessage(sql, t);
    for (let k = 1; k <= 1 + LADDER_HUMAN_NOTICES + 1; k++) await sweepUrgentLadder(sql, { t: t + k * URGENT_ACK_WINDOW_MS });
    expect((await loadUrgentReport(sql, { org_id: ORG, id: r2.id }))!.state).toBe('unacknowledged');
    const late = await respondUrgentReport(sql, { org_id: ORG, actor: 'agent:conv', actorCaps: [], id: r2.id, action: 'take', t: t + 10 * A });
    expect([late.state, late.ladder.kind, late.ladder.level, late.ladder.next_at, late.ladder.end_at]).toEqual(['acknowledged', 'act', 0, t + 11 * A, null]);
  });

  test('a refusal goes back to the take-on ladder and moves straight to the next stage', async () => {
    const sql = await fresh();
    const t = now();
    await sql`
      INSERT INTO execution_tasks (id, org_id, kind, ref, status, claimed_by, claimed_at, created_at, updated_at)
      VALUES ('task-ld3', ${ORG}, 'generic', 'ref:task-ld3', 'claimed', 'agent:b', ${t}, ${t}, ${t})`;
    const r = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:a', actorCaps: [], reason: 'bad writes', source_ref: 'task:task-ld3', t })).report;
    expect([r.state, r.owners]).toEqual(['reported', ['agent:b']]);
    const d = await respondUrgentReport(sql, { org_id: ORG, actor: 'agent:b', actorCaps: [], id: r.id, action: 'decline', note: 'not mine to fix', t: t + 1000 });
    expect([d.state, d.ladder.kind, d.ladder.next_at]).toEqual(['declined', 'ack', t + 1000]);
    expect(await sweepUrgentLadder(sql, { t: t + 1000 })).toEqual({ escalated: 1, ended: 0 });
    expect(await ladderNotices(sql, r.id)).toEqual({ 'agent:conv': 1 });
  });

  test('the suspect is removed again at every stage — including a suspect added later by merging · and in the sweep that fills in the first notification', async () => {
    const sql = await fresh();
    const t = now();
    const r = await reportOnMessage(sql, t, { suspects: ['agent:conv'] });
    expect(r.recipients).toEqual(['user:h', 'user:h2']);
    // Make it look as if the first notification was never left — if user:h2 was added as a suspect meanwhile, the sweep resends only to user:h.
    await sql`UPDATE urgent_reports SET notified = '{}' WHERE id = ${r.id}`;
    const before = (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM messages WHERE to_agent = 'user:h2' AND payload->'urgent_report'->>'id' = ${r.id}`)[0]!.n;
    await createUrgentReport(sql, { org_id: ORG, actor: 'agent:b', actorCaps: [], reason: 'same thing', source_ref: r.refs[0]!.kind + ':' + r.refs[0]!.id, suspects: ['user:h2'], t: t + 10 });
    expect(await sweepUrgentReports(sql, { t: t + 20 })).toBe(1);
    const after = (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM messages WHERE to_agent = 'user:h2' AND payload->'urgent_report'->>'id' = ${r.id}`)[0]!.n;
    expect(after).toBe(before);
    expect(await sweepUrgentLadder(sql, { t: t + URGENT_ACK_WINDOW_MS })).toEqual({ escalated: 1, ended: 0 });
    expect(await ladderNotices(sql, r.id)).toEqual({ 'user:h': 1 });
    expect((await loadUrgentReport(sql, { org_id: ORG, id: r.id }))!.ladder.level).toBe(2);
  });

  test('a stage with no targets is skipped, and with nobody at all it ends in the first window', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:ld-empty', 'org:ld-empty');
    for (const a of ['agent:a', 'agent:b']) await member(sql, a, { caps: ['messages:send'], org: 'org:ld-empty' });
    const t = now();
    const r = await reportOnMessage(sql, t, { org: 'org:ld-empty' });
    expect(await sweepUrgentLadder(sql, { t: t + URGENT_ACK_WINDOW_MS })).toEqual({ escalated: 0, ended: 1 });
    expect((await loadUrgentReport(sql, { org_id: 'org:ld-empty', id: r.id }))!.state).toBe('unacknowledged');
  });

  test('opening an urgent meeting from this report re-measures the clock of the current stage — the report is not closed', async () => {
    const sql = await fresh();
    const t = now();
    const r = await reportOnMessage(sql, t);
    const t1 = t + 10 * 60_000;
    const mid = await createMeeting(sql, {
      org_id: ORG, topic: 'contain it', kind: 'decision', convener: 'agent:conv', deadline: t1 + 3_600_000, ts: t1,
      participants: [{ agent_id: 'agent:b', criticality: 'required' }],
      urgent: { reason: 'evidence of a control failure', ref: `urgent_report:${r.id}`, report_id: r.id },
    });
    const after = (await loadUrgentReport(sql, { org_id: ORG, id: r.id }))!;
    expect([after.state, after.closed_at, after.ladder.next_at]).toEqual(['unassigned', null, t1 + URGENT_ACK_WINDOW_MS]);
    const [ev] = await sql<Array<{ meta_json: Record<string, unknown> }>>`
      SELECT meta_json FROM audit_log WHERE op = 'URGENT_REPORT' AND target_id = ${r.id} AND meta_json->>'action' = 'meeting_opened'`;
    expect(ev!.meta_json['meeting_id']).toBe(mid);
    expect(await sweepUrgentLadder(sql, { t: t + URGENT_ACK_WINDOW_MS })).toEqual({ escalated: 0, ended: 0 });
  });
});

describe('the stop cord ladder', () => {
  test('before acknowledgement, at each period boundary holder → human owner ×3 · acknowledging stops it · affected members and suspects are left out', async () => {
    const sql = await fresh();
    await member(sql, 'agent:holder2', { caps: ['agent:suspend'] });
    const t = now();
    await sql`
      INSERT INTO execution_tasks (id, org_id, kind, ref, status, claimed_by, claimed_at, created_at, updated_at)
      VALUES ('task-c1', ${ORG}, 'generic', 'ref:task-c1', 'claimed', 'agent:a', ${t}, ${t}, ${t}),
             ('task-c2', ${ORG}, 'generic', 'ref:task-c2', 'claimed', 'agent:a', ${t}, ${t}, ${t})`;
    const r1 = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:b', actorCaps: [], reason: 'bad writes', source_ref: 'task:task-c1', suspects: ['agent:holder2'], t })).report;
    const c1 = (await pullStopCord(sql, { org_id: ORG, actor: 'agent:b', report_id: r1.id, target_kind: 'task', target_id: 'task-c1', t })).cord!;
    expect(c1.ladder).toEqual({ level: 0, next_at: t + CORD_PERIOD_MS, escalated_to: [] });
    expect(await sweepStopCordLadder(sql, { t: t + CORD_PERIOD_MS - 1 })).toBe(0);
    expect(await sweepStopCords(sql, { t: t + CORD_PERIOD_MS })).toBe(0);
    for (let k = 2; k <= 1 + LADDER_HUMAN_NOTICES; k++) expect(await sweepStopCordLadder(sql, { t: t + k * CORD_PERIOD_MS })).toBe(1);
    expect(await sweepStopCordLadder(sql, { t: t + 6 * CORD_PERIOD_MS })).toBe(0);
    const rows = await sql<Array<{ to_agent: string; n: number }>>`
      SELECT to_agent, count(*)::int AS n FROM messages WHERE payload->'stop_cord'->>'id' = ${c1.id} AND payload ? 'escalation' GROUP BY to_agent ORDER BY to_agent`;
    expect(Object.fromEntries(rows.map(r => [r.to_agent, r.n]))).toEqual({ 'agent:holder': 1, 'user:h': 3, 'user:h2': 3 });
    const key = (agent: string, step: number): string => `${agent} ${c1.id}:step${step}`;
    expect(await escalationWakes(sql, c1.id)).toEqual(
      [key('agent:holder', 1), ...['user:h', 'user:h2'].flatMap(a => [2, 3, 4].map(k => key(a, k)))].sort());
    const r2 = (await createUrgentReport(sql, { org_id: ORG, actor: 'agent:b', actorCaps: [], reason: 'bad writes 2', source_ref: 'task:task-c2', t })).report;
    const c2 = (await pullStopCord(sql, { org_id: ORG, actor: 'agent:b', report_id: r2.id, target_kind: 'task', target_id: 'task-c2', t })).cord!;
    const confirmed = await decideStopCord(sql, { org_id: ORG, actor: 'agent:holder', actorCaps: ['agent:suspend'], id: c2.id, action: 'confirm', t: t + 1000 });
    expect(confirmed.ladder.next_at).toBeNull();
    expect(await sweepStopCordLadder(sql, { t: t + CORD_PERIOD_MS })).toBe(0);
  });
});

describe('wake reason · surface', () => {
  test('the wake reason shows the stage, and the server sweep runs separately for each stage', async () => {
    const sql = await fresh();
    const t = now();
    const r = await reportOnMessage(sql, t);
    await sweepUrgentLadder(sql, { t: t + URGENT_ACK_WINDOW_MS });
    const intents = (await listWakeIntents(sql, { org_id: ORG, agent_id: 'agent:conv' })).filter(i => i.reason === 'escalation');
    expect(await describeWakeIntents(sql, intents)).toEqual([`Escalated to you (step 1) — urgent report ${r.id} (unassigned): a control failed… [+5 chars — full text: urgent.list id=${r.id}] [escalation]`]);
    const srv = read('src/server.ts');
    for (const step of ['sweepUrgentReports', 'sweepUrgentLadder', 'sweepStopCords', 'sweepIsolations', 'sweepMeetingCalls', 'sweepMeetingDeadlines']) {
      expect(srv).toContain(`.${step}(sql)]`);
    }
    expect(srv).toContain("try { await run(); } catch (err) { console.error(`[urgent] ${name} sweep failed:`");
  });
});
