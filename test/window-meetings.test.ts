import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { sendMessage } from '../src/messages.ts';
import {
  createMeeting, closeMeeting, postTurn, getTurns, listMeetings, listCalls, withdrawCall, sweepMeetingCalls,
  meetingsWaitingOn, adjournMeeting, parkForQuorum,
  MEETING_LIST_STATES, MEETING_LIST_CLOSED_MAX, MEETING_RESPONSE_WINDOW_DEFAULT_MS,
} from '../src/meetings.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:wm', OTHER = 'org:wm-other';
const CHAIR = 'agent:chair', X = 'agent:x', Y = 'agent:y', Z = 'agent:z', S = 'agent:s';
async function fresh(): Promise<DB> {
  const sql = await openTestDb();
  await seedOrg(sql, ORG, [CHAIR, X, Y, Z, S]);
  await seedOrg(sql, OTHER, ['agent:o']);
  return sql;
}
type Msg = { id: string; to_agent: string; from_agent: string; speech_act: string; subject: string | null; payload: Record<string, unknown> };
const msgsWith = async (sql: DB, key: string): Promise<Msg[]> =>
  [...await sql<Msg[]>`SELECT id, to_agent, from_agent, speech_act, subject, payload FROM messages WHERE payload ? ${key} ORDER BY ts, to_agent`];
const iso = (ms: number): string => new Date(ms).toISOString();
const sync = (topic: string, ts: number, extra: Partial<Parameters<typeof createMeeting>[1]> = {}) =>
  ({ org_id: ORG, topic, kind: 'sync' as const, convener: CHAIR, ts, ...extra });

describe('order of the list', () => {
  test('closed meetings are ordered by closing time — a meeting open for a long time and just closed comes first · closed_at · window and note', async () => {
    const sql = await fresh();
    const t0 = now() - 3_600_000;
    const long = await createMeeting(sql, { ...sync('long one', t0), kind: 'decision' });
    const short: string[] = [];
    for (let i = 0; i < 12; i++) {
      const id = await createMeeting(sql, sync(`short ${i}`, t0 + 1000 * (i + 1)));
      await closeMeeting(sql, { meeting_id: id, outcome: 'findings_captured', actor: CHAIR, ts: t0 + 1000 * (i + 1) + 500 });
      short.push(id);
    }
    await closeMeeting(sql, { meeting_id: long, outcome: 'decided', actor: CHAIR, summary: 'settled', ts: t0 + 60_000 });
    const page = await listMeetings(sql, { org_id: ORG, closed_limit: 10 });
    // Ordered by opening time, long would be the oldest and outside the window (10 items).
    expect(page.rows.map(r => r.id)).toEqual([long, ...[...short].reverse().slice(0, 9)]);
    expect(page.rows[0]!.closed_at).toBe(t0 + 60_000);
    expect([page.omitted_closed, page.open_count, page.closed_total, page.next_before]).toEqual([3, 0, 13, page.rows[9]!.id]);
    expect(page.window).toEqual({ shown: 10, total: 13, omitted: 3, more: true, limit: 10, order: 'not closed first, newest first; then closed, most recently closed first' });
    expect(page.note).toBe(`showing 10 of 13 meetings (not closed first, newest first; then closed, most recently closed first) — 3 not shown; only closed meetings are cut — for older ones pass before="${page.next_before}"`);
  });

  test('the same time is broken by id — transcript · open meetings · closed meetings', async () => {
    const sql = await fresh();
    const t = now() - 60_000;
    const mid = await createMeeting(sql, sync('tie', t, { kind: 'discussion', participants: [{ agent_id: X }] }));
    // Turns left by two processes in the same ms — insertion order and id order deliberately disagree.
    for (const [id, from] of [['turn-z', X], ['turn-a', CHAIR], ['turn-m', X]] as const) {
      await sql`INSERT INTO messages (id, ts, from_agent, to_agent, speech_act, payload, scope, org_id, meeting_id)
                VALUES (${id}, ${t + 100}, ${from}, ${mid}, 'INFORM', ${sql.json({ body: id } as never)}, ${`meeting:${mid}`}, ${ORG}, ${mid})`;
    }
    expect((await getTurns(sql, mid)).map(r => r.id)).toEqual(['turn-a', 'turn-m', 'turn-z']);

    const a = await createMeeting(sql, sync('same ms 1', t + 1000));
    const b = await createMeeting(sql, sync('same ms 2', t + 1000));
    const sameMs = [a, b].sort().reverse();
    expect((await listMeetings(sql, { org_id: ORG, closed_limit: 0, state: 'open' })).rows.map(r => r.id)).toEqual([...sameMs, mid]);
    await closeMeeting(sql, { meeting_id: b, outcome: 'dropped', actor: CHAIR, ts: t + 2000 });
    await closeMeeting(sql, { meeting_id: a, outcome: 'dropped', actor: CHAIR, ts: t + 2000 });
    expect((await listMeetings(sql, { org_id: ORG, closed_limit: 10, state: 'closed' })).rows.map(r => r.id)).toEqual(sameMs);
  });

  test('the call-deadline sweep, when a limit applies, starts with the one overdue longest', async () => {
    const sql = await fresh();
    const t = now() - 3_600_000;
    const mid = await createMeeting(sql, sync('due order', t, { kind: 'discussion', participants: [{ agent_id: X }, { agent_id: Y }] }));
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'Y?', to: [Y], reply_within: 120_000, ts: t + 100 });   // created first but its deadline is later
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'X?', to: [X], reply_within: 30_000, ts: t + 200 });
    expect(await sweepMeetingCalls(sql, { t: t + 200_000, limit: 1 })).toEqual({ expired: 1, escalated: 0, ended: 0 });
    expect(Object.fromEntries((await listCalls(sql, mid)).map(c => [c.to_agent, c.status]))).toEqual({ [X]: 'expired', [Y]: 'open' });
  });
});

describe('state filter · continuing · hiding is done in SQL', () => {
  test('state — open is everything not closed · one stored state · closed comes with a limit · an unknown value is refused (not answered with an empty list)', async () => {
    const sql = await fresh();
    const t = now() - 60_000;
    const live = await createMeeting(sql, sync('live', t));
    const parked = await createMeeting(sql, sync('parked', t + 1));
    await parkForQuorum(sql, parked, t + 2);
    const paused = await createMeeting(sql, sync('paused', t + 3));
    await adjournMeeting(sql, paused, { ts: t + 4 });
    const done: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = await createMeeting(sql, sync(`done ${i}`, t + 10 + i));
      await closeMeeting(sql, { meeting_id: id, outcome: 'decided', actor: CHAIR, ts: t + 20 + i });
      done.push(id);
    }
    const ids = async (state: (typeof MEETING_LIST_STATES)[number]) => (await listMeetings(sql, { org_id: ORG, closed_limit: 2, state })).rows.map(r => r.id);
    expect(await ids('open')).toEqual([paused, parked, live]);
    expect(await ids('awaiting')).toEqual([parked]);
    expect(await ids('adjourned')).toEqual([paused]);
    expect(await ids('in_session')).toEqual([live]);
    expect(await ids('scheduled')).toEqual([]);
    const hist = await listMeetings(sql, { org_id: ORG, closed_limit: 2, state: 'closed' });
    expect(hist.rows.map(r => r.id)).toEqual([done[4]!, done[3]!]);
    expect([hist.omitted_closed, hist.window.total, hist.window.omitted, hist.state, hist.open_count]).toEqual([3, 5, 3, 'closed', 0]);
    expect(hist.note).toBe(`showing 2 of 5 closed meetings (most recently closed first) — 3 not shown; for older ones pass before="${done[3]}"`);
    const openOnly = await listMeetings(sql, { org_id: ORG, closed_limit: 2, state: 'open' });
    expect([openOnly.omitted_closed, openOnly.window.more, openOnly.window.total, openOnly.state]).toEqual([0, false, 3, 'open']);
    expect(openOnly.note).toBe('3 meetings not closed (all shown · newest first)');
    await expect(listMeetings(sql, { org_id: ORG, closed_limit: 2, state: 'active' as never }))
      .rejects.toThrow(/unknown state 'active' — one of: open, in_session, awaiting, adjourned, scheduled, closed/);
  });

  test('before — closed meetings are read once each to the end · the count of the next page covers only meetings closed earlier · at the end next_before=null · a bad cursor is refused · the limit is reported', async () => {
    const sql = await fresh();
    const t = now() - 60_000;
    const open = await createMeeting(sql, sync('still open', t));
    const closed: string[] = [];
    for (let i = 0; i < 9; i++) {
      const id = await createMeeting(sql, sync(`c ${i}`, t + 10 + i));
      await closeMeeting(sql, { meeting_id: id, outcome: 'decided', actor: CHAIR, ts: t + 100 + i });
      closed.push(id);
    }
    const newest = [...closed].reverse();
    const p1 = await listMeetings(sql, { org_id: ORG, closed_limit: 4 });
    expect(p1.rows.map(r => r.id)).toEqual([open, ...newest.slice(0, 4)]);
    expect([p1.next_before, p1.window.shown, p1.window.total, p1.window.omitted]).toEqual([newest[3]!, 5, 10, 5]);
    const p2 = await listMeetings(sql, { org_id: ORG, closed_limit: 4, before: p1.next_before! });
    expect(p2.rows.map(r => r.id)).toEqual(newest.slice(4, 8));
    expect([p2.window.total, p2.omitted_closed, p2.open_count, p2.before, p2.next_before]).toEqual([5, 1, 0, newest[3]!, newest[7]!]);
    expect(p2.window.order).toBe(`most recently closed first, closed before ${newest[3]}`);
    const p3 = await listMeetings(sql, { org_id: ORG, closed_limit: 4, before: p2.next_before! });
    expect(p3.rows.map(r => r.id)).toEqual(newest.slice(8));
    expect([p3.next_before, p3.window.more, p3.omitted_closed]).toEqual([null, false, 0]);
    expect(new Set([...p1.rows, ...p2.rows, ...p3.rows].map(r => r.id)).size).toBe(10);

    await expect(listMeetings(sql, { org_id: ORG, closed_limit: 4, before: open })).rejects.toThrow(/is not a closed meeting in this org/);
    await expect(listMeetings(sql, { org_id: OTHER, closed_limit: 4, before: newest[0]! })).rejects.toThrow(/is not a closed meeting in this org/);
    await expect(listMeetings(sql, { org_id: ORG, closed_limit: 4, state: 'in_session', before: newest[0]! })).rejects.toThrow(/before pages through closed meetings/);
    const big = await listMeetings(sql, { org_id: ORG, closed_limit: 500 });
    expect(big.window.limit).toBe(MEETING_LIST_CLOSED_MAX);
    const none = await listMeetings(sql, { org_id: ORG, closed_limit: 0 });
    expect([none.rows.length, none.omitted_closed, none.next_before]).toEqual([1, 9, null]);
    expect(none.note).toContain('only closed meetings are cut — pass a limit above 0 to see them');
  });

  test('hiding is in SQL — a suspect sees neither the row nor the count, and the limit is still filled', async () => {
    const sql = await fresh();
    const t = now() - 60_000;
    await sql`INSERT INTO urgent_reports (id, org_id, reason, reporters, suspects, state, created_at, updated_at)
              VALUES ('rep-wm', ${ORG}, 'a control failed', ${[X]}, ${[S]}, 'reported', ${t}, ${t})`;
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const id = await createMeeting(sql, sync(`h ${i}`, t + i));
      await closeMeeting(sql, { meeting_id: id, outcome: 'decided', actor: CHAIR, ts: t + 100 + i });
      ids.push(id);
    }
    await sql`UPDATE meetings SET urgent_report_id = 'rep-wm' WHERE id = ANY(${[ids[2]!, ids[3]!]})`;
    const forS = await listMeetings(sql, { org_id: ORG, closed_limit: 2, viewer: S });
    expect(forS.rows.map(r => r.id)).toEqual([ids[1]!, ids[0]!]);
    expect([forS.omitted_closed, forS.window.total, forS.next_before]).toEqual([0, 2, null]);
    const forX = await listMeetings(sql, { org_id: ORG, closed_limit: 2, viewer: X });
    expect(forX.rows.map(r => r.id)).toEqual([ids[3]!, ids[2]!]);
    expect(forX.omitted_closed).toBe(2);
    await expect(listMeetings(sql, { org_id: ORG, closed_limit: 2, viewer: S, before: ids[3]! })).rejects.toThrow(/is not a closed meeting in this org/);
  });
});

describe('meetings awaiting me', () => {
  test('required invite · open call — shown even when 25 unread items are ahead of it in the inbox · not optional and not the convener · drops out after speaking', async () => {
    const sql = await fresh();
    const t = now() - 600_000;
    for (let i = 0; i < 25; i++) {
      await sendMessage(sql, { from_agent: Y, to_agent: X, speech_act: 'INFORM', scope: 'work', subject: `backlog ${i}`, org_id: ORG, ts: t + i });
    }
    const a = await createMeeting(sql, { org_id: ORG, topic: 'needs X', kind: 'decision', convener: CHAIR,
      participants: [{ agent_id: X, criticality: 'required' }, { agent_id: Y }], ts: t + 1000 });
    const b = await createMeeting(sql, sync('X optional', t + 2000, { participants: [{ agent_id: X }] }));
    await createMeeting(sql, { ...sync('X convenes', t + 2500), convener: X });                       // convener = chair (required) — not awaiting
    const turn = await postTurn(sql, { meeting_id: b, from_agent: CHAIR, text: 'X, your view?', to: [X], ts: t + 3000 });
    let w = await meetingsWaitingOn(sql, { org_id: ORG, agent_id: X });
    expect(w.invites.map(i => [i.meeting_id, i.role, i.meeting_state])).toEqual([[a, 'participant', 'in_session']]);
    expect(w.invites[0]!.respond_by).toBe(t + 1000 + MEETING_RESPONSE_WINDOW_DEFAULT_MS);
    expect(w.calls.map(c => [c.meeting_id, c.caller, c.state, c.call_id, c.others])).toEqual([[b, CHAIR, 'open', turn.calls![0]!.call_id!, []]]);
    expect([w.total, w.invites_window.total, w.calls_window.total, w.overdue_calls]).toEqual([2, 1, 1, 0]);
    expect(w.note).toBe('Waiting on you: 1 unanswered required invitation; 1 open call to you. Read the meeting with meeting.get and answer by speaking in it with meeting.turn.');
    expect((await meetingsWaitingOn(sql, { org_id: ORG, agent_id: Y })).total).toBe(0);
    await postTurn(sql, { meeting_id: a, from_agent: X, text: 'here', ts: t + 4000 });
    await postTurn(sql, { meeting_id: b, from_agent: X, text: 'my view', ts: t + 5000 });
    w = await meetingsWaitingOn(sql, { org_id: ORG, agent_id: X });
    expect([w.total, w.invites.length, w.calls.length]).toEqual([0, 0, 0]);
    expect(w.note).toBe('Nothing in a meeting is waiting on you: no unanswered required invitation and no open call.');
  });

  test('a bundle · calls past their deadline first · withdrawn calls and closed meetings drop out', async () => {
    const sql = await fresh();
    const t = now() - 3_600_000;
    const mid = await createMeeting(sql, sync('slow', t, { kind: 'discussion', max_wait: 60_000, participants: [{ agent_id: X }, { agent_id: Y }, { agent_id: Z }] }));
    const g = await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'X or Y?', any_of: [X, Y], ts: t + 100 });
    const solo = await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'X again', to: [X], reply_within: 3_600_000, ts: t + 200 });
    await sweepMeetingCalls(sql, { t: t + 100 + 60_000 + 1 });
    const gx = g.calls!.find(c => c.to === X)!.call_id!;
    let w = await meetingsWaitingOn(sql, { org_id: ORG, agent_id: X });
    expect(w.calls.map(c => [c.call_id, c.state, c.others])).toEqual([[gx, 'expired', [Y]], [solo.calls![0]!.call_id!, 'open', []]]);
    expect([w.overdue_calls, w.calls_window.total]).toEqual([1, 2]);
    expect(w.note).toContain('2 open calls to you (1 past the reply-by time)');
    await withdrawCall(sql, { meeting_id: mid, call_id: solo.calls![0]!.call_id!, actor: CHAIR, note: 'settled', t: t + 70_000 });
    w = await meetingsWaitingOn(sql, { org_id: ORG, agent_id: X });
    expect(w.calls.map(c => c.call_id)).toEqual([gx]);
    await closeMeeting(sql, { meeting_id: mid, outcome: 'findings_captured', actor: CHAIR, ts: t + 80_000 });
    expect((await meetingsWaitingOn(sql, { org_id: ORG, agent_id: X })).total).toBe(0);
  });

  test('urgent meetings first · the limit reports the count left out by the window · narrowed by org · there are no hidden meetings', async () => {
    const sql = await fresh();
    await seedOrg(sql, OTHER, [X, CHAIR]);
    const t = now() - 600_000;
    const normal = await createMeeting(sql, { ...sync('normal', t), kind: 'decision', participants: [{ agent_id: X, criticality: 'required' }] });
    const urgent = await createMeeting(sql, { ...sync('urgent', t + 1000), kind: 'decision', participants: [{ agent_id: X, criticality: 'required' }],
      urgent: { reason: 'a control failed', ref: 'task:t-1' }, deadline: now() + 3_600_000 });
    const elsewhere = await createMeeting(sql, { ...sync('other org', t + 2000), org_id: OTHER, participants: [{ agent_id: X, criticality: 'required' }] });
    const w = await meetingsWaitingOn(sql, { org_id: ORG, agent_id: X });
    expect(w.invites.map(i => i.meeting_id)).toEqual([urgent, normal]);
    expect(w.invites[0]!.urgent_reason).toBe('a control failed');
    const capped = await meetingsWaitingOn(sql, { org_id: ORG, agent_id: X, limit: 1 });
    expect(capped.invites.map(i => i.meeting_id)).toEqual([urgent]);
    expect(capped.invites_window).toEqual({ shown: 1, total: 2, omitted: 1, more: true, limit: 1, order: 'urgent first, then oldest invitation first' });
    expect(capped.total).toBe(2);
    expect(capped.note).toContain('showing 1 of 2 unanswered required invitations (urgent first, then oldest invitation first) — 1 not shown');
    expect((await meetingsWaitingOn(sql, { org_id: null, agent_id: X })).invites.map(i => i.meeting_id)).toEqual([urgent, normal, elsewhere]);
    // The grounding report of that meeting later named X as a suspect — as in the list, X is not visible here either.
    await sql`INSERT INTO urgent_reports (id, org_id, reason, reporters, suspects, state, created_at, updated_at)
              VALUES ('rep-wm2', ${ORG}, 'r', ${[Y]}, ${[X]}, 'reported', ${t}, ${t})`;
    await sql`UPDATE meetings SET urgent_report_id = 'rep-wm2' WHERE id = ${normal}`;
    expect((await meetingsWaitingOn(sql, { org_id: ORG, agent_id: X })).invites.map(i => i.meeting_id)).toEqual([urgent]);
  });

  test('an invite to an urgent meeting carries that it is urgent · reason and grounds · deadline · a normal meeting is unchanged · with a deadline, that time', async () => {
    const sql = await fresh();
    const t = now() - 60_000;
    const deadline = now() + 3_600_000;
    const u = await createMeeting(sql, { ...sync('contain', t), kind: 'decision', participants: [{ agent_id: X, criticality: 'required' }],
      urgent: { reason: 'a control failed', ref: 'task:t-9' }, deadline });
    const plain = await createMeeting(sql, sync('plain', t + 1, { participants: [{ agent_id: X, criticality: 'required' }] }));
    const boxed = await createMeeting(sql, sync('timeboxed', t + 2, { participants: [{ agent_id: X }], deadline }));
    const invite = async (mid: string) => (await sql<Msg[]>`
      SELECT id, to_agent, from_agent, speech_act, subject, payload FROM messages
       WHERE payload->'meeting_invite'->>'meeting_id' = ${mid} AND to_agent = ${X}`)[0]!;
    const ui = await invite(u);
    expect(ui.subject).toBe('Urgent meeting invitation: contain');
    const ub = String(ui.payload['body']);
    expect(ub).toContain(`${CHAIR} opened an URGENT decision meeting`);
    expect(ub).toContain('URGENT — why: a control failed (evidence task:t-9).');
    expect(ub).toContain(`Closes at ${iso(deadline)} — if the chair has not closed it by then, it is closed as escalated, not as a decision.`);
    expect(ub).toContain('Response window: 10 min');
    const pi = await invite(plain);
    expect(pi.subject).toBe('Meeting invitation: plain');
    expect(String(pi.payload['body'])).not.toContain('URGENT');
    expect(String(pi.payload['body'])).not.toContain('Closes at');
    expect(String((await invite(boxed)).payload['body'])).toContain(`Closes at ${iso(deadline)}.`);
  });
});

describe('withdrawn call', () => {
  test('the reason goes to the recipient (all of a bundle) and, if someone else withdrew it, to the caller · the call row has who · when · why', async () => {
    const sql = await fresh();
    const t = now() - 60_000;
    const mid = await createMeeting(sql, { ...sync('plan', t), kind: 'decision', participants: [{ agent_id: X }, { agent_id: Y }, { agent_id: Z }] });
    const turn = await postTurn(sql, { meeting_id: mid, from_agent: X, text: 'Y or Z?', any_of: [Y, Z], ts: t + 100 });
    const w = await withdrawCall(sql, { meeting_id: mid, call_id: turn.calls![0]!.call_id!, actor: CHAIR, note: 'answered in the earlier meeting', t: t + 200 });
    expect([...w.notified].sort()).toEqual([X, Y, Z]);
    const notes = await msgsWith(sql, 'meeting_call_withdrawn');
    expect(notes.map(m => [m.to_agent, m.from_agent, m.speech_act, m.subject])).toEqual([
      [X, CHAIR, 'INFORM', 'Call withdrawn: plan'], [Y, CHAIR, 'INFORM', 'Call withdrawn: plan'], [Z, CHAIR, 'INFORM', 'Call withdrawn: plan'],
    ]);
    const toY = String(notes.find(m => m.to_agent === Y)!.payload['body']);
    expect(toY).toContain(`${CHAIR} withdrew ${X}'s call to you in meeting ${mid} (plan) — it was a call to any one of ${Y}, ${Z} and is withdrawn for all of you. You no longer need to answer it.`);
    expect(toY).toContain('Why: answered in the earlier meeting');
    expect(String(notes.find(m => m.to_agent === X)!.payload['body'])).toContain(`${CHAIR} withdrew your call to ${Y}, ${Z} in meeting ${mid}`);
    expect(notes[0]!.payload['meeting_call_withdrawn']).toMatchObject({ meeting_id: mid, withdrawn_by: CHAIR, call_ids: w.cancelled });
    const rows = (await listCalls(sql, mid)).map(c => [c.to_agent, c.status, c.cancelled_by, c.cancelled_at, c.cancel_note] as const);
    expect([...rows].sort((p, q) => String(p[0]).localeCompare(String(q[0])))).toEqual([
      [Y, 'cancelled', CHAIR, t + 200, 'answered in the earlier meeting'],
      [Z, 'cancelled', CHAIR, t + 200, 'answered in the earlier meeting'],
    ]);
  });

  test('if the caller withdraws it directly, nothing is sent to themselves · the reassigned recipient is told the new call requires an answer · the field of a call not withdrawn is null', async () => {
    const sql = await fresh();
    const t = now() - 60_000;
    const mid = await createMeeting(sql, sync('route', t, { kind: 'decision', participants: [{ agent_id: X }, { agent_id: Y }, { agent_id: Z }] }));
    const turn = await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'Y or Z?', any_of: [Y, Z], ts: t + 100 });
    const w = await withdrawCall(sql, { meeting_id: mid, call_id: turn.calls![0]!.call_id!, actor: CHAIR, note: 'Z owns this', reassign_to: Z, t: t + 200 });
    expect([...w.notified].sort()).toEqual([Y, Z]);
    const notes = await msgsWith(sql, 'meeting_call_withdrawn');
    const toZ = String(notes.find(m => m.to_agent === Z)!.payload['body']);
    expect(toZ).toContain(`${CHAIR} withdrew their call to you in meeting ${mid}`);
    expect(toZ).toContain(`It was reassigned to you as a new call (${w.replacement}) — that one does need your answer.`);
    expect(String(notes.find(m => m.to_agent === Y)!.payload['body'])).toContain(`It was reassigned to ${Z} (call ${w.replacement}).`);
    const fresh2 = (await listCalls(sql, mid)).find(c => c.id === w.replacement)!;
    expect([fresh2.status, fresh2.cancelled_by, fresh2.cancelled_at, fresh2.cancel_note]).toEqual(['open', null, null, null]);
  });
});

describe('sentence for a call with no answer', () => {
  test('normal meeting — one person: has not answered · a bundle: None of … answered', async () => {
    const sql = await fresh();
    const t = now() - 3_600_000;
    const mid = await createMeeting(sql, sync('q', t, { kind: 'decision', max_wait: 60_000, participants: [{ agent_id: X }, { agent_id: Y }, { agent_id: Z }] }));
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'X?', to: [X], ts: t + 100 });
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'Y or Z?', any_of: [Y, Z], ts: t + 200 });
    await sweepMeetingCalls(sql, { t: t + 200 + 60_000 + 1 });
    const bodies = (await msgsWith(sql, 'meeting_call_overdue')).map(m => String(m.payload['body']));
    const tail = 'The call stays open — a late answer is still recorded. You can withdraw or reassign it (meeting.withdraw_call).';
    expect(bodies).toContain(`${X} has not answered your call in meeting ${mid} (q) by ${iso(t + 100 + 60_000)}. ${tail}`);
    expect(bodies).toContain(`None of ${Y}, ${Z} answered your call in meeting ${mid} (q) by ${iso(t + 200 + 60_000)}. ${tail}`);
    expect(bodies.some(b => b.startsWith(`${X} answered`))).toBe(false);
  });

  test('risk ladder of an urgent meeting — one person: has not answered · a bundle: none of … answered', async () => {
    const sql = await fresh();
    const t = now() - 3_600_000;
    const mid = await createMeeting(sql, { ...sync('u', t), kind: 'decision', max_wait: 60_000, participants: [{ agent_id: X }, { agent_id: Y }, { agent_id: Z }],
      urgent: { reason: 'a control failed', ref: 'task:t-2' }, deadline: now() + 3_600_000 });
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'X?', to: [X], ts: t + 100 });
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'Y or Z?', any_of: [Y, Z], ts: t + 200 });
    await sweepMeetingCalls(sql, { t: t + 200 + 60_000 + 1 });
    const first = (await msgsWith(sql, 'meeting_call_escalation')).map(m => String(m.payload['body']).split('\n')[0]);
    expect(first).toContain(`Urgent meeting ${mid} (u): ${X} has not answered ${CHAIR}'s call by ${iso(t + 100 + 60_000)} — escalation step 1.`);
    expect(first).toContain(`Urgent meeting ${mid} (u): none of ${Y}, ${Z} answered ${CHAIR}'s call by ${iso(t + 200 + 60_000)} — escalation step 1.`);
  });
});

describe('start of the speech in a call message', () => {
  test('when cut, a marker and where to read the rest · when short, as is', async () => {
    const sql = await fresh();
    const t = now() - 60_000;
    const mid = await createMeeting(sql, sync('long turn', t, { kind: 'discussion', participants: [{ agent_id: X }, { agent_id: Y }] }));
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'x'.repeat(450), to: [X], ts: t + 100 });
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'short ask', to: [Y], ts: t + 200 });
    const calls = await msgsWith(sql, 'meeting_call');
    expect(String(calls.find(m => m.to_agent === X)!.payload['body'])).toContain(`They said: ${'x'.repeat(300)}… [+150 chars — the full turn is in meeting.get ${mid}]`);
    expect(String(calls.find(m => m.to_agent === Y)!.payload['body'])).toContain('They said: short ask\n');
  });
});
