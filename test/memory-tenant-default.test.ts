import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { startServer } from '../src/server.ts';
import { registerAgent } from '../src/principals.ts';
import { writeBriefingEpisode } from '../src/memory.ts';
import { seedOrg, insertFact } from './adversarial/_helpers.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

// Memory routes keep and find memories under the organization in the token — the id the organization's own records
// (meeting minutes, observations, reality beliefs) are written under.

type Body = Record<string, unknown>;

async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

async function serverFor(sql: DB) {
  const keys = await generateTestKeyPair();
  const handle = await startServer({ sql, publicKey: keys.publicKey, port: 0, kek: null });
  const base = `http://localhost:${handle.server.port}`;
  const tok = async (sub: string, caps: string[], org?: string) =>
    (await issueToken(sql, { sub, caps, privateKey: keys.privateKey, ...(org ? { org } : {}) })).token;
  const call = async (t: string, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<{ status: number; body: Body }> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${t}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: Body;
    try { json = JSON.parse(text) as Body; } catch { json = { raw: text }; }
    return { status: res.status, body: json };
  };
  return { tok, call, stop: () => handle.stop() };
}

async function seed(sql: DB, org: string, members: string[]): Promise<void> {
  await seedOrg(sql, org, members);
  for (const a of members) await registerAgent(sql, { agent_id: a, org_id: org });
}

const ids = (b: Body): string[] => ((b['rows'] ?? []) as Array<{ id: string }>).map(r => r.id);

const prevReq = process.env['SEDEON_API_REQUIRE_TOKEN'];
beforeAll(() => { process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on'; });
afterAll(async () => {
  if (prevReq === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevReq;
  await closeTestDb();
});

describe('memory routes keep memories under the token\'s organization', () => {
  test('keep and find memories under the token\'s organization — writes answer, and reads find the organization\'s own minutes', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mtd-1';
    await seed(sql, ORG, ['agent:a', 'human:chair']);
    const fact = await insertFact(sql, { org_id: ORG, topic: 'Quarterly pricing review is owned by finance' });
    // Written the way the meeting handler writes minutes: under the organization's id.
    const minutes = await writeBriefingEpisode(sql, {
      user_id: ORG, org_id: ORG, agent_id: 'human:chair', topic_summary: 'Minutes: zanzibar pricing review',
      markdown: '# Minutes\n- The zanzibar pricing review moved to Thursday.', meta: { kind: 'meeting_minutes' },
    });
    // Kept under another tenant of the same organization — not this request's.
    const other = await insertFact(sql, { org_id: ORG, topic: 'zanzibar notes kept under another tenant' });
    await sql`UPDATE memories SET user_id = 'tenant:other' WHERE id = ${other}`;
    await withEnv({ SEDEON_EMBEDDER: 'stub' }, async () => {
      const s = await serverFor(sql);
      try {
        const A = await s.tok('agent:a', ['memory:read', 'memory:write'], ORG);

        const rem = await s.call(A, 'POST', '/api/memories', { content: 'Pricing notes live in the finance folder' });
        expect(rem.status).toBe(200);
        const [ev] = await sql<Array<{ user_id: string; org_id: string }>>`SELECT user_id, org_id FROM events WHERE id = ${String(rem.body['id'])}`;
        expect(ev).toEqual({ user_id: ORG, org_id: ORG });

        // The parent was written by the organization — it is found only under the organization's id.
        const bel = await s.call(A, 'POST', '/api/memories/believe', { content: 'Finance keeps the pricing review', parent_id: fact, confidence: 0.7 });
        expect(bel.status).toBe(200);
        const [b] = await sql<Array<{ user_id: string; org_id: string }>>`SELECT user_id, org_id FROM memories WHERE id = ${String(bel.body['id'])}`;
        expect(b).toEqual({ user_id: ORG, org_id: ORG });

        const obs = await s.call(A, 'POST', '/api/memories', { content: 'Thursday deploys slipped twice', kind: 'observation', observe_parent: fact });
        expect(obs.status).toBe(200);
        const con = await s.call(A, 'POST', '/api/observations/consolidate', { parent_id: fact });
        expect(con.status).toBe(200);
        expect(con.body['consolidated']).toBe(1);
        const [cb] = await sql<Array<{ user_id: string }>>`SELECT user_id FROM memories WHERE id = ${String(con.body['belief_id'])}`;
        expect(cb?.user_id).toBe(ORG);

        // Ranked recall, not the keyword filter of a server with no tenant.
        const rec = await s.call(A, 'GET', '/api/memories?query=zanzibar&limit=10');
        expect(rec.status).toBe(200);
        expect(ids(rec.body)).toContain(minutes);
        expect(ids(rec.body)).not.toContain(other);
        expect(rec.body['applied']).toBeDefined();
        expect(String(rec.body['degraded'] ?? '')).not.toContain('keyword filter only');

        const list = await s.call(A, 'GET', '/api/memories?limit=50');
        expect(ids(list.body)).toEqual(expect.arrayContaining([minutes, fact]));
        expect(ids(list.body)).not.toContain(other);

        expect((await s.call(A, 'GET', `/api/memories/${minutes}`)).status).toBe(200);
        expect((await s.call(A, 'GET', `/api/memories/${other}`)).status).toBe(404);

        const brief = await s.call(A, 'POST', '/api/memories/brief', { query: 'zanzibar pricing review' });
        expect(brief.status).toBe(200);
        expect(String(brief.body['text'])).toContain('zanzibar');

        const grep = await s.call(A, 'POST', '/api/memories/grep', { pattern: 'zanzibar' });
        expect(grep.status).toBe(200);
        expect(String(grep.body['text'])).toContain('zanzibar');
      } finally { await s.stop(); }
    });
  });

  test('the mission and OKR written over REST are kept under the token\'s organization, like the ones a pack writes', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mtd-2';
    await seed(sql, ORG, ['human:ceo']);
    await withEnv({}, async () => {
      const s = await serverFor(sql);
      try {
        const C = await s.tok('human:ceo', ['mission:write', 'okr:write'], ORG);
        const m = await s.call(C, 'PUT', '/api/org/mission', { content: 'Make pricing simple.' });
        expect(m.status).toBe(200);
        const o = await s.call(C, 'PUT', '/api/org/okr', { content: 'Ship the new price page.', quarter: '2027Q1' });
        expect(o.status).toBe(200);
        const rows = await sql<Array<{ user_id: string; org_id: string }>>`
          SELECT user_id, org_id FROM memories WHERE id IN (${String(m.body['id'])}, ${String(o.body['id'])})`;
        expect([...rows]).toEqual([{ user_id: ORG, org_id: ORG }, { user_id: ORG, org_id: ORG }]);
      } finally { await s.stop(); }
    });
  });

  test('two organizations on one server each find only their own memories', async () => {
    const sql = await openTestDb();
    const ORG1 = 'org:mtd-3a', ORG2 = 'org:mtd-3b';
    await seed(sql, ORG1, ['agent:one']);
    await seed(sql, ORG2, ['agent:two']);
    const f1 = await insertFact(sql, { org_id: ORG1, topic: 'wombat launch slipped to May' });
    const f2 = await insertFact(sql, { org_id: ORG2, topic: 'wombat hiring plan approved' });
    await withEnv({ SEDEON_EMBEDDER: 'stub' }, async () => {
      const s = await serverFor(sql);
      try {
        const one = await s.tok('agent:one', ['memory:read', 'memory:write'], ORG1);
        const two = await s.tok('agent:two', ['memory:read', 'memory:write'], ORG2);
        expect(ids((await s.call(one, 'GET', '/api/memories?query=wombat&limit=10')).body)).toEqual([f1]);
        expect(ids((await s.call(two, 'GET', '/api/memories?query=wombat&limit=10')).body)).toEqual([f2]);
        // The other organization's memory is not a parent this token can believe about.
        const cross = await s.call(two, 'POST', '/api/memories/believe', { content: 'The launch will slip again', parent_id: f1, confidence: 0.6 });
        expect(cross.status).toBe(404);
        const grep = await s.call(two, 'POST', '/api/memories/grep', { pattern: 'wombat' });
        expect(grep.status).toBe(200);
        expect(String(grep.body['text'])).not.toContain('launch slipped');
      } finally { await s.stop(); }
    });
  });

  test('a token that names no organization still gets the no-tenant answers, which say why', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mtd-4';
    await seed(sql, ORG, ['agent:loose']);
    const f = await insertFact(sql, { org_id: ORG, topic: 'quokka supplier contract renewed' });
    await withEnv({ SEDEON_REQUIRE_ORG_CLAIM: 'off' }, async () => {
      const s = await serverFor(sql);
      try {
        const L = await s.tok('agent:loose', ['memory:read', 'memory:write']);
        const w = await s.call(L, 'POST', '/api/memories', { content: 'a note with nowhere to go' });
        expect(w.status).toBe(500);
        expect(String(w.body['error'])).toContain('the token names no organization');
        const q = await s.call(L, 'GET', '/api/memories?query=quokka');
        expect(q.status).toBe(200);
        expect(ids(q.body)).toContain(f);
        expect(String(q.body['degraded'])).toContain('keyword filter only');
        const b = await s.call(L, 'POST', '/api/memories/brief', { query: 'quokka' });
        expect(b.status).toBe(500);
      } finally { await s.stop(); }
    });
  });
});

describe('no process setting moves the tenant', () => {
  // The server reads no tenant setting: a SEDEON_API_USER_ID left in its environment changes nothing.
  test('a tenant setting left in the environment does not move memories off the token\'s organization', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mtd-5', PIN = 'tenant:mtd-pinned';
    await seed(sql, ORG, ['agent:p']);
    await withEnv({ SEDEON_API_USER_ID: PIN }, async () => {
      const s = await serverFor(sql);
      try {
        const P = await s.tok('agent:p', ['memory:read', 'memory:write'], ORG);
        const r = await s.call(P, 'POST', '/api/memories', { content: 'a note in a process with a leftover setting' });
        expect(r.status).toBe(200);
        const [ev] = await sql<Array<{ user_id: string; org_id: string }>>`SELECT user_id, org_id FROM events WHERE id = ${String(r.body['id'])}`;
        expect(ev).toEqual({ user_id: ORG, org_id: ORG });
      } finally { await s.stop(); }
    });
  });

  test('a tenant setting left in the environment does not narrow the periodic work to one organization', async () => {
    const sql = await openTestDb();
    await seed(sql, 'org:mtd-6a', ['agent:p6a']);
    await seed(sql, 'org:mtd-6b', ['agent:p6b']);
    await withEnv({ SEDEON_API_USER_ID: 'org:mtd-6a' }, async () => {
      const handle = await startServer({ sql, port: 0, kek: null, periodic: { intervalMs: 100, run: async () => ({ exit: 0, done: 0, failed: 0 }) } });
      try {
        const heartbeats = async (): Promise<string[]> =>
          (await sql<Array<{ org_id: string }>>`
            SELECT DISTINCT org_id FROM jobs WHERE kind = 'org_heartbeat' AND org_id IN ('org:mtd-6a', 'org:mtd-6b') ORDER BY org_id`).map((r) => r.org_id);
        const end = Date.now() + 3000;
        while ((await heartbeats()).length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
        expect(await heartbeats()).toEqual(['org:mtd-6a', 'org:mtd-6b']);
      } finally { await handle.stop(); }
    });
  }, 15_000);
});

describe('direct database mode keeps memories under the token\'s organization', () => {
  test('a session keeps what it remembers under the token\'s organization, and one asked to keep them under another tenant does not start', async () => {
    const sql = await openTestDb();
    const ORG = 'org:mtd-7';
    await seed(sql, ORG, ['agent:d7']);
    const keys = await generateTestKeyPair();
    const tok = (await issueToken(sql, { sub: 'agent:d7', caps: ['memory:read', 'memory:write'], org: ORG, privateKey: keys.privateKey })).token;
    await expect(buildMcpServer({ sql, apiToken: tok, userId: 'org:mtd-elsewhere', publicKey: keys.publicKey })).rejects.toThrow('is not the token\'s organization');
    const server = await buildMcpServer({ sql, apiToken: tok, publicKey: keys.publicKey });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: 'mtd7', version: '0' });
    await c.connect(ct);
    try {
      const r = (await c.callTool({ name: 'memory.remember', arguments: { content: 'a note from a direct session' } })) as { isError?: boolean; content: Array<{ text: string }> };
      expect(r.isError, r.content[0]?.text).toBeFalsy();
      const rows = await sql<Array<{ user_id: string }>>`SELECT user_id FROM events WHERE agent_id = 'agent:d7'`;
      expect(rows.map((x) => x.user_id)).toEqual([ORG]);
    } finally { await c.close(); }
  });
});
