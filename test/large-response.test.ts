import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, contentHash, ulid } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { proposeCanon, adoptCanon, annotateCanon, PREAMBLE_CHAR_BUDGET, CANON_HEAD_CHARS } from '../src/org.ts';
import { proposeKR } from '../src/okr.ts';
import { measure, fits, responseBudget } from '../src/mcp-budget.ts';
import { summarizeGuardEvents } from '../src/guard-events.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

type Res = { content: Array<{ type: string; text: string }>; isError?: boolean };
const B1 = 'agent:b1', B2 = 'agent:b2';

async function seedCanon(sql: DB, ORG: string, n: number): Promise<string[]> {
  const ids: string[] = [];
  const t0 = Date.now() - 10_000_000;
  for (let i = 0; i < n; i++) {
    const id = ulid(t0 + i * 1000);
    const text = `정정(2026-10-${String(1 + (i % 28)).padStart(2, '0')}, builder-1 조사 M${i}AAAA + builder-2 독립 재확인 M${i}BBBB, memory-researcher 위임 대조): `
      + `canon 번호 ${i} 의 본문이다 — ${'조직 기록의 사실 관계를 길게 적은 문장이다. '.repeat(30)} 끝(${i})`;
    await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, topic_summary, compiled_truth,
                                    content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
              VALUES (${id}, ${ORG}, ${ORG}, ${B1}, 'semantic', 'persona', 'belief', ${B1}, ${text}, ${text},
                      ${contentHash(text + id)}, ${t0 + i * 1000}, ${t0 + i * 1000}, ${t0 + i * 1000}, ${sql.json([])}, 'db_only')`;
    await proposeCanon(sql, id, B1, { falsification_condition: `반증 ${i}: ${'이 조건이 달라지면 거짓이 된다. '.repeat(20)}` });
    await adoptCanon(sql, id, B2);
    ids.push(id);
  }
  return ids;
}

async function clientsFor(sql: DB, ORG: string, caps: string[]) {
  const { privateKey, publicKey } = await generateTestKeyPair();
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { handle, base } = await startTestServer(sql, publicKey);
  const token = (await issueToken(sql, { sub: B1, caps, org: ORG, privateKey })).token;
  const made: Array<{ label: 'api' | 'direct'; client: Client; server: Awaited<ReturnType<typeof buildMcpServer>> }> = [];
  for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: ORG }], ['direct', { sql, apiToken: token, userId: ORG, publicKey }]] as const) {
    const server = await buildMcpServer(opts);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'lr', version: '0' });
    await client.connect(ct);
    made.push({ label, client, server });
  }
  return { made, base, token, stop: async () => { for (const m of made) await m.client.close(); await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; } };
}
const call = async (c: Client, name: string, args: Record<string, unknown> = {}): Promise<Res> =>
  (await c.callTool({ name, arguments: args })) as unknown as Res;
const cursorOf = (r: Res): string | null => r.content[0]?.text.match(/result\.read \{"cursor":"([^"]+)"\}/)?.[1] ?? null;
async function readAllRows(c: Client, name: string, field: string, args: Record<string, unknown> = {}): Promise<{ rows: Array<Record<string, unknown>>; pages: number }> {
  const budget = responseBudget();
  let r = await call(c, name, args);
  expect(r.isError).toBeFalsy();
  expect(fits(measure(r), budget)).toBe(true);
  if (!r.content[0]!.text.startsWith('[split into pages]')) return { rows: (JSON.parse(r.content[0]!.text) as Record<string, unknown[]>)[field] as Array<Record<string, unknown>>, pages: 1 };
  const rows = [...(JSON.parse(r.content[1]!.text) as Record<string, unknown[]>)[field] as Array<Record<string, unknown>>];
  let pages = 1;
  for (let cur = cursorOf(r); cur; cur = cursorOf(r)) {
    r = await call(c, 'result.read', { cursor: cur });
    expect(r.isError).toBeFalsy();
    expect(fits(measure(r), budget)).toBe(true);
    rows.push(...(JSON.parse(r.content[1]!.text) as Record<string, unknown[]>)[field] as Array<Record<string, unknown>>);
    pages++;
  }
  return { rows, pages };
}

describe('large response — real server', () => {
  test('invariant: every registered tool passes through the guard (both modes)', async () => {
    const sql = await openTestDb();
    const ORG = `org:lr-inv-${Date.now()}`;
    await seedOrg(sql, ORG, [B1, B2]);
    const t = await clientsFor(sql, ORG, ['memory:read']);
    try {
      for (const m of t.made) {
        const registered = Object.keys((m.server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
        const guard = (m.server as unknown as { responseGuard: { guarded: Set<string> } }).responseGuard;
        expect(registered.length, m.label).toBeGreaterThan(90);
        expect([...registered].filter(n => !guard.guarded.has(n)), m.label).toEqual([]);
        expect(registered, m.label).toContain('result.read');
        expect(registered, m.label).toContain('canon.get');
        expect(registered, m.label).toContain('task.get');
      }
    } finally { await t.stop(); }
  });

  test('org.context: with 120 canons it still fits the budget (the guard has no need to act) · newest first · states the number left out · annotations show their content · both modes give the same answer', async () => {
    const sql = await openTestDb();
    const ORG = `org:lr-ctx-${Date.now()}`;
    await seedOrg(sql, ORG, [B1, B2]);
    const ids = await seedCanon(sql, ORG, 120);
    const newest = ids.at(-1)!;
    await annotateCanon(sql, { org_id: ORG, canon_id: newest, annotated_by: B2,
      note: '정정(2026-10-16, builder-1 조사 MXXXX + builder-2 독립 재확인 MYYYY, memory-researcher 위임 대조 반영): 이 canon 은 탈락 확정이다. 근거는 자기 보고뿐이다.' });
    const t = await clientsFor(sql, ORG, ['memory:read']);
    try {
      const texts: string[] = [];
      for (const m of t.made) {
        const r = await call(m.client, 'org.context');
        const text = r.content[0]!.text;
        texts.push(text);
        expect(r.content.length, m.label).toBe(1);
        expect(text.startsWith('[split into pages]'), m.label).toBe(false);
        expect(text.length, m.label).toBeLessThanOrEqual(PREAMBLE_CHAR_BUDGET + 200);
        expect(fits(measure(r), responseBudget()), m.label).toBe(true);
        const firstId = /id=(\S+)/.exec(text)?.[1];
        expect(firstId, m.label).toBe(newest);
        expect(text, m.label).toMatch(/\(\+\d+ older adopted canon not shown here — they still bind/);
        expect(text, m.label).toContain('canon.get {id}');
        expect(text, m.label).toContain('notes (2026-');
        expect(text, m.label).toContain('정정: 이 canon 은 탈락 확정이다');
        expect(text, m.label).toContain('no longer true if: 반증 119');
        expect(text.includes('조직 기록의 사실 관계를 길게 적은 문장이다. '.repeat(10)), m.label).toBe(false);
      }
      expect(texts[0]).toBe(texts[1]);
    } finally { await t.stop(); }
  });

  test('canon.list is an index — no body · newest first · splits into pages on overflow and following them gives everything · canon.get gives the full text · both modes give the same answer', async () => {
    const sql = await openTestDb();
    const ORG = `org:lr-canon-${Date.now()}`;
    await seedOrg(sql, ORG, [B1, B2]);
    const ids = await seedCanon(sql, ORG, 120);
    const noteId = await annotateCanon(sql, { org_id: ORG, canon_id: ids[3]!, annotated_by: B2, note: '보충: 셋째 canon 의 전문 주석' });
    const t = await clientsFor(sql, ORG, ['memory:read']);
    try {
      const seen: string[][] = [];
      for (const m of t.made) {
        const { rows, pages } = await readAllRows(m.client, 'canon.list', 'rows');
        expect(pages, m.label).toBeGreaterThan(1);
        expect(rows.map(x => x['id']), m.label).toEqual([...ids].reverse());
        for (const row of rows) {
          expect(row['text'], m.label).toBeUndefined();
          expect(String(row['head']).length, m.label).toBeLessThanOrEqual(CANON_HEAD_CHARS + 1);
        }
        const third = rows.find(x => x['id'] === ids[3])!;
        expect(third['notes'], m.label).toBe(1);
        expect((third['latest_note'] as { head: string }).head, m.label).toContain('셋째 canon');
        seen.push(rows.map(x => JSON.stringify(x)));

        const g = await call(m.client, 'canon.get', { id: ids[3]! });
        const full = JSON.parse(g.content[0]!.text) as { text: string; falsification_condition: string; notes: Array<{ id: string; note: string }> };
        expect(full.text, m.label).toContain('끝(3)');
        expect(full.text.length, m.label).toBeGreaterThan(500);
        expect(full.falsification_condition, m.label).toContain('반증 3:');
        expect(full.notes.map(n => n.id), m.label).toEqual([noteId]);
        const missing = await call(m.client, 'canon.get', { id: 'NOPE' });
        expect(missing.isError, m.label).toBe(true);
      }
      expect(seen[0]).toEqual(seen[1]);
    } finally { await t.stop(); }
  });

  test('list_kr_proposals {id} returns one in full · an unknown id is refused', async () => {
    const sql = await openTestDb();
    const ORG = `org:lr-krp-${Date.now()}`;
    await seedOrg(sql, ORG, [B1, B2]);
    const longDesc = '설명 '.repeat(800);
    const kr = await proposeKR(sql, { relation: 'new', proposed_by: B1, org_id: ORG, objective_ref: 'O1', description: longDesc, kr_type: 'aspirational' });
    const t = await clientsFor(sql, ORG, ['memory:read', 'planning:propose']);
    try {
      for (const m of t.made) {
        const listed = JSON.parse((await call(m.client, 'planning.list_kr_proposals')).content[0]!.text) as { proposals: Array<{ id: string; description: string }> };
        expect(listed.proposals[0]!.description.length, m.label).toBeLessThan(longDesc.length);
        const one = JSON.parse((await call(m.client, 'planning.list_kr_proposals', { id: kr.id })).content[0]!.text) as { proposal: { id: string; description: string } };
        expect(one.proposal.id, m.label).toBe(kr.id);
        expect(one.proposal.description, m.label).toBe(longDesc);
        expect((await call(m.client, 'planning.list_kr_proposals', { id: 'NOPE' })).isError, m.label).toBe(true);
      }
    } finally { await t.stop(); }
  });

  test('a firing is recorded on the server — direct to the DB, api through the route · the actor is the token identity · completion rate of reading on', async () => {
    const sql = await openTestDb();
    const ORG = `org:lr-ev-${Date.now()}`;
    await seedOrg(sql, ORG, [B1, B2]);
    await seedCanon(sql, ORG, 30);
    process.env['SEDEON_MCP_BUDGET_CHARS'] = '4000';     // small budget — so org.context overflows
    process.env['SEDEON_MCP_BUDGET_BYTES'] = '9000';
    const t = await clientsFor(sql, ORG, ['memory:read']);
    try {
      for (const m of t.made) {
        let r = await call(m.client, 'org.context');
        expect(r.content[0]!.text, m.label).toContain('[split into pages] the org.context response');
        let text = r.content[1]!.text;
        for (let cur = cursorOf(r); cur; cur = cursorOf(r)) { r = await call(m.client, 'result.read', { cursor: cur }); text += r.content[1]!.text; }
        expect(text, m.label).toContain('## Canon');
      }
      const rows = await sql<Array<{ agent_id: string; tool: string; event: string; done: boolean }>>`
        SELECT agent_id, tool, event, done FROM mcp_guard_events WHERE org_id = ${ORG} ORDER BY created_at, id`;
      expect(new Set(rows.map(r => r.agent_id))).toEqual(new Set([B1]));
      expect(rows.filter(r => r.event === 'paged').length).toBe(2);
      expect(rows.filter(r => r.event === 'read' && r.done).length).toBe(2);
      const sum = await summarizeGuardEvents(sql, { org_id: ORG });
      const oc = sum.find(s => s.tool === 'org.context')!;
      expect(oc.paged).toBe(2);
      expect(oc.completed).toBe(2);
      expect(oc.completion_rate).toBe(1);
      const denied = await fetch(`${t.base}/api/platform/guard-events`, { headers: { authorization: `Bearer ${t.token}` } });
      expect(denied.status).toBe(403);
    } finally {
      delete process.env['SEDEON_MCP_BUDGET_CHARS']; delete process.env['SEDEON_MCP_BUDGET_BYTES'];
      await t.stop();
    }
  });
});
