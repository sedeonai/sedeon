import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, now, initSchema } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { inbox, sendMessage } from '../src/messages.ts';
import {
  createMeeting, postTurn, listCalls, withdrawCall, addParticipant, closeMeeting, sweepMeetingCalls, sweepMeetingDeadlines,
  sweepDueMeetings, meetingHiddenFrom, getMeeting, requireCloseSummary, URGENT_MEETING_RESPONSE_WINDOW_MS, MEETING_RESPONSE_WINDOW_DEFAULT_MS,
} from '../src/meetings.ts';
import { createUrgentReport, respondUrgentReport, URGENT_SENDER, LADDER_HUMAN_NOTICES } from '../src/urgent-reports.ts';
import { listWakeIntents, claimWakeIntents } from '../src/wake-intents.ts';
import { makeGenerateMinutesHandler } from '../src/handlers.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { startTestServer } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:mc';
const CHAIR = 'agent:chair', CONV2 = 'agent:conv2', X = 'agent:x', Y = 'agent:y', Z = 'agent:z';
async function member(sql: DB, id: string, o: { kind?: 'human' | 'service'; caps?: string[] } = {}): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${o.kind ?? 'service'}, ${o.caps ? sql.json({ caps: o.caps } as never) : null}, 'active', ${ORG}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
  await addOrgMember(sql, ORG, id);
}
async function fresh(): Promise<DB> {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  await member(sql, 'user:h', { kind: 'human' });
  await member(sql, 'user:h2', { kind: 'human' });
  await member(sql, CHAIR, { caps: ['meeting:convene', 'messages:send', 'memory:read'] });
  await member(sql, CONV2, { caps: ['meeting:convene', 'messages:send', 'memory:read'] });
  for (const a of [X, Y, Z]) await member(sql, a, { caps: ['messages:send', 'memory:read'] });
  return sql;
}
const meeting = (sql: DB, t: number, extra: Partial<Parameters<typeof createMeeting>[1]> = {}) => createMeeting(sql, {
  org_id: ORG, topic: 'what to do', kind: 'decision', convener: CHAIR, ts: t,
  participants: [{ agent_id: X, criticality: 'required' }, { agent_id: Y }, { agent_id: Z }], ...extra,
});
async function urgentReport(sql: DB, t: number, suspects?: string[]) {
  const msg = await sendMessage(sql, { from_agent: X, to_agent: Y, speech_act: 'INFORM', scope: 'chat', org_id: ORG, ts: t - 1, payload: { body: 'x' } });
  return (await createUrgentReport(sql, { org_id: ORG, actor: Y, actorCaps: [], reason: 'a control failed', source_ref: `message:${msg}`, t, ...(suspects ? { suspects } : {}) })).report;
}
type Msg = { id: string; to_agent: string; from_agent: string; speech_act: string; payload: Record<string, unknown> };
const msgsWith = async (sql: DB, key: string): Promise<Msg[]> =>
  [...await sql<Msg[]>`SELECT id, to_agent, from_agent, speech_act, payload FROM messages WHERE payload ? ${key} ORDER BY ts, to_agent`];
const callState = async (sql: DB, mid: string) => (await listCalls(sql, mid)).map(c => `${c.to_agent} ${c.status}`);

describe('calls', () => {
  test('a call is a table row (one recipient) · bundle · deadline = the meeting\'s response window · the call message carries the row id', async () => {
    const sql = await fresh();
    const t = now();
    const mid = await meeting(sql, t);
    const r = await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'who decides?', to: [X], any_of: [Y, Z], ts: t + 100 });
    expect(r.calls!.map(c => [c.to, c.any_of])).toEqual([[X, null], [Y, `${r.id}:any`], [Z, `${r.id}:any`]]);
    const calls = await listCalls(sql, mid);
    expect(calls.map(c => [c.to_agent, c.status, c.reply_by, c.any_of])).toEqual([
      [X, 'open', t + 100 + MEETING_RESPONSE_WINDOW_DEFAULT_MS, null],
      [Y, 'open', t + 100 + MEETING_RESPONSE_WINDOW_DEFAULT_MS, `${r.id}:any`],
      [Z, 'open', t + 100 + MEETING_RESPONSE_WINDOW_DEFAULT_MS, `${r.id}:any`],
    ]);
    const sent = await msgsWith(sql, 'meeting_call');
    expect(sent.map(m => [m.to_agent, (m.payload['meeting_call'] as { call_id: string }).call_id])).toEqual(calls.map(c => [c.to_agent, c.id]));
    expect(String(sent.find(m => m.to_agent === Y)!.payload['body'])).toContain(`any one of: ${Y}, ${Z}`);
  });

  test('response — a call resolves when the recipient speaks after it · a bundle resolves together · the caller is notified once · the inbox reads the table', async () => {
    const sql = await fresh();
    const t = now();
    const mid = await meeting(sql, t);
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'who decides?', to: [X], any_of: [Y, Z], ts: t + 100 });
    await postTurn(sql, { meeting_id: mid, from_agent: Y, text: 'I can', ts: t + 200 });
    expect(await callState(sql, mid)).toEqual([`${X} open`, `${Y} answered`, `${Z} answered`]);
    expect((await listCalls(sql, mid)).find(c => c.to_agent === Z)!.responded_by).toBe(Y);
    let answered = await msgsWith(sql, 'meeting_call_answered');
    expect(answered.map(m => [m.to_agent, (m.payload['meeting_call_answered'] as { responded_by: string; call_ids: string[] }).call_ids.length])).toEqual([[CHAIR, 2]]);
    const callIn = async (a: string) => (await inbox(sql, { agent_id: a })).filter(m => (m.payload as Record<string, unknown> | null)?.['meeting_call']).length;
    expect([await callIn(X), await callIn(Y), await callIn(Z)]).toEqual([1, 0, 0]);
    await postTurn(sql, { meeting_id: mid, from_agent: Z, text: 'agree', ts: t + 250 });
    expect((await msgsWith(sql, 'meeting_call_answered')).length).toBe(1);
    await postTurn(sql, { meeting_id: mid, from_agent: X, text: 'ok', ts: t + 300 });
    expect(await callState(sql, mid)).toEqual([`${X} answered`, `${Y} answered`, `${Z} answered`]);
    answered = await msgsWith(sql, 'meeting_call_answered');
    expect(answered.length).toBe(2);
    expect(await callIn(X)).toBe(0);
  });

  test('deadline (ordinary meeting) — the caller is notified once · a late response still counts as a response but the deadline record stays', async () => {
    const sql = await fresh();
    const t = now();
    const mid = await meeting(sql, t, { max_wait: 10 * 60_000 });
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'X?', to: [X], ts: t + 100 });
    const due = t + 100 + 10 * 60_000;
    expect(await sweepMeetingCalls(sql, { t: due - 1 })).toEqual({ expired: 0, escalated: 0, ended: 0 });
    expect(await sweepMeetingCalls(sql, { t: due + 1000 })).toEqual({ expired: 1, escalated: 0, ended: 0 });
    expect(await sweepMeetingCalls(sql, { t: due + 60_000 })).toEqual({ expired: 0, escalated: 0, ended: 0 });
    const over = await msgsWith(sql, 'meeting_call_overdue');
    expect(over.map(m => [m.to_agent, m.from_agent, m.speech_act])).toEqual([[CHAIR, 'system:meeting-sweep', 'ESCALATE']]);
    let [c] = await listCalls(sql, mid);
    expect([c!.status, c!.expired_at, c!.escalation_level]).toEqual(['expired', due, 0]);
    await postTurn(sql, { meeting_id: mid, from_agent: X, text: 'late', ts: due + 5 * 60_000 });
    [c] = await listCalls(sql, mid);
    expect([c!.status, c!.expired_at]).toEqual(['answered', due]);
    expect(String((await msgsWith(sql, 'meeting_call_answered'))[0]!.payload['body'])).toContain('after the reply-by time');
  });

  test('withdraw and reassign — only the caller, chair or convener · a reason is required · a bundle goes together · a new row', async () => {
    const sql = await fresh();
    const t = now();
    const mid = await meeting(sql, t);
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'need input', to: [X], any_of: [Y, Z], ts: t + 100 });
    const calls = await listCalls(sql, mid);
    const xCall = calls.find(c => c.to_agent === X)!, yCall = calls.find(c => c.to_agent === Y)!;
    await expect(withdrawCall(sql, { meeting_id: mid, call_id: yCall.id, actor: Y, note: 'no' })).rejects.toThrow(/only the member who made the call/);
    await expect(withdrawCall(sql, { meeting_id: mid, call_id: yCall.id, actor: CHAIR, note: ' ' })).rejects.toThrow(/note required/);
    const w = await withdrawCall(sql, { meeting_id: mid, call_id: yCall.id, actor: CHAIR, note: 'settled elsewhere', t: t + 200 });
    expect(w.cancelled.length).toBe(2);
    expect(await callState(sql, mid)).toEqual([`${X} open`, `${Y} cancelled`, `${Z} cancelled`]);
    const callIn = async (a: string) => (await inbox(sql, { agent_id: a })).filter(m => (m.payload as Record<string, unknown> | null)?.['meeting_call']).length;
    expect([await callIn(Y), await callIn(Z)]).toEqual([0, 0]);
    const re = await withdrawCall(sql, { meeting_id: mid, call_id: xCall.id, actor: CHAIR, note: 'Z knows this better', reassign_to: Z, reply_within: 5 * 60_000, t: t + 300 });
    const after = await listCalls(sql, mid);
    expect(after.find(c => c.id === xCall.id)!.replaced_by).toBe(re.replacement);
    const z2 = after.find(c => c.id === re.replacement)!;
    expect([z2.to_agent, z2.status, z2.reply_by, z2.from_agent]).toEqual([Z, 'open', t + 300 + 5 * 60_000, CHAIR]);
    expect(await callIn(Z)).toBe(1);
    await expect(withdrawCall(sql, { meeting_id: mid, call_id: z2.id, actor: CHAIR, note: 'x', reassign_to: 'agent:nobody' })).rejects.toThrow(/not a participant/);
  });

  test('input validation — a bundle needs two or more · must not overlap with to · participants only · the deadline is positive', async () => {
    const sql = await fresh();
    const t = now();
    const mid = await meeting(sql, t);
    const turn = (o: Partial<Parameters<typeof postTurn>[1]>) => postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'x', ...o });
    await expect(turn({ any_of: [Y] })).rejects.toThrow(/at least two participants/);
    await expect(turn({ to: [Y], any_of: [Y, Z] })).rejects.toThrow(/both in `to` and in `any_of`/);
    await expect(turn({ any_of: [Y, 'agent:nobody'] })).rejects.toThrow(/only participants can be called on/);
    await expect(turn({ any_of: [CHAIR, Y] })).rejects.toThrow(/cannot call on yourself/);
    await expect(turn({ to: [X], reply_within: 0 })).rejects.toThrow(/reply_within must be a positive/);
    expect((await listCalls(sql, mid)).length).toBe(0);
  });

  test('legacy calls — a call from before the table existed is migrated and resolves by the same rules', async () => {
    const sql = await fresh();
    const t = now();
    const mid = await meeting(sql, t);
    // the shape from before the table existed: to in the turn payload plus a call message without a row id.
    await sql`INSERT INTO messages (id, ts, from_agent, to_agent, speech_act, payload, scope, org_id, meeting_id)
              VALUES ('legacy-turn-1', ${t + 100}, ${CHAIR}, ${mid}, 'INFORM', ${sql.json({ body: 'old', to: [X] } as never)}, ${`meeting:${mid}`}, ${ORG}, ${mid})`;
    await sql`INSERT INTO messages (id, ts, from_agent, to_agent, speech_act, payload, scope, org_id)
              VALUES ('legacy-call-1', ${t + 100}, ${CHAIR}, ${X}, 'REQUEST', ${sql.json({ body: 'old call', meeting_call: { meeting_id: mid, call_turn_id: 'legacy-turn-1' } } as never)}, ${`meeting:${mid}`}, ${ORG})`;
    await initSchema(sql);
    let [c] = await listCalls(sql, mid);
    expect([c!.id, c!.to_agent, c!.status, c!.reply_by, c!.message_id]).toEqual([`legacy:legacy-turn-1:${X}`, X, 'open', null, 'legacy-call-1']);
    await initSchema(sql);                                                                       // still one after running again
    expect((await listCalls(sql, mid)).length).toBe(1);
    await postTurn(sql, { meeting_id: mid, from_agent: X, text: 'answer', ts: t + 200 });
    [c] = await listCalls(sql, mid);
    expect(c!.status).toBe('answered');
    expect((await inbox(sql, { agent_id: X })).some(m => m.id === 'legacy-call-1')).toBe(false);
  });
});

describe('urgent meeting · call escalation ladder', () => {
  test('urgent meeting — a deadline is required · 10-minute response window · wakes the required participants · the suspected party of the grounds report attends but cannot read it', async () => {
    const sql = await fresh();
    const t = now();
    const rep = await urgentReport(sql, t, [Z]);
    const urgent = { reason: 'contain the leak', ref: `urgent_report:${rep.id}`, report_id: rep.id };
    await expect(meeting(sql, t, { urgent, participants: [{ agent_id: X, criticality: 'required' }] })).rejects.toThrow(/needs a timebox/);
    await expect(meeting(sql, t, { urgent, deadline: t - 1, participants: [{ agent_id: X, criticality: 'required' }] })).rejects.toThrow(/future time/);
    await expect(meeting(sql, t, { urgent, deadline: t + 3_600_000 })).rejects.toThrow(new RegExp(`${Z} is a suspect of urgent report ${rep.id}`));
    const mid = await meeting(sql, t, { urgent, deadline: t + 3_600_000, participants: [{ agent_id: X, criticality: 'required' }, { agent_id: Y }] });
    const m = (await getMeeting(sql, mid))!;
    expect([m.max_wait, m.urgent_reason, m.urgent_ref, m.urgent_report_id]).toEqual([URGENT_MEETING_RESPONSE_WINDOW_MS, 'contain the leak', `urgent_report:${rep.id}`, rep.id]);
    const wakes = (await listWakeIntents(sql, { org_id: ORG })).filter(i => i.source_kind === 'meeting' && i.source_id === mid);
    expect(wakes.map(i => [i.agent_id, i.reason])).toEqual([[X, 'urgent_invite']]);
    await expect(addParticipant(sql, mid, Z)).rejects.toThrow(/is a suspect of urgent report/);
    expect([await meetingHiddenFrom(sql, m, Z), await meetingHiddenFrom(sql, m, Y)]).toEqual([true, false]);
    await addParticipant(sql, mid, CONV2, { criticality: 'required', ts: t + 100 });
    expect((await listWakeIntents(sql, { org_id: ORG, agent_id: CONV2 })).filter(i => i.source_kind === 'meeting').map(i => i.reason)).toEqual(['urgent_invite']);
  });

  test('call escalation ladder of an urgent meeting — caller, chair, convener → another holder of convening authority → human owner ×3 → end · speech or a response from whoever it was escalated to stops it', async () => {
    const sql = await fresh();
    const t = now();
    const rep = await urgentReport(sql, t);
    const urgent = { reason: 'contain the leak', ref: `urgent_report:${rep.id}`, report_id: rep.id };
    const W = URGENT_MEETING_RESPONSE_WINDOW_MS;
    const a = await meeting(sql, t, { urgent, deadline: t + 10 * 3_600_000 });
    await postTurn(sql, { meeting_id: a, from_agent: CHAIR, text: 'X, status?', to: [X], ts: t + 100 });
    const due = t + 100 + W;
    expect(await sweepMeetingCalls(sql, { t: due })).toEqual({ expired: 1, escalated: 1, ended: 0 });
    const ladderTo = async () => (await msgsWith(sql, 'meeting_call_escalation')).map(m => `${m.to_agent} ${(m.payload['meeting_call_escalation'] as { level: number }).level}`);
    expect(await ladderTo()).toEqual([`${CHAIR} 1`]);
    const esc = (await msgsWith(sql, 'meeting_call_escalation'))[0]!;
    expect([esc.from_agent, esc.speech_act, (esc.payload['urgent_report'] as { id: string }).id]).toEqual([URGENT_SENDER, 'ESCALATE', rep.id]);
    const [call] = await listCalls(sql, a);
    const key = call!.id;
    const callWakes = async () => (await listWakeIntents(sql, { org_id: ORG })).filter(i => i.source_kind === 'meeting_call' && i.source_id === key)
      .map(i => `${i.agent_id} ${i.reason} ${i.dedupe_key.split(':').pop()}`).sort();
    expect(await callWakes()).toEqual([`${CHAIR} call_overdue step1`, `${X} call_overdue step1`]);
    const calleeNotices = await msgsWith(sql, 'meeting_call_overdue_callee');
    expect(calleeNotices.map(m => [m.to_agent, m.from_agent, m.speech_act])).toEqual([[X, URGENT_SENDER, 'ESCALATE']]);
    expect((await sql<Array<{ channel: string }>>`SELECT channel FROM message_outbox WHERE message_id = ${calleeNotices[0]!.id} ORDER BY channel`).map(r => r.channel)).toEqual(['email', 'slack']);
    expect(await sweepMeetingCalls(sql, { t: due + W })).toEqual({ expired: 0, escalated: 1, ended: 0 });
    expect(await ladderTo()).toEqual([`${CHAIR} 1`, `${CONV2} 2`]);
    expect(await msgsWith(sql, 'meeting_call_overdue_callee')).toHaveLength(1);
    for (let k = 2; k <= 1 + LADDER_HUMAN_NOTICES; k++) expect(await sweepMeetingCalls(sql, { t: due + k * W })).toEqual({ expired: 0, escalated: 1, ended: 0 });
    expect((await ladderTo()).filter(x => x.startsWith('user:'))).toEqual(['user:h 3', 'user:h2 3', 'user:h 4', 'user:h2 4', 'user:h 5', 'user:h2 5']);
    expect(await sweepMeetingCalls(sql, { t: due + 10 * W })).toEqual({ expired: 0, escalated: 0, ended: 0 });
    const [ended] = await listCalls(sql, a);
    expect([ended!.status, ended!.escalation_level, ended!.ladder_ended]).toEqual(['expired', 5, true]);
    const b = await meeting(sql, t, { urgent, deadline: t + 10 * 3_600_000, topic: 'second' });
    await postTurn(sql, { meeting_id: b, from_agent: CHAIR, text: 'Y?', to: [Y], ts: t + 100 });
    await sweepMeetingCalls(sql, { t: due });
    const [yc] = await listCalls(sql, b);
    await postTurn(sql, { meeting_id: b, from_agent: CHAIR, text: 'I will decide without Y', ts: due + 1000 });
    const [stopped] = await sql<Array<{ ladder_next_at: string | null; ladder_stopped_by: string | null; state: string }>>`SELECT ladder_next_at, ladder_stopped_by, state FROM meeting_calls WHERE id = ${yc!.id}`;
    expect([stopped!.ladder_next_at, stopped!.ladder_stopped_by, stopped!.state]).toEqual([null, CHAIR, 'expired']);
    expect((await sweepMeetingCalls(sql, { t: due + W })).escalated).toBe(0 + (await listCalls(sql, a)).filter(c => false).length);
    await postTurn(sql, { meeting_id: b, from_agent: Y, text: 'here', ts: due + 2000 });
    const yWakes = (await listWakeIntents(sql, { org_id: ORG })).filter(i => i.source_kind === 'meeting_call' && i.source_id === yc!.id);
    expect(new Set(yWakes.map(i => i.state))).toEqual(new Set(['expired']));
  });

  test('deadline — the chair is notified once before it · an urgent meeting closes at the deadline (escalated) and escalates · the ordinary-meeting deadline sweep does not touch an urgent meeting', async () => {
    const sql = await fresh();
    const t = now();
    const rep = await urgentReport(sql, t, [Z]);
    const normal = await meeting(sql, t, { deadline: t + 60 * 60_000, topic: 'normal' });
    const urgent = await meeting(sql, t, {
      deadline: t + 20 * 60_000, topic: 'urgent', participants: [{ agent_id: X, criticality: 'required' }],
      urgent: { reason: 'contain the leak', ref: `urgent_report:${rep.id}`, report_id: rep.id },
    });
    expect(await sweepMeetingDeadlines(sql, { t: t + 15 * 60_000 - 1 })).toEqual({ noticed: 0, closed: 0 });
    expect(await sweepMeetingDeadlines(sql, { t: t + 15 * 60_000 })).toEqual({ noticed: 1, closed: 0 });   // urgent: a quarter of 20 minutes = 5 minutes before
    expect(await sweepMeetingDeadlines(sql, { t: t + 50 * 60_000 })).toEqual({ noticed: 1, closed: 1 });   // ordinary: 10 minutes before · the urgent one is closed, its deadline having passed
    const notices = await msgsWith(sql, 'meeting_deadline_notice');
    expect(notices.map(m => [(m.payload['meeting_deadline_notice'] as { meeting_id: string }).meeting_id, m.to_agent, m.speech_act])).toEqual([
      [urgent, CHAIR, 'ESCALATE'], [normal, CHAIR, 'INFORM'],
    ]);
    expect((await listWakeIntents(sql, { org_id: ORG, agent_id: CHAIR })).filter(i => i.source_kind === 'meeting').map(i => i.dedupe_key)).toEqual([`escalation:meeting:${urgent}:deadline_soon`]);
    expect(await sweepMeetingDeadlines(sql, { t: t + 55 * 60_000 })).toEqual({ noticed: 0, closed: 0 });
    const u = (await getMeeting(sql, urgent))!;
    expect([u.state, u.outcome]).toEqual(['closed', 'escalated']);
    const [closed] = await sql<Array<{ actor: string; meta_json: Record<string, unknown> }>>`SELECT actor, meta_json FROM audit_log WHERE op = 'MEETING_CLOSED' AND target_id = ${urgent}`;
    expect(closed!.meta_json).toMatchObject({ outcome: 'escalated', closed_by_sweep: true, urgent: { reason: 'contain the leak', ref: `urgent_report:${rep.id}` } });
    const esc = await msgsWith(sql, 'meeting_deadline_escalation');
    expect(esc.map(m => m.to_agent).sort()).toEqual([CONV2, 'user:h', 'user:h2']);
    expect((await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM jobs WHERE kind = 'generate_minutes' AND payload->>'meeting_id' = ${urgent}`)[0]!.n).toBe(1);
    const u2 = await meeting(sql, t, { deadline: t + 2_000, topic: 'urgent2', participants: [{ agent_id: X, criticality: 'required' }],
      urgent: { reason: 'again', ref: `urgent_report:${rep.id}`, report_id: rep.id } });
    expect(await sweepDueMeetings(sql, { nowTs: t + 3_600_000 })).toBe(1);
    expect([(await getMeeting(sql, normal))!.state, (await getMeeting(sql, u2))!.state]).toEqual(['closed', 'in_session']);
  });
});

describe('deadline record and wake cleanup', () => {
  test('deadline record and minutes — participants who spoke · optional non-responders · open calls · deadline · whether the sweep closed it', async () => {
    const sql = await fresh();
    const t = now();
    const mid = await meeting(sql, t, { deadline: t + 3_600_000 });
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'Y and Z?', to: [Y, Z], ts: t + 100 });
    await postTurn(sql, { meeting_id: mid, from_agent: Y, text: 'mine', ts: t + 200 });
    expect(await closeMeeting(sql, { meeting_id: mid, outcome: 'decided', actor: CHAIR, ts: t + 300 })).toBe(true);
    expect(await closeMeeting(sql, { meeting_id: mid, outcome: 'decided', actor: CHAIR, ts: t + 400 })).toBe(false);
    const [rec] = await sql<Array<{ meta_json: Record<string, unknown> }>>`SELECT meta_json FROM audit_log WHERE op = 'MEETING_CLOSED' AND target_id = ${mid}`;
    expect(rec!.meta_json).toMatchObject({
      outcome: 'decided', unresponsive_required: [X], responded: [CHAIR, Y], unresponsive_optional: [Z],
      deadline: t + 3_600_000, closed_by_sweep: false,
    });
    expect((rec!.meta_json['open_calls'] as Array<{ callee: string; caller: string; state: string }>).map(c => [c.callee, c.caller, c.state])).toEqual([[Z, CHAIR, 'open']]);
    await makeGenerateMinutesHandler()(sql, { meeting_id: mid });
    const [mem] = await sql<Array<{ compiled_truth: string }>>`SELECT compiled_truth FROM memories WHERE meta_json->>'kind' = 'meeting_minutes' AND meta_json->>'meeting_id' = ${mid}`;
    expect(mem!.compiled_truth).toContain(`open calls (no answer): ${Z} (called by ${CHAIR}`);
    expect(mem!.compiled_truth).toContain(`deadline: ${new Date(t + 3_600_000).toISOString()}`);
  });

  test('wake cleanup — when a participant speaks their urgent invitation expires · when the meeting closes the meeting\'s and the call\'s wakes expire (speech after a claim is consumed)', async () => {
    const sql = await fresh();
    const t = now();
    const rep = await urgentReport(sql, t);
    const mid = await meeting(sql, t, { deadline: t + 3_600_000, participants: [{ agent_id: X, criticality: 'required' }, { agent_id: Y, criticality: 'required' }],
      urgent: { reason: 'contain', ref: `urgent_report:${rep.id}`, report_id: rep.id } });
    const meetingWakes = async () => Object.fromEntries((await listWakeIntents(sql, { org_id: ORG })).filter(i => i.source_kind === 'meeting' && i.source_id === mid).map(i => [i.agent_id, i.state]));
    await claimWakeIntents(sql, { executor: 'harness', org_id: ORG, agent_ids: [X], t: t + 50 });
    await postTurn(sql, { meeting_id: mid, from_agent: X, text: 'here', to: [Y], reply_within: 60_000, ts: t + 100 });
    expect(await meetingWakes()).toEqual({ [X]: 'consumed', [Y]: 'pending' });
    await addParticipant(sql, mid, CONV2, { criticality: 'required', ts: t + 110 });
    expect((await meetingWakes())[CONV2]).toBe('pending');
    await postTurn(sql, { meeting_id: mid, from_agent: CONV2, text: 'joining', ts: t + 120 });
    expect((await meetingWakes())[CONV2]).toBe('expired');
    await sweepMeetingCalls(sql, { t: t + 100 + 60_000 });
    const callKey = (await listCalls(sql, mid))[0]!.id;
    expect((await listWakeIntents(sql, { org_id: ORG })).filter(i => i.source_id === callKey && i.state === 'pending').length).toBeGreaterThan(0);
    await closeMeeting(sql, { meeting_id: mid, outcome: 'decided', actor: CHAIR, ts: t + 200_000 });
    expect(await meetingWakes()).toEqual({ [X]: 'consumed', [Y]: 'expired', [CONV2]: 'expired' });
    expect((await listWakeIntents(sql, { org_id: ORG })).filter(i => i.source_id === callKey && i.state === 'pending')).toEqual([]);
    expect((await respondUrgentReport(sql, { org_id: ORG, actor: CHAIR, actorCaps: ['meeting:convene'], id: rep.id, action: 'take' })).state).toBe('acknowledged');
  });
});

describe('surface', () => {
  test('REST (open, speak, withdraw, hide from the suspected party) · MCP (open, speak, get, withdraw, list)', async () => {
    const sql = await fresh();
    const t = now();
    const rep = await urgentReport(sql, t, [Z]);
    const closedRep = await urgentReport(sql, t);
    await respondUrgentReport(sql, { org_id: ORG, actor: Y, actorCaps: [], id: closedRep.id, action: 'withdraw', note: 'mistake' });
    const { privateKey, publicKey } = await generateTestKeyPair();
    const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const clients: Client[] = [];
    try {
      const tok = async (sub: string, caps = ['meeting:convene', 'messages:send', 'memory:read']) => (await issueToken(sql, { sub, caps, org: ORG, privateKey })).token;
      const call = async (sub: string, method: string, path: string, body?: unknown) => {
        const r = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${await tok(sub)}`, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
        return { status: r.status, body: await r.json() as Record<string, unknown> };
      };
      const open = (body: Record<string, unknown>, sub = CHAIR) => call(sub, 'POST', '/api/meetings', { topic: 'rest', kind: 'decision', participants: [{ agent_id: X, criticality: 'required' }], ...body });
      expect((await open({ urgent: { reason: 'r', source_ref: `urgent_report:${rep.id}` } })).status).toBe(400);
      expect((await open({ urgent: { reason: 'r', source_ref: 'urgent_report:nope' }, timebox_ms: 600_000 })).status).toBe(404);
      expect((await open({ urgent: { reason: 'r', source_ref: `urgent_report:${closedRep.id}` }, timebox_ms: 600_000 })).status).toBe(409);
      expect((await open({ urgent: { reason: 'r', source_ref: `urgent_report:${rep.id}` }, timebox_ms: 600_000 }, Z)).status).toBe(404);
      const ok = await open({ urgent: { reason: 'contain', source_ref: `urgent_report:${rep.id}` }, timebox_ms: 600_000 });
      expect(ok.status).toBe(200);
      const mid = ok.body['id'] as string;
      const m = (await getMeeting(sql, mid))!;
      expect([m.urgent_report_id, m.max_wait, (m.deadline ?? 0) - m.created_at > 590_000]).toEqual([rep.id, URGENT_MEETING_RESPONSE_WINDOW_MS, true]);
      expect((await call(Z, 'GET', `/api/meetings/${mid}`)).status).toBe(404);
      expect(((await call(Z, 'GET', '/api/meetings')).body['rows'] as Array<{ id: string }>).some(r => r.id === mid)).toBe(false);
      expect(((await call(Y, 'GET', '/api/meetings')).body['rows'] as Array<{ id: string; deadline: number; urgent_reason: string }>).find(r => r.id === mid)).toMatchObject({ urgent_reason: 'contain', deadline: m.deadline });
      await call(CHAIR, 'POST', `/api/meetings/${mid}/participants`, { agent_id: Y });
      await call(CHAIR, 'POST', `/api/meetings/${mid}/participants`, { agent_id: CONV2 });
      const turn = await call(CHAIR, 'POST', `/api/meetings/${mid}/turns`, { text: 'X or Y?', any_of: [X, Y], reply_within: 120_000 });
      expect(turn.status).toBe(200);
      const calls = turn.body['calls'] as Array<{ to: string; call_id: string; any_of: string }>;
      expect(calls.map(c => c.to)).toEqual([X, Y]);
      expect((await call(CHAIR, 'POST', `/api/meetings/${mid}/turns`, { text: 'x', any_of: 'nope' })).status).toBe(400);
      const wd = await call(CHAIR, 'POST', `/api/meetings/${mid}/calls/${calls[0]!.call_id}/withdraw`, { note: 'not needed', reassign_to: CONV2 });
      expect(wd.status).toBe(200);
      expect((wd.body['cancelled'] as string[]).length).toBe(2);
      const connect = async (sub: string) => {
        const server = await buildMcpServer({ sql, apiToken: await tok(sub), userId: ORG, publicKey });
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'mc', version: '0' });
        await client.connect(ct); clients.push(client);
        return async (name: string, args: Record<string, unknown>) => {
          const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
          if (r.isError) throw new Error(r.content[0]!.text);
          return JSON.parse(r.content[0]!.text) as Record<string, unknown>;
        };
      };
      const chair = await connect(CHAIR), z = await connect(Z);
      await expect(chair('meeting.open', { topic: 'mcp', kind: 'decision', urgent: { reason: 'r', source_ref: `urgent_report:${rep.id}` } })).rejects.toThrow(/needs a timebox/);
      const { id: mcpMid } = await chair('meeting.open', { topic: 'mcp', kind: 'decision', timebox_ms: 900_000,
        participants: [{ agent_id: X, criticality: 'required' }, { agent_id: Y }], urgent: { reason: 'r', source_ref: `urgent_report:${rep.id}` } }) as { id: string };
      const t2 = await chair('meeting.turn', { meeting_id: mcpMid, text: 'X or Y?', any_of: [X, Y], reply_within: 60_000 }) as { calls: Array<{ call_id: string }> };
      expect(t2.calls.length).toBe(2);
      const got = await chair('meeting.get', { meeting_id: mcpMid }) as { calls: Array<{ to_agent: string; status: string; any_of: string | null; reply_by: number }> };
      expect(got.calls.map(c => [c.to_agent, c.status, c.any_of != null])).toEqual([[X, 'open', true], [Y, 'open', true]]);
      await expect(z('meeting.get', { meeting_id: mcpMid })).rejects.toThrow(/meeting not found/);
      const zList = await z('meeting.list', {}) as { meetings: Array<{ id: string }> };
      expect(zList.meetings.some(x => x.id === mcpMid)).toBe(false);
      const list = await chair('meeting.list', {}) as { meetings: Array<{ id: string; deadline: number | null; urgent_reason: string | null }> };
      expect(list.meetings.find(x => x.id === mcpMid)).toMatchObject({ urgent_reason: 'r' });
      expect(list.meetings.find(x => x.id === mcpMid)!.deadline).not.toBeNull();
      const w2 = await chair('meeting.withdraw_call', { meeting_id: mcpMid, call_id: t2.calls[0]!.call_id, note: 'resolved' }) as { cancelled: string[] };
      expect(w2.cancelled.length).toBe(2);
    } finally {
      for (const c of clients) await c.close();
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    }
  }, 30_000);
});

describe('minutes additions', () => {
  test('decision text — required when decided (REST, MCP) · first in the minutes · kept in the deadline record · says why when absent · speech and non-response lines', async () => {
    const sql = await fresh();
    const t = now();
    expect(() => requireCloseSummary('decided', '  ')).toThrow(/summary required when the outcome is decided/);
    expect(() => requireCloseSummary('decided', 'x'.repeat(4001))).toThrow(/longer than 4000/);
    expect(requireCloseSummary('findings_captured', undefined)).toBeUndefined();
    expect(requireCloseSummary('decided', ' Go with A. ')).toBe('Go with A.');
    const minutesOf = async (mid: string): Promise<string> =>
      (await sql<Array<{ compiled_truth: string }>>`SELECT compiled_truth FROM memories WHERE meta_json->>'kind' = 'meeting_minutes' AND meta_json->>'meeting_id' = ${mid}`)[0]!.compiled_truth;
    const mid = await meeting(sql, t, { participants: [{ agent_id: X, criticality: 'required' }, { agent_id: Y }] });
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'A or B?', ts: t + 100 });
    await postTurn(sql, { meeting_id: mid, from_agent: X, text: 'A is safer', ts: t + 200 });
    const summary = 'Go with A: it keeps writes reversible. Revisit after the next report.';
    await closeMeeting(sql, { meeting_id: mid, outcome: 'decided', actor: CHAIR, summary, ts: t + 300 });
    expect((await getMeeting(sql, mid))!.close_summary).toBe(summary);
    const [rec] = await sql<Array<{ meta_json: Record<string, unknown> }>>`SELECT meta_json FROM audit_log WHERE op = 'MEETING_CLOSED' AND target_id = ${mid}`;
    expect(rec!.meta_json['summary']).toBe(summary);
    await makeGenerateMinutesHandler()(sql, { meeting_id: mid, decided_belief_ids: ['belief-1'] });
    const lines = (await minutesOf(mid)).split('\n');
    expect(lines.slice(0, 6)).toEqual([
      '# Meeting minutes — what to do', `kind: decision · chair: ${CHAIR} · outcome: decided`, '', '## Conclusion', summary, '',
    ]);
    expect(lines).toContain(`spoke: ${X}, ${CHAIR}`);
    expect(lines).toContain(`no response (optional): ${Y}`);
    expect(lines).toContain('decided beliefs: belief-1');
    expect(lines.indexOf('## Conclusion')).toBeLessThan(lines.indexOf('## Transcript'));
    const stale = await meeting(sql, t, { deadline: t + 1000, topic: 'stale' });
    await sweepDueMeetings(sql, { nowTs: t + 2000 });
    await makeGenerateMinutesHandler()(sql, { meeting_id: stale });
    expect(await minutesOf(stale)).toContain('## Conclusion\n(none recorded — the sweep closed the meeting at its deadline; the chair did not close it)');
    const { privateKey, publicKey } = await generateTestKeyPair();
    const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    let client: Client | null = null;
    try {
      const tok = (await issueToken(sql, { sub: CHAIR, caps: ['meeting:convene', 'messages:send', 'memory:read'], org: ORG, privateKey })).token;
      const closeRest = async (id: string, body: Record<string, unknown>) => fetch(`${base}/api/meetings/${id}/close`, {
        method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const r1 = await meeting(sql, t, { topic: 'rest close' });
      const bad = await closeRest(r1, { outcome: 'decided' });
      expect([bad.status, ((await bad.json()) as { error: string }).error]).toEqual([400, expect.stringMatching(/summary required/)]);
      expect((await getMeeting(sql, r1))!.state).toBe('in_session');
      expect((await closeRest(r1, { outcome: 'decided', summary: 'Ship it.' })).status).toBe(200);
      expect((await getMeeting(sql, r1))!.close_summary).toBe('Ship it.');
      const r2 = await meeting(sql, t, { topic: 'rest findings' });
      expect((await closeRest(r2, { outcome: 'findings_captured' })).status).toBe(200);
      const server = await buildMcpServer({ sql, apiToken: tok, userId: ORG, publicKey });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      client = new Client({ name: 'mc13', version: '0' });
      await client.connect(ct);
      const m1 = await meeting(sql, t, { topic: 'mcp close' });
      const no = (await client.callTool({ name: 'meeting.close', arguments: { meeting_id: m1, outcome: 'decided' } })) as { content: Array<{ text: string }>; isError?: boolean };
      expect([no.isError, no.content[0]!.text]).toEqual([true, expect.stringMatching(/summary required/)]);
      const yes = (await client.callTool({ name: 'meeting.close', arguments: { meeting_id: m1, outcome: 'decided', summary: 'Do B.' } })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(yes.isError ?? false).toBe(false);
      expect((await getMeeting(sql, m1))!.close_summary).toBe('Do B.');
    } finally {
      if (client) await client.close();
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    }
  }, 30_000);
});
