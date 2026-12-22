import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now, ulid } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import {
  sendMessage, ackMessage, inbox, inboxWindow, inboxCount, inboxCounts, inboxNote, inboxRole,
  mailboxWindow, sentMessages, sentWindow, sentNote, wakeNoticeScope, openNoticesIn, myAckedAt,
  INBOX_ORDER_TEXT, meetingNoticeResolved,
} from '../src/messages.ts';
import { createMeeting, postTurn, closeMeeting, withdrawCall, listCalls, sweepMeetingNotices, sweepMeetingCalls, sweepMeetingDeadlines } from '../src/meetings.ts';
import { makeMeetingDeadlineHandler } from '../src/handlers.ts';
import { URGENT_SENDER } from '../src/urgent-reports.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:wm';
const ME = 'agent:me', PEER = 'agent:peer', BOSS = 'user:boss', CHAIR = 'agent:chair', X = 'agent:x', Z = 'agent:z';

async function fresh(): Promise<DB> {
  const sql = await openTestDb();
  await seedOrg(sql, ORG, [ME, PEER, BOSS, CHAIR, X, Z]);
  return sql;
}
const msg = (sql: DB, o: { from?: string; to?: string; cc?: string[]; subject: string; ts: number; payload?: Record<string, unknown>; scope?: string }) =>
  sendMessage(sql, { from_agent: o.from ?? PEER, to_agent: o.to ?? ME, ...(o.cc ? { cc_agents: o.cc } : {}), speech_act: 'INFORM',
    subject: o.subject, scope: o.scope ?? 'work', ts: o.ts, ...(o.payload ? { payload: o.payload } : {}) });
async function openUrgentReport(sql: DB, t: number): Promise<string> {
  const id = ulid(t);
  await sql`
    INSERT INTO urgent_reports (id, org_id, reason, reporters, refs, ref_keys, state, recipients, created_at, updated_at)
    VALUES (${id}, ${ORG}, 'r', ${[PEER]}, ${sql.json([] as never)}, ${[]}, 'unassigned', ${[ME]}, ${t}, ${t})`;
  return id;
}
const visible = async (sql: DB, agent: string, id: string): Promise<boolean> => (await inbox(sql, { agent_id: agent, limit: 100 })).some(m => m.id === id);

describe('inboxWindow — counted with the same WHERE', () => {
  test('20 of 25 open ones (20 to + 5 cc) — total · number not shown · newest time among those · order · what is excluded (acked · not addressed to the viewer · resolved)', async () => {
    const sql = await fresh();
    const t0 = now() - 1_000_000;
    const toIds: string[] = [];
    for (let i = 0; i < 20; i++) toIds.push(await msg(sql, { subject: `to-${i}`, ts: t0 + i * 10 }));
    const ccIds: string[] = [];
    for (let i = 0; i < 5; i++) ccIds.push(await msg(sql, { from: BOSS, to: PEER, cc: [ME], subject: `cc-${i}`, ts: t0 + 500 + i * 10 }));
    const acked = await msg(sql, { subject: 'acked', ts: t0 + 900 });
    await ackMessage(sql, { message_id: acked, actor: ME });
    const ccAcked = await msg(sql, { from: BOSS, to: PEER, cc: [ME], subject: 'cc-acked', ts: t0 + 901 });
    await ackMessage(sql, { message_id: ccAcked, actor: ME });
    await msg(sql, { from: BOSS, to: PEER, subject: 'not mine', ts: t0 + 902 });
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'closed one', kind: 'discussion', convener: CHAIR, participants: [{ agent_id: ME }], ts: t0 + 903 });
    await closeMeeting(sql, { meeting_id: mid, outcome: 'dropped', actor: CHAIR, ts: t0 + 904 });
    // ack per recipient — when the main recipient acks a cc message it does not leave my queue
    await ackMessage(sql, { message_id: ccIds[4]!, actor: PEER });

    const w = await inboxWindow(sql, { agent_id: ME, limit: 20 });
    expect(w.rows.map(r => r.id)).toEqual(toIds);
    expect(w.window).toEqual({ shown: 20, total: 25, omitted: 5, more: true, limit: 20, order: INBOX_ORDER_TEXT.oldest });
    expect(w.newest_omitted_ts).toBe(t0 + 540);
    expect(await inboxCount(sql, { agent_id: ME })).toBe(25);
    expect((await inbox(sql, { agent_id: ME, limit: 100 })).length).toBe(25);

    const n = await inboxWindow(sql, { agent_id: ME, limit: 20, order: 'newest' });
    expect(n.rows[0]!.id).toBe(ccIds[4]!);
    expect(n.window.order).toBe(INBOX_ORDER_TEXT.newest);
    expect(n.newest_omitted_ts).toBe(t0 + 40);

    const all = await inboxWindow(sql, { agent_id: ME, limit: 100 });
    expect([all.window.more, all.window.omitted, all.newest_omitted_ts]).toEqual([false, 0, null]);

    const s = await inboxWindow(sql, { agent_id: ME, limit: 3, since: t0 + 500 });
    expect([s.window.total, s.window.shown, s.window.omitted]).toEqual([5, 3, 2]);
    expect((await inboxWindow(sql, { agent_id: ME, scope: 'elsewhere' })).window.total).toBe(0);

    expect(inboxRole(w.rows[0]!, ME)).toBe('to');
    expect(inboxRole(n.rows[0]!, ME)).toBe('cc');
    await expect(inbox(sql, { agent_id: ME, order: 'sideways' as never })).rejects.toThrow(/unknown order/);
  });

  test('inboxNote — which of how many · order · number not shown · newest time · how to see the rest (in the wording of each surface) · says so when all are shown', async () => {
    const sql = await fresh();
    const t0 = now() - 100_000;
    for (let i = 0; i < 4; i++) await msg(sql, { subject: `m-${i}`, ts: t0 + i });
    const w = await inboxWindow(sql, { agent_id: ME, limit: 3 });
    const mcp = inboxNote(w.window, w.newest_omitted_ts, 'mcp');
    expect(mcp).toContain('showing 3 of 4 open messages');
    expect(mcp).toContain('1 not shown');
    expect(mcp).toContain(`newest not shown: ${new Date(t0 + 3).toISOString()}`);
    expect(mcp).toContain('messages.ack {id}');
    expect(mcp).toContain("order:'newest'");
    expect(mcp).toContain('max 100');
    expect(inboxNote(w.window, w.newest_omitted_ts, 'rest')).toContain('?order=newest');
    expect(inboxNote(w.window, w.newest_omitted_ts, 'cli')).toContain('--order newest');
    expect(inboxNote(w.window, w.newest_omitted_ts, 'slack')).toContain('/sedeon inbox new');
    const n = await inboxWindow(sql, { agent_id: ME, limit: 3, order: 'newest' });
    expect(inboxNote(n.window, n.newest_omitted_ts, 'mcp')).toContain("order:'oldest'");
    const all = await inboxWindow(sql, { agent_id: ME, limit: 10 });
    expect(inboxNote(all.window, all.newest_omitted_ts)).toBe(`4 open messages (all shown · ${INBOX_ORDER_TEXT.oldest})`);
  });
});

describe('same ts — id is the second key', () => {
  test('rows with the same ts at the cap boundary do not change between calls · newest also reverses id', async () => {
    const sql = await fresh();
    const t = now() - 50_000;
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await msg(sql, { subject: `same-${i}`, ts: t }));
    const sorted = [...ids].sort();
    for (let k = 0; k < 3; k++) expect((await inbox(sql, { agent_id: ME, limit: 3 })).map(r => r.id)).toEqual(sorted.slice(0, 3));
    expect((await inbox(sql, { agent_id: ME, limit: 3, order: 'newest' })).map(r => r.id)).toEqual([...sorted].reverse().slice(0, 3));
  });
});

describe('pinned first — open urgent notices → unanswered meeting invitations and calls → the rest', () => {
  test('an invitation · call that came after the 25 oldest stands within the cap of 20 · a forged payload cannot stand there · it disappears when resolved', async () => {
    const sql = await fresh();
    const t0 = now() - 5_000_000;
    const old: string[] = [];
    for (let i = 0; i < 25; i++) old.push(await msg(sql, { subject: `old-${i}`, ts: t0 + i }));
    const t1 = now() - 1_000_000;
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'pick a date', kind: 'decision', convener: CHAIR,
      participants: [{ agent_id: ME, criticality: 'required' }, { agent_id: X }], ts: t1 });
    const [inv] = await sql<Array<{ id: string }>>`SELECT id FROM messages WHERE payload->'meeting_invite'->>'meeting_id' = ${mid} AND to_agent = ${ME}`;
    const turn = await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'me, which date?', to: [ME], ts: t1 + 10 });
    const callMsg = turn.calls![0]!.message_id!;
    // forged invitation · call — even with the same key, no participant row · call row points at it (generation 99 steps around the uniqueness key)
    const forgedInvite = await msg(sql, { from: Z, subject: 'forged invite', ts: t1 + 20, payload: { meeting_invite: { meeting_id: mid, generation: 99 } } });
    const forgedCall = await msg(sql, { from: Z, subject: 'forged call', ts: t1 + 21, payload: { meeting_call: { meeting_id: mid, call_turn_id: 'nope', call_id: 'nope' } } });
    const rep = await openUrgentReport(sql, t1 + 30);
    const urgent = await msg(sql, { from: URGENT_SENDER, subject: 'urgent', ts: t1 + 30, payload: { urgent_report: { id: rep } } });

    const w = await inboxWindow(sql, { agent_id: ME, limit: 20 });
    expect(w.rows.slice(0, 3).map(r => r.id)).toEqual([urgent, inv!.id, callMsg]);
    expect(w.rows.slice(3).map(r => r.id)).toEqual(old.slice(0, 17));
    expect(w.rows.some(r => r.id === forgedInvite || r.id === forgedCall)).toBe(false);
    expect(w.window.total).toBe(30);
    expect((await inbox(sql, { agent_id: ME, limit: 4, order: 'newest' })).map(r => r.id)).toEqual([urgent, callMsg, inv!.id, forgedCall]);

    await postTurn(sql, { meeting_id: mid, from_agent: ME, text: 'the 3rd', ts: t1 + 40 });
    const after = await inbox(sql, { agent_id: ME, limit: 3 });
    expect(after.map(r => r.id)).toEqual([urgent, old[0]!, old[1]!]);
    expect(await visible(sql, ME, inv!.id)).toBe(false);
    expect(await visible(sql, ME, callMsg)).toBe(false);
  });
});

describe('meeting notices — resolved when there is nothing left to do', () => {
  test('answered: when the caller speaks afterwards · overdue: when the call is answered late · when withdrawn', async () => {
    const sql = await fresh();
    const t = now() - 10 * 3_600_000;
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'calls', kind: 'decision', convener: CHAIR,
      participants: [{ agent_id: X, criticality: 'required' }, { agent_id: ME }], max_wait: 60_000, ts: t });
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'X?', to: [X], ts: t + 100 });
    await sweepMeetingCalls(sql, { t: t + 100 + 60_000 });
    const [overdue] = await sql<Array<{ id: string }>>`SELECT id FROM messages WHERE payload ? 'meeting_call_overdue' AND to_agent = ${CHAIR}`;
    expect(await visible(sql, CHAIR, overdue!.id)).toBe(true);
    await postTurn(sql, { meeting_id: mid, from_agent: X, text: 'late answer', ts: t + 200_000 });
    expect(await visible(sql, CHAIR, overdue!.id)).toBe(false);
    const [answered] = await sql<Array<{ id: string }>>`SELECT id FROM messages WHERE payload ? 'meeting_call_answered' AND to_agent = ${CHAIR}`;
    expect(await visible(sql, CHAIR, answered!.id)).toBe(true);
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'thanks', ts: t + 300_000 });
    expect(await visible(sql, CHAIR, answered!.id)).toBe(false);

    const t2 = await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'ME?', to: [ME], ts: t + 400_000 });
    await sweepMeetingCalls(sql, { t: t + 400_000 + 60_000 });
    const overdue2 = (await sql<Array<{ id: string }>>`SELECT id FROM messages WHERE payload ? 'meeting_call_overdue' AND to_agent = ${CHAIR} ORDER BY ts DESC, id DESC`)[0]!;
    expect(await visible(sql, CHAIR, overdue2.id)).toBe(true);
    await withdrawCall(sql, { meeting_id: mid, call_id: t2.calls![0]!.call_id!, actor: CHAIR, note: 'no longer needed', t: t + 500_000 });
    expect(await visible(sql, CHAIR, overdue2.id)).toBe(false);
    expect((await listCalls(sql, mid)).find(c => c.to_agent === ME)!.status).toBe('cancelled');
  });

  test('unresponsive: when that participant speaks · deadline soon · deadline reached · eject candidate: when the meeting closes — only those sent by the system', async () => {
    const sql = await fresh();
    const t0 = now() - 60 * 60_000;
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'deadline', kind: 'decision', convener: CHAIR, max_wait: 10 * 60_000,
      deadline: t0 + 60 * 60_000, participants: [{ agent_id: X, criticality: 'required' }], ts: t0 });
    await sweepMeetingNotices(sql, { nowTs: t0 + 10 * 60_000 });
    const [unresp] = await sql<Array<{ id: string }>>`SELECT id FROM messages WHERE payload ? 'meeting_unresponsive' AND to_agent = ${CHAIR}`;
    expect(await visible(sql, CHAIR, unresp!.id)).toBe(true);
    await postTurn(sql, { meeting_id: mid, from_agent: X, text: 'here now', ts: t0 + 15 * 60_000 });
    expect(await visible(sql, CHAIR, unresp!.id)).toBe(false);

    await sweepMeetingDeadlines(sql, { t: t0 + 55 * 60_000 });
    const [soon] = await sql<Array<{ id: string }>>`SELECT id FROM messages WHERE payload ? 'meeting_deadline_notice' AND to_agent = ${CHAIR}`;
    await makeMeetingDeadlineHandler()(sql, { meeting_id: mid });
    const [reached] = await sql<Array<{ id: string; payload: { body?: string } }>>`SELECT id, payload FROM messages WHERE payload ? 'meeting_deadline_reached' AND to_agent = ${CHAIR}`;
    expect(reached!.payload.body).toContain('reached its deadline');
    const eject = await msg(sql, { from: 'system:risk', to: CHAIR, subject: 'eject candidate', ts: now(), scope: `meeting:${mid}`,
      payload: { kind: 'recommend_eject', meeting_id: mid, agent: X } });
    // negative control — a message a resident sent with the same key does not hide when the meeting closes
    const forged = await msg(sql, { from: Z, to: CHAIR, subject: 'forged notice', ts: now(), payload: { meeting_deadline_notice: { meeting_id: mid } } });
    for (const id of [soon!.id, reached!.id, eject, forged]) expect(await visible(sql, CHAIR, id)).toBe(true);

    await closeMeeting(sql, { meeting_id: mid, outcome: 'dropped', actor: CHAIR });
    for (const id of [soon!.id, reached!.id, eject]) expect(await visible(sql, CHAIR, id)).toBe(false);
    expect(await visible(sql, CHAIR, forged)).toBe(true);
    // hiding is not deleting — the history keeps it as resolved · acked_at is unchanged
    const hist = await mailboxWindow(sql, { agent_id: CHAIR, box: 'received' });
    expect(hist.rows.filter(r => [soon!.id, reached!.id, eject].includes(r.id)).map(r => [r.resolved, r.acked_at])).toEqual([[true, null], [true, null], [true, null]]);
    expect(hist.rows.find(r => r.id === forged)!.resolved).toBe(false);
  });

  test('the escalation of an urgent meeting closed without a conclusion comes after the close, so closing does not hide it — it hides when the linked report closes', async () => {
    const sql = await fresh();
    const t = now() - 100_000;
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'urgent one', kind: 'decision', convener: CHAIR, participants: [{ agent_id: X }], ts: t });
    await closeMeeting(sql, { meeting_id: mid, outcome: 'escalated', actor: 'system:meeting-sweep', ts: t + 10 });
    const rep = await openUrgentReport(sql, t + 20);
    const esc = await msg(sql, { from: URGENT_SENDER, to: ME, subject: 'closed without a decision', ts: t + 30,
      payload: { urgent_report: { id: rep }, meeting_deadline_escalation: { meeting_id: mid } } });
    expect((await inbox(sql, { agent_id: ME }))[0]!.id).toBe(esc);
    await sql`UPDATE urgent_reports SET state = 'resolved', closed_at = ${t + 40} WHERE id = ${rep}`;
    expect(await visible(sql, ME, esc)).toBe(false);
  });

  test('the notice of a withdrawn call (sent by whoever withdrew it) — hides when the meeting closes · one sent by someone who did not withdraw a call in that meeting stays', async () => {
    const sql = await fresh();
    const t = now() - 100_000;
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'withdraw', kind: 'decision', convener: CHAIR, participants: [{ agent_id: ME }, { agent_id: Z }], ts: t });
    const turn = await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'me?', to: [ME], ts: t + 10 });
    await withdrawCall(sql, { meeting_id: mid, call_id: turn.calls![0]!.call_id!, actor: CHAIR, note: 'answered elsewhere', t: t + 20 });
    const real = await msg(sql, { from: CHAIR, subject: 'Call withdrawn: withdraw', ts: t + 30, scope: `meeting:${mid}`,
      payload: { body: 'no longer needed', meeting_call_withdrawn: { meeting_id: mid, call_ids: [turn.calls![0]!.call_id!], withdrawn_by: CHAIR } } });
    const forged = await msg(sql, { from: Z, subject: 'forged withdrawal', ts: t + 31, payload: { meeting_call_withdrawn: { meeting_id: mid, call_ids: [], withdrawn_by: Z } } });
    expect([await visible(sql, ME, real), await visible(sql, ME, forged)]).toEqual([true, true]);
    await closeMeeting(sql, { meeting_id: mid, outcome: 'dropped', actor: CHAIR, ts: t + 40 });
    expect([await visible(sql, ME, real), await visible(sql, ME, forged)]).toEqual([false, true]);
  });

  test('the predicate is a per-row SQL fragment — the history route marks resolved with the same one', async () => {
    const sql = await fresh();
    const id = await msg(sql, { subject: 'plain', ts: now() });
    const [r] = await sql<Array<{ resolved: boolean }>>`SELECT ${meetingNoticeResolved(sql)} AS resolved FROM messages WHERE id = ${id}`;
    expect(r!.resolved).toBe(false);
  });
});

describe('inboxCounts — open count per roster entry', () => {
  test('includes cc · ack per recipient · excludes resolved · a member with 0 also shows 0 · each equals its own inboxCount', async () => {
    const sql = await fresh();
    const t = now() - 100_000;
    await msg(sql, { to: ME, subject: 'a', ts: t });
    const both = await msg(sql, { from: BOSS, to: PEER, cc: [ME, X, ME], subject: 'b', ts: t + 1 });   // a duplicate cc counts once
    await ackMessage(sql, { message_id: both, actor: X });
    await ackMessage(sql, { message_id: both, actor: PEER });
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: CHAIR, participants: [{ agent_id: PEER }], ts: t + 2 });
    await closeMeeting(sql, { meeting_id: mid, outcome: 'dropped', actor: CHAIR, ts: t + 3 });
    const counts = await inboxCounts(sql, [ME, PEER, X, BOSS]);
    expect(Object.fromEntries(counts)).toEqual({ [ME]: 2, [PEER]: 0, [X]: 0, [BOSS]: 0 });
    for (const a of [ME, PEER, X, BOSS]) expect(counts.get(a)).toBe(await inboxCount(sql, { agent_id: a }));
    expect((await inboxCounts(sql, [])).size).toBe(0);
  });
});

describe('mailboxWindow — the function behind the history screen', () => {
  test('received/sent/all filtering is in SQL · meeting turns excluded · (ts, id) cursor · COUNT with the same WHERE · the ack of the viewer · open_only · totals', async () => {
    const sql = await fresh();
    const t = now() - 1_000_000;
    const sent: string[] = [];
    for (let i = 0; i < 6; i++) sent.push(await msg(sql, { from: ME, to: PEER, subject: `s-${i}`, ts: t + i * 10 }));
    const r1 = await msg(sql, { to: ME, subject: 'r1', ts: t + 100 });
    const r2 = await msg(sql, { to: ME, subject: 'r2', ts: t + 110 });
    const c1 = await msg(sql, { from: BOSS, to: PEER, cc: [ME], subject: 'c1', ts: t + 120 });
    const c2 = await msg(sql, { from: BOSS, to: PEER, cc: [ME], subject: 'c2', ts: t + 130 });
    // no separate participant — an invitation also goes out as a message in the convener name, so it counts as sent (this test looks at turns only)
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'm', kind: 'sync', convener: ME, ts: t + 140 });
    await postTurn(sql, { meeting_id: mid, from_agent: ME, text: 'my turn', ts: t + 150 });
    await ackMessage(sql, { message_id: r1, actor: ME });
    await ackMessage(sql, { message_id: c1, actor: PEER });
    await ackMessage(sql, { message_id: c2, actor: ME });

    const rec = await mailboxWindow(sql, { agent_id: ME, box: 'received' });
    expect(rec.rows.map(r => r.id)).toEqual([c2, c1, r2, r1]);
    expect(rec.rows.map(r => [r.role, r.my_acked_at !== null])).toEqual([['cc', true], ['cc', false], ['to', false], ['to', true]]);
    expect(rec.rows.find(r => r.id === c1)!.acked_at).not.toBeNull();
    expect(rec.window).toMatchObject({ shown: 4, total: 4, more: false });

    const s = await mailboxWindow(sql, { agent_id: ME, box: 'sent', limit: 4 });
    expect(s.rows.map(r => r.id)).toEqual([sent[5]!, sent[4]!, sent[3]!, sent[2]!]);
    expect(s.window).toEqual({ shown: 4, total: 6, omitted: 2, more: true, limit: 4, order: 'newest first' });
    expect(s.next_before).toBe(sent[2]!);
    const s2 = await mailboxWindow(sql, { agent_id: ME, box: 'sent', limit: 4, before: s.next_before! });
    expect(s2.rows.map(r => r.id)).toEqual([sent[1]!, sent[0]!]);
    expect([s2.window.total, s2.window.more, s2.next_before]).toEqual([2, false, null]);

    const open = await mailboxWindow(sql, { agent_id: ME, open_only: true });
    expect(open.rows.map(r => r.id)).toEqual([c1, r2]);
    expect(open.totals).toEqual({ received: 4, sent: 6, open: 2 });

    const all = await mailboxWindow(sql, { agent_id: ME });
    expect(all.window.total).toBe(10);
    expect(await myAckedAt(sql, c1, ME)).toBeNull();
    expect(await myAckedAt(sql, c1, PEER)).not.toBeNull();
    expect(await myAckedAt(sql, c2, ME)).not.toBeNull();
    expect(await myAckedAt(sql, r1, ME)).not.toBeNull();
    expect(await myAckedAt(sql, r2, BOSS)).toBeNull();
    await expect(mailboxWindow(sql, { agent_id: ME, before: 'no-such-id' })).rejects.toThrow(/unknown before cursor/);
    await expect(mailboxWindow(sql, { agent_id: ME, box: 'weird' as never })).rejects.toThrow(/unknown box/);
  });
});

describe('sentWindow — sent messages', () => {
  test('meeting turns excluded · the before cursor reaches past the newest limit · window.limit reports the cap applied (1..100)', async () => {
    const sql = await fresh();
    const t = now() - 1_000_000;
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await msg(sql, { from: ME, to: PEER, subject: `s-${i}`, ts: t + i }));
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'talky', kind: 'sync', convener: ME, ts: t + 10 });
    for (let i = 0; i < 4; i++) await postTurn(sql, { meeting_id: mid, from_agent: ME, text: `turn ${i}`, ts: t + 20 + i });

    expect((await sentMessages(sql, { agent_id: ME })).map(r => r.id)).toEqual([...ids].reverse());
    const w = await sentWindow(sql, { agent_id: ME, limit: 2 });
    expect(w.rows.map(r => r.id)).toEqual([ids[4]!, ids[3]!]);
    expect(w.window).toEqual({ shown: 2, total: null, omitted: null, more: true, limit: 2, order: 'newest first' });
    expect(w.next_before).toBe(ids[3]!);
    expect(sentNote(w.window, w.next_before)).toContain(`before:'${ids[3]}'`);
    expect(sentNote(w.window, w.next_before, 'rest')).toContain(`?before=${ids[3]}`);
    const w2 = await sentWindow(sql, { agent_id: ME, limit: 2, before: w.next_before! });
    expect(w2.rows.map(r => r.id)).toEqual([ids[2]!, ids[1]!]);
    const w3 = await sentWindow(sql, { agent_id: ME, limit: 2, before: w2.next_before! });
    expect([w3.rows.map(r => r.id), w3.window.more, w3.next_before]).toEqual([[ids[0]!], false, null]);
    expect((await sentWindow(sql, { agent_id: ME, limit: 500 })).window.limit).toBe(100);
    const theirs = await msg(sql, { from: PEER, to: ME, subject: 'theirs', ts: t + 50 });
    await expect(sentMessages(sql, { agent_id: ME, before: theirs })).rejects.toThrow(/unknown before cursor/);
  });
});

describe('notices a wake reason points at', () => {
  test('source → scope (report · isolation · meeting · call → that meeting · stop cord → its grounds report) · only open notices, newest first', async () => {
    const sql = await fresh();
    const t = now() - 100_000;
    expect(await wakeNoticeScope(sql, 'urgent_report', 'R1')).toBe('urgent:R1');
    expect(await wakeNoticeScope(sql, 'member_isolation', 'I1')).toBe('isolation:I1');
    expect(await wakeNoticeScope(sql, 'meeting', 'M1')).toBe('meeting:M1');
    expect(await wakeNoticeScope(sql, 'something_else', 'Q')).toBeNull();
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'c', kind: 'decision', convener: CHAIR, participants: [{ agent_id: ME }], ts: t });
    const turn = await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'me?', to: [ME], ts: t + 10 });
    expect(await wakeNoticeScope(sql, 'meeting_call', turn.calls![0]!.call_id!)).toBe(`meeting:${mid}`);
    await sql`
      INSERT INTO stop_cords (id, org_id, report_id, pulled_by, target_kind, target_id, link, basis, impact, state, period_ms, hold_until, max_until, created_at, updated_at)
      VALUES ('SC1', ${ORG}, 'R9', ${PEER}, 'task', 'T1', ${sql.json({} as never)}, ${['x']}, ${sql.json({} as never)}, 'active', 1, ${t}, ${t}, ${t}, ${t})`;
    expect(await wakeNoticeScope(sql, 'stop_cord', 'SC1')).toBe('urgent:R9');

    const older = await msg(sql, { from: URGENT_SENDER, subject: 'u-old', ts: t + 20, scope: 'urgent:R1' });
    const newer = await msg(sql, { from: URGENT_SENDER, subject: 'u-new', ts: t + 30, scope: 'urgent:R1' });
    const acked = await msg(sql, { from: URGENT_SENDER, subject: 'u-acked', ts: t + 40, scope: 'urgent:R1' });
    await ackMessage(sql, { message_id: acked, actor: ME });
    await msg(sql, { from: URGENT_SENDER, subject: 'other scope', ts: t + 50, scope: 'urgent:R2' });
    expect((await openNoticesIn(sql, { agent_id: ME, scopes: ['urgent:R1'] })).map(n => n.id)).toEqual([newer, older]);
    const inMeeting = await openNoticesIn(sql, { agent_id: ME, scopes: [`meeting:${mid}`] });
    expect(inMeeting.map(n => n.id).sort()).toEqual([turn.calls![0]!.message_id!, (await sql<Array<{ id: string }>>`SELECT id FROM messages WHERE payload->'meeting_invite'->>'meeting_id' = ${mid}`)[0]!.id].sort());
    expect(await openNoticesIn(sql, { agent_id: ME, scopes: [] })).toEqual([]);
  });
});
