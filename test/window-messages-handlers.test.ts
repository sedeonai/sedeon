import { test, expect, describe, afterAll, afterEach } from 'bun:test';
import { openTestDb, closeTestDb, now, ulid } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { sendMessage, ackMessage, getMessage, inbox, makeOpenAIReversibilityClassifier, REVERSIBILITY_INPUT_MAX_CHARS } from '../src/messages.ts';
import { makeProcessProposalHandler, makeBriefingHandler, makeGenerateMinutesHandler } from '../src/handlers.ts';
import { scanPendingProposals, scanPendingProposalsWindow, runTick, findIdleSessions } from '../src/triggers.ts';
import { createMeeting, postTurn, closeMeeting } from '../src/meetings.ts';
import { remember, compress } from '../src/memory.ts';
import { seedOrg } from './adversarial/_helpers.ts';
import { putAttachment } from '../src/attachments.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:wh';
const PAT = 'agent:pat', ERIN = 'agent:erin', BOSS = 'user:boss', RESIDENT = 'agent:resident';

type Row = { id: string; from_agent: string; to_agent: string; cc_agents: string[]; speech_act: string; subject: string | null; reply_to: string | null; payload: Record<string, unknown> | null };
const msgsReplyingTo = async (sql: DB, id: string): Promise<Row[]> =>
  [...await sql<Row[]>`SELECT id, from_agent, to_agent, cc_agents, speech_act, subject, reply_to, payload FROM messages WHERE reply_to = ${id} ORDER BY ts, id`];
const propose = (sql: DB, o: { from?: string; to?: string; subject: string; due: number; scope: string; payload?: Record<string, unknown>; org?: boolean }) =>
  sendMessage(sql, { from_agent: o.from ?? PAT, to_agent: o.to ?? ERIN, speech_act: 'PROPOSE', subject: o.subject, default_action_at: o.due,
    scope: o.scope, ...(o.payload ? { payload: o.payload } : {}), ...(o.org ? { org_id: ORG } : {}) });

describe('PROPOSE default action — reversible', () => {
  test('after the auto-ack the recipient gets an INFORM (cc to the sender) · it stays in the inbox and the original is gone · it also shows in the reply list of the sender', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, [PAT, ERIN]);
    const due = now() - 1000;
    const id = await propose(sql, { subject: 'move the sync to 3pm', due, scope: 'wh1', payload: { reversible: true }, org: true });
    await makeProcessProposalHandler({ escalate_target: BOSS })(sql, { message_id: id, reversible: true });
    expect((await getMessage(sql, { id }))!.acked_at).not.toBeNull();
    const [notice] = await msgsReplyingTo(sql, id);
    expect([notice!.from_agent, notice!.to_agent, notice!.cc_agents, notice!.speech_act]).toEqual(['system', ERIN, [PAT], 'INFORM']);
    expect(notice!.subject).toBe('Default action taken: move the sync to 3pm');
    const body = String(notice!.payload!['body']);
    expect(body).toContain('accepted by default');
    expect(body).toContain(`messages.get ${id}`);
    expect(body).toContain(new Date(due).toISOString());
    expect((notice!.payload!['proposal_default_action'] as { message_id: string }).message_id).toBe(id);
    const erinBox = (await inbox(sql, { agent_id: ERIN })).map(m => m.id);
    expect(erinBox).toEqual([notice!.id]);
    expect((await inbox(sql, { agent_id: PAT })).map(m => m.id)).toEqual([notice!.id]);
    await makeProcessProposalHandler({ escalate_target: BOSS })(sql, { message_id: id, reversible: true });
    expect((await msgsReplyingTo(sql, id)).length).toBe(1);
  });

  test('no cc when the sender is a system identity · the default action is not undone when the notification fails (recipient outside the organization)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, [ERIN]);
    const sys = await propose(sql, { from: 'system:planner', subject: 'sys', due: now() - 10, scope: 'wh1b' });
    await makeProcessProposalHandler({ escalate_target: BOSS })(sql, { message_id: sys, reversible: true });
    expect((await msgsReplyingTo(sql, sys))[0]!.cc_agents).toEqual([]);
    // an organization message whose sender is not a member of that organization → the organization check of the notification blocks it — the ack stays
    const orphan = await sendMessage(sql, { from_agent: 'agent:gone', to_agent: ERIN, speech_act: 'PROPOSE', subject: 'x', default_action_at: now() - 10, scope: 'wh1c' });
    await sql`UPDATE messages SET org_id = ${ORG} WHERE id = ${orphan}`;
    await makeProcessProposalHandler({ escalate_target: BOSS })(sql, { message_id: orphan, reversible: true });
    expect((await getMessage(sql, { id: orphan }))!.acked_at).not.toBeNull();
    expect((await msgsReplyingTo(sql, orphan)).length).toBe(0);
  });
});

describe('PROPOSE default action — irreversible · scan window', () => {
  test('a raised proposal leaves the scan and ESCALATE is not sent again · it has a body · an ESCALATE sent by a resident does not count as escalation', async () => {
    const sql = await openTestDb();
    const scope = 'wh2';
    const due = now() - 1000;
    const id = await propose(sql, { subject: 'delete the archive', due, scope });
    expect(await scanPendingProposals(sql, { now: due + 100, scope })).toBe(1);
    const h = makeProcessProposalHandler({ escalate_target: BOSS });
    await h(sql, { message_id: id });
    const esc = (await msgsReplyingTo(sql, id)).filter(m => m.speech_act === 'ESCALATE');
    expect(esc.length).toBe(1);
    expect(String(esc[0]!.payload!['body'])).toContain('NOT accepted by default');
    expect(esc[0]!.payload!['original_message_id']).toBe(id);
    await sql`UPDATE jobs SET state = 'done' WHERE kind = 'process_proposal'`;
    expect(await scanPendingProposals(sql, { now: due + 200, scope })).toBe(0);
    await h(sql, { message_id: id });
    expect((await msgsReplyingTo(sql, id)).filter(m => m.speech_act === 'ESCALATE').length).toBe(1);
    expect((await getMessage(sql, { id }))!.acked_at).toBeNull();

    // negative control — an ESCALATE reply from a resident carrying the same key does not count as escalation (it cannot stop the timer)
    const id2 = await propose(sql, { subject: 'publish the post', due, scope });
    await sendMessage(sql, { from_agent: ERIN, to_agent: PAT, speech_act: 'ESCALATE', reply_to: id2, scope, payload: { original_message_id: id2 } });
    expect(await scanPendingProposals(sql, { now: due + 300, scope })).toBe(1);
  });

  test('number of expired proposals left outside the window · ordered by (default_action_at, id) · proposals_due_left of runTick', async () => {
    const sql = await openTestDb();
    const scope = 'wh2b';
    const due = now() - 5000;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(await propose(sql, { subject: `p${i}`, due, scope }));
    const r = await scanPendingProposalsWindow(sql, { now: due + 100, scope, limit: 2 });
    expect(r.enqueued).toBe(2);
    expect(r.window).toEqual({ shown: 2, total: 3, omitted: 1, more: true, limit: 2, order: 'oldest due first' });
    const jobs = await sql<Array<{ payload: { message_id: string } }>>`SELECT payload FROM jobs WHERE kind = 'process_proposal' ORDER BY created_at, id`;
    expect(jobs.map(j => j.payload.message_id)).toEqual([...ids].sort().slice(0, 2));
    const tick = await runTick(sql, { scan_proposals: true, asOf: due + 100 });
    expect([tick.enqueued_proposals, tick.proposals_due_left]).toEqual([1, 0]);
    expect((await runTick(sql, {})).proposals_due_left).toBe(0);
  });
});

describe('reversible verdict input', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  test('over the cap the model is not called and the result is irreversible · within the cap nothing is cut and everything is sent', async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(String((JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> }).messages[1]!.content));
      return new Response(JSON.stringify({ choices: [{ message: { content: 'REVERSIBLE' } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const classify = makeOpenAIReversibilityClassifier({ apiKey: 'k', baseUrl: 'http://127.0.0.1:9' });
    const long = `Subject: tidy\nBody: ${'a'.repeat(REVERSIBILITY_INPUT_MAX_CHARS)} — and then wipe the backups`;
    expect(await classify(long)).toBe(false);
    expect(calls.length).toBe(0);
    const mid = `Subject: tidy\nBody: ${'b'.repeat(3000)} END`;
    expect(await classify(mid)).toBe(true);
    expect(calls).toEqual([mid]);
  });
});

describe('WH-4 briefing', () => {
  test('messages received by cc are included and marked · the ack on a cc row belongs to the viewer · a resident that only got cc also gets a briefing', async () => {
    const sql = await openTestDb();
    const since = now() - 3_600_000;
    await sendMessage(sql, { from_agent: PAT, to_agent: RESIDENT, speech_act: 'REQUEST', subject: 'direct one', scope: 'b' });
    const ccA = await sendMessage(sql, { from_agent: PAT, to_agent: ERIN, cc_agents: [RESIDENT], speech_act: 'INFORM', subject: 'cc acked by erin only', scope: 'b' });
    const ccB = await sendMessage(sql, { from_agent: PAT, to_agent: ERIN, cc_agents: [RESIDENT], speech_act: 'INFORM', subject: 'cc acked by me', scope: 'b' });
    await ackMessage(sql, { message_id: ccA, actor: ERIN });
    await ackMessage(sql, { message_id: ccB, actor: RESIDENT });
    await makeBriefingHandler()(sql, { user_id: ORG, agent_id: RESIDENT, since });
    const [mem] = await sql<Array<{ compiled_truth: string; meta_json: Record<string, number> }>>`
      SELECT compiled_truth, meta_json FROM memories WHERE user_id = ${ORG} AND agent_id = ${RESIDENT} AND tmt_level = 'daily'`;
    const md = mem!.compiled_truth;
    expect(md).toContain('Messages: 3 (to you 1 · cc 2)');
    const line = (s: string) => md.split('\n').find(l => l.includes(s)) ?? '';
    expect(line('cc acked by erin only')).toContain('(cc: you)');
    expect(line('cc acked by erin only')).not.toContain('(acked)');
    expect(line('cc acked by me')).toContain('(acked)');
    expect(line('direct one')).not.toContain('(cc: you)');
    expect([mem!.meta_json['message_count'], mem!.meta_json['cc_message_count']]).toEqual([3, 2]);

    await sendMessage(sql, { from_agent: PAT, to_agent: ERIN, cc_agents: ['agent:cc-only'], speech_act: 'INFORM', subject: 'only cc', scope: 'b' });
    await makeBriefingHandler()(sql, { user_id: ORG, agent_id: 'agent:cc-only', since });
    expect((await sql`SELECT 1 FROM memories WHERE user_id = ${ORG} AND agent_id = 'agent:cc-only' AND tmt_level = 'daily'`).length).toBe(1);
  });

  test('Needs attention — the 20 highest-scored of 23 open ones · the header line and meta carry the full count', async () => {
    const sql = await openTestDb();
    const t = now();
    for (let i = 0; i < 23; i++) {
      await sql`
        INSERT INTO attention_items (id, org_id, type, ref_kind, ref_id, score, state, consumer, first_seen, last_seen, meta_json, created_at, updated_at)
        VALUES (${ulid(t)}, ${ORG}, 'OFF_TRACK', 'kr', ${`kr-${i}`}, ${i}, 'open', 'planning', ${t}, ${t}, ${sql.json({ description: `item ${i}` } as never)}, ${t}, ${t})`;
    }
    await makeBriefingHandler()(sql, { user_id: ORG, agent_id: RESIDENT });
    const [mem] = await sql<Array<{ compiled_truth: string; meta_json: Record<string, number> }>>`
      SELECT compiled_truth, meta_json FROM memories WHERE user_id = ${ORG} AND agent_id = ${RESIDENT} AND tmt_level = 'daily'`;
    const head = mem!.compiled_truth.split('\n').find(l => l.startsWith('## Needs attention'))!;
    expect(head).toContain('showing 20 of 23 item(s) (highest score first) — 3 not shown');
    expect([mem!.meta_json['attention_count'], mem!.meta_json['attention_shown']]).toEqual([23, 20]);
    expect(mem!.compiled_truth).toContain('item 22');
    expect(mem!.compiled_truth).not.toContain('item 2 ');
  });
});

describe('meeting minutes', () => {
  test('a turn with only attachments — file name · id · how to fetch · (no text) when there is no body', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, [PAT, ERIN]);
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'files', kind: 'discussion', convener: PAT, participants: [{ agent_id: ERIN }] });
    const f1 = await putAttachment(sql, { filename: 'plan.pdf', content_type: 'application/pdf', data: new Uint8Array(1234).fill(1), uploaded_by: ERIN });
    await postTurn(sql, { meeting_id: mid, from_agent: ERIN, text: '', attachments: [{ id: f1.id, filename: 'plan.pdf', size_bytes: 1234 }] });
    await postTurn(sql, { meeting_id: mid, from_agent: PAT, text: 'read it' });
    await closeMeeting(sql, { meeting_id: mid, outcome: 'dropped', actor: PAT });
    await makeGenerateMinutesHandler()(sql, { meeting_id: mid });
    const [mem] = await sql<Array<{ compiled_truth: string }>>`SELECT compiled_truth FROM memories WHERE meta_json->>'meeting_id' = ${mid}`;
    const lines = mem!.compiled_truth.split('\n');
    expect(lines).toContain(`- [${ERIN}] (no text) [attachments: plan.pdf (file ${f1.id}, 1234 bytes) — download with GET /api/files/<id>]`);
    expect(lines).toContain(`- [${PAT}] read it`);
  });
});

describe('idle trigger', () => {
  test('a compressed session is picked up again when an event arrives after it · not picked up without a new event', async () => {
    const sql = await openTestDb();
    const T_OLD = 1_700_000_000_000;
    await remember(sql, 'first part', { user_id: 'alice', agent_id: 'codex', session_id: 's1', ts: T_OLD });
    await compress(sql, { user_id: 'alice', agent_id: 'codex', session_id: 's1', extract_facts: false });
    const asOf = T_OLD + 31 * 60_000;
    expect((await findIdleSessions(sql, { idle_minutes: 30, asOf })).length).toBe(0);
    const ev = await remember(sql, 'resumed later', { user_id: 'alice', agent_id: 'codex', session_id: 's1', ts: T_OLD + 30_000 });
    // make it deterministic that the ingest time is later than the compression — so they do not land in the same ms
    await sql`UPDATE events SET recorded_at = (SELECT MAX(created_at) FROM memories WHERE context = 's1') + 1000 WHERE id = ${ev}`;
    const found = await findIdleSessions(sql, { idle_minutes: 30, asOf });
    expect(found.map(s => s.session_id)).toEqual(['s1']);
  });
});
