import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { inbox, ackMessage } from '../src/messages.ts';
import {
  createMeeting, addParticipant, postTurn, closeMeeting, cancelMeeting, spawnDecisionMeeting,
  listParticipants, listCalls, sweepMeetingNotices, getMeeting, MEETING_RESPONSE_WINDOW_DEFAULT_MS,
} from '../src/meetings.ts';
import { queryAudit } from '../src/perms.ts';
import { enqueueJob, runJobs, clearHandlersForTest } from '../src/jobs.ts';
import { registerDefaultHandlers } from '../src/handlers.ts';
import { runTick } from '../src/triggers.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:mi';
const CONV = 'agent:conv', REQ = 'agent:req', OPT = 'agent:opt', LATE = 'agent:late', OUT = 'agent:out';

type Msg = { id: string; ts: string; from_agent: string; to_agent: string; speech_act: string; subject: string | null; payload: Record<string, unknown> | null; acked_at: string | null };
async function invitesTo(sql: DB, meeting_id: string, agent_id?: string): Promise<Msg[]> {
  return await sql<Msg[]>`SELECT * FROM messages WHERE payload->'meeting_invite'->>'meeting_id' = ${meeting_id}
    ${agent_id ? sql`AND to_agent = ${agent_id}` : sql``} ORDER BY to_agent`;
}
async function noticesFor(sql: DB, meeting_id: string): Promise<Msg[]> {
  return await sql<Msg[]>`SELECT * FROM messages WHERE payload->'meeting_unresponsive'->>'meeting_id' = ${meeting_id} ORDER BY ts`;
}
const part = async (sql: DB, mid: string, a: string) => (await listParticipants(sql, mid)).find(p => p.agent_id === a)!;

describe('convocation notice', () => {
  let sql: DB;
  beforeEach(async () => { sql = await openTestDb(); await seedOrg(sql, ORG, [CONV, REQ, OPT, LATE]); await seedOrg(sql, 'org:other', [OUT]); });

  test('required gets REQUEST, optional gets INFORM, the convener is left out, and the marks (invited_at, invite_message_id) are kept', async () => {
    const t0 = now();
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'ship date', kind: 'decision', convener: CONV,
      participants: [{ agent_id: REQ, criticality: 'required' }, { agent_id: OPT }], ts: t0 });
    const inv = await invitesTo(sql, mid);
    expect(inv.map(m => [m.to_agent, m.speech_act])).toEqual([[OPT, 'INFORM'], [REQ, 'REQUEST']]);
    expect(inv.every(m => m.from_agent === CONV && (m.payload as { meeting_invite: { generation: number } }).meeting_invite.generation === 1)).toBe(true);
    expect((await invitesTo(sql, mid, CONV)).length).toBe(0);
    // Invitations and calls are not turns — messages.meeting_id must stay empty so they do not mix into the transcript (getTurns).
    expect((await sql`SELECT 1 FROM messages WHERE meeting_id = ${mid}`).length).toBe(0);
    const r = await part(sql, mid, REQ);
    expect(r.invited_at).toBe(t0);
    expect(r.invite_message_id).toBe(inv.find(m => m.to_agent === REQ)!.id);
    const body = String((inv.find(m => m.to_agent === REQ)!.payload as { body: string }).body);
    expect(body).toContain('ship date');
    expect(body).toContain('participant (required)');
    expect(body).toContain(`${MEETING_RESPONSE_WINDOW_DEFAULT_MS / 60000} min`);
    expect(body).toContain(`meeting.turn ${mid}`);
    expect((await getMeeting(sql, mid))!.max_wait).toBe(MEETING_RESPONSE_WINDOW_DEFAULT_MS);
  });

  test('when the convener and the chair differ, the chair is invited too (roles do not exclude anyone)', async () => {
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'discussion', convener: CONV, chair: REQ, participants: [{ agent_id: OPT }] });
    const inv = await invitesTo(sql, mid);
    expect(inv.map(m => m.to_agent)).toEqual([OPT, REQ]);
    expect(inv.find(m => m.to_agent === REQ)!.speech_act).toBe('REQUEST');
    expect(String((inv.find(m => m.to_agent === REQ)!.payload as { body: string }).body)).toContain('chair (required)');
  });

  test('the same invitation is not sent twice, even when sweep repeats', async () => {
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: CONV, participants: [{ agent_id: REQ, criticality: 'required' }] });
    for (let i = 0; i < 3; i++) expect((await sweepMeetingNotices(sql, { nowTs: now() })).invites_repaired).toBe(0);
    expect((await invitesTo(sql, mid)).length).toBe(1);
  });

  test('recovery after a partial failure: the message exists but the mark is missing — only the mark is written (nothing is resent, the time is the message\'s)', async () => {
    const t0 = now() - 5_000;
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: CONV, participants: [{ agent_id: REQ, criticality: 'required' }], ts: t0 });
    const [inv] = await invitesTo(sql, mid);
    await sql`UPDATE meeting_participants SET invited_at = NULL, invite_message_id = NULL WHERE meeting_id = ${mid} AND agent_id = ${REQ}`;
    expect((await sweepMeetingNotices(sql, { nowTs: now() })).invites_repaired).toBe(1);
    expect((await invitesTo(sql, mid)).length).toBe(1);
    const r = await part(sql, mid, REQ);
    expect(r.invite_message_id).toBe(inv!.id);
    expect(r.invited_at).toBe(t0);
  });

  test('recovery after a partial failure: the mark exists but the message is missing — recreate it; both missing — create them', async () => {
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: CONV, participants: [{ agent_id: REQ, criticality: 'required' }, { agent_id: OPT }] });
    await sql`DELETE FROM messages WHERE payload->'meeting_invite'->>'meeting_id' = ${mid} AND to_agent = ${REQ}`;
    await sql`DELETE FROM messages WHERE payload->'meeting_invite'->>'meeting_id' = ${mid} AND to_agent = ${OPT}`;
    await sql`UPDATE meeting_participants SET invited_at = NULL, invite_message_id = NULL WHERE meeting_id = ${mid} AND agent_id = ${OPT}`;
    const t1 = now() + 1_000;
    expect((await sweepMeetingNotices(sql, { nowTs: t1 })).invites_repaired).toBe(2);
    const inv = await invitesTo(sql, mid);
    expect(inv.map(m => m.to_agent)).toEqual([OPT, REQ]);
    expect((await part(sql, mid, REQ)).invite_message_id).toBe(inv.find(m => m.to_agent === REQ)!.id);
    expect((await part(sql, mid, REQ)).invited_at).toBe(t1);                           // the response window runs from the redelivery
  });

  test('missing invitations of a closed meeting are not filled in', async () => {
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: CONV, participants: [{ agent_id: REQ }] });
    await sql`DELETE FROM messages WHERE payload->'meeting_invite'->>'meeting_id' = ${mid}`;
    await closeMeeting(sql, { meeting_id: mid, outcome: 'dropped', actor: CONV });
    expect((await sweepMeetingNotices(sql, { nowTs: now() })).invites_repaired).toBe(0);
    expect((await invitesTo(sql, mid)).length).toBe(0);
  });

  test('spawn and adding a participant send invitations too, and the added person\'s response window starts at their own invitation time', async () => {
    const t0 = now() - 10 * 60_000;
    const src = await createMeeting(sql, { org_id: ORG, topic: 'src', kind: 'discussion', convener: CONV, participants: [{ agent_id: REQ, criticality: 'required' }], ts: t0 });
    const dec = await spawnDecisionMeeting(sql, { source_meeting_id: src, actor: CONV });
    expect((await invitesTo(sql, dec)).map(m => [m.to_agent, m.speech_act])).toEqual([[REQ, 'REQUEST']]);

    const t1 = t0 + 20 * 60_000;
    await addParticipant(sql, src, LATE, { criticality: 'required', ts: t1 });
    expect((await invitesTo(sql, src, LATE)).length).toBe(1);
    expect((await part(sql, src, LATE)).invited_at).toBe(t1);
    // t0 + 30 min: REQ's window has passed, LATE's window (t1 + 30 min) has not
    const r = await sweepMeetingNotices(sql, { nowTs: t0 + MEETING_RESPONSE_WINDOW_DEFAULT_MS + 1 });
    expect(r.escalated).toBe(1);
    expect((await noticesFor(sql, src)).map(m => (m.payload as { meeting_unresponsive: { agent_id: string } }).meeting_unresponsive.agent_id)).toEqual([REQ]);
    await addParticipant(sql, src, LATE, { criticality: 'optional', ts: t1 + 1 });
    expect((await invitesTo(sql, src, LATE)).length).toBe(1);
  });

  test('organization boundary — a participant from another organization is refused at convening and at adding (no invitation is created)', async () => {
    await expect(createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: CONV, participants: [{ agent_id: OUT }] })).rejects.toThrow(/cross_org/);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: CONV });
    await expect(addParticipant(sql, mid, OUT)).rejects.toThrow(/cross_org/);
    expect((await listParticipants(sql, mid)).map(p => p.agent_id)).toEqual([CONV]);
    expect((await invitesTo(sql, mid)).length).toBe(0);
    expect((await queryAudit(sql, { op: 'DENY', target_id: mid })).length).toBe(1);
  });
});

describe('calls', () => {
  let sql: DB;
  beforeEach(async () => { sql = await openTestDb(); await seedOrg(sql, ORG, [CONV, REQ, OPT, LATE]); });

  test('one REQUEST per recipient; it resolves only when the recipient speaks after the call — another person\'s turn or a turn before the call does not resolve it', async () => {
    const t0 = now();
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'budget', kind: 'discussion', convener: CONV,
      participants: [{ agent_id: REQ, criticality: 'required' }, { agent_id: OPT }], ts: t0 });
    await postTurn(sql, { meeting_id: mid, from_agent: REQ, text: 'early view', ts: t0 + 1 });
    const call = await postTurn(sql, { meeting_id: mid, from_agent: CONV, text: 'what are the limits?', to: [REQ, OPT], ts: t0 + 2 });
    expect(call.calls?.map(c => c.to)).toEqual([REQ, OPT]);
    expect(call.calls?.every(c => c.message_id)).toBe(true);
    const msgs = await sql<Msg[]>`SELECT * FROM messages WHERE payload->'meeting_call'->>'call_turn_id' = ${call.id} ORDER BY to_agent`;
    expect(msgs.map(m => [m.to_agent, m.speech_act, m.from_agent])).toEqual([[OPT, 'REQUEST', CONV], [REQ, 'REQUEST', CONV]]);
    expect(String((msgs[0]!.payload as { body: string }).body)).toContain('what are the limits?');

    const st = async () => Object.fromEntries((await listCalls(sql, mid)).map(c => [c.to_agent, c.status]));
    expect(await st()).toEqual({ [REQ]: 'open', [OPT]: 'open' });                    // REQ's turn before the call does not resolve it
    await postTurn(sql, { meeting_id: mid, from_agent: OPT, text: 'limit is 10', ts: t0 + 3 });
    expect(await st()).toEqual({ [REQ]: 'open', [OPT]: 'answered' });                // OPT's turn does not resolve REQ's call
    const reqInbox = async () => (await inbox(sql, { agent_id: REQ })).filter(m => (m.payload as { meeting_call?: unknown } | null)?.meeting_call).length;
    const optInbox = async () => (await inbox(sql, { agent_id: OPT })).filter(m => (m.payload as { meeting_call?: unknown } | null)?.meeting_call).length;
    expect([await reqInbox(), await optInbox()]).toEqual([1, 0]);
    await postTurn(sql, { meeting_id: mid, from_agent: REQ, text: 'agreed', ts: t0 + 4 });
    expect(await st()).toEqual({ [REQ]: 'answered', [OPT]: 'answered' });
    expect(await reqInbox()).toBe(0);
  });

  test('an invalid recipient is refused before the turn is posted (not a participant, or oneself), so no half-written turn is left', async () => {
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'discussion', convener: CONV, participants: [{ agent_id: REQ }] });
    await expect(postTurn(sql, { meeting_id: mid, from_agent: CONV, text: 'x', to: [LATE] })).rejects.toThrow(/only participants can be called on/);
    await expect(postTurn(sql, { meeting_id: mid, from_agent: CONV, text: 'x', to: [CONV] })).rejects.toThrow(/cannot call on yourself/);
    expect((await getMeeting(sql, mid))!.turn_count).toBe(0);
    expect((await sql`SELECT 1 FROM messages WHERE payload->'meeting_call' IS NOT NULL`).length).toBe(0);
  });

  test('distinguishes a call message never created (not_sent) from one created but unanswered (open); closed once the meeting closes', async () => {
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'discussion', convener: CONV, participants: [{ agent_id: REQ }, { agent_id: OPT }] });
    const r = await postTurn(sql, { meeting_id: mid, from_agent: CONV, text: 'q', to: [REQ, OPT] });
    await sql`DELETE FROM messages WHERE payload->'meeting_call'->>'call_turn_id' = ${r.id} AND to_agent = ${OPT}`;
    expect(Object.fromEntries((await listCalls(sql, mid)).map(c => [c.to_agent, c.status]))).toEqual({ [REQ]: 'open', [OPT]: 'not_sent' });
    await closeMeeting(sql, { meeting_id: mid, outcome: 'findings_captured', actor: CONV });
    expect(Object.fromEntries((await listCalls(sql, mid)).map(c => [c.to_agent, c.status]))).toEqual({ [REQ]: 'closed', [OPT]: 'not_sent' });
  });

  test('a call in an ideation blind round does not carry the turn text (blocks leaking others\' submissions before disclosure)', async () => {
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'ideas', kind: 'ideation', convener: CONV, participants: [{ agent_id: REQ }] });
    await postTurn(sql, { meeting_id: mid, from_agent: CONV, text: 'SECRET-IDEA-42', to: [REQ] });
    const [m] = await sql<Msg[]>`SELECT * FROM messages WHERE payload->'meeting_call' IS NOT NULL`;
    expect(JSON.stringify(m!.payload)).not.toContain('SECRET-IDEA-42');
  });
});

describe('resolution is not mixed with ack; hiding is not deleting', () => {
  let sql: DB;
  beforeEach(async () => { sql = await openTestDb(); await seedOrg(sql, ORG, [CONV, REQ, OPT]); });

  test('answered invitations and the invitations and calls of a closed meeting are hidden from the inbox — rows and acked_at stay as they are', async () => {
    const m1 = await createMeeting(sql, { org_id: ORG, topic: 'one', kind: 'discussion', convener: CONV, participants: [{ agent_id: REQ, criticality: 'required' }, { agent_id: OPT }] });
    const m2 = await createMeeting(sql, { org_id: ORG, topic: 'two', kind: 'discussion', convener: CONV, participants: [{ agent_id: REQ }] });
    await postTurn(sql, { meeting_id: m2, from_agent: CONV, text: 'q', to: [REQ] });
    const ids = async (a: string) => (await inbox(sql, { agent_id: a })).map(m => m.subject).sort();
    expect(await ids(REQ)).toEqual(['Called on in meeting: two', 'Meeting invitation: one', 'Meeting invitation: two']);

    await postTurn(sql, { meeting_id: m1, from_agent: REQ, text: 'here' });
    expect(await ids(REQ)).toEqual(['Called on in meeting: two', 'Meeting invitation: two']);
    expect(await ids(OPT)).toEqual(['Meeting invitation: one']);
    await closeMeeting(sql, { meeting_id: m2, outcome: 'dropped', actor: CONV });
    expect(await ids(REQ)).toEqual([]);

    const rows = await sql<Msg[]>`SELECT * FROM messages WHERE to_agent = ${REQ} AND (payload->'meeting_invite' IS NOT NULL OR payload->'meeting_call' IS NOT NULL)`;
    expect(rows.length).toBe(3);
    expect(rows.every(r => r.acked_at === null)).toBe(true);
  });

  test('an explicit ack still works separately (acking without responding removes the item from the queue)', async () => {
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'sync', convener: CONV, participants: [{ agent_id: OPT }] });
    const [inv] = await invitesTo(sql, mid);
    await ackMessage(sql, { message_id: inv!.id, actor: OPT });
    expect((await inbox(sql, { agent_id: OPT })).length).toBe(0);
    expect((await part(sql, mid, OPT)).responded_at).toBeNull();
  });
});

describe('response window — does not block', () => {
  let sql: DB;
  beforeEach(async () => { sql = await openTestDb(); await seedOrg(sql, ORG, [CONV, REQ, OPT, LATE]); });

  test('when the window passes the convener gets one ESCALATE, once even if sweep repeats; optional participants and those who responded are not counted', async () => {
    const t0 = now() - 60 * 60_000;
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'go?', kind: 'decision', convener: CONV, max_wait: 10 * 60_000,
      participants: [{ agent_id: REQ, criticality: 'required' }, { agent_id: LATE, criticality: 'required' }, { agent_id: OPT }], ts: t0 });
    await postTurn(sql, { meeting_id: mid, from_agent: LATE, text: 'present', ts: t0 + 60_000 });
    expect((await sweepMeetingNotices(sql, { nowTs: t0 + 10 * 60_000 - 1 })).escalated).toBe(0);
    expect((await sweepMeetingNotices(sql, { nowTs: t0 + 10 * 60_000 })).escalated).toBe(1);
    for (let i = 0; i < 3; i++) expect((await sweepMeetingNotices(sql, { nowTs: t0 + 50 * 60_000 })).escalated).toBe(0);
    const ns = await noticesFor(sql, mid);
    expect(ns.map(n => [n.to_agent, n.speech_act, n.from_agent])).toEqual([[CONV, 'ESCALATE', 'system:meeting-sweep']]);
    expect((ns[0]!.payload as { meeting_unresponsive: { agent_id: string } }).meeting_unresponsive.agent_id).toBe(REQ);
    expect((await part(sql, mid, REQ)).escalated_at).toBe(t0 + 10 * 60_000);
    expect((await getMeeting(sql, mid))!.state).toBe('in_session');
  });

  test('a notice without its mark (partial failure) gets only the mark — it is not sent twice', async () => {
    const t0 = now() - 60 * 60_000;
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'decision', convener: CONV, max_wait: 60_000, participants: [{ agent_id: REQ, criticality: 'required' }], ts: t0 });
    await sweepMeetingNotices(sql, { nowTs: t0 + 120_000 });
    await sql`UPDATE meeting_participants SET escalated_at = NULL WHERE meeting_id = ${mid}`;
    expect((await sweepMeetingNotices(sql, { nowTs: t0 + 240_000 })).escalated).toBe(1);
    expect((await noticesFor(sql, mid)).length).toBe(1);
    expect((await part(sql, mid, REQ)).escalated_at).toBe(t0 + 120_000);
  });

  test('a late response fills responded_at and leaves the notice already sent alone; time while adjourned is not counted', async () => {
    const t0 = now() - 60 * 60_000;
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'decision', convener: CONV, max_wait: 60_000, participants: [{ agent_id: REQ, criticality: 'required' }], ts: t0 });
    await sweepMeetingNotices(sql, { nowTs: t0 + 120_000 });
    await postTurn(sql, { meeting_id: mid, from_agent: REQ, text: 'sorry, late', ts: t0 + 300_000 });
    expect((await part(sql, mid, REQ)).responded_at).toBe(t0 + 300_000);
    expect((await noticesFor(sql, mid)).length).toBe(1);

    const m2 = await createMeeting(sql, { org_id: ORG, topic: 'paused', kind: 'decision', convener: CONV, max_wait: 60_000, participants: [{ agent_id: OPT, criticality: 'required' }], ts: t0 });
    await sql`UPDATE meetings SET state = 'adjourned' WHERE id = ${m2}`;
    expect((await sweepMeetingNotices(sql, { nowTs: t0 + 120_000 })).escalated).toBe(0);
  });

  test('the closing record (MEETING_CLOSED, minutes) lists required participants who did not respond — so a decision made without required participants shows', async () => {
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'decision', convener: CONV,
      participants: [{ agent_id: REQ, criticality: 'required' }, { agent_id: LATE, criticality: 'required' }, { agent_id: OPT }] });
    await postTurn(sql, { meeting_id: mid, from_agent: LATE, text: 'yes' });
    await closeMeeting(sql, { meeting_id: mid, outcome: 'decided', actor: CONV });
    const [a] = await queryAudit(sql, { op: 'MEETING_CLOSED', target_id: mid });
    expect((a!.meta_json as { unresponsive_required: string[] }).unresponsive_required).toEqual([REQ]);

    const m2 = await createMeeting(sql, { org_id: ORG, topic: 't2', kind: 'decision', convener: CONV, participants: [{ agent_id: REQ, criticality: 'required' }] });
    await cancelMeeting(sql, { meeting_id: m2, actor: CONV, reason: 'moot' });
    const [b] = await queryAudit(sql, { op: 'MEETING_CLOSED', target_id: m2 });
    expect((b!.meta_json as { unresponsive_required: string[] }).unresponsive_required).toEqual([REQ]);

    clearHandlersForTest();
    registerDefaultHandlers();
    await enqueueJob(sql, 'generate_minutes', { meeting_id: mid }, 'manual');
    await runJobs(sql);
    const [min] = await sql<Array<{ compiled_truth: string }>>`SELECT compiled_truth FROM memories WHERE meta_json->>'meeting_id' = ${mid} AND meta_json->>'kind' = 'meeting_minutes'`;
    expect(min!.compiled_truth).toContain(`no response (required): ${REQ}`);
  });

  test('tick wiring — the notice sweep runs only when the sweep_meetings switch (SEDEON_MEETING_SWEEP) is on', async () => {
    const t0 = now() - 60 * 60_000;
    const mid = await createMeeting(sql, { org_id: ORG, topic: 't', kind: 'decision', convener: CONV, max_wait: 60_000,
      participants: [{ agent_id: REQ, criticality: 'required' }, { agent_id: OPT }], ts: t0 });
    await sql`DELETE FROM messages WHERE payload->'meeting_invite'->>'meeting_id' = ${mid} AND to_agent = ${OPT}`;
    const off = await runTick(sql, {});
    expect([off.meeting_invites_repaired, off.meeting_unresponsive]).toEqual([0, 0]);
    const on = await runTick(sql, { sweep_meetings: true });
    expect([on.meeting_invites_repaired, on.meeting_unresponsive]).toEqual([1, 1]);
    expect((await invitesTo(sql, mid, OPT)).length).toBe(1);
  });
});

describe('surface', () => {
  test('meeting.open(max_wait), meeting.turn(to), meeting.get(calls) in both modes, and resolved in GET /api/inbox/:agent', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, [CONV, REQ, OPT]);
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const tok = async (sub: string) => (await issueToken(sql, { sub, caps: ['meeting:convene', 'messages:send', 'messages:read', 'memory:read'], org: ORG, privateKey })).token;
    const clients: Client[] = [];
    try {
      for (const mode of ['api', 'direct'] as const) {
        const connect = async (sub: string) => {
          const t = await tok(sub);
          const server = await buildMcpServer(mode === 'api' ? { apiUrl: base, apiToken: t, userId: ORG } : { sql, apiToken: t, userId: ORG, publicKey });
          const [ct, st] = InMemoryTransport.createLinkedPair();
          await server.connect(st);
          const client = new Client({ name: `mi-${mode}`, version: '0' });
          await client.connect(ct); clients.push(client);
          return async (name: string, args: Record<string, unknown>) => {
            const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
            if (r.isError) throw new Error(r.content[0]!.text);
            return JSON.parse(r.content[0]!.text) as Record<string, unknown>;
          };
        };
        const conv = await connect(CONV), req = await connect(REQ);
        const { id } = await conv('meeting.open', { topic: `surface ${mode}`, kind: 'decision', max_wait: 5 * 60_000,
          participants: [{ agent_id: REQ, criticality: 'required' }, { agent_id: OPT }] }) as { id: string };
        expect((await getMeeting(sql, id))!.max_wait, mode).toBe(5 * 60_000);
        expect((await invitesTo(sql, id)).map(m => m.to_agent), mode).toEqual([OPT, REQ]);
        const turn = await conv('meeting.turn', { meeting_id: id, text: 'your call?', to: [REQ] }) as { calls?: Array<{ to: string; message_id: string | null }> };
        expect(turn.calls?.map(c => c.to), mode).toEqual([REQ]);
        await expect(conv('meeting.turn', { meeting_id: id, text: 'x', to: ['agent:nobody'] }), mode).rejects.toThrow(/only participants can be called on/);
        await req('meeting.turn', { meeting_id: id, text: 'yes' });
        const got = await req('meeting.get', { meeting_id: id }) as { calls: Array<{ to_agent: string; status: string }>; participants: Array<{ agent_id: string; invited_at: number | null; responded_at: number | null }> };
        expect(got.calls.map(c => [c.to_agent, c.status]), mode).toEqual([[REQ, 'answered']]);
        const p = got.participants.find(x => x.agent_id === REQ)!;
        expect(p.invited_at != null && p.responded_at != null, mode).toBe(true);
      }
      const rows = (await (await fetch(`${base}/api/inbox/${encodeURIComponent(REQ)}`, { headers: { authorization: `Bearer ${await tok(REQ)}` } })).json() as { rows: Array<{ subject: string; resolved: boolean; payload: Record<string, unknown> | null }> }).rows;
      const notices = rows.filter(r => r.payload?.['meeting_invite'] || r.payload?.['meeting_call']);
      expect(notices.length).toBe(4);
      expect(notices.every(r => r.resolved === true)).toBe(true);
      const queue = (await (await fetch(`${base}/api/inbox?limit=100`, { headers: { authorization: `Bearer ${await tok(REQ)}` } })).json() as { rows: unknown[] }).rows;
      expect(queue.length).toBe(0);
      await seedOrg(sql, 'org:other', [OUT]);
      const [one] = await sql<Array<{ id: string }>>`SELECT id FROM meetings WHERE topic = 'surface api'`;
      const add = (body: unknown, t: string) => fetch(`${base}/api/meetings/${one!.id}/participants`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${ORG}, ${'agent:late2'}, ${now()}) ON CONFLICT DO NOTHING`;
      expect((await add({ agent_id: 'agent:late2' }, await tok(CONV))).status).toBe(200);
      expect((await invitesTo(sql, one!.id, 'agent:late2')).length).toBe(1);
      expect((await add({ agent_id: OUT }, await tok(CONV))).status).toBe(400);
      const otherTok = (await issueToken(sql, { sub: OUT, caps: ['meeting:convene'], org: 'org:other', privateKey })).token;
      expect((await add({ agent_id: OPT }, otherTok)).status).toBe(404);
    } finally {
      for (const c of clients) await c.close();
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  }, 30_000);   // a server plus four MCP clients — the default 5 s is not enough.
});
