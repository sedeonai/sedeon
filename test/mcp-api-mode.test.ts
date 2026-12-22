import { test, expect, afterAll, beforeAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, ulid, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { readFileSync } from 'node:fs';

type R = { content: Array<{ text: string }>; isError?: boolean };
const ORG = 'org:am';
const RESIDENT = 'agent:am-resident';
const SAVED: Record<string, string | undefined> = {};
const ENV_KEYS = ['SEDEON_API_REQUIRE_TOKEN', 'SEDEON_API_URL', 'SEDEON_AGENT_TOKEN', 'SEDEON_MEMORY_ASK',
  'SEDEON_MEMORY_ASK_KEY_REF', 'SEDEON_MEMORY_ASK_API_KEY_ENV', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY'];
beforeAll(() => { for (const k of ENV_KEYS) SAVED[k] = process.env[k]; });
afterAll(async () => {
  for (const k of ENV_KEYS) { if (SAVED[k] === undefined) delete process.env[k]; else process.env[k] = SAVED[k]; }
  await closeTestDb();
});

async function seedPassage(sql: DB, text: string): Promise<string> {
  const id = ulid();
  const t = Date.now() - 3_600_000;
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, context, content_hash,
                          source_event_ids, storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
    VALUES (${id}, ${ORG}, ${ORG}, 'agent:w', 'episodic', 'session', 'budget review', ${text}, 'session:am-1',
            ${contentHash(id + text)}, ${sql.json([])}, 'db_only', 0.5, 0.5, ${t}, ${t}, ${t}, 'passage', 'fact')`;
  return id;
}

async function setup(caps: string[] = ['memory:read', 'memory:write', 'messages:read', 'messages:send']) {
  const sql = await openTestDb();
  await seedOrg(sql, ORG, [RESIDENT, 'agent:w', 'agent:other']);
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { privateKey, publicKey } = await generateTestKeyPair();
  const { handle, base } = await startTestServer(sql, publicKey);
  const token = (await issueToken(sql, { sub: RESIDENT, caps, org: ORG, privateKey })).token;
  const connect = async (opts: Record<string, unknown>) => {
    const server = await buildMcpServer(opts);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: 'am', version: '0' });
    await c.connect(ct);
    return c;
  };
  const api = await connect({ apiUrl: base, apiToken: token, userId: ORG });
  const direct = await connect({ sql, apiToken: token, userId: ORG, publicKey });
  const stop = async () => { await api.close(); await direct.close(); await handle.stop(); };
  return { sql, base, token, publicKey, api, direct, connect, stop };
}
const call = async (c: Client, name: string, args: Record<string, unknown>): Promise<R> => (await c.callTool({ name, arguments: args })) as R;

test('product entry point — api mode starts from the env SEDEON_API_URL alone (it used to fail with: Direct DB mode requires sql)', async () => {
  const s = await setup();
  try {
    process.env['SEDEON_API_URL'] = s.base;
    process.env['SEDEON_AGENT_TOKEN'] = s.token;
    const c = await s.connect({ userId: ORG });
    const tools = (await c.listTools()).tools.map(t => t.name);
    expect(tools).toContain('memory.recall');
    const r = await call(c, 'messages.inbox', {});
    expect(r.isError ?? false).toBe(false);
    await c.close();
  } finally {
    delete process.env['SEDEON_API_URL']; delete process.env['SEDEON_AGENT_TOKEN'];
    await s.stop();
  }
}, 30_000);

test('real entry point (bun src/cli.ts mcp, stdio) — through the server it does not open the DB (it starts with an unreachable DB address and the tools reach the server)', async () => {
  // launch the entry point as a child process and talk over stdio — the cli opens the DB before buildMcpServer. The env holds an unreachable DB address.
  const s = await setup();
  try {
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    // Only the two settings the docs name for it — the server's address and the token. The tenant is the token's organization.
    const transport = new StdioClientTransport({
      command: 'bun', args: ['run', new URL('../src/cli.ts', import.meta.url).pathname, 'mcp'],
      env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', SEDEON_API_URL: s.base, SEDEON_AGENT_TOKEN: s.token,
        SEDEON_DATABASE_URL: 'postgres://nobody:nopw@127.0.0.1:9/none' },
      stderr: 'pipe',
    });
    const c = new Client({ name: 'am-1b', version: '0' });
    await c.connect(transport);
    const tools = (await c.listTools()).tools.map(t => t.name);
    expect(tools).toContain('urgent.list');
    const r = await call(c, 'messages.inbox', {});
    expect(r.isError ?? false).toBe(false);
    await c.close();
  } finally { await s.stop(); }
}, 60_000);

test('the organization comes from the token — the urgent report and stop cord tools reach the server in api mode too', async () => {
  const s = await setup();
  try {
    for (const name of ['urgent.list', 'stop.list']) {
      const [a, d] = [await call(s.api, name, {}), await call(s.direct, name, {})];
      expect(a.content[0]!.text, name).not.toContain('need an organization token');
      expect(a.content[0]!.text, name).toBe(d.content[0]!.text);
    }
  } finally { await s.stop(); }
}, 30_000);

test('memory tools brief, grep and ask produce the same text through the server path', async () => {
  const s = await setup();
  try {
    const id = await seedPassage(s.sql, 'The quarterly budget review moved the kayak purchase to March; 12 hours of planning remain.');
    // brief — the same except the recall-quality warning line ([degraded] — direct reflects this process, api the server's embedder).
    const strip = (t: string) => t.split('\n').filter(l => !l.startsWith('[degraded]')).join('\n');
    const [ba, bd] = [await call(s.api, 'memory.brief', { query: 'kayak budget' }), await call(s.direct, 'memory.brief', { query: 'kayak budget' })];
    expect(ba.isError ?? false).toBe(false);
    expect(ba.content[0]!.text).toContain(id);
    expect(strip(ba.content[0]!.text)).toBe(strip(bd.content[0]!.text));
    const [ea, ed] = [await call(s.api, 'memory.brief', { query: 'zebra spaceship' }), await call(s.direct, 'memory.brief', { query: 'zebra spaceship' })];
    expect(ea.content[0]!.text).toBe(ed.content[0]!.text);
    // grep — the same text. An invalid regex is absorbed inside grep (not an error) — that answer is the same too.
    const [ga, gd] = [await call(s.api, 'memory.grep', { pattern: 'kayak', memory_ids: [id] }), await call(s.direct, 'memory.grep', { pattern: 'kayak', memory_ids: [id] })];
    expect(ga.content[0]!.text).toContain('kayak');
    expect(ga.content[0]!.text).toBe(gd.content[0]!.text);
    const [xa, xd] = [await call(s.api, 'memory.grep', { pattern: '(unclosed' }), await call(s.direct, 'memory.grep', { pattern: '(unclosed' })];
    expect(xa.isError ?? false).toBe(xd.isError ?? false);
    expect(xa.content[0]!.text).toBe(xd.content[0]!.text);
  } finally { await s.stop(); }
}, 30_000);

test('memory.ask — says so when the server has it off · with it on but no read key, the same sentence as direct', async () => {
  for (const k of ['SEDEON_MEMORY_ASK_KEY_REF', 'SEDEON_MEMORY_ASK_API_KEY_ENV', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY']) delete process.env[k];
  process.env['SEDEON_MEMORY_ASK'] = 'on';     // MCP registration condition (this process) — the server reads the same env
  const s = await setup();
  try {
    const [a, d] = [await call(s.api, 'memory.ask', { question: 'what moved?' }), await call(s.direct, 'memory.ask', { question: 'what moved?' })];
    expect(a.isError).toBe(true);
    expect(a.content[0]!.text).toBe(d.content[0]!.text);
    expect(a.content[0]!.text).toContain('SEDEON_MEMORY_ASK_KEY_REF');
    // when the server has it off (this process has it on, so the tool is registered) the server's judgement is passed on as is.
    process.env['SEDEON_MEMORY_ASK'] = 'off';
    const off = await call(s.api, 'memory.ask', { question: 'what moved?' });
    expect(off.isError).toBe(true);
    expect(off.content[0]!.text).toContain('memory.ask is off on this server');
  } finally {
    delete process.env['SEDEON_MEMORY_ASK'];
    await s.stop();
  }
}, 30_000);

test('belief.share refusal — api mode gives the same refusal sentence (it used to be 500 Internal Server Error)', async () => {
  const s = await setup(['memory:read', 'memory:write', 'belief:share']);
  try {
    const [a, d] = [
      await call(s.api, 'belief.share', { belief_memory_id: 'no-such-belief', viewer_agent_id: 'agent:other' }),
      await call(s.direct, 'belief.share', { belief_memory_id: 'no-such-belief', viewer_agent_id: 'agent:other' }),
    ];
    expect(a.isError).toBe(true);
    expect(a.content[0]!.text).not.toContain('Internal Server Error');
    const core = (t: string) => t.replace(/^share failed: /, '').replace(/^POST \S+ → \d+: /, '').replace(/^\{"error":"(.*)"\}$/, '$1');
    expect(core(a.content[0]!.text)).toBe(core(d.content[0]!.text));
  } finally { await s.stop(); }
}, 30_000);

test('both modes list the same tools, and no tool breaks in api mode alone', async () => {
  // to get deep without a verdict refusal — a token holding every cap name that appears in the MCP source (admin:* does not pass the strict axis, so by name).
  const src = readFileSync(new URL('../src/mcp-server.ts', import.meta.url).pathname, 'utf8');
  const caps = [...new Set([...src.matchAll(/'([a-z_]+:[a-z_*]+)'/g)].map(m => m[1]!))].filter(c => !c.startsWith('system:') && !c.includes('http'));
  const s = await setup(caps);
  try {
    const names = (r: { tools: Array<{ name: string }> }) => r.tools.map(t => t.name).sort();
    const [ta, td] = [names(await s.api.listTools()), names(await s.direct.listTools())];
    expect(ta).toEqual(td);
    // sample input: fill only the required fields (string 'probe' · number 1 · first enum value · empty array). Refusal, not-found and validation errors are normal —
    //   what we look for is breakage that occurs in api mode alone (access to null · a missing route · a refusal specific to direct).
    const sample = (s0: unknown): unknown => {
      const sc = s0 as { type?: string | string[]; enum?: unknown[]; anyOf?: unknown[]; minimum?: number; minItems?: number; items?: unknown; required?: string[]; properties?: Record<string, unknown> };
      if (!sc || typeof sc !== 'object') return 'probe';
      if (sc.enum) return sc.enum[0];
      if (sc.anyOf) return sample(sc.anyOf[0]);
      const t = Array.isArray(sc.type) ? sc.type[0] : sc.type;
      if (t === 'number' || t === 'integer') return Math.max(1, sc.minimum ?? 1);
      if (t === 'boolean') return false;
      if (t === 'array') return sc.minItems ? [sample(sc.items)] : [];
      if (t === 'object') { const o: Record<string, unknown> = {}; for (const k of sc.required ?? []) o[k] = sample(sc.properties?.[k]); return o; }
      return 'probe';
    };
    const tools = (await s.api.listTools()).tools as Array<{ name: string; inputSchema: unknown }>;
    const broken: string[] = [];
    for (const t of tools) {
      const r = await call(s.api, t.name, sample(t.inputSchema) as Record<string, unknown>).catch((e: Error) => ({ content: [{ text: `THROW ${e.message}` }], isError: true }));
      const text = r.content.map(x => x.text).join('\n');
      if (/null is not an object|Cannot read propert(y|ies) of null|undefined is not an object|requires direct DB access|Direct DB mode requires sql|→ 404: (404 )?Not Found|→ 500: Internal Server Error|need an organization token/.test(text)) {
        broken.push(`${t.name}: ${text.slice(0, 120)}`);
      }
    }
    expect(broken).toEqual([]);
    expect(tools.length).toBeGreaterThan(100);
  } finally { await s.stop(); }
}, 180_000);
