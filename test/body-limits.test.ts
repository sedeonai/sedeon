import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { MAX_PUSH_BODY } from '../src/external-changes.ts';
import { MAX_ATTACHMENT_BYTES } from '../src/attachments.ts';

// Routes anyone can call read a body only up to what they take, and no route takes more than the largest upload.

afterAll(async () => { await closeTestDb(); });

async function setup() {
  const sql = await openTestDb();
  const keys = await generateTestKeyPair();
  const handle = await startServer({ sql, publicKey: keys.publicKey, privateKey: keys.privateKey, kek: null, port: 0, oauth: {},
    googleVerifier: async () => { throw new Error('not a real token'); } });
  return { sql, keys, handle, base: `http://localhost:${handle.server.port}` };
}

/** A body sent in chunks with no Content-Length, and never ending — only a server that stops reading at its limit answers at all. */
function endless(): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(16 * 1024).fill(97);
  return new ReadableStream({ pull(c) { c.enqueue(chunk); } });
}

describe('request body limits', () => {
  test('the routes without a token refuse a body larger than they take, by its length or as it streams', async () => {
    const s = await setup();
    try {
      const over = (n: number) => new Uint8Array(n + 1).fill(97);
      const cases: Array<[string, number, Record<string, string>]> = [
        ['/api/inbound/push-1', MAX_PUSH_BODY, { 'Content-Type': 'application/json' }],
        ['/oauth/register', 64 * 1024, { 'Content-Type': 'application/json' }],
        ['/oauth/token', 64 * 1024, { 'Content-Type': 'application/x-www-form-urlencoded' }],
        ['/api/auth/google', 64 * 1024, { 'Content-Type': 'application/json' }],
        ['/api/slack/commands', 64 * 1024, { 'Content-Type': 'application/x-www-form-urlencoded' }],
        ['/api/webhooks/github', 25 * 1024 * 1024, { 'Content-Type': 'application/json' }],
      ];
      for (const [path, limit, given] of cases) {
        // A refused body is left unread — each request gets its own connection, so what is left of one cannot reach the next.
        const headers = { ...given, Connection: 'close' };
        const byLength = await fetch(`${s.base}${path}`, { method: 'POST', headers, body: over(limit) });
        expect([path, byLength.status]).toEqual([path, 413]);
        expect(await byLength.json()).toEqual({ error: 'payload too large' });
        const byStream = await fetch(`${s.base}${path}`, { method: 'POST', headers, body: endless(), duplex: 'half', signal: AbortSignal.timeout(10_000) } as RequestInit);
        expect([path, byStream.status]).toEqual([path, 413]);
      }
      // Under the limit the route answers as before — here, an unknown push source and an id token Google would refuse.
      expect((await fetch(`${s.base}/api/inbound/push-1`, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: '{}' })).status).not.toBe(413);
      expect((await fetch(`${s.base}/api/auth/google`, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify({ id_token: 'x' }) })).status).toBe(401);
    } finally { await s.handle.stop(); }
  }, 60_000);

  test('no route reads a body larger than the largest upload', async () => {
    const s = await setup();
    try {
      const token = (await issueToken(s.sql, { sub: 'agent:bodylim', caps: ['messages:send'], privateKey: s.keys.privateKey })).token;
      const res = await fetch(`${s.base}/api/messages`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: new Uint8Array(MAX_ATTACHMENT_BYTES + 2 * 1024 * 1024).fill(32),
      });
      expect(res.status).toBe(413);
    } finally { await s.handle.stop(); }
  }, 30_000);
});
