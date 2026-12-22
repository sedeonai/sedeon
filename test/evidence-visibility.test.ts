// Anomaly and challenge evidence counts every belief, but a viewer is shown only the positions and holders a memory read would show them:
// a private belief, a belief from a source the viewer was not granted and a confidential belief stay unreadable, through REST and both MCP modes.
// A confidential challenged canon is not listed at all to a viewer without the confidential grade, as in the canon index.
import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { believe } from '../src/memory.ts';
import { recordAnomaly } from '../src/anomaly.ts';
import { HIDDEN_POSITION_TEXT } from '../src/anomaly.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { DEFAULT_RESIDENT_CAPS } from '../src/resident-add.ts';
import { seedOrg, insertFact, insertBelief, startTestServer } from './adversarial/_helpers.ts';

const ORG = `org:evid-${Date.now()}`;
const H_PRIVATE = 'agent:evid-private', H_SOURCE = 'agent:evid-source', H_CONF = 'agent:evid-conf', H_OPEN = 'agent:evid-open';
const CANONER = 'agent:evid-canon', PROMOTER = 'agent:evid-promoter';
const MEMBER = 'agent:evid-member', READER = 'agent:evid-reader', CLEARED = 'agent:evid-cleared';
const T_PRIVATE = 'EVIDPRIVATE only its holder may read this position';
const T_SOURCE = 'EVIDSOURCE drawn from a document the viewer was not granted';
const T_CONF = 'EVIDCONF a confidential position';
const T_OPEN = 'EVIDOPEN a position every member may read';
const C2_TEXT = 'EVIDCANONTWO a confidential canon under challenge';
const HIDDEN_MARKS = ['EVIDPRIVATE', 'EVIDSOURCE', 'EVIDCONF', 'EVIDCANONTWO'];

type Position = { text: string; holders: string[]; hidden_holders: number };
type Row = { id: string; text: string; positions: Position[]; independent_divergence: number | null };

let sql: DB; let base = ''; let stopAll: () => Promise<void> = async () => {};
let canon = '', canon2 = '';
const tokens: Record<string, string> = {};
const clients: Record<string, Array<[string, Client]>> = {};

const get = async (who: string, path: string) => {
  const r = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${tokens[who]}` } });
  return { status: r.status, text: await r.text() };
};
const tool = async (c: Client, name: string, args: Record<string, unknown> = {}): Promise<string> =>
  ((await c.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content.map(x => x.text).join('\n');

describe('evidence positions follow the viewer\'s read gate', () => {
  beforeAll(async () => {
    sql = await openTestDb();
    await seedOrg(sql, ORG, [H_PRIVATE, H_SOURCE, H_CONF, H_OPEN, CANONER, PROMOTER, MEMBER, READER, CLEARED]);
    const P = await insertFact(sql, { org_id: ORG, topic: 'evid planning premise' });
    canon = await insertBelief(sql, { org_id: ORG, parent_id: P, holder: CANONER, topic: 'EVIDCANON the premise the organization carries', canon: true });
    await believe(sql, { user_id: ORG, org_id: ORG, holder: H_PRIVATE, parent_id: P, content: T_PRIVATE, confidence: 0.8, is_private_default: true });
    await believe(sql, { user_id: ORG, org_id: ORG, holder: H_SOURCE, parent_id: P, content: T_SOURCE, confidence: 0.8, source_resources: ['docs:file:evid-restricted'] });
    await believe(sql, { user_id: ORG, org_id: ORG, holder: H_CONF, parent_id: P, content: T_CONF, confidence: 0.8, meta: { confidential: true } });
    await believe(sql, { user_id: ORG, org_id: ORG, holder: H_OPEN, parent_id: P, content: T_OPEN, confidence: 0.8 });
    await recordAnomaly(sql, { org_id: ORG, parent_id: P });

    // A second, confidential canon under challenge — a viewer without the grade must not see it listed at all.
    const P2 = await insertFact(sql, { org_id: ORG, topic: 'evid second premise' });
    canon2 = await insertBelief(sql, { org_id: ORG, parent_id: P2, holder: CANONER, topic: C2_TEXT, canon: true });
    await sql`UPDATE memories SET meta_json = meta_json || ${sql.json({ confidential: true } as never)} WHERE id = ${canon2}`;
    await believe(sql, { user_id: ORG, org_id: ORG, holder: H_OPEN, parent_id: P2, content: 'EVIDOPEN2 dissent on the second premise', confidence: 0.8 });
    await believe(sql, { user_id: ORG, org_id: ORG, holder: H_PRIVATE, parent_id: P2, content: 'EVIDOPEN3 more dissent on the second premise', confidence: 0.8 });
    await recordAnomaly(sql, { org_id: ORG, parent_id: P2 });

    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const s = await startTestServer(sql, publicKey);
    base = s.base;
    const caps: Array<[string, string[]]> = [
      [MEMBER, [...DEFAULT_RESIDENT_CAPS]], [READER, ['messages:read']], [CLEARED, ['memory:read', 'governance:confidential']],
      [H_PRIVATE, ['memory:read']], [PROMOTER, ['canon:promote', 'memory:read']],
    ];
    const all: Client[] = [];
    for (const [sub, c] of caps) {
      tokens[sub] = (await issueToken(sql, { sub, caps: c, org: ORG, privateKey })).token;
      clients[sub] = [];
      for (const [label, opts] of [['api', { apiUrl: base, apiToken: tokens[sub]!, userId: ORG }], ['direct', { sql, apiToken: tokens[sub]!, userId: ORG, publicKey }]] as const) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'evid', version: '0' });
        await client.connect(ct); clients[sub]!.push([label, client]); all.push(client);
      }
    }
    for (const id of [canon, canon2]) {
      const r = await fetch(`${base}/api/challenges/open`, { method: 'POST', headers: { authorization: `Bearer ${tokens[PROMOTER]}`, 'content-type': 'application/json' }, body: JSON.stringify({ canon_id: id }) });
      expect(r.status).toBe(200);
      expect(((await r.json()) as { ok?: boolean }).ok, `challenge opened on ${id}`).toBe(true);
    }
    stopAll = async () => { for (const c of all) await c.close(); await s.handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; };
  }, 60_000);
  afterAll(async () => { await stopAll(); await closeTestDb(); });

  const rowsOf = (body: string): Row[] => (JSON.parse(body) as { rows: Row[] }).rows;

  test('REST and both MCP modes — a member and a messaging-only token see the open position and placeholders, never the hidden text', async () => {
    for (const who of [MEMBER, READER]) {
      const r = await get(who, '/api/challenges');
      expect(r.status).toBe(200);
      const outputs: Array<[string, string]> = [['rest', r.text]];
      for (const [label, c] of clients[who]!) outputs.push([label, await tool(c, 'canon.list_challenges')]);
      for (const [label, out] of outputs) {
        for (const mark of HIDDEN_MARKS) expect(out.includes(mark), `${who} ${label} must not see ${mark}`).toBe(false);
        const rows = rowsOf(out);
        expect(rows.map(x => x.id), `${who} ${label}: the confidential challenged canon is not listed`).toEqual([canon]);
        const row = rows[0]!;
        // Counting is over every belief — the viewer's gate changes what is shown, not the evidence weight.
        expect(row.independent_divergence).toBe(4);
        expect(row.positions.length).toBe(4);
        const open = row.positions.find(p => p.text === T_OPEN);
        expect(open, `${who} ${label}: the open position is shown`).toEqual({ text: T_OPEN, holders: [H_OPEN], hidden_holders: 0 });
        const hidden = row.positions.filter(p => p.text === HIDDEN_POSITION_TEXT);
        expect(hidden.length, `${who} ${label}: three placeholders`).toBe(3);
        for (const p of hidden) expect(p).toEqual({ text: HIDDEN_POSITION_TEXT, holders: [], hidden_holders: 1 });
      }
    }
  });

  test('the holder reads their own private position · the confidential grade reads the confidential one and the confidential canon', async () => {
    const own = rowsOf((await get(H_PRIVATE, '/api/challenges')).text).find(x => x.id === canon)!;
    expect(own.positions.find(p => p.text === T_PRIVATE)?.holders).toEqual([H_PRIVATE]);
    expect(own.positions.some(p => p.text === T_CONF || p.text === T_SOURCE)).toBe(false);
    const outs: Array<[string, string]> = [['rest', (await get(CLEARED, '/api/challenges')).text],
      ...await Promise.all(clients[CLEARED]!.map(async ([l, c]) => [l, await tool(c, 'canon.list_challenges')] as [string, string]))];
    for (const [label, out] of outs) {
      const rows = rowsOf(out);
      expect(rows.map(x => x.id).sort(), `${label}: both challenged canon`).toEqual([canon, canon2].sort());
      const row = rows.find(x => x.id === canon)!;
      expect(row.positions.find(p => p.text === T_CONF)?.holders, label).toEqual([H_CONF]);
      expect(out.includes('EVIDPRIVATE') || out.includes('EVIDSOURCE'), label).toBe(false);
    }
  });

  test('campaign grouping lists only holders whose belief the viewer can read, and leaves out the confidential canon', async () => {
    for (const who of [MEMBER, READER]) {
      const r = await get(who, '/api/challenges/clusters');
      expect(r.status).toBe(200);
      const clusters = (JSON.parse(r.text) as { clusters: Array<{ challenge_ids: string[]; shared_actors: string[] }> }).clusters;
      expect(clusters.flatMap(c => c.challenge_ids)).toEqual([canon]);
      const actors = clusters.flatMap(c => c.shared_actors);
      expect(actors).toContain(H_OPEN);
      for (const h of [H_PRIVATE, H_SOURCE, H_CONF]) expect(actors.includes(h), `${who} must not see ${h}`).toBe(false);
      for (const [label, c] of clients[who]!) {
        const out = await tool(c, 'canon.list_challenges', { by_campaign: true });
        expect(out.includes(canon2), `${who} ${label}`).toBe(false);
        for (const h of [H_PRIVATE, H_SOURCE, H_CONF]) expect(out.includes(h), `${who} ${label} ${h}`).toBe(false);
      }
    }
  });

  test('the anomaly record keeps no belief text · its list resolves positions for the viewer and leaves out the confidential canon', async () => {
    const stored = await sql<Array<{ s: string }>>`SELECT divergent_snapshot::text AS s FROM anomalies WHERE org_id = ${ORG}`;
    expect(stored.length).toBe(2);
    for (const { s } of stored) {
      expect(s.includes('sample_text')).toBe(false);
      for (const mark of [...HIDDEN_MARKS, 'EVIDOPEN']) expect(s.includes(mark), `stored snapshot holds ${mark}`).toBe(false);
    }
    const r = await get(MEMBER, '/api/anomalies');
    expect(r.status).toBe(200);
    for (const mark of HIDDEN_MARKS) expect(r.text.includes(mark), mark).toBe(false);
    const rows = (JSON.parse(r.text) as { rows: Array<{ canon_id: string; divergent_snapshot: Position[] }> }).rows;
    expect(rows.map(x => x.canon_id)).toEqual([canon]);
    const snap = rows[0]!.divergent_snapshot;
    expect(snap.find(p => p.text === T_OPEN)?.holders).toEqual([H_OPEN]);
    expect(snap.filter(p => p.text === HIDDEN_POSITION_TEXT).length).toBe(3);
    const m = (JSON.parse((await get(MEMBER, '/api/anomalies/metrics')).text) as { metrics: { total: number } }).metrics;
    expect(m.total, 'the confidential canon\'s case is not counted either').toBe(1);
    const c = JSON.parse((await get(CLEARED, '/api/anomalies')).text) as { rows: Array<{ canon_id: string }> };
    expect(c.rows.map(x => x.canon_id).sort()).toEqual([canon, canon2].sort());
  });
});
