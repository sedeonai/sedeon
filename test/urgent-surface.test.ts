import { test, expect, afterAll, beforeAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { buildMcpServer, URGENT_PATH_INSTRUCTIONS } from '../src/mcp-server.ts';
import { getOrgPreamble, URGENT_PATH_SECTION } from '../src/org.ts';
import { escalateNote } from '../src/messages.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

type R = { content: Array<{ text: string }>; isError?: boolean };
const ORG = 'org:us';
const RESIDENT = 'agent:us-resident';
const SAVED: Record<string, string | undefined> = {};
const ENV_KEYS = ['SEDEON_API_REQUIRE_TOKEN'];
beforeAll(() => { for (const k of ENV_KEYS) SAVED[k] = process.env[k]; });
afterAll(async () => {
  for (const k of ENV_KEYS) { if (SAVED[k] === undefined) delete process.env[k]; else process.env[k] = SAVED[k]; }
  await closeTestDb();
});

async function setup() {
  const sql = await openTestDb();
  await seedOrg(sql, ORG, [RESIDENT, 'agent:peer']);
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { privateKey, publicKey } = await generateTestKeyPair();
  const { handle, base } = await startTestServer(sql, publicKey);
  const token = (await issueToken(sql, { sub: RESIDENT, caps: ['memory:read', 'messages:read', 'messages:send'], org: ORG, privateKey })).token;
  const connect = async (opts: Record<string, unknown>) => {
    const server = await buildMcpServer(opts);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: 'us', version: '0' });
    await c.connect(ct);
    return c;
  };
  const api = await connect({ apiUrl: base, apiToken: token, userId: ORG });
  const direct = await connect({ sql, apiToken: token, userId: ORG, publicKey });
  const stop = async () => { await api.close(); await direct.close(); await handle.stop(); };
  return { sql, api, direct, stop };
}
const call = async (c: Client, name: string, args: Record<string, unknown>): Promise<R> => (await c.callTool({ name, arguments: args })) as R;

test('both modes — guidance text · org.context section · one line in the ESCALATE response · cross-reference in the description', async () => {
  const s = await setup();
  try {
    for (const [mode, c] of [['direct', s.direct], ['api', s.api]] as const) {
      expect(c.getInstructions() ?? '', mode).toContain(URGENT_PATH_INSTRUCTIONS);
      const ctx = await call(c, 'org.context', {});
      expect(ctx.isError ?? false, mode).toBe(false);
      expect(ctx.content[0]!.text, mode).toContain(URGENT_PATH_SECTION);
      const esc = await call(c, 'messages.send', { to_agent: 'agent:peer', speech_act: 'ESCALATE', scope: 'work', subject: 's', body: 'b' });
      const id = /message sent: (\S+)/.exec(esc.content[0]!.text)![1]!;
      expect(esc.content[0]!.text, mode).toContain(escalateNote(id));
      expect(esc.content[0]!.text, mode).toContain(`source_ref message:${id}`);
      const inf = await call(c, 'messages.send', { to_agent: 'agent:peer', speech_act: 'INFORM', scope: 'work', subject: 's', body: 'b' });
      expect(inf.content[0]!.text, mode).not.toContain('urgent.report');
      const tools = new Map((await c.listTools()).tools.map(t => [t.name, t.description ?? '']));
      expect(tools.get('messages.send'), mode).toContain('wakes no one');
      expect(tools.get('messages.send'), mode).toContain('urgent.report');
      expect(tools.get('urgent.report'), mode).toContain('Unlike a message');
      expect(tools.get('task.incapable'), mode).toContain('urgent.report');
      expect(tools.get('platform.report_gap'), mode).toContain('urgent.report');
    }
    const [n] = await s.sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM urgent_reports WHERE org_id = ${ORG}`;
    expect(n!.n).toBe(0);
  } finally { await s.stop(); }
});

test('the preamble of an empty organization is unchanged — the urgent path section only for organizations with members', async () => {
  const sql = await openTestDb();
  expect(await getOrgPreamble(sql, 'org:us-empty')).toBe('');
});

test('does not instruct — the section and the guidance state facts only (no sentence saying when to use · no domain words)', () => {
  for (const text of [URGENT_PATH_SECTION, URGENT_PATH_INSTRUCTIONS]) {
    expect(text).not.toMatch(/\b(you should|you must|always|never)\b/i);
    expect(text).not.toMatch(/해라|하라|하세요|해야 한다/);
    expect(text).not.toMatch(/ticket|customer|invoice|refund|티켓|고객/i);
  }
  for (const name of ['urgent.report', 'stop.pull', 'meeting.open']) {
    expect(URGENT_PATH_SECTION).toContain(name);
    expect(URGENT_PATH_INSTRUCTIONS).toContain(name);
  }
});
