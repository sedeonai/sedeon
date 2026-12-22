// The client's address behind the HTTPS proxy (src/client-address.ts): X-Forwarded-For is believed only when the request comes from the
// proxy itself — from anyone else that header is the caller's own words. The OAuth registration limit counts per client address.
import { test, expect, afterAll, describe } from 'bun:test';
import { makeClientAddress } from '../src/client-address.ts';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { generateTestKeyPair } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('who sent the request', () => {
  test('no proxy configured — always the peer, whatever the header says', async () => {
    expect(await makeClientAddress(undefined)('10.0.0.5', '203.0.113.9')).toBe('10.0.0.5');
    expect(await makeClientAddress('')('10.0.0.5', '203.0.113.9')).toBe('10.0.0.5');
  });

  test('an IPv4 client is one address however the socket writes it — straight to the server or through the proxy', async () => {
    expect(await makeClientAddress(undefined)('::ffff:192.0.2.1', null)).toBe('192.0.2.1');
    const at = makeClientAddress('proxy', { resolve: async () => ['172.18.0.4'] });
    expect(await at('::ffff:192.0.2.1', '198.51.100.7')).toBe('192.0.2.1');   // not the proxy
    expect(await at('172.18.0.4', '::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(await at('2001:db8::1', null)).toBe('2001:db8::1');
  });

  test('from the proxy — the address the proxy wrote last; from anyone else — the peer', async () => {
    const at = makeClientAddress('proxy', { resolve: async () => ['172.18.0.4'] });
    expect(await at('172.18.0.4', '203.0.113.9')).toBe('203.0.113.9');
    expect(await at('172.18.0.4', '198.51.100.1, 203.0.113.9')).toBe('203.0.113.9');
    expect(await at('::ffff:172.18.0.4', '203.0.113.9')).toBe('203.0.113.9');   // the same peer, an IPv4 address written as IPv6
    expect(await at('172.18.0.5', '203.0.113.9')).toBe('172.18.0.5');           // not the proxy: the header is ignored
    expect(await at('172.18.0.4', null)).toBe('172.18.0.4');
    expect(await at('172.18.0.4', '')).toBe('172.18.0.4');
    expect(await at('172.18.0.4', 'not-an-address')).toBe('172.18.0.4');
  });

  test('a proxy given as an address needs no lookup', async () => {
    let looked = 0;
    const at = makeClientAddress('127.0.0.1', { resolve: async () => { looked++; return []; } });
    expect(await at('::ffff:127.0.0.1', '203.0.113.9')).toBe('203.0.113.9');
    expect(looked).toBe(0);
  });

  test('a name that does not resolve trusts nobody, and is looked up again later — a proxy that starts after the server', async () => {
    let ips: string[] | null = null;
    let looked = 0;
    const at = makeClientAddress('proxy', { ttlMs: 0, resolve: async () => { looked++; if (!ips) throw new Error('ENOTFOUND'); return ips; } });
    expect(await at('172.18.0.4', '203.0.113.9')).toBe('172.18.0.4');
    ips = ['172.18.0.4'];
    expect(await at('172.18.0.4', '203.0.113.9')).toBe('203.0.113.9');
    expect(looked).toBe(2);
  });

  test('a lookup is kept for its time — not one per request', async () => {
    let looked = 0;
    const at = makeClientAddress('proxy', { ttlMs: 60_000, resolve: async () => { looked++; return ['172.18.0.4']; } });
    for (let i = 0; i < 5; i++) expect(await at('172.18.0.4', '203.0.113.9')).toBe('203.0.113.9');
    expect(looked).toBe(1);
  });
});

describe('the server counts OAuth registrations per client address', () => {
  const register = (base: string, forwardedFor: string) => fetch(`${base}/oauth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': forwardedFor },
    body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:43123/callback'], client_name: 'address probe', token_endpoint_auth_method: 'none' }),
  });
  async function serve(trustedProxy?: string) {
    const sql = await openTestDb();
    const keys = await generateTestKeyPair();
    const handle = await startServer({ sql, publicKey: keys.publicKey, privateKey: keys.privateKey, kek: null, port: 0,
      oauth: { registerPerIpPerHour: 1 }, ...(trustedProxy ? { trustedProxy } : {}) });
    return { sql, handle, base: `http://127.0.0.1:${handle.server.port}` };
  }

  test('behind the trusted proxy — each forwarded client has its own count, the registration keeps that address, and a missing public address is reported once', async () => {
    const { sql, handle, base } = await serve('127.0.0.1');
    const said: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => { said.push(a.map(String).join(' ')); };
    try {
      expect((await register(base, '203.0.113.1')).status).toBe(201);
      expect((await register(base, '203.0.113.2')).status).toBe(201);
      expect((await register(base, '203.0.113.1')).status).toBe(429);
      const rows = await sql<Array<{ registered_ip: string }>>`SELECT registered_ip FROM oauth_clients ORDER BY registered_ip`;
      expect(rows.map((r) => r.registered_ip)).toEqual(['203.0.113.1', '203.0.113.2']);
      expect(said.filter((l) => l.includes('SEDEON_PUBLIC_URL is not set'))).toHaveLength(1);
    } finally { console.error = original; await handle.stop(); }
  });

  test('no trusted proxy — the header a caller writes is ignored: every request here is the same client', async () => {
    const { handle, base } = await serve();
    try {
      expect((await register(base, '203.0.113.1')).status).toBe(201);
      expect((await register(base, '203.0.113.2')).status).toBe(429);
    } finally { await handle.stop(); }
  });
});
