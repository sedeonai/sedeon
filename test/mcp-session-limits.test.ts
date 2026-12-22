import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { startServer, type ServerOpts } from '../src/server.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { seedOrg } from './adversarial/_helpers.ts';

// The session limits hold for initializes that arrive together, not only for ones that arrive one after another.

const ORG = 'org:mcplim';
const CAPS = ['memory:read', 'messages:read'];
const INIT = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcplim', version: '0' } },
};
const HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

const savedFeed = process.env['SEDEON_EVENT_FEED'];
beforeAll(() => { process.env['SEDEON_EVENT_FEED'] = 'off'; });   // the session build stays; its event feed is not needed here
afterAll(async () => {
  if (savedFeed === undefined) delete process.env['SEDEON_EVENT_FEED']; else process.env['SEDEON_EVENT_FEED'] = savedFeed;
  await closeTestDb();
});

async function setup(mcpHttp: ServerOpts['mcpHttp'], subjects: string[]) {
  const sql = await openTestDb();
  await seedOrg(sql, ORG, subjects);
  const keys = await generateTestKeyPair();
  const handle = await startServer({ sql, publicKey: keys.publicKey, port: 0, mcpHttp });
  const base = `http://localhost:${handle.server.port}`;
  const tokens: Record<string, string> = {};
  for (const sub of subjects) tokens[sub] = (await issueToken(sql, { sub, caps: CAPS, org: ORG, privateKey: keys.privateKey, ttl_sec: 3600, aud: 'rest' })).token;
  return { handle, base, tokens };
}

async function initialize(base: string, token: string): Promise<{ status: number; sid: string | null }> {
  const res = await fetch(`${base}/api/mcp`, { method: 'POST', headers: { ...HEADERS, Authorization: `Bearer ${token}` }, body: JSON.stringify(INIT) });
  const sid = res.headers.get('mcp-session-id');
  try { await res.body?.cancel(); } catch { /* the body is not needed */ }
  return { status: res.status, sid };
}

/** Whether the server still holds the session: an unknown or closed one answers 404. */
async function open(base: string, token: string, sid: string): Promise<boolean> {
  const res = await fetch(`${base}/api/mcp`, { method: 'POST', headers: { ...HEADERS, Authorization: `Bearer ${token}`, 'mcp-session-id': sid, 'mcp-protocol-version': '2025-06-18' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) });
  try { await res.body?.cancel(); } catch { /* the body is not needed */ }
  return res.status !== 404;
}

describe('MCP session limits under concurrent initializes', () => {
  test('the server-wide limit admits exactly that many sessions when initializes arrive together', async () => {
    const MAX = 3;
    const subjects = Array.from({ length: 8 }, (_, i) => `agent:mcplim-s${i}`);
    const s = await setup({ maxSessions: MAX }, subjects);
    try {
      const results = await Promise.all(subjects.map((sub) => initialize(s.base, s.tokens[sub]!)));
      const admitted = results.filter((r) => r.status === 200);
      expect(admitted.length).toBe(MAX);
      expect(results.filter((r) => r.status === 503).length).toBe(subjects.length - MAX);
      expect(new Set(admitted.map((r) => r.sid)).size).toBe(MAX);
    } finally { await s.handle.stop(); }
  }, 60_000);

  test('one subject never holds more than its own limit, however many initializes it sends at once', async () => {
    const PER = 2;
    const sub = 'agent:mcplim-one';
    const s = await setup({ sessionsPerSubject: PER }, [sub]);
    try {
      const results = await Promise.all(Array.from({ length: 6 }, () => initialize(s.base, s.tokens[sub]!)));
      const sids = results.filter((r) => r.status === 200 && r.sid).map((r) => r.sid!);
      expect(sids.length).toBeGreaterThan(0);
      let alive = 0;
      for (const sid of sids) if (await open(s.base, s.tokens[sub]!, sid)) alive++;
      expect(alive).toBeLessThanOrEqual(PER);
      expect(alive).toBeGreaterThan(0);
    } finally { await s.handle.stop(); }
  }, 60_000);
});
