// The MCP entrance over HTTP (src/mcp-http.ts): every request is verified on its own, a session is bound to the subject that opened it,
// and a tool call works with the token of the request that carried it — never with another request's token.
import { test, expect, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { startServer, type ServerOpts } from '../src/server.ts';
import { generateTestKeyPair, issueToken, revokeWithAudit } from '../src/auth.ts';
import { seedOrg } from './adversarial/_helpers.ts';

const ORG = 'org:mh';
const RES = 'agent:mh-resident';
const OTHER = 'agent:mh-other';
const SENDER = 'agent:mh-sender';
const CAPS = ['memory:read', 'messages:read', 'messages:send'];
type R = { content: Array<{ text: string }>; isError?: boolean };

afterAll(async () => { await closeTestDb(); });

async function setup(mcpHttp: ServerOpts['mcpHttp'] = {}) {
  const sql = await openTestDb();
  await seedOrg(sql, ORG, [RES, OTHER, SENDER]);
  const keys = await generateTestKeyPair();
  const handle = await startServer({ sql, publicKey: keys.publicKey, port: 0, mcpHttp });
  const base = `http://localhost:${handle.server.port}`;
  const mint = async (sub = RES, o: { caps?: string[]; ttl_sec?: number } = {}) =>
    issueToken(sql, { sub, caps: o.caps ?? CAPS, org: ORG, privateKey: keys.privateKey, ttl_sec: o.ttl_sec ?? 3600, aud: 'rest' });
  return { sql, handle, base, mint };
}

async function connect(base: string, token: string) {
  // The transport reads these headers on every request — changing Authorization stands in for a client that refreshed its token.
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), { requestInit: { headers } });
  const client = new Client({ name: 'mh', version: '0' });
  await client.connect(transport);
  return { client, transport, setToken: (t: string) => { headers['Authorization'] = `Bearer ${t}`; } };
}
const call = async (c: Client, name: string, args: Record<string, unknown> = {}): Promise<R> => (await c.callTool({ name, arguments: args })) as R;

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } } };
const raw = (base: string, o: { token?: string; session?: string; origin?: string; method?: string; body?: unknown } = {}) =>
  fetch(`${base}/api/mcp`, {
    method: o.method ?? 'POST',
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
      ...(o.session ? { 'mcp-session-id': o.session } : {}),
      ...(o.origin ? { Origin: o.origin } : {}),
    },
    ...(o.method === 'GET' || o.method === 'DELETE' ? {} : { body: JSON.stringify(o.body ?? INIT) }),
  });
const LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };

test('a client connects with a bearer token, lists the tools and calls one — the call reaches REST inside the server', async () => {
  const s = await setup();
  try {
    const t = (await s.mint()).token;
    const c = await connect(s.base, t);
    const names = (await c.client.listTools()).tools.map((x) => x.name);
    expect(names).toContain('messages.inbox');
    expect(names).toContain('events.wait');
    const r = await call(c.client, 'messages.inbox');
    expect(r.isError ?? false).toBe(false);
    await c.client.close();
  } finally { await s.handle.stop(); }
}, 30_000);

test('without a token: 401 with the challenge that points to the resource metadata (no error code — RFC 6750 section 3.1)', async () => {
  const s = await setup();
  try {
    const res = await raw(s.base);
    expect(res.status).toBe(401);
    const wa = res.headers.get('www-authenticate') ?? '';
    expect(wa).toContain(`resource_metadata="${s.base}/.well-known/oauth-protected-resource/api/mcp"`);
    expect(wa).toContain('scope="sedeon offline_access"');
    expect(wa).not.toContain('error=');
    const bad = await raw(s.base, { token: 'not.a.token' });
    expect(bad.status).toBe(401);
    expect(bad.headers.get('www-authenticate') ?? '').toContain('error="invalid_token"');
  } finally { await s.handle.stop(); }
}, 30_000);

test('a token with less than a minute left is refused as expired — the client refreshes before a long call, not during it', async () => {
  const s = await setup();
  try {
    const res = await raw(s.base, { token: (await s.mint(RES, { ttl_sec: 30 })).token });
    expect(res.status).toBe(401);
    const wa = res.headers.get('www-authenticate') ?? '';
    expect(wa).toContain('error="invalid_token"');
    expect(wa).toContain('refresh');
    expect((await raw(s.base, { token: (await s.mint(RES, { ttl_sec: 120 })).token })).status).toBe(200);
  } finally { await s.handle.stop(); }
}, 30_000);

test('a session is bound to the subject that opened it — another subject\'s valid token on that id is an unknown session', async () => {
  const s = await setup();
  try {
    const c = await connect(s.base, (await s.mint()).token);
    const sid = c.transport.sessionId!;
    expect(sid).toBeTruthy();
    const other = await raw(s.base, { token: (await s.mint(OTHER)).token, session: sid, body: LIST });
    expect(other.status).toBe(404);
    // The same subject with another token of its own is the same conversation.
    const same = await raw(s.base, { token: (await s.mint()).token, session: sid, body: LIST });
    expect(same.status).toBe(200);
    await c.client.close();
  } finally { await s.handle.stop(); }
}, 30_000);

test('a tool call works with the token of its own request — not with the newest token the session has seen', async () => {
  const s = await setup();
  try {
    const t1 = await s.mint();
    const c = await connect(s.base, t1.token);
    const t2 = await s.mint();                       // issued later: the session's newest token once it is used
    c.setToken(t2.token);
    expect((await call(c.client, 'messages.inbox')).isError ?? false).toBe(false);
    await revokeWithAudit(s.sql, t2.jti, 'test');
    // Back to t1 — still valid. A call that borrowed the session's newest token (t2, revoked) would be refused by REST.
    c.setToken(t1.token);
    const r = await call(c.client, 'messages.inbox');
    expect(r.isError ?? false).toBe(false);
    // And the revoked token is refused at the entrance itself, inside an open session.
    expect((await raw(s.base, { token: t2.token, session: c.transport.sessionId!, body: LIST })).status).toBe(401);
    await c.client.close();
  } finally { await s.handle.stop(); }
}, 30_000);

test('a browser page from another origin is refused (DNS rebinding) — the server\'s own origin passes', async () => {
  const s = await setup();
  try {
    const t = (await s.mint()).token;
    expect((await raw(s.base, { token: t, origin: 'http://evil.example' })).status).toBe(403);
    expect((await raw(s.base, { token: t, origin: new URL(s.base).origin })).status).toBe(200);
  } finally { await s.handle.stop(); }
}, 30_000);

test('GET opens no stand-alone stream (405) — events reach the model in tool results', async () => {
  const s = await setup();
  try {
    const res = await raw(s.base, { token: (await s.mint()).token, method: 'GET' });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST, DELETE');
  } finally { await s.handle.stop(); }
}, 30_000);

test('DELETE ends the session — its id is unknown afterwards', async () => {
  const s = await setup();
  try {
    const t = (await s.mint()).token;
    const c = await connect(s.base, t);
    const sid = c.transport.sessionId!;
    await c.transport.terminateSession();
    expect((await raw(s.base, { token: t, session: sid, body: LIST })).status).toBe(404);
  } finally { await s.handle.stop(); }
}, 30_000);

test('one subject holds at most sessionsPerSubject sessions — the least recently used one is closed to make room', async () => {
  const s = await setup({ sessionsPerSubject: 2 });
  try {
    const t = (await s.mint()).token;
    const a = await connect(s.base, t);
    const b = await connect(s.base, t);
    const ids = [a.transport.sessionId!, b.transport.sessionId!];
    await call(b.client, 'messages.inbox');             // a is now the least recently used
    const c = await connect(s.base, t);
    expect((await raw(s.base, { token: t, session: ids[0], body: LIST })).status).toBe(404);
    expect((await raw(s.base, { token: t, session: ids[1], body: LIST })).status).toBe(200);
    // Another subject's sessions are never closed to make room.
    const o = await connect(s.base, (await s.mint(OTHER)).token);
    expect((await raw(s.base, { token: t, session: c.transport.sessionId!, body: LIST })).status).toBe(200);
    for (const x of [b, c, o]) await x.client.close();
  } finally { await s.handle.stop(); }
}, 30_000);

test('events.wait ends before the token of its request expires — the record it makes at the end still carries a valid token', async () => {
  const s = await setup({ minTokenLifeSec: 1, waitMarginMs: 1_000 });
  try {
    const c = await connect(s.base, (await s.mint(RES, { ttl_sec: 4 })).token);
    const t0 = Date.now();
    const r = await call(c.client, 'events.wait', { timeout_s: 60 });
    const took = Date.now() - t0;
    expect(r.isError ?? false).toBe(false);
    expect(r.content[0]!.text).toContain('no new events');
    expect(took).toBeLessThan(6_000);
    await c.client.close();
  } finally { await s.handle.stop(); }
}, 30_000);

test('after its token expires the session\'s event feed attaches again with the newer token — no event is lost', async () => {
  const saved = process.env['SEDEON_WS_RECHECK_MS'];
  process.env['SEDEON_WS_RECHECK_MS'] = '300';   // the server closes streams of expired tokens within this
  const s = await setup({ minTokenLifeSec: 1, waitMarginMs: 500 });
  try {
    const c = await connect(s.base, (await s.mint(RES, { ttl_sec: 3 })).token);
    await Bun.sleep(4_500);                         // the token expired and the server closed the feed's stream ('token expired')
    const sender = (await s.mint(SENDER)).token;
    const sent = await fetch(`${s.base}/api/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${sender}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to_agent: RES, speech_act: 'INFORM', scope: 'work', subject: 'while the token was being refreshed', body: 'hello' }),
    });
    expect(sent.status).toBe(200);
    c.setToken((await s.mint()).token);           // the client refreshed — its next request brings the newer token
    const r = await call(c.client, 'events.wait', { timeout_s: 10 });
    expect(r.isError ?? false).toBe(false);
    const out = JSON.parse(r.content[0]!.text) as { events: Array<{ kind: string }>; stream?: string };
    expect(out.stream).toBeUndefined();
    expect(out.events.length).toBeGreaterThan(0);
    await c.client.close();
  } finally {
    await s.handle.stop();
    if (saved === undefined) delete process.env['SEDEON_WS_RECHECK_MS']; else process.env['SEDEON_WS_RECHECK_MS'] = saved;
  }
}, 30_000);
