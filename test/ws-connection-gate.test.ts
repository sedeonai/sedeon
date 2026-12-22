import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { startServer, clearConnectionsForTest, WS_CONNECTIONS_PER_SUBJECT } from '../src/server.ts';
import { wsProtocols } from './_ws.ts';

// The WebSocket carries messages, meeting turns and organization updates: a token with none of their capabilities is refused at the upgrade,
// and one subject holds at most WS_CONNECTIONS_PER_SUBJECT open sockets.

const UPGRADE = { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' };

beforeEach(() => { clearRevokedForTest(); clearConnectionsForTest(); });
afterAll(async () => { clearConnectionsForTest(); await closeTestDb(); });

async function server() {
  const sql = await openTestDb();
  const { privateKey, publicKey } = await generateTestKeyPair();
  const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const handle = await startServer({ sql, publicKey, port: 0 });
  const port = Number(handle.server.port);
  return {
    port,
    token: async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, privateKey })).token,
    upgrade: (token: string) => fetch(`http://localhost:${port}/ws`, { headers: { ...UPGRADE, authorization: `Bearer ${token}` } }),
    stop: async () => {
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    },
  };
}

const open = (port: number, token: string) => new Promise<WebSocket>((resolve, reject) => {
  const ws = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(token));
  const to = setTimeout(() => reject(new Error('ws open timeout')), 3000);
  ws.onopen = () => { clearTimeout(to); resolve(ws); };
  ws.onerror = () => { clearTimeout(to); reject(new Error('ws error')); };
});

describe('WebSocket upgrade gate', () => {
  test('a token with none of the capabilities the socket serves is refused', async () => {
    const s = await server();
    try {
      const none = await s.upgrade(await s.token('agent:ws-gate-okr', ['okr:write']));
      expect(none.status).toBe(403);
      expect(await none.text()).toContain('missing capability — the WebSocket needs one of admin:read, admin:write, messages:read, messages:send, meeting:convene, memory:read');
      for (const cap of ['messages:read', 'messages:send', 'meeting:convene', 'memory:read', 'admin:read']) {
        expect((await s.upgrade(await s.token(`agent:ws-gate-${cap.replace(':', '-')}`, [cap]))).status).toBe(101);
      }
    } finally { await s.stop(); }
  });

  test('a subject holds at most the limit of open sockets; closing one makes room; another subject is not affected', async () => {
    const s = await server();
    const socks: WebSocket[] = [];
    try {
      const t = await s.token('agent:ws-gate-many', ['messages:read']);
      for (let i = 0; i < WS_CONNECTIONS_PER_SUBJECT; i++) socks.push(await open(s.port, t));
      const over = await s.upgrade(t);
      expect(over.status).toBe(429);
      expect(await over.text()).toContain(`too many open WebSocket connections for agent:ws-gate-many (at most ${WS_CONNECTIONS_PER_SUBJECT})`);
      expect((await s.upgrade(await s.token('agent:ws-gate-other', ['messages:read']))).status).toBe(101);

      socks.shift()!.close();
      let after = 0;
      for (let i = 0; i < 50 && after !== 101; i++) { await Bun.sleep(50); after = (await s.upgrade(t)).status; }
      expect(after).toBe(101);
    } finally {
      for (const w of socks) w.close();
      await s.stop();
    }
  });
});
