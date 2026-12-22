// The holder of a belief may share it, and take a share back, without belief:share. That door goes with what the token may do: a token that may
// not write the holder's memory (a read-only MCP connection, a narrowed token), or a holder whose isolation masks belief:share, does not open it.
import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../src/mcp-server.ts';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { isolateMember } from '../src/member-isolation.ts';
import { seedOrg, makeKeys, mintToken, insertFact, insertBelief } from './adversarial/_helpers.ts';
import { startServer } from '../src/server.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:bshc';
const HOLDER = 'agent:bshc-holder', MASKED = 'agent:bshc-masked', GOV = 'agent:bshc-gov', VIEWER = 'agent:bshc-viewer';

async function register(sql: DB, id: string, caps: string[]): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, 'service', ${sql.json({ caps } as never)}, 'active', ${ORG}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET execution_profile = EXCLUDED.execution_profile, status = 'active'`;
}
const grants = async (sql: DB, belief: string) =>
  (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM belief_perms WHERE belief_memory_id = ${belief} AND viewer_agent_id = ${VIEWER} AND revoked_at IS NULL`)[0]!.n;

describe('the holder\'s own share', () => {
  test('REST: needs memory:write, and is refused while an isolation masks belief:share', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, [HOLDER, MASKED, GOV, VIEWER]);
    await register(sql, HOLDER, ['memory:read', 'memory:write']);
    await register(sql, MASKED, ['memory:read', 'memory:write']);
    await register(sql, GOV, ['agent:suspend', 'agent:resume']);
    const fact = await insertFact(sql, { org_id: ORG, topic: 'bshc fact' });
    const b1 = await insertBelief(sql, { org_id: ORG, parent_id: fact, holder: HOLDER, topic: 'bshc holder belief' });
    const b2 = await insertBelief(sql, { org_id: ORG, parent_id: fact, holder: MASKED, topic: 'bshc masked belief' });
    await isolateMember(sql, { org_id: ORG, actor: GOV, agent_id: MASKED, reason: 'bshc stop sharing', mask: ['belief:share'] });
    const keys = await makeKeys();
    const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey: keys.publicKey, port: 0, kek: null });
    const base = `http://127.0.0.1:${handle.server.port}`;
    const call = async (token: string, method: string, belief: string) => {
      const r = await fetch(`${base}/api/grants/belief`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ belief_memory_id: belief, viewer_agent_id: VIEWER }) });
      return { status: r.status, text: await r.text() };
    };
    try {
      const readOnly = await mintToken(sql, keys, { sub: HOLDER, caps: ['memory:read'], org: ORG });
      const empty = await mintToken(sql, keys, { sub: HOLDER, caps: [], org: ORG });
      const writer = await mintToken(sql, keys, { sub: HOLDER, caps: ['memory:read', 'memory:write'], org: ORG });
      const maskedWriter = await mintToken(sql, keys, { sub: MASKED, caps: ['memory:read', 'memory:write'], org: ORG });

      for (const t of [readOnly, empty]) {
        const r = await call(t, 'POST', b1);
        expect(r.status).toBe(403);
        expect(r.text).toContain('memory:write');
      }
      expect(await grants(sql, b1)).toBe(0);
      const m = await call(maskedWriter, 'POST', b2);
      expect(m.status).toBe(403);
      expect(m.text).toContain('belief:share');
      expect(await grants(sql, b2)).toBe(0);

      expect((await call(writer, 'POST', b1)).status).toBe(200);     // CONTROL: the holder's door is still there
      expect(await grants(sql, b1)).toBe(1);
      expect((await call(readOnly, 'DELETE', b1)).status).toBe(403);
      expect(await grants(sql, b1)).toBe(1);
      expect((await call(writer, 'DELETE', b1)).status).toBe(200);
      expect(await grants(sql, b1)).toBe(0);
    } finally {
      await handle.stop();
      if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
    }
  }, 30_000);

  test('MCP direct mode: the same rule', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, [HOLDER, VIEWER]);
    await register(sql, HOLDER, ['memory:read', 'memory:write']);
    const fact = await insertFact(sql, { org_id: ORG, topic: 'bshc mcp fact' });
    const b = await insertBelief(sql, { org_id: ORG, parent_id: fact, holder: HOLDER, topic: 'bshc mcp belief' });
    const keys = await makeKeys();
    const connect = async (caps: string[]) => {
      const tok = await mintToken(sql, keys, { sub: HOLDER, caps, org: ORG });
      const server = await buildMcpServer({ sql, apiToken: tok, userId: ORG, publicKey: keys.publicKey });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const c = new Client({ name: 'bshc', version: '0' });
      await c.connect(ct);
      return async (name: string) => (await c.callTool({ name, arguments: { belief_memory_id: b, viewer_agent_id: VIEWER } })) as { content: Array<{ text: string }>; isError?: boolean };
    };
    const ro = await connect(['memory:read']);
    const r = await ro('belief.share');
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain('memory:write');
    expect(await grants(sql, b)).toBe(0);
    const rw = await connect(['memory:read', 'memory:write']);
    expect((await rw('belief.share')).isError).toBeFalsy();
    expect(await grants(sql, b)).toBe(1);
    expect((await ro('belief.unshare')).isError).toBe(true);
    expect(await grants(sql, b)).toBe(1);
    expect((await rw('belief.unshare')).isError).toBeFalsy();
    expect(await grants(sql, b)).toBe(0);
  }, 30_000);
});
