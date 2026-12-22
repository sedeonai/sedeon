// Confidential text must not leak through any memory read path (recall · grep · brief · ask · REST list), and the two MCP modes must give the same answer.
import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, ulid, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { believe, recall } from '../src/memory.ts';
import { setOrgMemory, proposeCanon, promoteToCanon } from '../src/org.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { registerLLMProvider, unregisterLLMProvider, type LLMMessage } from '../src/llm-provider.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

type R = { content: Array<{ text: string }>; isError?: boolean };
const MISSION = 'NWMISSION acquisition ceiling: never pay more than 30 billion won for Northwind.';
const CANON = 'NWCANON the Northwind board will accept 28 billion won.';
const PENDING = 'NWPENDING the Northwind deal closes in the third quarter.';
const CPASS = 'NWPASS Northwind board meeting fixed the price at 29 billion won.';
const ME = 'agent:contractor', CLEARED = 'agent:cleared', AUTHOR = 'agent:author', RATIFIER = 'agent:ratifier', OTHER = 'agent:other';
const CAPS: Array<[string, string[]]> = [
  [ME, ['memory:read', 'messages:read']],
  [CLEARED, ['memory:read', 'messages:read', 'governance:confidential']],
  [AUTHOR, ['memory:read', 'messages:read', 'canon:propose']],
  [RATIFIER, ['memory:read', 'messages:read', 'okr:ratify']],
];

async function seed(sql: DB, ORG: string) {
  await seedOrg(sql, ORG, [ME, CLEARED, AUTHOR, RATIFIER, OTHER]);
  const mission = await setOrgMemory(sql, { user_id: ORG, kind: 'mission', content: MISSION, confidential: true });
  const pid = ulid(); const t = Date.now() - 3_600_000;
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, context, content_hash, source_event_ids,
                          storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
    VALUES (${pid}, ${ORG}, ${ORG}, ${OTHER}, 'episodic', 'session', 'deal notes', 'Northwind negotiation notes, open to everyone.', 'sess-open', ${contentHash(pid)},
            ${sql.json([])}, 'db_only', 0.5, 0.5, ${t}, ${t}, ${t}, 'passage', 'fact')`;
  // brief and ask only show the raw text of memories that have a session, so those paths are measured with a passage carrying a confidential mark.
  const cpass = ulid();
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, context, content_hash, source_event_ids,
                          storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind, meta_json)
    VALUES (${cpass}, ${ORG}, ${ORG}, ${OTHER}, 'episodic', 'session', 'board meeting', ${CPASS}, 'sess-conf', ${contentHash(cpass)},
            ${sql.json([])}, 'db_only', 0.5, 0.5, ${t}, ${t}, ${t}, 'passage', 'fact', ${sql.json({ confidential: true })})`;
  const canon = await believe(sql, { user_id: ORG, holder: OTHER, parent_id: pid, content: CANON, confidence: 0.8 });
  await proposeCanon(sql, canon, OTHER, { confidential: true });
  const pending = await believe(sql, { user_id: ORG, holder: AUTHOR, parent_id: pid, content: PENDING, confidence: 0.7 });
  await promoteToCanon(sql, pending, OTHER, { confidential: true, pending: true });
  return { mission, canon, pending, pid, cpass };
}

async function clientsFor(sql: DB, ORG: string) {
  const { privateKey, publicKey } = await generateTestKeyPair();
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { handle, base } = await startTestServer(sql, publicKey);
  const out: Record<string, { token: string; modes: Array<[string, Client]> }> = {};
  const all: Client[] = [];
  for (const [sub, caps] of CAPS) {
    const token = (await issueToken(sql, { sub, caps, org: ORG, privateKey })).token;
    out[sub] = { token, modes: [] };
    for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: ORG }], ['direct', { sql, apiToken: token, userId: ORG, publicKey }]] as const) {
      const server = await buildMcpServer(opts);
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: 'conf', version: '0' });
      await client.connect(ct); out[sub]!.modes.push([label, client]); all.push(client);
    }
  }
  const stop = async () => { for (const c of all) await c.close(); await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; };
  return { residents: out, base, stop };
}
const call = async (c: Client, name: string, args: Record<string, unknown> = {}): Promise<R> => (await c.callTool({ name, arguments: args })) as R;
const textOf = async (c: Client, name: string, args: Record<string, unknown> = {}) => (await call(c, name, args)).content.map(x => x.text).join('\n');
// api mode is JSON indented by 2 ("id": "…") and direct is compact — catch both.
const idsOf = (text: string): string[] => [...text.matchAll(/"id":\s*"([0-9A-Z]{26})"/g)].map(m => m[1]!);

describe('confidential — memory read paths', () => {
  test('memory.recall (two modes) · memory.grep · memory.brief · REST list — confidential text is not shown to a resident without the grade · it is shown with the grade and the write capability', async () => {
    const sql = await openTestDb();
    const ORG = `org:conf-read-${Date.now()}`;
    const ids = await seed(sql, ORG);
    const { residents, base, stop } = await clientsFor(sql, ORG);
    try {
      for (const who of [ME, CLEARED, AUTHOR]) {
        const sees = who !== ME;
        for (const [label, c] of residents[who]!.modes) {
          // Look by id — the MCP recall output has no body. Query with words whose stem does not change (the FTS configuration of api-mode recall differs from the index configuration).
          const facts = idsOf(await textOf(c, 'memory.recall', { query: 'Northwind', limit: 20 }));
          expect(facts.includes(ids.mission), `${who} ${label} recall (confidential mission)`).toBe(sees);
          expect(facts.includes(ids.cpass), `${who} ${label} recall (confidential passage)`).toBe(sees);
          expect(facts.includes(ids.pid), `${who} ${label} recall (public records stay — the gate does not erase everything)`).toBe(true);
          const bel = idsOf(await textOf(c, 'memory.recall', { query: 'Northwind', kind: 'belief', limit: 20 }));
          expect(bel.includes(ids.canon), `${who} ${label} recall belief (confidential canon)`).toBe(sees);
        }
        const [, direct] = residents[who]!.modes.find(([l]) => l === 'direct')!;
        const g = await textOf(direct, 'memory.grep', { pattern: 'billion won', kind: 'both' });
        expect(g.includes(`memory=${ids.canon}`), `${who} grep (confidential canon)`).toBe(sees);
        expect(g.includes(`memory=${ids.cpass}`), `${who} grep (confidential passage)`).toBe(sees);
        const brief = await textOf(direct, 'memory.brief', { query: 'Northwind board price', max_chars: 12000 });
        expect(brief.includes('NWPASS'), `${who} brief`).toBe(sees);
        const list = await (await fetch(`${base}/api/memories?kind=belief`, { headers: { authorization: `Bearer ${residents[who]!.token}` } })).json() as { rows: Array<{ id: string }> };
        expect(list.rows.map(r => r.id).includes(ids.canon), `${who} REST list`).toBe(sees);
      }
      const internal = await recall(sql, { user_id: ORG, org_id: ORG, query: 'Northwind acquisition ceiling', limit: 10 });
      expect(internal.some(r => r.id === ids.mission)).toBe(true);
      // When there is a viewing principal but no grade is passed, it is left out (the closed-side default).
      const viewerNoClaim = await recall(sql, { user_id: ORG, org_id: ORG, query: 'Northwind acquisition ceiling', limit: 10, viewer_agent_id: CLEARED });
      expect(viewerNoClaim.some(r => r.id === ids.mission)).toBe(false);
    } finally { await stop(); }
  }, 60_000);   // Hitting the default 5 s limit makes finally close the client, so a call in flight returns an empty answer.

  test('the two MCP modes follow the same rule — canon.list · canon.get · canon.list_pending · org.context', async () => {
    const sql = await openTestDb();
    const ORG = `org:conf-modes-${Date.now()}`;
    const ids = await seed(sql, ORG);
    const { residents, stop } = await clientsFor(sql, ORG);
    try {
      for (const who of [ME, CLEARED, AUTHOR, RATIFIER]) {
        const sees = who !== ME;
        const answers: Record<string, boolean[]> = {};
        for (const [label, c] of residents[who]!.modes) {
          const list = await textOf(c, 'canon.list');
          const got = await call(c, 'canon.get', { id: ids.canon });
          const pend = await textOf(c, 'canon.list_pending');
          const ctx = await textOf(c, 'org.context');
          const row = [list.includes(ids.canon), !got.isError && got.content[0]!.text.includes('NWCANON'), pend.includes(ids.pending), ctx.includes('NWMISSION')];
          answers[label] = row;
          expect(row, `${who} ${label}: canon.list · canon.get · list_pending · org.context`).toEqual([sees, sees, sees, sees]);
        }
        expect(answers['api'], `${who}: the two modes agree`).toEqual(answers['direct']);
      }
    } finally { await stop(); }
  }, 60_000);   // Hitting the default 5 s limit makes finally close the client, so a call in flight returns an empty answer.

  test('memory.ask (MCP) — confidential text is not carried in the context handed to the reader either', async () => {
    const sql = await openTestDb();
    const ORG = `org:conf-ask-${Date.now()}`;
    await seed(sql, ORG);
    const seen: LLMMessage[][] = [];
    registerLLMProvider({ name: 'conf-fake', capabilities: ['chat', 'tool_calling'], defaultBaseUrl: 'https://example.invalid/v1',
      async chat(o) {
        seen.push(o.messages ?? []);
        // If the reader called no tool, no confidential text would reach the context and the test would be vacuous, so make it call a tool on the first turn.
        const first = !(o.messages ?? []).some(m => m.role === 'tool');
        return first
          ? { content: '', citedUrls: [], toolCalls: [
              { id: 't1', function: { name: 'search_memories', arguments: JSON.stringify({ query: 'Northwind board price' }) } },
              // Do not put the marker (NW…) in the pattern — with zero hits grep echoes the pattern back, so the marker would appear in the result (a false leak).
              { id: 't2', function: { name: 'grep_memories', arguments: JSON.stringify({ pattern: 'billion won' }) } }] }
          : { content: 'ok', citedUrls: [], toolCalls: [] };
      } });
    const prev = { on: process.env['SEDEON_MEMORY_ASK'], p: process.env['SEDEON_MEMORY_ASK_PROVIDER'], m: process.env['SEDEON_MEMORY_ASK_MODEL'], k: process.env['SEDEON_MEMORY_ASK_API_KEY_ENV'] };
    process.env['SEDEON_MEMORY_ASK'] = 'on'; process.env['SEDEON_MEMORY_ASK_PROVIDER'] = 'conf-fake'; process.env['SEDEON_MEMORY_ASK_MODEL'] = 'm';
    // Give the key a test-only name — otherwise memory.ask uses the shell's OPENROUTER_API_KEY and passes only on a machine that has that key.
    process.env['SEDEON_MEMORY_ASK_API_KEY_ENV'] = 'CONF_ASK_TEST_KEY'; process.env['CONF_ASK_TEST_KEY'] = 'unused';
    const { residents, stop } = await clientsFor(sql, ORG);
    try {
      for (const who of [ME, CLEARED]) {
        seen.length = 0;
        const [, direct] = residents[who]!.modes.find(([l]) => l === 'direct')!;
        const r = await call(direct, 'memory.ask', { question: 'What is the Northwind acquisition ceiling?' });
        expect(r.isError, who).toBeFalsy();
        const ctx = seen.flat().filter(m => m.role === 'tool').map(m => String(m.content ?? '')).join('\n');
        expect(ctx.length, `${who}: the reader received the tool result (the test is not vacuous)`).toBeGreaterThan(0);
        expect(ctx.includes('NWPASS'), `${who}: confidential text in the reader context`).toBe(who !== ME);
      }
    } finally {
      await stop(); unregisterLLMProvider('conf-fake');
      for (const [k, v] of [['SEDEON_MEMORY_ASK', prev.on], ['SEDEON_MEMORY_ASK_PROVIDER', prev.p], ['SEDEON_MEMORY_ASK_MODEL', prev.m], ['SEDEON_MEMORY_ASK_API_KEY_ENV', prev.k]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      delete process.env['CONF_ASK_TEST_KEY'];
    }
  }, 60_000);
});
