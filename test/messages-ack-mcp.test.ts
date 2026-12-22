import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { sendMessage, inbox } from '../src/messages.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

type R = { content: Array<{ text: string }>; isError?: boolean };

async function clientsFor(sql: DB, ORG: string, residents: Array<[string, string[]]>) {
  const { privateKey, publicKey } = await generateTestKeyPair();
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { handle, base } = await startTestServer(sql, publicKey);
  const out: Record<string, Array<[string, Client]>> = {};
  const all: Client[] = [];
  for (const [sub, caps] of residents) {
    const token = (await issueToken(sql, { sub, caps, org: ORG, privateKey })).token;
    out[sub] = [];
    for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: ORG }], ['direct', { sql, apiToken: token, userId: ORG, publicKey }]] as const) {
      const server = await buildMcpServer(opts);
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: 'ack', version: '0' });
      await client.connect(ct); out[sub]!.push([label, client]); all.push(client);
    }
  }
  const stop = async () => { for (const c of all) await c.close(); await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; };
  return { clients: out, stop };
}

async function failed(c: Client, name: string, args: Record<string, unknown>): Promise<boolean> {
  try { return ((await c.callTool({ name, arguments: args })) as R).isError === true; }
  catch { return true; }
}

describe('messages.ack — {id}', () => {
  test('same parameter name as the sibling tools; the recipient\'s {id} call clears the unacked item; the old name is not accepted; a non-recipient cannot; both modes', async () => {
    const sql = await openTestDb();
    const ORG = `org:ack-mcp-${Date.now()}`;
    const FROM = 'agent:s', TO = 'agent:r', OUT = 'agent:o';
    await seedOrg(sql, ORG, [FROM, TO, OUT]);
    const { clients, stop } = await clientsFor(sql, ORG, [[TO, ['messages:read']], [OUT, ['messages:read']]]);
    try {
      const { tools } = await clients[TO]![0]![1].listTools();
      const req = (n: string) => (tools.find(t => t.name === n)!.inputSchema as { required?: string[] }).required;
      expect(req('messages.get')).toEqual(['id']);
      expect(req('messages.ack')).toEqual(['id']);

      for (const [label, c] of clients[TO]!) {
        const id = await sendMessage(sql, { from_agent: FROM, to_agent: TO, speech_act: 'INFORM', subject: `s-${label}`, scope: 'work', org_id: ORG });
        // The old name (message_id) is not accepted and changes nothing — if it were silently ignored the caller would believe it had acked.
        expect(await failed(c, 'messages.ack', { message_id: id }), label).toBe(true);
        expect((await inbox(sql, { agent_id: TO })).map(m => m.id), label).toContain(id);
        const [, outsider] = clients[OUT]!.find(([l]) => l === label)!;
        expect(await failed(outsider, 'messages.ack', { id }), label).toBe(true);
        expect((await inbox(sql, { agent_id: TO })).map(m => m.id), label).toContain(id);
        const r = (await c.callTool({ name: 'messages.ack', arguments: { id } })) as R;
        expect(r.isError, label).toBeFalsy();
        expect(r.content[0]!.text, label).toBe(`acked: ${id}`);
        expect((await inbox(sql, { agent_id: TO })).map(m => m.id), label).not.toContain(id);
      }
    } finally { await stop(); }
  });
});
