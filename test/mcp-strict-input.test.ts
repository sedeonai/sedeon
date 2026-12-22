import { test, expect, describe, afterAll, afterEach } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import * as zm from 'zod/v4-mini';
import { z } from 'zod';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { registerToolProvider, unregisterToolProvider, type ToolProvider } from '../src/adapter-tools.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

const BROAD = ['admin:*', 'canon:propose', 'canon:promote', 'canon:revoke', 'okr:write', 'task:create', 'task:claim', 'task:complete',
  'messages:send', 'messages:read', 'memory:read', 'memory:write'];
type R = { content: Array<{ text: string }>; isError?: boolean };

async function harness(sql: DB, org: string, sub: string, caps: string[]) {
  const { privateKey, publicKey } = await generateTestKeyPair();
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { handle, base } = await startTestServer(sql, publicKey);
  const token = (await issueToken(sql, { sub, caps, org, privateKey })).token;
  const clients: Client[] = [];
  const mk = async (mode: 'api' | 'direct') => {
    const server = await buildMcpServer(mode === 'api' ? { apiUrl: base, apiToken: token, userId: org } : { sql, apiToken: token, userId: org, publicKey });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: 'strict', version: '0' }); await c.connect(ct); clients.push(c); return c;
  };
  return { mk, base, token, close: async () => { for (const c of clients) await c.close(); await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; } };
}

function looseObjects(js: unknown, at = '(root)'): string[] {
  if (!js || typeof js !== 'object') return [];
  const o = js as Record<string, unknown>;
  const out: string[] = [];
  if (o['type'] === 'object' && o['properties'] && o['additionalProperties'] !== false) out.push(at);
  for (const [k, v] of Object.entries(o)) {
    if (k === 'properties' && v && typeof v === 'object') for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) out.push(...looseObjects(pv, `${at}.${pk}`));
    else if (k === 'items') out.push(...looseObjects(v, `${at}[]`));
    else if (k === 'anyOf' || k === 'oneOf' || k === 'allOf') (v as unknown[]).forEach((x, i) => out.push(...looseObjects(x, `${at}|${i}`)));
  }
  return out;
}

describe('guard — every name in tools/list blocks unknown arguments', () => {
  test('both modes · the core has additionalProperties:false down to nested levels · including result.read and query', async () => {
    const sql = await openTestDb();
    const ORG = `org:si-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:s']);
    const h = await harness(sql, ORG, 'agent:s', BROAD);
    try {
      for (const mode of ['api', 'direct'] as const) {
        const { tools } = await (await h.mk(mode)).listTools();
        expect(tools.length, mode).toBeGreaterThan(80);
        expect(tools.map(t => t.name), mode).toContain('result.read');
        const bad = tools.flatMap(t => {
          const top = (t.inputSchema as Record<string, unknown>)['additionalProperties'] === false ? [] : [`${t.name}: top-level`];
          return [...top, ...looseObjects(t.inputSchema).filter(p => p !== '(root)').map(p => `${t.name}: ${p}`)];
        });
        expect(bad, mode).toEqual([]);
      }
    } finally { await h.close(); }
  });
});

describe('refusal — the handler does not run · lists the accepted fields · does not guess', () => {
  test('an unknown field (payload) of messages.send is refused and no message row is created — both modes', async () => {
    const sql = await openTestDb();
    const ORG = `org:si2-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:s', 'agent:peer']);
    const h = await harness(sql, ORG, 'agent:s', BROAD);
    try {
      for (const mode of ['api', 'direct'] as const) {
        const c = await h.mk(mode);
        const r = await c.callTool({ name: 'messages.send', arguments: { to_agent: 'agent:peer', speech_act: 'INFORM', scope: 'work', subject: 's', payload: '{"body":"lost"}' } }) as R;
        expect(r.isError, mode).toBe(true);
        const text = r.content[0]!.text;
        expect(text.split('\n')[0], mode).toBe('input rejected — messages.send did not run (nothing was done).');
        expect(text, mode).toContain('- unknown argument "payload" — this tool has no such field; it was not used');
        expect(text, mode).toMatch(/fields this tool takes: to_agent \(required\), cc_agents, speech_act \(required\), subject, body, reply_to, scope \(required\), default_action_at, belief_ids, on_block$/m);
        expect(text, mode).not.toMatch(/did you mean|body\?/i);
      }
      const [{ n }] = (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM messages WHERE org_id = ${ORG}`) as unknown as [{ n: number }];
      expect(n).toBe(0);
    } finally { await h.close(); }
  });

  test('missing required field · format error · unknown nested field · tool without input · raw registration (result.read)', async () => {
    const sql = await openTestDb();
    const ORG = `org:si3-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:s', 'agent:peer']);
    const h = await harness(sql, ORG, 'agent:s', BROAD);
    try {
      const c = await h.mk('direct');
      const call = async (name: string, args: Record<string, unknown>) => (await c.callTool({ name, arguments: args })) as R;
      let r = await call('messages.send', { to_agent: 'agent:peer', subject: 's', scope: 'work' });
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toContain('- missing required field "speech_act"');
      expect(r.content[0]!.text).toContain('fields this tool takes: ');
      r = await call('messages.send', { to_agent: 'agent:peer', speech_act: 'INFORM', subject: 's', scope: 'work', default_action_at: 'soon' });
      expect(r.content[0]!.text).toMatch(/- "default_action_at": .+/);
      expect(r.content[0]!.text).toContain('fields this tool takes: ');
      r = await call('task.deliver', { id: 'x', resources: [{ currency: 'usd', amount: 1, note: 'extra' }] });
      expect(r.content[0]!.text).toContain('- unknown argument "resources[0].note"');
      r = await call('canon.list', { org: 'x' });
      expect(r.content[0]!.text).toContain('- unknown argument "org"');
      expect(r.content[0]!.text).toContain('this tool takes no arguments.');
      r = await call('result.read', { cursor: 'c', page: 2 });
      expect(r.content[0]!.text).toContain('input rejected — result.read did not run');
      expect(r.content[0]!.text).toContain('- unknown argument "page"');
      expect(r.content[0]!.text).toContain('fields this tool takes: cursor (required)');
    } finally { await h.close(); }
  });
});

describe('adapter tools — strict at the top level · an extension\'s own zod copy shape is strict too, not rejected', () => {
  let registered: string[] = [];
  afterEach(() => { for (const p of registered) unregisterToolProvider(p); registered = []; });
  test('host zod and another zod (v4-mini) shapes both block unknown arguments and the handler does not run · known fields pass through', async () => {
    const sql = await openTestDb();
    const ORG = `org:si4-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:s']);
    const ran: string[] = [];
    const mkProvider = (name: string, shape: Record<string, unknown>): ToolProvider => ({
      provider: () => name, version: () => '1',
      async toolsFor() { return [{ name: `${name}.do`, description: 'do', inputSchema: shape, async handler(input) { ran.push(`${name}:${JSON.stringify(input)}`); return { content: 'ok' }; } }]; },
    } as ToolProvider);
    registerToolProvider(mkProvider('sihost', { q: z.string() })); registered.push('sihost');
    registerToolProvider(mkProvider('simini', { q: zm.string() })); registered.push('simini');
    const h = await harness(sql, ORG, 'agent:s', BROAD);
    try {
      const c = await h.mk('direct');
      for (const t of ['sihost.do', 'simini.do']) {
        const bad = await c.callTool({ name: t, arguments: { q: 'a', extra: 1 } }) as R;
        expect(bad.isError, t).toBe(true);
        expect(bad.content[0]!.text, t).toContain('- unknown argument "extra"');
        expect(bad.content[0]!.text, t).toContain('fields this tool takes: q (required)');
        const ok = await c.callTool({ name: t, arguments: { q: 'a' } }) as R;
        expect(ok.isError, t).toBeFalsy();
      }
      expect(ran).toEqual(['sihost:{"q":"a"}', 'simini:{"q":"a"}']);
    } finally { await h.close(); }
  });
});

describe('messages.send — an empty message is not sent · success reports the fields actually stored · both modes agree', () => {
  test('refused when subject, body and quote are all empty (both surfaces) · the success sentence is the same in both modes', async () => {
    const sql = await openTestDb();
    const ORG = `org:si5-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:s', 'agent:peer', 'agent:cc']);
    const h = await harness(sql, ORG, 'agent:s', BROAD);
    try {
      const out: Record<string, string> = {};
      for (const mode of ['api', 'direct'] as const) {
        const c = await h.mk(mode);
        const empty = await c.callTool({ name: 'messages.send', arguments: { to_agent: 'agent:peer', speech_act: 'INFORM', scope: 'work', body: '   ' } }) as R;
        expect(empty.isError, mode).toBe(true);
        expect(empty.content[0]!.text, mode).toMatch(/^not sent — subject, body and cited beliefs are all empty/);
        const ok = await c.callTool({ name: 'messages.send', arguments: { to_agent: 'agent:peer', cc_agents: ['agent:cc'], speech_act: 'INFORM', scope: 'work', body: '본문 열 글자다아아' } }) as R;
        expect(ok.isError, mode).toBeFalsy();
        out[mode] = ok.content[0]!.text.replace(/[0-9A-HJKMNP-TV-Z]{26}/, '<id>');
      }
      expect(out['direct']).toBe('message sent: <id> — stored: subject no · body 10 chars · 0 cited belief(s) · cc 1');
      expect(out['api']).toBe(out['direct']);
      const rest = await fetch(`${h.base}/api/messages`, { method: 'POST', headers: { authorization: `Bearer ${h.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ to_agent: 'agent:peer', speech_act: 'INFORM', scope: 'work', subject: ' ', body: '' }) });
      expect(rest.status).toBe(400);
      expect(((await rest.json()) as { error: string }).error).toBe('empty_message');
      const [{ n }] = (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM messages WHERE org_id = ${ORG}`) as unknown as [{ n: number }];
      expect(n).toBe(2);
    } finally { await h.close(); }
  });
});
