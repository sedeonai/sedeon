// Proposing canon and declassifying publish a belief further — neither may reach a belief the actor cannot read, and declassifying lowers
// only the source restriction: a private or confidential original gives a private or confidential copy.
import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { believe } from '../src/memory.ts';
import { grantBeliefRead, grantAgentResource } from '../src/perms.ts';
import { recordCapSighting, serviceability } from '../src/declassify-queue.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { seedOrg, insertFact, startTestServer } from './adversarial/_helpers.ts';

const ORG = `org:cdp-${Date.now()}`, ORG2 = `org:cdp2-${Date.now()}`;
const HOLDER = 'agent:cdp-holder', PROPOSER = 'agent:cdp-proposer', DECL = 'agent:cdp-decl', DECL_CLEARED = 'agent:cdp-decl-cleared', ASKER = 'agent:cdp-asker', ASKER_GRADED = 'agent:cdp-asker-graded', OUTSIDER = 'agent:cdp-outsider';
const RES = 'docs:file:cdp-restricted';

let sql: DB; let base = ''; let stop: () => Promise<void> = async () => {};
let P = '', priv = '', privOpen = '', conf = '', other = '';
const tok: Record<string, string> = {};
const direct: Record<string, Client> = {};
const post = async (who: string, path: string, body: unknown) => {
  const r = await fetch(`${base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${tok[who]}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, text: await r.text() };
};
const canonFlag = async (id: string) => (await sql<Array<{ c: string | null; p: string | null }>>`SELECT meta_json->>'canon' AS c, meta_json->>'canon_pending' AS p FROM memories WHERE id = ${id}`)[0]!;

describe('canon proposal and declassify respect the belief read gate', () => {
  beforeAll(async () => {
    sql = await openTestDb();
    await seedOrg(sql, ORG, [HOLDER, PROPOSER, DECL, DECL_CLEARED, ASKER, ASKER_GRADED]);
    await seedOrg(sql, ORG2, [OUTSIDER]);
    P = await insertFact(sql, { org_id: ORG, topic: 'cdp premise' });
    // private and drawn from a restricted source — so declassify has something to lower
    priv = await believe(sql, { user_id: ORG, org_id: ORG, holder: HOLDER, parent_id: P, content: 'CDPPRIVATE a private view', confidence: 0.8, is_private_default: true, source_resources: [RES] });
    // private with no restricted source — only the privacy check can refuse proposing it
    privOpen = await believe(sql, { user_id: ORG, org_id: ORG, holder: HOLDER, parent_id: await insertFact(sql, { org_id: ORG, topic: 'cdp premise open' }), content: 'CDPPRIVOPEN a private view', confidence: 0.8, is_private_default: true });
    conf = await believe(sql, { user_id: ORG, org_id: ORG, holder: HOLDER, parent_id: await insertFact(sql, { org_id: ORG, topic: 'cdp premise two' }), content: 'CDPCONF a confidential view', confidence: 0.8, meta: { confidential: true }, source_resources: [RES] });
    const P3 = await insertFact(sql, { org_id: ORG2, topic: 'cdp other org premise' });
    other = await believe(sql, { user_id: ORG2, org_id: ORG2, holder: OUTSIDER, parent_id: P3, content: 'CDPOTHER another organization', confidence: 0.8 });
    for (const a of [DECL, DECL_CLEARED, ASKER, ASKER_GRADED, HOLDER]) await grantAgentResource(sql, { agent_id: a, resource_id: RES, actor: 'system:test' });

    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const s = await startTestServer(sql, publicKey);
    base = s.base;
    const all: Client[] = [];
    for (const [who, caps] of [
      [HOLDER, ['memory:read', 'memory:write', 'canon:propose']], [PROPOSER, ['memory:read', 'canon:propose']],
      [DECL, ['memory:read', 'belief:declassify']], [DECL_CLEARED, ['memory:read', 'belief:declassify', 'governance:confidential']],
      [ASKER, ['memory:read', 'messages:send']], [ASKER_GRADED, ['memory:read', 'governance:confidential']],
    ] as const) {
      tok[who] = (await issueToken(sql, { sub: who, caps: [...caps], org: ORG, privateKey })).token;
      const server = await buildMcpServer({ sql, apiToken: tok[who]!, userId: ORG, publicKey });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: 'cdp', version: '0' });
      await client.connect(ct); direct[who] = client; all.push(client);
    }
    stop = async () => { for (const c of all) await c.close(); await s.handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; };
  }, 60_000);
  afterAll(async () => { await stop(); await closeTestDb(); });

  test('a proposer cannot publish another member\'s private belief as canon — even with a read grant — and the answer does not say it exists', async () => {
    const before = await post(PROPOSER, '/api/canon/propose', { memory_id: privOpen, falsification_condition: 'cdp if the view changes' });
    expect(before.status).toBe(200);
    expect(JSON.parse(before.text)).toMatchObject({ proposed: false });
    await grantBeliefRead(sql, { belief_memory_id: privOpen, viewer_agent_id: PROPOSER, actor: HOLDER });
    const granted = await post(PROPOSER, '/api/canon/propose', { memory_id: privOpen, falsification_condition: 'cdp if the view changes' });
    expect(JSON.parse(granted.text)).toMatchObject({ proposed: false });
    const missing = await post(PROPOSER, '/api/canon/propose', { memory_id: '01JZZZZZZZZZZZZZZZZZZZZZZZ', falsification_condition: 'cdp' });
    expect(missing.status, 'a missing id answers differently only by the org check').toBe(404);
    const viaMcp = ((await direct[PROPOSER]!.callTool({ name: 'canon.propose', arguments: { memory_id: privOpen, falsification_condition: 'cdp if the view changes' } })) as { content: Array<{ text: string }>; isError?: boolean });
    expect(viaMcp.isError).toBe(true);
    expect(viaMcp.content[0]!.text).toMatch(/^not proposed/);
    expect(await canonFlag(privOpen)).toEqual({ c: null, p: null });
  });

  test('the direct MCP mode refuses another organization\'s belief like REST does', async () => {
    const r = ((await direct[PROPOSER]!.callTool({ name: 'canon.propose', arguments: { memory_id: other, falsification_condition: 'cdp' } })) as { content: Array<{ text: string }>; isError?: boolean });
    expect(r.isError).toBe(true);
    expect(await canonFlag(other)).toEqual({ c: null, p: null });
  });

  test('declassify — an actor who cannot read the private belief is refused · a reader gets a copy that stays private', async () => {
    const refused = await post(DECL, `/api/beliefs/${priv}/declassify`, { to_resources: [] });
    expect(refused.status).toBe(400);
    expect(refused.text).toMatch(/cannot declassify what you cannot see/);
    await grantBeliefRead(sql, { belief_memory_id: priv, viewer_agent_id: DECL, actor: HOLDER });
    const ok = await post(DECL, `/api/beliefs/${priv}/declassify`, { to_resources: [] });
    expect(ok.status).toBe(200);
    const copy = (JSON.parse(ok.text) as { derived_belief_id: string }).derived_belief_id;
    const [row] = await sql<Array<{ is_private_default: boolean; holder: string; conf: string | null }>>`SELECT is_private_default, holder, meta_json->>'confidential' AS conf FROM memories WHERE id = ${copy}`;
    expect(row).toEqual({ is_private_default: true, holder: DECL, conf: null });
  });

  test('declassify — a confidential original needs the confidential grade, and the copy stays confidential', async () => {
    const refused = await post(DECL, `/api/beliefs/${conf}/declassify`, { to_resources: [] });
    expect(refused.status).toBe(400);
    expect(refused.text).toMatch(/cannot declassify what you cannot see/);
    const viaMcp = ((await direct[DECL]!.callTool({ name: 'belief.declassify', arguments: { belief_memory_id: conf, to_resources: [] } })) as { content: Array<{ text: string }>; isError?: boolean });
    expect(viaMcp.isError).toBe(true);
    const ok = await post(DECL_CLEARED, `/api/beliefs/${conf}/declassify`, { to_resources: [] });
    expect(ok.status).toBe(200);
    const copy = (JSON.parse(ok.text) as { derived_belief_id: string }).derived_belief_id;
    const [row] = await sql<Array<{ conf: string | null }>>`SELECT meta_json->>'confidential' AS conf FROM memories WHERE id = ${copy}`;
    expect(row!.conf).toBe('true');
  });

  test('a declassify request needs the same reading — the requester of a private belief they cannot read is refused', async () => {
    const r = await post(ASKER, '/api/declassify-requests', { belief_memory_id: priv, to_resources: [], reason: 'cdp please' });
    expect(r.status).toBe(400);
    expect(r.text).toMatch(/cannot see the original/);
    const c = await post(ASKER, '/api/declassify-requests', { belief_memory_id: conf, to_resources: [], reason: 'cdp please' });
    expect(c.status).toBe(400);
    expect(c.text).toMatch(/cannot see the original/);
  });

  test('the declassify queue shows a request about a confidential original only to a decider with the grade, and counts only them as able to decide', async () => {
    const r = await post(ASKER_GRADED, '/api/declassify-requests', { belief_memory_id: conf, to_resources: [], reason: 'cdp graded asks' });
    expect(r.status).toBe(200);
    const id = (JSON.parse(r.text) as { request: { id: string } }).request.id;
    const list = async (who: string) => {
      const res = await fetch(`${base}/api/declassify-requests?state=pending`, { headers: { authorization: `Bearer ${tok[who]}` } });
      return JSON.parse(await res.text()) as { rows: Array<{ id: string; reason: string }>; hidden_by_clearance: number };
    };
    const plain = await list(DECL);
    expect(plain.rows.some(x => x.id === id), 'a decider without the grade does not see it').toBe(false);
    expect(plain.hidden_by_clearance).toBeGreaterThanOrEqual(1);
    expect((await list(DECL_CLEARED)).rows.some(x => x.id === id), 'the graded decider sees it').toBe(true);
    // approving needs the same reading
    const decide = await post(DECL, `/api/declassify-requests/${id}/decide`, { approve: true });
    expect(decide.status).toBe(400);
    expect(decide.text).toMatch(/cannot declassify what you cannot see/);
    await recordCapSighting(sql, { org_id: ORG, agent_id: DECL, caps: ['memory:read', 'belief:declassify'] });
    await recordCapSighting(sql, { org_id: ORG, agent_id: DECL_CLEARED, caps: ['memory:read', 'belief:declassify', 'governance:confidential'] });
    const svc = await serviceability(sql, { org_id: ORG, belief_memory_id: conf });
    expect(svc.capable_agents).toContain(DECL_CLEARED);
    expect(svc.capable_agents).not.toContain(DECL);
  });

  test('the holder may still propose their own private belief', async () => {
    const r = await post(HOLDER, '/api/canon/propose', { memory_id: priv, falsification_condition: 'cdp if the view changes' });
    expect(r.status).toBe(200);
    // the belief carries a restricted source, so it is still refused — but for that reason, as before
    expect(JSON.parse(r.text)).toMatchObject({ proposed: false });
    const own = await believe(sql, { user_id: ORG, org_id: ORG, holder: HOLDER, parent_id: await insertFact(sql, { org_id: ORG, topic: 'cdp premise three' }), content: 'CDPOWN the holder publishes this', confidence: 0.8, is_private_default: true });
    const r2 = await post(HOLDER, '/api/canon/propose', { memory_id: own, falsification_condition: 'cdp if the view changes' });
    expect(JSON.parse(r2.text)).toMatchObject({ proposed: true });
  });
});
