import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { sendMessage } from '../src/messages.ts';
import { putAttachment } from '../src/attachments.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

// The MCP message tools keep the REST rule in both modes — through the server and straight on the database: another organization's message is
// one that does not exist, and an operator capability reaches only its own organization's attachments.

const A = 'org:mcpmo-a', B = 'org:mcpmo-b';
const X = 'user:mcpmo-x', P = 'agent:mcpmo-p', Q = 'agent:mcpmo-q', ADM = 'user:mcpmo-adm';
const SAVED = process.env['SEDEON_API_REQUIRE_TOKEN'];

afterAll(async () => { await closeTestDb(); });

type R = { content: Array<{ text: string }>; isError?: boolean };

async function failed(c: Client, name: string, args: Record<string, unknown>): Promise<boolean> {
  try { return ((await c.callTool({ name, arguments: args })) as R).isError === true; }
  catch { return true; }
}
async function refusal(c: Client, name: string, args: Record<string, unknown>): Promise<string> {
  try {
    const r = (await c.callTool({ name, arguments: args })) as R;
    return r.isError ? r.content.map((x) => x.text).join('\n') : '';
  } catch (e) { return (e as Error).message; }
}
async function answer(c: Client, label: string, name: string, args: Record<string, unknown>): Promise<string> {
  const r = (await c.callTool({ name, arguments: args })) as R;
  expect(r.isError, `${label} ${name}`).toBeFalsy();
  return r.content[0]!.text;
}

async function setup() {
  const sql = await openTestDb();
  await seedOrg(sql, A, [X, P, ADM]);
  await seedOrg(sql, B, [X, Q]);
  const file = (by: string, name: string) =>
    putAttachment(sql, { filename: name, content_type: 'text/plain', data: new TextEncoder().encode(`text of ${name}`), uploaded_by: by });
  const attA = await file(P, 'mcpmo-a.txt'), attB = await file(Q, 'mcpmo-b.txt');
  const inA = await sendMessage(sql, { from_agent: P, to_agent: X, speech_act: 'INFORM', scope: 'work', org_id: A, subject: 'mcpmo A', payload: { body: 'body A', attachments: [attA] } });
  const inB = await sendMessage(sql, { from_agent: Q, to_agent: X, speech_act: 'INFORM', scope: 'work', org_id: B, subject: 'mcpmo B', payload: { body: 'body B', attachments: [attB] } });
  // A system notice with no organization is outside none: it is left to the participant check.
  const notice = await sendMessage(sql, { from_agent: 'system', to_agent: X, speech_act: 'INFORM', scope: 'work', subject: 'mcpmo notice' });

  const { privateKey, publicKey } = await generateTestKeyPair();
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { handle, base } = await startTestServer(sql, publicKey);
  const clients: Client[] = [];
  // One token of organization A, used in both modes.
  const modes = async (sub: string, caps: string[]): Promise<Array<[string, Client]>> => {
    const token = (await issueToken(sql, { sub, caps, org: A, privateKey })).token;
    const out: Array<[string, Client]> = [];
    for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: A }], ['direct', { sql, apiToken: token, userId: A, publicKey }]] as const) {
      const server = await buildMcpServer(opts);
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: 'mcpmo', version: '0' });
      await client.connect(ct);
      out.push([label, client]); clients.push(client);
    }
    return out;
  };
  const stop = async () => {
    for (const c of clients) await c.close();
    await handle.stop();
    if (SAVED === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = SAVED;
  };
  return { sql, inA, inB, notice, attA, attB, modes, stop };
}

describe('MCP message tools and another organization\'s message', () => {
  test('a member of two organizations, with a token of one, cannot read, ack or reply to the other organization\'s message', async () => {
    const s = await setup();
    try {
      for (const [label, c] of await s.modes(X, ['messages:read', 'messages:send'])) {
        expect(await failed(c, 'messages.get', { id: s.inB }), label).toBe(true);
        expect(await answer(c, label, 'messages.get', { id: s.inA })).toContain('mcpmo A');
        expect(await answer(c, label, 'messages.get', { id: s.notice })).toContain('mcpmo notice');
        // ack answers as it does for an id that does not exist, and changes nothing.
        expect(await answer(c, label, 'messages.ack', { id: s.inB })).toBe(`acked: ${s.inB}`);
        const [b] = await s.sql<Array<{ acked_at: string | null }>>`SELECT acked_at FROM messages WHERE id = ${s.inB}`;
        expect(b!.acked_at, label).toBeNull();
        // The same answer as for a message that does not exist — told apart, it would show that the other organization's message exists.
        for (const id of [s.inB, 'mcpmo-no-such-message']) {
          expect(await refusal(c, 'messages.send', { to_agent: P, speech_act: 'INFORM', scope: 'work', subject: `re ${label}`, reply_to: id }), label).toContain(`no message ${id} to reply to`);
        }
        expect(await failed(c, 'messages.send', { to_agent: P, speech_act: 'INFORM', scope: 'work', subject: `re A ${label}`, reply_to: s.inA }), label).toBe(false);
      }
      const replies = [...await s.sql<Array<{ reply_to: string; org_id: string | null }>>`SELECT reply_to, org_id FROM messages WHERE from_agent = ${X} ORDER BY ts`];
      expect(replies).toEqual([{ reply_to: s.inA, org_id: A }, { reply_to: s.inA, org_id: A }]);
    } finally { await s.stop(); }
  });

  test('an admin of one organization reads neither another organization\'s message nor its attachment, and still reads its own', async () => {
    const s = await setup();
    try {
      for (const [label, c] of await s.modes(ADM, ['admin:read', 'messages:read'])) {
        expect(await failed(c, 'messages.get', { id: s.inB }), label).toBe(true);
        expect(await failed(c, 'files.read', { id: s.attB.id }), label).toBe(true);
        expect(await answer(c, label, 'messages.get', { id: s.inA })).toContain('mcpmo A');
        expect(await answer(c, label, 'files.read', { id: s.attA.id })).toContain('text of mcpmo-a.txt');
      }
    } finally { await s.stop(); }
  });
});
