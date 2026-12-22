import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, ulid, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { believe, forget } from '../src/memory.ts';
import { proposeCanon, adoptCanon, revokeCanon } from '../src/org.ts';
import { setMemoryPerm, grantAgentResource } from '../src/perms.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

type R = { content: Array<{ text: string }>; isError?: boolean };

async function seedPassage(sql: DB, org: string, o: { text: string; context?: string | null; agent?: string; validAt?: number }): Promise<string> {
  const id = ulid();
  const t = o.validAt ?? Date.now() - 3_600_000;
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, context, content_hash,
                          source_event_ids, storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
    VALUES (${id}, ${org}, ${org}, ${o.agent ?? 'agent:w'}, 'episodic', 'session', 'budget review', ${o.text}, ${o.context ?? null},
            ${contentHash(id + o.text)}, ${sql.json([])}, 'db_only', 0.5, 0.5, ${t}, ${t}, ${t}, 'passage', 'fact')`;
  return id;
}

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
      const client = new Client({ name: 'mget', version: '0' });
      await client.connect(ct); out[sub]!.push([label, client]); all.push(client);
    }
  }
  const stop = async () => { for (const c of all) await c.close(); await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; };
  return { clients: out, stop };
}
const get = async (c: Client, id: string): Promise<R> => (await c.callTool({ name: 'memory.get', arguments: { id } })) as R;
async function both(pair: Array<[string, Client]>, id: string): Promise<R> {
  const [a, d] = [await get(pair[0]![1], id), await get(pair[1]![1], id)];
  expect(a.content[0]!.text, `both modes give the same text (${id})`).toBe(d.content[0]!.text);
  expect(!!a.isError, `both modes agree on whether it is an error (${id})`).toBe(!!d.isError);
  return d;
}
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

describe('memory.get', () => {
  test('full raw text, session, author, time and current state — both modes give the same text; grep gives only a window', async () => {
    const sql = await openTestDb();
    const ORG = `org:mget-a-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:me', 'agent:w']);
    const ctx = ulid();
    const t = Date.UTC(2026, 9, 1, 9, 30, 0);
    const body = `회의 원문 시작. ${'예산 항목을 하나씩 검토했다. '.repeat(120)}마지막 줄: Q3 예산은 그대로 둔다.`;
    const id = await seedPassage(sql, ORG, { text: body, context: ctx, validAt: t });
    const { clients, stop } = await clientsFor(sql, ORG, [['agent:me', ['memory:read']]]);
    try {
      const r = await both(clients['agent:me']!, id);
      expect(r.isError).toBeFalsy();
      const text = r.content[0]!.text;
      expect(text.split('\n')[0]).toBe(`memory ${id} · fact/passage · episodic · session ${ctx} · written by agent:w`);
      expect(text).toContain('status: current');
      expect(text).toContain(`valid_at ${iso(t)} (${t})`);
      expect(text.endsWith(body)).toBe(true);
      const g = ((await clients['agent:me']![1]![1].callTool({ name: 'memory.grep', arguments: { pattern: 'Q3 예산', memory_ids: [id] } })) as R).content[0]!.text;
      expect(g).toContain(`[memory=${id} session=${ctx}]`);
      expect(g.length).toBeLessThan(body.length);
    } finally { await stop(); }
  });

  test('invalid and superseded memories are shown too (NOT CURRENT), belief marking, canon state (proposed → adopted → revoked)', async () => {
    const sql = await openTestDb();
    const ORG = `org:mget-b-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:me', 'agent:h', 'agent:p', 'agent:a']);
    const p = await seedPassage(sql, ORG, { text: '공급사 계약을 갱신하지 않기로 했다.' });
    const gone = await seedPassage(sql, ORG, { text: '잊힌 기록이다.' });
    await forget(sql, gone);
    const b1 = await believe(sql, { user_id: ORG, holder: 'agent:h', parent_id: p, content: '갱신하지 않은 것은 가격 때문이다.', confidence: 0.6 });
    const b2 = await believe(sql, { user_id: ORG, holder: 'agent:h', parent_id: p, content: '갱신하지 않은 것은 납기 때문이다.', confidence: 0.7 });
    const c = await believe(sql, { user_id: ORG, holder: 'agent:p', parent_id: p, content: '공급사 계약은 분기마다 다시 본다.', confidence: 0.8 });
    const { clients, stop } = await clientsFor(sql, ORG, [['agent:me', ['memory:read']]]);
    const me = clients['agent:me']!;
    try {
      const g = (await both(me, gone)).content[0]!.text;
      expect(g).toMatch(/★status: NOT CURRENT — invalidated \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ \(\d+\) · memory\.recall and memory\.grep no longer return it/);
      expect(g.endsWith('잊힌 기록이다.')).toBe(true);
      const old = (await both(me, b1)).content[0]!.text;
      expect(old).toContain(`superseded by ${b2}`);
      const cur = (await both(me, b2)).content[0]!.text;
      expect(cur).toContain('status: current');
      expect(cur).toContain(`belief of agent:h · confidence 0.7 · about ${p}`);

      expect(await proposeCanon(sql, c, 'agent:p')).toBe(true);
      expect((await both(me, c)).content[0]!.text).toContain('canon: candidate — proposed by agent:p, not yet adopted');
      await adoptCanon(sql, c, 'agent:a');
      expect((await both(me, c)).content[0]!.text).toMatch(/canon: operational — proposed by agent:p · adopted by agent:a at \d{4}-/);
      await revokeCanon(sql, c, Date.now(), { reason: 'revoked', actor: 'agent:a' });
      expect((await both(me, c)).content[0]!.text).toContain('canon: withdrawn (revoked)');
    } finally { await stop(); }
  });

  test('a missing id and a session label — a missing one is reported as an error, and a session label returns the memory ids of that session', async () => {
    const sql = await openTestDb();
    const ORG = `org:mget-c-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:me']);
    const ctx = ulid();
    const m1 = await seedPassage(sql, ORG, { text: '첫째 발언', context: ctx, validAt: Date.now() - 7_200_000 });
    const m2 = await seedPassage(sql, ORG, { text: '둘째 발언', context: ctx, validAt: Date.now() - 3_600_000 });
    await forget(sql, m2);
    const { clients, stop } = await clientsFor(sql, ORG, [['agent:me', ['memory:read']]]);
    try {
      const none = await both(clients['agent:me']!, 'M_NO_SUCH_ID');
      expect(none.isError).toBe(true);
      expect(none.content[0]!.text).toStartWith('no memory M_NO_SUCH_ID that you can read');
      const s = await both(clients['agent:me']!, ctx);
      expect(s.isError).toBe(true);
      expect(s.content[0]!.text).toStartWith(`${ctx} is not a memory id — it is a session label`);
      expect(s.content[0]!.text).toContain(`${m1}, ${m2}(not current)`);
    } finally { await stop(); }
  });

  test('gate — confidential, private belief and restricted source (plus a read record); what the viewer cannot see gets the same answer as what does not exist', async () => {
    const sql = await openTestDb();
    const ORG = `org:mget-d-${Date.now()}`;
    const ME = 'agent:me', CLEARED = 'agent:cleared', AUTHOR = 'agent:author', HR = 'agent:hr', OTHER = 'agent:other';
    await seedOrg(sql, ORG, [ME, CLEARED, AUTHOR, HR, OTHER]);
    const p = await seedPassage(sql, ORG, { text: '인수 협상 기록' });
    const conf = await believe(sql, { user_id: ORG, holder: OTHER, parent_id: p, content: '인수가는 300억을 넘기지 않는다.', confidence: 0.9 });
    await proposeCanon(sql, conf, OTHER, { confidential: true });
    const priv = await believe(sql, { user_id: ORG, holder: OTHER, parent_id: p, content: '협상 상대는 서두르고 있다(개인 판단).', confidence: 0.5, is_private_default: true } as Parameters<typeof believe>[1]);
    const restricted = await seedPassage(sql, ORG, { text: '급여 표에서 나온 사실' });
    await setMemoryPerm(sql, { memory_id: restricted, contributor_agents: [], source_resources: ['gdoc:salary'] });
    await grantAgentResource(sql, { agent_id: HR, resource_id: 'gdoc:salary', actor: ORG });
    const { clients, stop } = await clientsFor(sql, ORG, [
      [ME, ['memory:read']], [CLEARED, ['memory:read', 'governance:confidential']], [AUTHOR, ['memory:read', 'canon:propose']], [HR, ['memory:read']],
    ]);
    const notFoundText = (id: string) => `no memory ${id} that you can read`;
    try {
      const hidden = await both(clients[ME]!, conf);
      expect(hidden.isError).toBe(true);
      expect(hidden.content[0]!.text).toStartWith(notFoundText(conf));
      expect(hidden.content[0]!.text.replace(conf, 'X')).toBe((await both(clients[ME]!, 'M_ABSENT')).content[0]!.text.replace('M_ABSENT', 'X'));
      for (const who of [CLEARED, AUTHOR]) {
        const seen = await both(clients[who]!, conf);
        expect(seen.isError, who).toBeFalsy();
        expect(seen.content[0]!.text, who).toContain('인수가는 300억을 넘기지 않는다.');
      }
      expect((await both(clients[ME]!, priv)).content[0]!.text).toStartWith(notFoundText(priv));
      expect((await both(clients[ME]!, restricted)).content[0]!.text).toStartWith(notFoundText(restricted));
      const before = Number((await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM resource_reads WHERE agent_id = ${HR} AND memory_id = ${restricted} AND site = 'get'`)[0]!.n);
      const ok = await both(clients[HR]!, restricted);
      expect(ok.isError).toBeFalsy();
      expect(ok.content[0]!.text.endsWith('급여 표에서 나온 사실')).toBe(true);
      const after = Number((await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM resource_reads WHERE agent_id = ${HR} AND memory_id = ${restricted} AND site = 'get'`)[0]!.n);
      expect(after - before).toBe(2);
    } finally { await stop(); }
  });

  // Lower the budget so a small body makes pages — a 50,000-character passage takes 15 s for the INSERT alone (the search index holds a substring per character, so cost grows with the square of the length).
  test('raw text larger than the budget is split into pages, and following result.read yields all of it — both modes', async () => {
    const sql = await openTestDb();
    const ORG = `org:mget-e-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:me']);
    const body = Array.from({ length: 360 }, (_, i) => `${String(i).padStart(4, '0')} 발언: 이 줄은 큰 원문을 쪽으로 나누는지 보려고 넣었다.`).join('\n');
    process.env['SEDEON_MCP_BUDGET_CHARS'] = '6000';
    expect(body.length).toBeGreaterThan(2 * 6000);
    const id = await seedPassage(sql, ORG, { text: body });
    const { clients, stop } = await clientsFor(sql, ORG, [['agent:me', ['memory:read']]]);
    try {
      for (const [label, c] of clients['agent:me']!) {
        let r = await get(c, id);
        expect(r.content[0]!.text.startsWith('[split into pages]'), label).toBe(true);
        let text = r.content[1]!.text;
        let pages = 1;
        for (let cur = r.content[0]!.text.match(/result\.read \{"cursor":"([^"]+)"\}/)?.[1]; cur; cur = r.content[0]!.text.match(/result\.read \{"cursor":"([^"]+)"\}/)?.[1]) {
          r = (await c.callTool({ name: 'result.read', arguments: { cursor: cur } })) as R;
          expect(r.isError, label).toBeFalsy();
          text += r.content[1]!.text;
          pages++;
        }
        expect(pages, label).toBeGreaterThan(2);
        expect(text.endsWith(body), label).toBe(true);
      }
    } finally { await stop(); delete process.env['SEDEON_MCP_BUDGET_CHARS']; }
  }, 30_000);
});
