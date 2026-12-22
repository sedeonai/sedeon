import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { startServer } from '../src/server.ts';

afterAll(async () => { await closeTestDb(); });
function randomPort(): number { return 19600 + Math.floor(Math.random() * 190); }

describe('conversation time at ingest (POST /api/memories)', () => {
  test('body.ts is stored as events.ts · recorded_at is kept separately · a bad value gives 400', async () => {
    const sql = await openTestDb();
    clearRevokedForTest();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const savedTok = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      const tok = await issueToken(sql, { sub: 'agent:imp', caps: ['memory:write'], privateKey, org: 'u-ingest-ts' });
      const post = (body: unknown): Promise<Response> => fetch(`http://localhost:${port}/api/memories`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      const said = Date.parse('2024-03-15T09:00:00Z');
      const r1 = await post({ content: 'We shipped the beta today.', session_id: 's-imp', ts: '2024-03-15T09:00:00Z' });
      expect(r1.status).toBe(200);
      const { id } = await r1.json() as { id: string };
      const [ev] = await sql<Array<{ ts: string; recorded_at: string }>>`
        SELECT ts, recorded_at FROM events WHERE id = ${id}`;
      expect(Number(ev!.ts)).toBe(said);
      expect(Number(ev!.recorded_at)).toBeGreaterThan(said);

      const r2 = await post({ content: 'Same moment, numeric.', session_id: 's-imp', ts: said });
      const { id: id2 } = await r2.json() as { id: string };
      const [ev2] = await sql<Array<{ ts: string }>>`SELECT ts FROM events WHERE id = ${id2}`;
      expect(Number(ev2!.ts)).toBe(said);

      // an epoch in seconds is rejected — recorded silently as 1970, nobody would catch it
      const r3 = await post({ content: 'seconds epoch', ts: Math.floor(said / 1000) });
      expect(r3.status).toBe(400);
      expect((await r3.json() as { error: string }).error).toMatch(/before 2000|milliseconds/);

      // an unreadable value gives 400 rather than silently falling back to now()
      expect((await post({ content: 'x', ts: '어제' })).status).toBe(400);

      const before = Date.now();
      const r5 = await post({ content: 'live message' });
      const { id: id5 } = await r5.json() as { id: string };
      const [ev5] = await sql<Array<{ ts: string }>>`SELECT ts FROM events WHERE id = ${id5}`;
      expect(Number(ev5!.ts)).toBeGreaterThanOrEqual(before);
    } finally {
      await handle.stop();
      if (savedTok === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = savedTok;
    }
  });
});
