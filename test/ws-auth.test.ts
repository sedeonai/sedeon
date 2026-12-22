import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { startServer, clearConnectionsForTest } from '../src/server.ts';
import { wsToken, WS_PROTOCOL, WS_BEARER_PREFIX } from '../src/ws-auth.ts';
import { wsProtocols } from './_ws.ts';

afterAll(async () => { await closeTestDb(); });

const UPGRADE = { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' };
const req = (url: string, headers: Record<string, string> = {}) => ({ r: new Request(url, { headers }), u: new URL(url) });

describe('WebSocket token source', () => {
  test('WSA-1: the token comes from the Authorization header or the bearer subprotocol — never from the URL', () => {
    const q = req('http://h/ws?token=abc');
    expect(wsToken(q.r, q.u)).toMatchObject({ status: 401, error: expect.stringContaining('token in the URL') });
    const lone = req('http://h/ws', { 'sec-websocket-protocol': `${WS_BEARER_PREFIX}abc` });
    expect(wsToken(lone.r, lone.u)).toMatchObject({ status: 400 });
    const proto = req('http://h/ws', { 'sec-websocket-protocol': `${WS_PROTOCOL}, ${WS_BEARER_PREFIX}a.b-c_d` });
    expect(wsToken(proto.r, proto.u)).toEqual({ token: 'a.b-c_d', protocol: WS_PROTOCOL });
    const hdr = req('http://h/ws', { authorization: 'Bearer xyz' });
    expect(wsToken(hdr.r, hdr.u)).toEqual({ token: 'xyz', protocol: null });
    const none = req('http://h/ws');
    expect(wsToken(none.r, none.u)).toEqual({ status: 401, error: 'token required' });
  });

  test('WSA-2: the browser client spells the same two strings and puts no token in the URL', () => {
    const src = readFileSync(join(import.meta.dir, '..', 'agent-web', 'src', 'useOrgWS.ts'), 'utf8');
    expect(src).toContain(`const WS_PROTOCOL = '${WS_PROTOCOL}';`);
    expect(src).toContain(`const WS_BEARER_PREFIX = '${WS_BEARER_PREFIX}';`);
    expect(src).toContain('new WebSocket(url, [WS_PROTOCOL, `${WS_BEARER_PREFIX}${token}`])');
    expect(src).not.toMatch(/[?&]token=/);
  });
});

describe('WebSocket upgrade on a live server', () => {
  beforeEach(() => { clearRevokedForTest(); clearConnectionsForTest(); });

  test('WSA-3: the subprotocol token opens the socket and the server answers with the plain protocol; a valid token in the URL is refused', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const handle = await startServer({ sql, publicKey, port: 0 });
    const port = handle.server.port;
    try {
      const t = (await issueToken(sql, { sub: 'agent:ws', caps: ['messages:read'], privateKey })).token;
      const ws = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(t));
      const protocol = await new Promise<string>((resolve, reject) => {
        const to = setTimeout(() => reject(new Error('ws open timeout')), 3000);
        ws.onopen = () => { clearTimeout(to); resolve(ws.protocol); };
        ws.onerror = () => { clearTimeout(to); reject(new Error('ws error')); };
      });
      expect(protocol).toBe(WS_PROTOCOL);
      ws.close();
      const inUrl = await fetch(`http://localhost:${port}/ws?token=${encodeURIComponent(t)}`, { headers: UPGRADE });
      expect(inUrl.status).toBe(401);
      expect(await inUrl.text()).toContain('token in the URL');
    } finally { await handle.stop(); }
  });

  test('WSA-4: SEDEON_AUTH_ISSUER binds the WebSocket upgrade as it binds REST', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const prev = process.env['SEDEON_AUTH_ISSUER'], prevReq = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_AUTH_ISSUER'] = 'https://issuer.test';
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port: 0 });
    const port = handle.server.port;
    try {
      const foreign = (await issueToken(sql, { sub: 'agent:ws', caps: ['messages:read'], iss: 'https://other.test', privateKey })).token;
      const own = (await issueToken(sql, { sub: 'agent:ws', caps: ['messages:read'], iss: 'https://issuer.test', privateKey })).token;
      const up = (token: string) => fetch(`http://localhost:${port}/ws`, { headers: { ...UPGRADE, authorization: `Bearer ${token}` } });
      const bad = await up(foreign);
      expect(bad.status).toBe(401);
      expect(await bad.text()).toContain('wrong_issuer');
      expect((await fetch(`http://localhost:${port}/api/me`, { headers: { authorization: `Bearer ${foreign}` } })).status).toBe(401);
      expect((await up(own)).status).toBe(101);
      const plain = await fetch(`http://localhost:${port}/ws`, { headers: { authorization: `Bearer ${own}` } });
      expect(plain.status).toBe(426);
      expect(plain.headers.get('upgrade')).toBe('websocket');
    } finally {
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_AUTH_ISSUER']; else process.env['SEDEON_AUTH_ISSUER'] = prev;
      if (prevReq === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevReq;
    }
  });
});
