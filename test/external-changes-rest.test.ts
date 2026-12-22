import { test, expect, describe, afterAll, beforeAll, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHmac } from 'node:crypto';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { issueToken, generateTestKeyPair } from '../src/auth.ts';
import { installAdapterPackage, previewAdapterPackage } from '../src/adapter-loader.ts';
import { clearToolProviders } from '../src/adapter-tools.ts';
import { putCredential, revokeCredential, listCredentials } from '../src/agent-credentials.ts';
import { createOrgNode, addNodeMember, endorseObjective } from '../src/org-node.ts';
import { setObjective, setPrimaryOwner } from '../src/okr.ts';
import { seedOrg } from './adversarial/_helpers.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../src/mcp-server.ts';
import { EventFeed } from '../src/event-feed.ts';

const ORG = 'org:xr', A = 'agent:xr-a', B = 'agent:xr-b', OP = 'user:xr-op', AUTH = 'user:xr-founder';
const KEK = Buffer.alloc(32, 5);
let DIR = '';
const saved: Record<string, string | undefined> = {};
const ENVS = ['SEDEON_ADAPTER_PLUGINS_DIR', 'SEDEON_KEK', 'SEDEON_API_REQUIRE_TOKEN', 'SEDEON_EXTERNAL_TICK_MS'];
const io = [{ method: 'GET', host: 'api.qy.test', path: '/v1/changes' }];
const manifest = JSON.stringify({
  manifest_version: 1, kind: 'adapter', host_api: 1, name: 'qy', version: '1.0.0', license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [],
  tools: [{ name: 'qy.get', effect: 'read', description: 'read one item', requests: io }],
  data_processing: { receives: ['item metadata'], purpose: 'test', sends_to: [], retention: 'none', deletion: 'n/a' },
  changes: { item_type: 'qy:item', kinds: ['created', 'updated', 'closed'], terminal_kinds: ['closed'], order_key: 'integer',
    attributes: { priority: { enum: ['low', 'high'] } }, pull: { requests: io, min_interval_s: 600 },
    push: { verify: 'hmac-sha256', signature_header: 'x-qy-signature', signature_prefix: 'sha256=' } },
});
const code = `
export const toolProvider = {
  provider: () => 'qy', version: () => '1.0.0',
  async toolsFor(host) { return (await host.credential()) ? [{ name: 'qy.get', description: 'get', inputSchema: {}, async handler() { return { content: 'item' }; } }] : []; },
  changeSource: {
    async pull(input) { return { changes: [], next_cursor: input.cursor, more: false }; },
    parse(req) { return JSON.parse(req.body).changes; },
  },
};
`;
let stop: (() => Promise<void>) | null = null;
beforeAll(() => {
  for (const k of ENVS) saved[k] = process.env[k];
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-xr-'));
  process.env['SEDEON_ADAPTER_PLUGINS_DIR'] = DIR;
  process.env['SEDEON_KEK'] = KEK.toString('base64');
  process.env['SEDEON_EXTERNAL_TICK_MS'] = '3600000';   // so the pull loop does not intrude during the test
  fs.mkdirSync(path.join(DIR, 'qy'), { recursive: true });
  fs.writeFileSync(path.join(DIR, 'qy', 'manifest.json'), manifest);
  fs.writeFileSync(path.join(DIR, 'qy', 'index.ts'), code);
});
beforeEach(async () => { await openTestDb(); clearToolProviders(); });
afterAll(async () => {
  if (stop) await stop();
  clearToolProviders();
  for (const k of ENVS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(DIR, { recursive: true, force: true });
  await closeTestDb();
});

async function boot() {
  const sql = await openTestDb();
  const pv = await previewAdapterPackage(sql, 'qy');
  await installAdapterPackage(sql, { package: 'qy', expect_sha256: pv.install_request.expect_sha256, installed_by: 'op', attestation: { reason: '시험', authorized: true } });
  await seedOrg(sql, ORG, [A, B, OP, AUTH]);
  for (const a of [A, B]) await putCredential(sql, { org_id: ORG, agent_id: a, adapter: 'qy', kind: 'raw_token', secret: 's', expires_at: Date.now() + 86_400_000, actor: 'op' }, KEK);
  const team = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team', kind: 'team' });
  await addNodeMember(sql, team, A);
  await addNodeMember(sql, team, B);
  const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O-xr', title: 'handle incoming work items' });
  await endorseObjective(sql, team, obj);
  await setPrimaryOwner(sql, obj, team);
  const { privateKey, publicKey } = await generateTestKeyPair();
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const handle = await startServer({ sql, publicKey, port: 0 });   // the OS picks a free port — a random one can collide with a port in use
  const port = handle.server.port;
  stop = handle.stop;
  const tok = async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, privateKey, org: ORG })).token;
  const base = `http://localhost:${port}`;
  const call = async (method: string, p: string, token: string | null, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`${base}${p}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}) });
    return { status: r.status, json: await r.json().catch(() => null) as Record<string, unknown> | null };
  };
  return { sql, obj, tok, call, base, publicKey, done: async () => { await handle.stop(); stop = null; } };
}
const sign = (secret: string, body: string) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

describe('external changes REST surface', () => {
  test('operator-path cap · webhook entrance · recheck at delivery', async () => {
    const { sql, obj, tok, call, done } = await boot();
    try {
      const op = await tok(OP, ['adapter:install']), admin = await tok('user:xr-admin', ['admin:*', 'admin:write']), founder = await tok(AUTH, ['okr:write']);
      const residentA = await tok(A, ['messages:read']);
      expect((await call('POST', '/api/external/sources', residentA, { provider: 'qy' })).status).toBe(403);
      const made = await call('POST', '/api/external/sources', op, { provider: 'qy' });
      expect(made.status).toBe(201);
      expect((made.json!['source'] as { mode: string; binding_state: string })).toMatchObject({ mode: 'observe', binding_state: 'none' });
      const key = encodeURIComponent('qy');
      expect((await call('POST', `/api/external/sources/${key}/binding/propose`, founder, { objective_id: obj })).status).toBe(403);
      expect((await call('POST', `/api/external/sources/${key}/binding/propose`, op, { objective_id: obj })).status).toBe(200);
      expect((await call('POST', `/api/external/sources/${key}/binding/confirm`, op, {})).status).toBe(403);
      expect((await call('POST', `/api/external/sources/${key}/binding/confirm`, admin, {})).status).toBe(403);
      expect((await call('POST', `/api/external/sources/${key}/binding/confirm`, founder, {})).status).toBe(200);
      expect((await call('POST', `/api/external/sources/${key}/mode`, op, { mode: 'live' })).status).toBe(200);
      const sec = await call('POST', `/api/external/sources/${key}/push-secrets`, op, {});
      expect(sec.status).toBe(201);
      const secret = String(sec.json!['secret']), pushPath = String(sec.json!['push_path']);
      const listed = await call('GET', '/api/external/sources', op);
      expect(JSON.stringify(listed.json)).not.toContain(secret);
      const body = JSON.stringify({ changes: [{ item_id: 'R-1', kind: 'created', order_key: 1, attributes: { priority: 'high' }, body: 'do something risky' }] });
      expect((await call('POST', pushPath, null, body, { 'x-qy-signature': 'sha256=' + '0'.repeat(64) })).status).toBe(401);
      const ok = await call('POST', pushPath, null, body, { 'x-qy-signature': sign(secret, body) });
      expect(ok.status).toBe(200);
      expect(ok.json!['applied']).toBe(1);
      const ev = await sql<Array<{ agent_id: string; line: string }>>`SELECT agent_id, line FROM agent_events WHERE kind = 'external' ORDER BY agent_id`;
      expect(ev.map(e => e.agent_id)).toEqual([A, B]);
      expect(ev[0]!.line).toBe('external change (created) — qy R-1 · priority=high · unassigned item');
      const before = await call('GET', '/api/events?after=0', residentA);
      expect((before.json!['rows'] as unknown[]).length).toBe(1);
      const [ac] = await listCredentials(sql, { org_id: ORG, agent_id: A, adapter: 'qy' });
      await revokeCredential(sql, { id: ac!.id, org_id: ORG }, { actor: 'op' });
      const after = await call('GET', '/api/events?after=0', residentA);
      expect((after.json!['rows'] as unknown[]).length).toBe(0);
      expect(after.json!['withheld']).toBe(1);
    } finally { await done(); }
  });

  test('resident path — list · take race', async () => {
    const { sql, obj, tok, call, done } = await boot();
    try {
      const op = await tok(OP, ['adapter:install']), founder = await tok(AUTH, ['okr:write']);
      await call('POST', '/api/external/sources', op, { provider: 'qy' });
      await call('POST', '/api/external/sources/qy/binding/propose', op, { objective_id: obj });
      await call('POST', '/api/external/sources/qy/binding/confirm', founder, {});
      await call('POST', '/api/external/sources/qy/mode', op, { mode: 'live' });
      const { ingestChanges, getSource } = await import('../src/external-changes.ts');
      const { installedProviderMeta } = await import('../src/adapter-tools.ts');
      await ingestChanges(sql as DB, { src: (await getSource(sql as never, ORG, 'qy'))!, decl: installedProviderMeta('qy')!.changes!, raw: [{ item_id: 'R-2', kind: 'created', order_key: 1 }], via: 'pull' });
      const a = await tok(A, ['messages:read']), b = await tok(B, ['messages:read']);
      const list = await call('GET', '/api/external/items?scope=unowned', a);
      expect(list.json!['total']).toBe(1);
      const t1 = await call('POST', '/api/external/items/take', a, { source_key: 'qy', item_id: 'R-2', expected_rev: 0 });
      expect(t1.status).toBe(200);
      expect(t1.json!['owner']).toBe(A);
      const t2 = await call('POST', '/api/external/items/take', b, { source_key: 'qy', item_id: 'R-2' });
      expect(t2.status).toBe(409);
      expect(t2.json!['owner']).toBe(A);
      expect((await call('GET', '/api/external/items?scope=mine', a)).json!['total']).toBe(1);
      expect((await call('GET', '/api/external/items?scope=bogus', a)).status).toBe(400);
    } finally { await done(); }
  });

  test('MCP entry point — external.list · take · release give the same answer in both modes (via server · direct)', async () => {
    const { sql, obj, tok, call, base, publicKey, done } = await boot();
    try {
      const op = await tok(OP, ['adapter:install']), founder = await tok(AUTH, ['okr:write']);
      await call('POST', '/api/external/sources', op, { provider: 'qy' });
      await call('POST', '/api/external/sources/qy/binding/propose', op, { objective_id: obj });
      await call('POST', '/api/external/sources/qy/binding/confirm', founder, {});
      await call('POST', '/api/external/sources/qy/mode', op, { mode: 'live' });
      const { ingestChanges, getSource } = await import('../src/external-changes.ts');
      const { installedProviderMeta } = await import('../src/adapter-tools.ts');
      await ingestChanges(sql as DB, { src: (await getSource(sql as never, ORG, 'qy'))!, decl: installedProviderMeta('qy')!.changes!,
        raw: [{ item_id: 'M-1', kind: 'created', order_key: 1, attributes: { priority: 'high' } }, { item_id: 'M-2', kind: 'created', order_key: 2 }], via: 'pull' });
      const token = await tok(A, ['messages:read', 'messages:send', 'memory:read']);
      const connect = async (opts: Record<string, unknown>) => {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const c = new Client({ name: 'xr', version: '0' });
        await c.connect(ct);
        return c;
      };
      const api = await connect({ apiUrl: base, apiToken: token, userId: ORG });
      const direct = await connect({ sql, apiToken: token, userId: ORG, publicKey });
      try {
        const text = async (c: Client, name: string, args: Record<string, unknown>) => {
          const r = await c.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
          return { text: r.content[0]!.text, isError: r.isError === true };
        };
        for (const c of [api, direct]) {
          const tools = (await c.listTools()).tools.map(t => t.name);
          expect(tools).toEqual(expect.arrayContaining(['external.list', 'external.take', 'external.release', 'external.hand_off']));
        }
        const la = await text(api, 'external.list', { scope: 'unowned' }), ld = await text(direct, 'external.list', { scope: 'unowned' });
        expect(la.text.split('\n')[0]).toBe('2 open items');
        expect(ld.text.split('\n')[0]).toBe('2 open items');
        expect(la.text).toContain('"item_id":"M-1"');
        const t1 = await text(api, 'external.take', { source_key: 'qy', item_id: 'M-1', owner_rev: 0 });
        expect(t1.isError).toBe(false);
        expect(JSON.parse(t1.text).owner).toBe(A);
        const t2 = await text(direct, 'external.take', { source_key: 'qy', item_id: 'M-1', owner_rev: 0 });
        expect(t2.isError).toBe(true);
        expect(t2.text).toMatch(/ownership changed since you looked/);
        const r1 = await text(direct, 'external.release', { source_key: 'qy', item_id: 'M-1' });
        expect(JSON.parse(r1.text).owner).toBeNull();
      } finally { await api.close(); await direct.close(); }
    } finally { await done(); }
  });

  test('an external event reaches a resident via the server — event stream (the runner\'s path) · events.wait under the runner (including events from before startup)', async () => {
    const { sql, obj, tok, call, base, done } = await boot();
    let feed: EventFeed | null = null;
    let c: Client | null = null;
    try {
      const op = await tok(OP, ['adapter:install']), founder = await tok(AUTH, ['okr:write']);
      await call('POST', '/api/external/sources', op, { provider: 'qy' });
      await call('POST', '/api/external/sources/qy/binding/propose', op, { objective_id: obj });
      await call('POST', '/api/external/sources/qy/binding/confirm', founder, {});
      await call('POST', '/api/external/sources/qy/mode', op, { mode: 'live' });
      const { ingestChanges, getSource } = await import('../src/external-changes.ts');
      const { installedProviderMeta } = await import('../src/adapter-tools.ts');
      await ingestChanges(sql as DB, { src: (await getSource(sql as never, ORG, 'qy'))!, decl: installedProviderMeta('qy')!.changes!,
        raw: [{ item_id: 'S-1', kind: 'created', order_key: 1, attributes: { priority: 'high' } }], via: 'pull' });
      expect((await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM agent_events WHERE agent_id = ${A} AND kind = 'external'`)[0]!.n).toBe(1);
      const token = await tok(A, ['messages:read', 'messages:send', 'memory:read']);
      feed = new EventFeed({ apiUrl: base, token, consumer: 'runner', holder: 'xr5-runner-holder', startAfter: 0 });
      feed.start();
      await feed.waitFor(0, 5000);
      expect(feed.pending(0).map(e => e.kind)).toEqual(['external']);
      expect(feed.pending(0)[0]!.line).toContain('qy S-1');
      feed.stop();
      const server = await buildMcpServer({ apiUrl: base, apiToken: token, userId: ORG, underRunner: true });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      c = new Client({ name: 'xr5', version: '0' });
      await c.connect(ct);
      const r = await c.callTool({ name: 'events.wait', arguments: { timeout_s: 10 } }) as { content: Array<{ text: string }> };
      const out = JSON.parse(r.content[0]!.text) as { note: string; events: Array<{ kind: string; line: string }> };
      expect(out.events.map(e => e.kind)).toEqual(['external']);
      expect(out.note).toContain('external items:');
    } finally { feed?.stop(); await c?.close(); await done(); }
  });
});
