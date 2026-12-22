import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { recordResourceWrites } from '../src/resource-writes.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('org.resource_writes', () => {
  test('a resident reads the writes of its own org — other orgs are not visible, and without the capability it is blocked', async () => {
    const sql = await openTestDb();
    const A = `org:rw-a-${Date.now()}`, B = `org:rw-b-${Date.now()}`;
    await seedOrg(sql, A, ['agent:b1', 'agent:b2']); await seedOrg(sql, B, ['agent:x']);
    await recordResourceWrites(sql, { agent_id: 'agent:b1', org_id: A, entries: [{ resource_id: 'google:document:D1', kind: 'append' }], site: 'drive.append_text', t: 1000 });
    await recordResourceWrites(sql, { agent_id: 'agent:b2', org_id: A, entries: [{ resource_id: 'google:document:D2', kind: 'create' }], site: 'drive.create_doc', t: 2000 });
    await recordResourceWrites(sql, { agent_id: 'agent:x', org_id: B, entries: [{ resource_id: 'google:document:D1', kind: 'append' }], t: 3000 });

    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const token = (await issueToken(sql, { sub: 'agent:b1', caps: ['memory:read'], org: A, privateKey })).token;
    const nocap = (await issueToken(sql, { sub: 'agent:b1', caps: ['task:claim'], org: A, privateKey })).token;
    const clients: Client[] = [];
    try {
      expect((await fetch(`${base}/api/resource-writes`, { headers: { authorization: `Bearer ${nocap}` } })).status).toBe(403);
      for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: A }], ['direct', { sql, apiToken: token, userId: A, publicKey }]] as const) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'rw', version: '0' });
        await client.connect(ct); clients.push(client);
        const call = async (args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name: 'org.resource_writes', arguments: args })) as { content: Array<{ text: string }> }).content[0]!.text) as { writes: Array<{ agent_id: string; resource_id: string; kind: string; site: string | null }> };
        const all = await call({});
        expect(all.writes.map(w => w.agent_id), label).toEqual(['agent:b2', 'agent:b1']);
        const one = await call({ resource_id: 'google:document:D1' });
        expect(one.writes.map(w => [w.agent_id, w.kind, w.site]), label).toEqual([['agent:b1', 'append', 'drive.append_text']]);
        expect((await call({ resource_id: 'google:document:NONE' })).writes, label).toEqual([]);
      }
      const { tools } = await clients[1]!.listTools();
      const d = tools.find(t => t.name === 'org.resource_writes')!.description!;
      expect(d).toMatch(/NO entry does not mean the resource is external/);
    } finally {
      for (const c of clients) await c.close();
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});
