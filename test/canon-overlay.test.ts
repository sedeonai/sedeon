// A canon (adopted · proposed · awaiting ratification) is not invalidated by a new belief in the same (parent_id, holder) slot — a belief that is not canon is still superseded.
import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, ulid, now, contentHash, type DB } from '../src/db.ts';
import { believeDetailed } from '../src/memory.ts';
import { proposeCanon, adoptCanon, promoteToCanon, getCanonBeliefs } from '../src/org.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

const H = 'agent:chair', OTHER = 'agent:b2';

async function fact(sql: DB, org: string, text: string): Promise<string> {
  const id = ulid(), t = now();
  await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, topic_summary, compiled_truth,
                                  content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
            VALUES (${id}, ${org}, ${org}, ${H}, 'semantic', 'persona', 'fact', NULL, ${text}, ${text},
                    ${contentHash(text + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
  return id;
}
const alive = async (sql: DB, id: string): Promise<boolean> =>
  ((await sql<Array<{ alive: boolean }>>`SELECT invalid_at IS NULL AS alive FROM memories WHERE id = ${id}`)[0]?.alive) === true;
const say = (sql: DB, org: string, parent: string, content: string) =>
  believeDetailed(sql, { user_id: org, org_id: org, holder: H, agent_id: H, parent_id: parent, content, confidence: 0.8 });

describe('canon is not invalidated by a belief overwrite', () => {
  test('(1) proposed, adopted and awaiting-ratification canon remain · (2) a plain belief is superseded · (3) the result says so', async () => {
    const sql = await openTestDb();
    const ORG = `org:co-${Date.now()}`;
    await seedOrg(sql, ORG, [H, OTHER]);
    const P = await fact(sql, ORG, 'O4 KR1 줄기');

    const b1 = (await say(sql, ORG, P, 'O4 KR1 의 셋째 사례는 소비 요건을 못 채운다')).id;
    await proposeCanon(sql, b1, H, { falsification_condition: '소비 전/후 기록이 나오면' });
    const r2 = await say(sql, ORG, P, 'O4 KR1 유효안은 M35FBVB7 이다');
    expect(await alive(sql, b1)).toBe(true);
    expect(r2.superseded).toEqual([]);
    expect(r2.kept_canon).toEqual([b1]);
    const r3 = await say(sql, ORG, P, 'O4 KR1 유효안은 M35FBVB7 이다 — 비준 확인');
    expect(await alive(sql, r2.id)).toBe(false);
    expect(r3.superseded).toEqual([r2.id]);
    expect(r3.kept_canon).toEqual([b1]);
    expect((await adoptCanon(sql, b1, OTHER)).ok).toBe(true);
    const r4 = await say(sql, ORG, P, '또 다른 관찰');
    expect(await alive(sql, b1)).toBe(true);
    expect(r4.kept_canon).toEqual([b1]);
    expect(r4.superseded).toEqual([r3.id]);
    expect((await getCanonBeliefs(sql, ORG)).map(c => c.id)).toContain(b1);

    const Q = await fact(sql, ORG, 'O1 줄기');
    const p1 = (await say(sql, ORG, Q, 'O1 KR 은 충족이다')).id;
    expect(await promoteToCanon(sql, p1, H, { pending: true, falsification_condition: '근거가 무효면' })).toBe(true);
    const q2 = await say(sql, ORG, Q, 'O1 은 다른 task 로 다시 했다');
    expect(await alive(sql, p1)).toBe(true);
    expect(q2.kept_canon).toEqual([p1]);

    const other = await believeDetailed(sql, { user_id: ORG, org_id: ORG, holder: OTHER, agent_id: OTHER, parent_id: P, content: 'b2 의 생각', confidence: 0.5 });
    expect(other.superseded).toEqual([]);
    expect(other.kept_canon).toEqual([]);
  });

  test('(4) MCP memory.believe (two modes) and REST report the supersession and the kept canon', async () => {
    const sql = await openTestDb();
    const ORG = `org:co-mcp-${Date.now()}`;
    await seedOrg(sql, ORG, [H, OTHER]);
    const P = await fact(sql, ORG, '줄기');
    const canonId = (await say(sql, ORG, P, '조직의 약속')).id;
    await proposeCanon(sql, canonId, H, { falsification_condition: '바뀌면' });
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const token = (await issueToken(sql, { sub: H, caps: ['memory:read', 'memory:write'], org: ORG, privateKey })).token;
    const clients: Client[] = [];
    try {
      const rest = await (await fetch(`${base}/api/memories/believe`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'REST 로 쓴 생각', parent_id: P, confidence: 0.6 }) })).json() as { id: string; superseded: string[]; kept_canon: string[] };
      expect(rest.kept_canon).toEqual([canonId]);
      expect(rest.superseded).toEqual([]);
      let previous = rest.id;
      for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: ORG }], ['direct', { sql, apiToken: token, userId: ORG, publicKey }]] as const) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'co', version: '0' });
        await client.connect(ct); clients.push(client);
        const r = await client.callTool({ name: 'memory.believe', arguments: { content: `${label} 로 쓴 생각`, parent_id: P, confidence: 0.7 } }) as { content: Array<{ text: string }>; isError?: boolean };
        const text = r.content[0]!.text;
        expect(r.isError, `${label}: ${text}`).toBeFalsy();
        expect(text, label).toContain(`it replaces your earlier belief on this parent: ${previous}`);
        expect(text, label).toContain(`canon on the same parent stays as it is: ${canonId}`);
        expect(text, label).toContain('canon.supersede');
        previous = /belief recorded: (\S+)/.exec(text)![1]!;
        expect(await alive(sql, canonId), label).toBe(true);
      }
    } finally {
      for (const c of clients) await c.close();
      await handle.stop();
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});
