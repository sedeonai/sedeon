// MCP direct mode decides a declassify request only in the caller's organization, as the REST route does: another organization's request is one
// that does not exist, to approve or to reject.
import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../src/mcp-server.ts';
import { openTestDb, closeTestDb, now, ulid, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { believe } from '../src/memory.ts';
import { grantAgentResource } from '../src/perms.ts';
import { requestDeclassify } from '../src/declassify-queue.ts';
import { seedOrg, makeKeys, mintToken } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const A = 'org:mdd-a', B = 'org:mdd-b';
const MAKER = 'agent:mdd-maker', OFFICER_A = 'agent:mdd-officer-a', OFFICER_B = 'agent:mdd-officer-b';
const FILE_A = 'mock:document:mdd-a', FILE_B = 'mock:document:mdd-b';

async function anchor(sql: DB, topic: string): Promise<string> {
  const id = ulid(), t = now();
  await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, topic_summary,
              content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
            VALUES (${id}, ${A}, ${A}, ${MAKER}, 'semantic', 'session', 'fact', ${topic},
                    ${contentHash(topic + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
  return id;
}

describe('MCP direct mode — belief.declassify_decide', () => {
  test('another organization\'s request is not found, to approve or to reject; its own organization decides it', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, A, [MAKER, OFFICER_A]);
    await seedOrg(sql, B, [OFFICER_B]);
    const bid = await believe(sql, {
      user_id: A, org_id: A, holder: MAKER, agent_id: MAKER, parent_id: await anchor(sql, 'mdd anchor'),
      content: 'mdd restricted claim', confidence: 0.9, source_resources: [FILE_A, FILE_B],
    });
    for (const v of [MAKER, OFFICER_A, OFFICER_B]) for (const r of [FILE_A, FILE_B]) await grantAgentResource(sql, { agent_id: v, resource_id: r, actor: 'admin' });
    const { request } = await requestDeclassify(sql, { org_id: A, belief_memory_id: bid, to_resources: [FILE_A], requested_by: MAKER, reason: 'only A is the ground' });
    const keys = await makeKeys();
    const connect = async (sub: string, org: string) => {
      const tok = await mintToken(sql, keys, { sub, caps: ['belief:declassify', 'memory:read'], org });
      const server = await buildMcpServer({ sql, apiToken: tok, userId: org, publicKey: keys.publicKey });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const c = new Client({ name: 'mdd', version: '0' });
      await c.connect(ct);
      return async (args: Record<string, unknown>) => (await c.callTool({ name: 'belief.declassify_decide', arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    };
    const state = async () => (await sql<Array<{ state: string }>>`SELECT state FROM declassify_requests WHERE id = ${request.id}`)[0]!.state;

    const fromB = await connect(OFFICER_B, B);
    for (const approve of [false, true]) {
      const r = await fromB({ request_id: request.id, approve, reason: 'mdd reason from another organization' });
      expect(r.isError, `approve=${approve}`).toBe(true);
      expect(r.content[0]!.text).toContain(`${request.id} in this organization`);
    }
    expect(await state()).toBe('pending');

    const fromA = await connect(OFFICER_A, A);
    const r = await fromA({ request_id: request.id, approve: false, reason: 'mdd cite the file you mean' });
    expect(r.isError).toBeFalsy();
    expect(await state()).toBe('rejected');
  }, 30_000);
});
