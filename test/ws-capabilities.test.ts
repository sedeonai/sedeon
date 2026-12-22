import { wsProtocols } from './_ws.ts';
import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken, verifyToken } from '../src/auth.ts';
import { startServer } from '../src/server.ts';
import { registerAgent } from '../src/principals.ts';
import { sendMessage } from '../src/messages.ts';
import { suspendAgent } from '../src/agent-suspension.ts';
import { seedOrg } from './adversarial/_helpers.ts';
import { waitFor } from './_wait.ts';

// The WebSocket is a second way to read, send and acknowledge messages — it must ask for the same capabilities and run the same checks as REST.

const prevReq = process.env['SEDEON_API_REQUIRE_TOKEN'];
beforeAll(() => { process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on'; });
afterAll(async () => {
  if (prevReq === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevReq;
  await closeTestDb();
});

type Body = Record<string, unknown>;
const X = 'agent:wscap-x';
const CEO = 'user:wscap-ceo';
const PEER = 'agent:wscap-peer';
const HOLDER = 'agent:wscap-holder';

/** Stands in for the push backend: it keeps each subscriber's callback, so a test can push as the backend would. */
function fakeSubscriber() {
  const callbacks = new Map<string, (msg: unknown) => void>();
  return {
    callbacks,
    subscriber: {
      subscribe: async (agent_id: string, cb: (msg: unknown) => void) => { callbacks.set(agent_id, cb); },
      unsubscribe: async (agent_id: string) => { callbacks.delete(agent_id); },
      close: async () => { callbacks.clear(); },
    },
  };
}

async function setup(ORG: string, xCaps: string[] | null, extra: Partial<Parameters<typeof startServer>[0]> = {}) {
  const sql: DB = await openTestDb();
  await seedOrg(sql, ORG, [X, CEO, PEER, HOLDER]);
  await registerAgent(sql, { agent_id: X, org_id: ORG, ...(xCaps ? { execution_profile: { caps: xCaps } } : {}) });
  await registerAgent(sql, { agent_id: CEO, org_id: ORG, kind: 'human' });
  await registerAgent(sql, { agent_id: PEER, org_id: ORG });
  await registerAgent(sql, { agent_id: HOLDER, org_id: ORG, execution_profile: { caps: ['agent:suspend', 'agent:resume'] } });
  const keys = await generateTestKeyPair();
  const handle = await startServer({ sql, publicKey: keys.publicKey, port: 0, kek: null, ...extra });
  const port = handle.server.port;
  const base = `http://localhost:${port}`;
  const tok = async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, privateKey: keys.privateKey, org: ORG })).token;
  const call = async (t: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Body }> => {
    const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let b: Body; try { b = JSON.parse(text) as Body; } catch { b = { raw: text }; }
    return { status: res.status, body: b };
  };
  const openWs = async (t: string) => {
    const ws = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(t));
    await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error('ws upgrade failed')); });
    const frames: Body[] = [];
    ws.onmessage = (e) => { frames.push(JSON.parse(String(e.data)) as Body); };
    const ask = async (type: string, req_id: string, payload?: Record<string, unknown>): Promise<Body> => {
      ws.send(JSON.stringify({ type, req_id, ...(payload ? { payload } : {}) }));
      await waitFor(() => frames.some(f => f['type'] === 'response' && f['req_id'] === req_id), { label: `ws ${type} ${req_id}` });
      return frames.find(f => f['type'] === 'response' && f['req_id'] === req_id)!;
    };
    return { ws, ask, frames };
  };
  const countFrom = async (from: string): Promise<number> =>
    Number((await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM messages WHERE from_agent = ${from}`)[0]?.n ?? 0);
  return { sql, keys, tok, call, openWs, countFrom, stop: () => handle.stop() };
}

describe('WebSocket messaging asks for the same capabilities as REST', () => {
  test('a token without messages:read or messages:send cannot send, read the inbox or acknowledge over the WebSocket', async () => {
    const ORG = 'org:wscap-a';
    const s = await setup(ORG, null);
    try {
      const xTok = await s.tok(X, ['memory:read']);
      const toX = await sendMessage(s.sql, { from_agent: PEER, to_agent: X, speech_act: 'INFORM', scope: 'wscap', org_id: ORG, subject: 'wscap-secret-subject', payload: { body: 'wscap-secret-body' } });
      // REST refuses the same token — the WebSocket must answer the same.
      expect((await s.call(xTok, 'POST', '/api/messages', { to_agent: CEO, speech_act: 'DECIDE', scope: 'wscap', body: 'via rest' })).status).toBe(403);
      expect((await s.call(xTok, 'GET', '/api/inbox')).status).toBe(403);

      const { ws, ask } = await s.openWs(xTok);
      try {
        const send = await ask('send', '1', { to_agent: CEO, speech_act: 'DECIDE', scope: 'wscap', body: 'via ws' });
        expect(send['ok']).toBe(false);
        expect(String(send['error'])).toContain('missing capability messages:send');
        expect(await s.countFrom(X)).toBe(0);

        const inbox = await ask('inbox', '2');
        expect(inbox['ok']).toBe(false);
        expect(String(inbox['error'])).toContain('missing capability messages:read');
        expect(JSON.stringify(inbox)).not.toContain('wscap-secret');

        const ack = await ask('ack', '3', { message_id: toX });
        expect(ack['ok']).toBe(false);
        expect(String(ack['error'])).toContain('missing capability messages:read');
        const [row] = await s.sql<Array<{ acked_at: number | null }>>`SELECT acked_at FROM messages WHERE id = ${toX}`;
        expect(row!.acked_at).toBeNull();
      } finally { try { ws.close(); } catch { /* closed */ } }

      // Control: a token that holds both capabilities does all three over the same WebSocket path.
      const full = await s.openWs(await s.tok(X, ['messages:read', 'messages:send']));
      try {
        const send = await full.ask('send', '1', { to_agent: CEO, speech_act: 'INFORM', scope: 'wscap', body: 'via ws' });
        expect(send['ok']).toBe(true);
        const inbox = await full.ask('inbox', '2');
        expect((inbox['data'] as Array<{ id: string }>).map(r => r.id)).toContain(toX);
        const ack = await full.ask('ack', '3', { message_id: toX });
        expect(ack['ok']).toBe(true);
        const [row] = await s.sql<Array<{ acked_at: number | null }>>`SELECT acked_at FROM messages WHERE id = ${toX}`;
        expect(row!.acked_at).not.toBeNull();
      } finally { try { full.ws.close(); } catch { /* closed */ } }
    } finally { await s.stop(); }
  });

  test('a partial isolation that masks messages:send stops sending over the WebSocket too', async () => {
    const ORG = 'org:wscap-b';
    const caps = ['memory:read', 'messages:read', 'messages:send'];
    const s = await setup(ORG, caps);
    try {
      const r = await suspendAgent(s.sql, { agent_id: X, actor: HOLDER, reason: 'contain sending', org_id: ORG, mask: ['messages:send'] });
      expect(r.isolation.mask).toEqual(['messages:send']);
      await Bun.sleep(20);   // a token issued after the cutoff the isolation raised, as the supervisor's next one would be
      const xTok = await s.tok(X, caps);
      const v = await verifyToken(s.sql, xTok, { publicKey: s.keys.publicKey });
      expect(v.ok && v.claims.caps.includes('messages:send')).toBe(false);
      const { ws, ask } = await s.openWs(xTok);
      try {
        const send = await ask('send', '1', { to_agent: CEO, speech_act: 'DECIDE', scope: 'wscap', body: 'while masked' });
        expect(send['ok']).toBe(false);
        expect(String(send['error'])).toContain('missing capability messages:send');
        expect(await s.countFrom(X)).toBe(0);
        // What the mask leaves still works.
        expect((await ask('inbox', '2'))['ok']).toBe(true);
      } finally { try { ws.close(); } catch { /* closed */ } }
    } finally { await s.stop(); }
  });

  test('a WebSocket send runs the checks a REST send runs, and stores nothing it refuses', async () => {
    const ORG = 'org:wscap-c';
    const s = await setup(ORG, null);
    try {
      const { ws, ask } = await s.openWs(await s.tok(X, ['messages:read', 'messages:send']));
      try {
        const cases: Array<[Record<string, unknown>, string]> = [
          [{ to_agent: 'agent:nobody-here', speech_act: 'INFORM', scope: 'wscap', body: 'x' }, 'unknown recipient'],
          [{ to_agent: CEO, speech_act: 'SHOUT', scope: 'wscap', body: 'x' }, "unknown speech_act 'SHOUT'"],
          [{ to_agent: CEO, speech_act: 'INFORM', scope: 'wscap' }, 'empty_message'],
          [{ to_agent: CEO, speech_act: 'INFORM', scope: 'wscap', body: 'x', reply_to: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' }, 'no message 01ZZZZZZZZZZZZZZZZZZZZZZZZ to reply to'],
          [{ to_agent: CEO, speech_act: 'INFORM', body: 'x' }, 'to_agent, speech_act, scope required'],
        ];
        let i = 0;
        for (const [payload, error] of cases) {
          const r = await ask('send', `c${i++}`, payload);
          expect(r['ok']).toBe(false);
          expect(String(r['error'])).toContain(error);
        }
        expect(await s.countFrom(X)).toBe(0);
      } finally { try { ws.close(); } catch { /* closed */ } }
    } finally { await s.stop(); }
  });

  test('a pushed message reaches only the connections whose token may read messages', async () => {
    const ORG = 'org:wscap-e';
    const push = fakeSubscriber();
    const s = await setup(ORG, null, { subscriber: push.subscriber });
    try {
      const narrow = await s.openWs(await s.tok(X, ['memory:read']));
      const reader = await s.openWs(await s.tok(X, ['messages:read']));
      try {
        await waitFor(() => push.callbacks.has(X), { label: 'subscribed' });
        push.callbacks.get(X)!({ type: 'push', message_id: 'm1', from_agent: PEER, speech_act: 'INFORM', scope: 'wscap' });
        await waitFor(() => reader.frames.some(f => f['type'] === 'push'), { label: 'push to the reader' });
        // A later answer on the same connection — a push sent to it before would have arrived first.
        await narrow.ask('barrier', 'p');
        expect(narrow.frames.some(f => f['type'] === 'push')).toBe(false);
      } finally {
        try { narrow.ws.close(); } catch { /* closed */ }
        try { reader.ws.close(); } catch { /* closed */ }
      }
    } finally { await s.stop(); }
  });

  test('acknowledging another organization\'s message over the WebSocket changes nothing, as on REST', async () => {
    const ORG = 'org:wscap-d';
    const s = await setup(ORG, null);
    try {
      const other = await sendMessage(s.sql, { from_agent: PEER, to_agent: X, speech_act: 'INFORM', scope: 'wscap', subject: 'elsewhere' });
      await s.sql`UPDATE messages SET org_id = 'org:wscap-elsewhere' WHERE id = ${other}`;
      const xTok = await s.tok(X, ['messages:read', 'messages:send']);
      expect((await s.call(xTok, 'POST', `/api/messages/${other}/ack`)).body['ok']).toBe(true);
      const { ws, ask } = await s.openWs(xTok);
      try {
        const ack = await ask('ack', '1', { message_id: other });
        expect(ack['ok']).toBe(true);
      } finally { try { ws.close(); } catch { /* closed */ } }
      const [row] = await s.sql<Array<{ acked_at: number | null }>>`SELECT acked_at FROM messages WHERE id = ${other}`;
      expect(row!.acked_at).toBeNull();
    } finally { await s.stop(); }
  });
});
