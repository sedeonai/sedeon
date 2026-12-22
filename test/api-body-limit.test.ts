import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { startServer, MAX_API_BODY_BYTES } from '../src/server.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { registerAgent } from '../src/principals.ts';

// A request body under /api — REST JSON, and MCP calls on /api/mcp — is at most MAX_API_BODY_BYTES, refused before anything reads it.
// An upload keeps its own limit (one file of up to MAX_ATTACHMENT_BYTES).

const ORG = 'org:body-limit';
const PAT = 'agent:body-limit-pat';

afterAll(async () => { await closeTestDb(); });

describe('request body limit under /api', () => {
  test('a body over the limit is 413 and nothing is stored; a body under it and an upload go through', async () => {
    clearRevokedForTest();
    const sql = await openTestDb();
    await ensureOrg(sql, ORG, ORG);
    await registerAgent(sql, { agent_id: PAT, org_id: ORG });
    await addOrgMember(sql, ORG, PAT);
    const { privateKey, publicKey } = await generateTestKeyPair();
    const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, privateKey, kek: null, port: 0, periodic: { intervalMs: 0 } });
    const base = `http://localhost:${handle.server.port}`;
    try {
      const { token } = await issueToken(sql, { sub: PAT, caps: ['memory:read', 'memory:write', 'messages:send'], org: ORG, privateKey, ttl_sec: 3600 });
      const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      const remember = (content: string) => fetch(`${base}/api/memories`, { method: 'POST', headers: auth, body: JSON.stringify({ content, session_id: 'big' }) });

      const over = await remember('x'.repeat(MAX_API_BODY_BYTES + 1024));
      expect(over.status).toBe(413);
      expect(await over.json()).toEqual({ error: 'payload too large' });
      expect((await sql`SELECT 1 FROM events WHERE session_id = 'big'`).length).toBe(0);

      expect((await remember('x'.repeat(1024 * 1024))).status).toBe(200);
      expect((await sql`SELECT 1 FROM events WHERE session_id = 'big'`).length).toBe(1);

      const mcp = await fetch(`${base}/api/mcp`, {
        method: 'POST', headers: { ...auth, Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory.add', arguments: { content: 'y'.repeat(MAX_API_BODY_BYTES + 1024) } } }),
      });
      expect(mcp.status).toBe(413);

      const fd = new FormData();
      fd.append('file', new File([new Uint8Array(MAX_API_BODY_BYTES + 1024 * 1024).fill(1)], 'big.bin', { type: 'application/octet-stream' }));
      const upload = await fetch(`${base}/api/files`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd });
      expect(upload.status).toBe(200);
      expect(((await upload.json()) as { size_bytes: number }).size_bytes).toBe(MAX_API_BODY_BYTES + 1024 * 1024);
    } finally {
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    }
  }, 60_000);
});
