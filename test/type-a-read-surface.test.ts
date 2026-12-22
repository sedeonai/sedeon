import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { setObjective, alignObjective } from '../src/okr.ts';
import { openObjectiveChallenge } from '../src/objective-challenge.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

const A = 'org:typea-a', B = 'org:typea-b';

async function seed(sql: DB) {
  for (const o of [A, B]) await seedOrg(sql, o, ['a']);
  const o1 = await setObjective(sql, { org_id: A, objective_ref: 'O1', title: '상위 목표', description: 'd' });
  const o0 = await setObjective(sql, { org_id: A, objective_ref: 'O0', title: '대체된 목표', description: 'd' });
  const o2 = await setObjective(sql, { org_id: A, objective_ref: 'O2', title: '하위 목표', description: 'd', supersedes_objective_id: o0 });
  await alignObjective(sql, o2, o1);
  const ox = await setObjective(sql, { org_id: B, objective_ref: 'OX', title: '남의 목표', description: 'd' });
  const oy = await setObjective(sql, { org_id: B, objective_ref: 'OY', title: '남의 상위', description: 'd' });
  await alignObjective(sql, ox, oy);
  await openObjectiveChallenge(sql, { org_id: A, objective_id: o2, argument: '이 약속을 유지할 가치가 있나', opened_by: 'agent:resident' });
  return { o0, o1, o2, ox };
}

async function connect(opts: Parameters<typeof buildMcpServer>[0]) {
  const server = await buildMcpServer(opts);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'type-a-test', version: '0' });
  await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
    return { isError: r.isError === true, text: r.content[0]!.text };
  };
  return { call, close: () => client.close() };
}

describe('Type A read surface', () => {
  test('alignment REST — carries titles, and an objective of another org is 404', async () => {
    const sql = await openTestDb();
    const { o0, o1, o2, ox } = await seed(sql);
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const resident = (await issueToken(sql, { sub: 'agent:resident', caps: ['memory:read'], org: A, privateKey })).token;
      const H = { authorization: `Bearer ${resident}` };
      const res = await fetch(`${base}/api/objectives/${o2}/alignment`, { headers: H });
      expect(res.status).toBe(200);
      const v = await res.json() as { objective: { id: string; supersedes_objective_id: string | null }; parents: string[]; ancestors: string[]; children: string[]; objectives: Record<string, { objective_ref: string; title: string }> };
      expect(v.parents).toEqual([o1]);
      expect(v.ancestors).toEqual([o1]);
      expect(v.children).toEqual([]);
      expect(v.objectives[o1]).toMatchObject({ objective_ref: 'O1', title: '상위 목표' });
      expect(v.objective.supersedes_objective_id).toBe(o0);
      expect(v.objectives[o0]).toMatchObject({ objective_ref: 'O0' });
      expect((await fetch(`${base}/api/objectives/${ox}/alignment`, { headers: H })).status).toBe(404);
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });

  test('both MCP modes give the same — all eight new tool slots', async () => {
    const sql = await openTestDb();
    const { o1, o2, ox } = await seed(sql);
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const token = (await issueToken(sql, { sub: 'agent:resident', caps: ['memory:read', 'planning:propose', 'messages:send'], org: A, privateKey })).token;
    const apiMode = await connect({ apiUrl: base, apiToken: token, userId: A });
    const directMode = await connect({ sql, apiToken: token, userId: A, publicKey });
    try {
      for (const [label, m] of [['api', apiMode], ['direct', directMode]] as const) {
        const align = await m.call('okr.get_alignment', { objective_id: o2 });
        expect(align.isError, `${label}: ${align.text}`).toBe(false);
        const av = JSON.parse(align.text) as { parents: string[]; objectives: Record<string, { title: string }> };
        expect(av.parents, label).toEqual([o1]);
        expect(av.objectives[o1]!.title, label).toBe('상위 목표');
        const foreign = await m.call('okr.get_alignment', { objective_id: ox });
        expect(foreign.isError, label).toBe(true);
        expect(foreign.text, label).not.toContain('남의');

        const ch = await m.call('planning.list_objective_challenges', { objective_id: o2 });
        expect(ch.isError, `${label}: ${ch.text}`).toBe(false);
        const cv = JSON.parse(ch.text) as { challenges: Array<{ argument: string; decision: string }> };
        expect(cv.challenges.map(c => c.argument), label).toEqual(['이 약속을 유지할 가치가 있나']);
        expect(cv.challenges[0]!.decision, label).toBe('pending');

        const pr = await m.call('planning.list_proposal_reviews', { objective_id: o2 });
        expect(pr.isError, `${label}: ${pr.text}`).toBe(false);
        expect(Object.keys(JSON.parse(pr.text)).sort(), label).toEqual(['conversation', 'reviews']);

        const conn = await m.call('okr.list_connectors');
        expect(conn.isError, `${label}: ${conn.text}`).toBe(false);
        const kinds = (JSON.parse(conn.text) as { registered: Array<{ kind: string; evidence_ceiling: string }> }).registered;
        expect(kinds.length, label).toBeGreaterThan(0);
        expect(kinds.every(k => ['strong', 'medium', 'weak'].includes(k.evidence_ceiling)), label).toBe(true);

        // An empty state must also succeed as empty — an error must not look like an empty result.
        for (const [tool, args, key] of [
          ['planning.list_review_queue', {}, 'queue'],
          ['okr.list_objectives', { superseded: true }, 'objectives'],
          ['canon.list_pending', {}, 'rows'],
          ['canon.list_challenges', {}, 'rows'],
          ['canon.list_challenges', { by_campaign: true }, 'clusters'],
        ] as const) {
          const r = await m.call(tool, args);
          expect(r.isError, `${label} ${tool}: ${r.text}`).toBe(false);
          expect(Array.isArray((JSON.parse(r.text) as Record<string, unknown>)[key]), `${label} ${tool}`).toBe(true);
        }
      }
      expect((await apiMode.call('okr.get_alignment', { objective_id: o2 })).text)
        .toBe((await directMode.call('okr.get_alignment', { objective_id: o2 })).text);
    } finally {
      await apiMode.close(); await directMode.close();
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });

  test('without the capability it is blocked — reading was opened, the gate was not removed', async () => {
    const sql = await openTestDb();
    const { o2 } = await seed(sql);
    const { privateKey, publicKey } = await generateTestKeyPair();
    const token = (await issueToken(sql, { sub: 'agent:nocap', caps: ['task:claim'], org: A, privateKey })).token;
    const m = await connect({ sql, apiToken: token, userId: A, publicKey });
    try {
      for (const [tool, args] of [
        ['okr.get_alignment', { objective_id: o2 }], ['okr.list_connectors', {}], ['planning.list_review_queue', {}],
        ['planning.list_proposal_reviews', { objective_id: o2 }], ['planning.list_objective_challenges', { objective_id: o2 }],
        ['canon.list_pending', {}], ['canon.list_challenges', {}],
      ] as const) {
        const r = await m.call(tool, args);
        expect(r.isError, tool).toBe(true);
        expect(r.text, tool).toContain('forbidden');
      }
    } finally { await m.close(); }
  });
});
