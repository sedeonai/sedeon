import { wsProtocols } from './_ws.ts';
import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now, type DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { startServer } from '../src/server.ts';
import { registerAgent } from '../src/principals.ts';
import { sendMessage, ackMessage } from '../src/messages.ts';
import { createMeeting, postTurn } from '../src/meetings.ts';
import { seedOrg } from './adversarial/_helpers.ts';
import { waitFor, settle } from './_wait.ts';

const prevReq = process.env['SEDEON_API_REQUIRE_TOKEN'];
beforeAll(() => { process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on'; });
afterAll(async () => {
  if (prevReq === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevReq;
  await closeTestDb();
});

type W = { shown: number; total: number | null; omitted: number | null; more: boolean; limit: number; order: string };
type Body = Record<string, unknown>;

async function serverFor(sql: DB, ORG: string) {
  const keys = await generateTestKeyPair();
  const handle = await startServer({ sql, publicKey: keys.publicKey, port: 0, kek: null });
  const port = handle.server.port;
  const base = `http://localhost:${port}`;
  const tok = async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, privateKey: keys.privateKey, org: ORG })).token;
  const call = async (t: string, path: string, init: RequestInit = {}): Promise<{ status: number; body: Body }> => {
    const res = await fetch(`${base}${path}`, { ...init, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' } });
    const text = await res.text();
    let body: Body;
    try { body = JSON.parse(text) as Body; } catch { body = { raw: text }; }
    return { status: res.status, body };
  };
  return { port, tok, call, stop: () => handle.stop() };
}

async function seed(sql: DB, ORG: string): Promise<void> {
  await seedOrg(sql, ORG, ['agent:a', 'agent:b', 'agent:c', 'human:owner']);
  for (const a of ['agent:a', 'agent:b', 'agent:c', 'human:owner']) await registerAgent(sql, { agent_id: a, org_id: ORG });
}

/** 20 messages via to + 5 via cc (the main recipient is c) — a has 25 open messages. */
async function fill(sql: DB, ORG: string): Promise<void> {
  for (let i = 0; i < 20; i++) await sendMessage(sql, { from_agent: 'agent:b', to_agent: 'agent:a', speech_act: 'INFORM', scope: 'wri', org_id: ORG, subject: `to-${i}` });
  for (let i = 0; i < 5; i++) await sendMessage(sql, { from_agent: 'agent:b', to_agent: 'agent:c', cc_agents: ['agent:a'], speech_act: 'INFORM', scope: 'wri', org_id: ORG, subject: `cc-${i}` });
}

describe('GET /api/inbox — window', () => {
  test('25 open messages (including 5 cc) — shows the default 20 and gives total 25 · 5 not shown · the time of the newest one not shown · a note line', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wri1';
    await seed(sql, ORG);
    await fill(sql, ORG);
    const s = await serverFor(sql, ORG);
    try {
      const r = await s.call(await s.tok('agent:a', ['messages:read']), '/api/inbox');
      expect(r.status).toBe(200);
      expect((r.body['rows'] as unknown[]).length).toBe(20);
      const w = r.body['window'] as W;
      expect([w.shown, w.total, w.omitted, w.more, w.limit]).toEqual([20, 25, 5, true, 20]);
      expect(r.body['total_open']).toBe(25);
      expect(typeof r.body['newest_omitted_ts']).toBe('number');
      expect(r.body['pinned']).toBe(0);
      expect(String(r.body['note'])).toContain('showing 20 of 25 open messages');
      expect(String(r.body['note'])).toContain('5 not shown');
      expect(String(r.body['note'])).toContain('POST /api/messages/:id/ack');
    } finally { await s.stop(); }
  });

  test('the requested cap is clamped and reported in window.limit (it used to be silently 100) · order=newest · an unknown order is 400', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wri2';
    await seed(sql, ORG);
    await fill(sql, ORG);
    const s = await serverFor(sql, ORG);
    try {
      const A = await s.tok('agent:a', ['messages:read']);
      const big = await s.call(A, '/api/inbox?limit=500');
      expect((big.body['window'] as W).limit).toBe(100);
      expect((big.body['window'] as W).shown).toBe(25);
      expect((big.body['window'] as W).more).toBe(false);
      const newest = await s.call(A, '/api/inbox?order=newest&limit=3');
      expect((newest.body['rows'] as Array<{ subject: string }>).map(m => m.subject)).toEqual(['cc-4', 'cc-3', 'cc-2']);
      expect((newest.body['window'] as W).order).toContain('newest first');
      expect((await s.call(A, '/api/inbox?order=sideways')).status).toBe(400);
      expect((await s.call(A, '/api/inbox?limit=abc')).status).toBe(400);
      expect((await s.call(A, '/api/inbox?since=abc')).status).toBe(400);
    } finally { await s.stop(); }
  });

  test('WS inbox — data is the array as it is · window · note · total_open · pinned · clamped to the cap of 100 and reported · an unknown order is ok:false', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wri3';
    await seed(sql, ORG);
    await fill(sql, ORG);
    const s = await serverFor(sql, ORG);
    const ws = new WebSocket(`ws://localhost:${s.port}/ws`, wsProtocols(await s.tok('agent:a', ['messages:read'])));
    try {
      await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error('ws error')); });
      const frames: Body[] = [];
      ws.onmessage = (e) => { frames.push(JSON.parse(String(e.data)) as Body); };
      const ask = async (req_id: string, payload: Record<string, unknown>): Promise<Body> => {
        ws.send(JSON.stringify({ type: 'inbox', req_id, payload }));
        await waitFor(() => frames.some(f => f['type'] === 'response' && f['req_id'] === req_id), { label: `ws inbox ${req_id}` });
        return frames.find(f => f['type'] === 'response' && f['req_id'] === req_id)!;
      };
      const r1 = await ask('i1', { limit: 10 });
      expect(r1['ok']).toBe(true);
      expect(Array.isArray(r1['data'])).toBe(true);
      expect((r1['data'] as unknown[]).length).toBe(10);
      expect([(r1['window'] as W).shown, (r1['window'] as W).total, (r1['window'] as W).omitted]).toEqual([10, 25, 15]);
      expect(r1['total_open']).toBe(25);
      expect(r1['pinned']).toBe(0);
      expect(String(r1['note'])).toContain('15 not shown');
      expect(String(r1['note'])).toContain("{type:'ack'");
      const r2 = await ask('i2', { limit: 999 });
      expect((r2['window'] as W).limit).toBe(100);
      const r3 = await ask('i3', { order: 'sideways' });
      expect(r3['ok']).toBe(false);
    } finally {
      try { ws.close(); } catch { /* already closed */ }
      await s.stop();
    }
  });

  test('a message sent through REST sends a thin inbox notification only to the connection of the recipient (no body · no sender)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wri4';
    await seed(sql, ORG);
    const s = await serverFor(sql, ORG);
    const open = async (sub: string): Promise<{ ws: WebSocket; frames: Body[] }> => {
      const ws = new WebSocket(`ws://localhost:${s.port}/ws`, wsProtocols(await s.tok(sub, ['messages:read'])));
      await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error('ws error')); });
      const frames: Body[] = [];
      ws.onmessage = (e) => { frames.push(JSON.parse(String(e.data)) as Body); };
      return { ws, frames };
    };
    const a = await open('agent:a');
    const c = await open('agent:c');
    try {
      const sent = await s.call(await s.tok('agent:b', ['messages:send']), '/api/messages', {
        method: 'POST', body: JSON.stringify({ to_agent: 'agent:a', speech_act: 'INFORM', scope: 'wri4', subject: 'private subject' }),
      });
      expect(sent.status).toBe(200);
      await waitFor(() => a.frames.some(f => f['kind'] === 'inbox'), { label: 'recipient inbox push' });
      const push = a.frames.find(f => f['kind'] === 'inbox')!;
      expect(push['type']).toBe('org_context_updated');
      expect(push['to']).toEqual(['agent:a']);
      expect(JSON.stringify(push)).not.toContain('private subject');
      await settle(200, 'a connection that is not a recipient (agent:c) must get no notice — waiting longer would not make a missing one appear');
      expect(c.frames.some(f => f['kind'] === 'inbox')).toBe(false);
    } finally {
      for (const x of [a, c]) { try { x.ws.close(); } catch { /* already closed */ } }
      await s.stop();
    }
  });
});

describe('GET /api/inbox/:agent — mailbox window', () => {
  test('box=received is filtered in SQL and read on by the (ts, id) cursor · totals · role · the ack of the viewer (my_acked_at) · meeting turns are not in sent', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrm1';
    await seed(sql, ORG);
    await fill(sql, ORG);
    for (let i = 0; i < 3; i++) await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'agent:b', speech_act: 'INFORM', scope: 'wrm', org_id: ORG, subject: `sent-${i}` });
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'standup', kind: 'discussion', convener: 'agent:a' });
    await postTurn(sql, { meeting_id: mid, from_agent: 'agent:a', text: 'my turn' });
    const [cc0] = await sql<Array<{ id: string }>>`SELECT id FROM messages WHERE subject = 'cc-0'`;
    await ackMessage(sql, { message_id: cc0!.id, actor: 'agent:a' });   // the ack of a cc recipient goes in message_acks — the acked_at of the main recipient stays NULL
    const s = await serverFor(sql, ORG);
    try {
      const A = await s.tok('agent:a', ['messages:read']);
      const p1 = await s.call(A, '/api/inbox/agent:a?box=received&limit=10');
      expect(p1.status).toBe(200);
      const w1 = p1.body['window'] as W;
      expect([w1.shown, w1.total, w1.omitted, w1.more]).toEqual([10, 25, 15, true]);
      expect(p1.body['totals']).toEqual({ received: 25, sent: 3, open: 24 });
      expect(typeof p1.body['next_before']).toBe('string');
      const p2 = await s.call(A, `/api/inbox/agent:a?box=received&limit=10&before=${encodeURIComponent(String(p1.body['next_before']))}`);
      expect((p2.body['window'] as W).total).toBe(15);
      const ids1 = (p1.body['rows'] as Array<{ id: string }>).map(r => r.id);
      expect((p2.body['rows'] as Array<{ id: string }>).some(r => ids1.includes(r.id))).toBe(false);
      const all = (await s.call(A, '/api/inbox/agent:a?box=received&limit=100')).body['rows'] as Array<{ id: string; role: string; my_acked_at: number | null; acked_at: number | null }>;
      const acked = all.find(r => r.id === cc0!.id)!;
      expect(acked.role).toBe('cc');
      expect(typeof acked.my_acked_at).toBe('number');
      expect(acked.acked_at).toBeNull();
      const sent = (await s.call(A, '/api/inbox/agent:a?box=sent')).body['rows'] as Array<{ subject: string | null; to_agent: string }>;
      expect(sent.map(r => r.subject).sort()).toEqual(['sent-0', 'sent-1', 'sent-2']);
      const open = await s.call(A, '/api/inbox/agent:a?open=1&limit=100');
      expect((open.body['window'] as W).total).toBe(24);
    } finally { await s.stop(); }
  });

  test('an unknown box · an unknown before is 400 · another mailbox only with admin:read', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrm2';
    await seed(sql, ORG);
    const s = await serverFor(sql, ORG);
    try {
      const A = await s.tok('agent:a', ['messages:read']);
      expect((await s.call(A, '/api/inbox/agent:a?box=junk')).status).toBe(400);
      expect((await s.call(A, '/api/inbox/agent:a?before=NOPE')).status).toBe(400);
      expect((await s.call(A, '/api/inbox/agent:a?limit=0')).status).toBe(400);
      expect((await s.call(A, '/api/inbox/agent:b')).status).toBe(403);
    } finally { await s.stop(); }
  });
});

describe('GET /api/inbox/agents · GET /api/messages/:id — waiting per recipient', () => {
  test('all organization members (including 0 waiting) · cc waiting is counted · a meeting id is not a member · no other organization', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wra1';
    await seed(sql, ORG);
    await seedOrg(sql, 'org:other', ['agent:z']);
    for (let i = 0; i < 3; i++) await sendMessage(sql, { from_agent: 'agent:c', to_agent: 'agent:a', cc_agents: ['agent:b'], speech_act: 'INFORM', scope: 'wra', org_id: ORG, subject: `x${i}` });
    for (let i = 0; i < 3; i++) await ackMessage(sql, { message_id: (await sql<Array<{ id: string }>>`SELECT id FROM messages WHERE subject = ${`x${i}`}`)[0]!.id, actor: 'agent:a' });
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'sync', kind: 'discussion', convener: 'agent:c' });
    await postTurn(sql, { meeting_id: mid, from_agent: 'agent:c', text: 'turn' });
    const s = await serverFor(sql, ORG);
    try {
      const r = await s.call(await s.tok('human:owner', ['admin:read']), '/api/inbox/agents');
      expect(r.status).toBe(200);
      const rows = r.body['rows'] as Array<{ agent_id: string; pending: number }>;
      const by = Object.fromEntries(rows.map(x => [x.agent_id, x.pending]));
      expect(by).toEqual({ 'agent:a': 0, 'agent:b': 3, 'agent:c': 0, 'human:owner': 0 });
      expect(rows[0]!.agent_id).toBe('agent:b');
      expect(r.body['total']).toBe(4);
      expect((r.body['window'] as W).more).toBe(false);
      expect(rows.some(x => x.agent_id === mid || x.agent_id === 'agent:z')).toBe(false);
    } finally { await s.stop(); }
  });

  test('when a cc recipient acks, my_acked_at of GET /api/messages/:id is set and acked_at (main recipient) stays as it is', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrg1';
    await seed(sql, ORG);
    const id = await sendMessage(sql, { from_agent: 'agent:b', to_agent: 'agent:c', cc_agents: ['agent:a'], speech_act: 'INFORM', scope: 'wrg', org_id: ORG, subject: 'cc me' });
    await ackMessage(sql, { message_id: id, actor: 'agent:a' });
    const s = await serverFor(sql, ORG);
    try {
      const mine = await s.call(await s.tok('agent:a', ['messages:read']), `/api/messages/${id}`);
      expect(typeof mine.body['my_acked_at']).toBe('number');
      expect(mine.body['acked_at']).toBeNull();
      const primary = await s.call(await s.tok('agent:c', ['messages:read']), `/api/messages/${id}`);
      expect(primary.body['my_acked_at']).toBeNull();
    } finally { await s.stop(); }
  });
});

describe('GET /api/outbox — window of sent messages', () => {
  test('newest first, limit rows + whether more exist + older ones by before · no meeting turns · an unknown before is 400', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wro1';
    await seed(sql, ORG);
    for (let i = 0; i < 5; i++) await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'agent:b', speech_act: 'INFORM', scope: 'wro', org_id: ORG, subject: `s${i}` });
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'sync', kind: 'discussion', convener: 'agent:a' });
    await postTurn(sql, { meeting_id: mid, from_agent: 'agent:a', text: 'turn' });
    const s = await serverFor(sql, ORG);
    try {
      const A = await s.tok('agent:a', ['messages:read']);
      const p1 = await s.call(A, '/api/outbox?limit=3');
      expect((p1.body['rows'] as Array<{ subject: string }>).map(r => r.subject)).toEqual(['s4', 's3', 's2']);
      expect((p1.body['window'] as W).more).toBe(true);
      expect(String(p1.body['note'])).toContain('?before=');
      const p2 = await s.call(A, `/api/outbox?limit=3&before=${encodeURIComponent(String(p1.body['next_before']))}`);
      expect((p2.body['rows'] as Array<{ subject: string }>).map(r => r.subject)).toEqual(['s1', 's0']);
      expect((p2.body['window'] as W).more).toBe(false);
      expect((await s.call(A, '/api/outbox?before=NOPE')).status).toBe(400);
    } finally { await s.stop(); }
  });
});

describe('POST /api/messages — refused input', () => {
  test('an unknown speech_act, or default_action_at on anything but a PROPOSE, is a 400 that names what is allowed — not a bare 500', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wri-in';
    await seed(sql, ORG);
    const s = await serverFor(sql, ORG);
    try {
      const t = await s.tok('agent:b', ['messages:send']);
      const post = (body: Body) => s.call(t, '/api/messages', { method: 'POST', body: JSON.stringify(body) });
      const unknown = await post({ to_agent: 'agent:a', speech_act: 'SHOUT', scope: 'wri', subject: 'x' });
      expect(unknown.status).toBe(400);
      expect(String(unknown.body['error'])).toContain("unknown speech_act 'SHOUT'");
      expect(String(unknown.body['error'])).toContain('INFORM, ASK, PROPOSE, REQUEST, COMMIT, DECIDE, REPORT, ESCALATE');
      const early = await post({ to_agent: 'agent:a', speech_act: 'INFORM', scope: 'wri', subject: 'x', default_action_at: now() + 60_000 });
      expect(early.status).toBe(400);
      expect(String(early.body['error'])).toContain('default_action_at is allowed only with speech_act PROPOSE');
      expect((await sql`SELECT count(*)::int AS n FROM messages WHERE from_agent = 'agent:b'`)[0]!['n']).toBe(0);
      const proposal = await post({ to_agent: 'agent:a', speech_act: 'PROPOSE', scope: 'wri', subject: 'x', default_action_at: now() + 60_000 });
      expect(proposal.status).toBe(200);
    } finally { await s.stop(); }
  });
});
