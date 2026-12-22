import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { enqueueTask, claimTask, deliverTask, acceptTask, cancelTask, findTasksAbout, ABOUT_NOTE } from '../src/execqueue.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

type R = { content: Array<{ text: string }>; isError?: boolean };
const T0 = Date.parse('2026-11-01T00:00:00Z');

async function history(sql: DB, org: string, n: number, target: string): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const t = await enqueueTask(sql, { org_id: org, kind: 'work', ref: `h-${i}`, label: `일 ${i}`, producer: 'agent:p' }, T0 + i * 1000);
    await claimTask(sql, { id: t.id, worker_id: 'agent:w', grants: { org_id: org }, ts: T0 + i * 1000 + 1 });
    await deliverTask(sql, { id: t.id, worker_id: 'agent:w', output: i === 0 ? `초안 — 대상 ${target} 에 대한 첫 응답` : `초안 ${i}`, ts: T0 + i * 1000 + 2 });
    await acceptTask(sql, { id: t.id, actor: 'agent:acc', decision: 'accepted', ts: T0 + i * 1000 + 3 });
    ids.push(t.id);
  }
  return ids;
}

describe('findTasksAbout — closed tasks too, without a cap · folded substring · no wildcards', () => {
  test('finds old tasks beyond the closed cap · the matching field · case and whitespace · _ and % are literal', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ab-1';
    const ids = await history(sql, ORG, 15, 'Q-1040');
    const r = await findTasksAbout(sql, { org_id: ORG, about: '  q-1040 ' });
    expect(r.matches.map(m => [m.id, m.matched_in])).toEqual([[ids[0]!, ['submitted_output']]]);
    expect(r.searched).toEqual({ tasks: 15, fields: ['ref', 'label', 'context', 'submitted_output', 'acceptance_notes'] });
    expect(r.note).toBe(ABOUT_NOTE);
    const w = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'wild', context: '값 axb 와 100x', producer: 'agent:p' });
    expect((await findTasksAbout(sql, { org_id: ORG, about: 'a_b' })).matches).toEqual([]);
    expect((await findTasksAbout(sql, { org_id: ORG, about: '100%' })).matches).toEqual([]);
    expect((await findTasksAbout(sql, { org_id: ORG, about: 'AXB' })).matches.map(m => m.id)).toEqual([w.id]);
    const none = await findTasksAbout(sql, { org_id: ORG, about: '없는대상' });
    expect([none.matches, none.omitted, none.note]).toEqual([[], 0, ABOUT_NOTE]);
  });
  test('latest 20 plus the omitted count · tasks of another organization are not visible', async () => {
    const sql = await openTestDb();
    for (let i = 0; i < 23; i++) await enqueueTask(sql, { org_id: 'org:ab-2', kind: 'work', ref: `same-${i}`, context: '공통대상', producer: 'agent:p' }, T0 + i);
    await enqueueTask(sql, { org_id: 'org:ab-other', kind: 'work', ref: 'x', context: '공통대상' }, T0);
    const r = await findTasksAbout(sql, { org_id: 'org:ab-2', about: '공통대상' });
    expect([r.matches.length, r.omitted, r.searched.tasks]).toEqual([20, 3, 23]);
    expect(r.matches[0]!.ref).toBe('same-22');
  });
});

async function harness(sql: DB, org: string) {
  const { privateKey, publicKey } = await generateTestKeyPair();
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { handle, base } = await startTestServer(sql, publicKey);
  const token = (await issueToken(sql, { sub: 'agent:p', caps: ['task:claim', 'task:create', 'memory:read'], org, privateKey })).token;
  const clients: Client[] = [];
  const mk = async (mode: 'api' | 'direct') => {
    const server = await buildMcpServer(mode === 'api' ? { apiUrl: base, apiToken: token, userId: org } : { sql, apiToken: token, userId: org, publicKey });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: 'ab', version: '0' }); await c.connect(ct); clients.push(c); return c;
  };
  return { mk, close: async () => { for (const c of clients) await c.close(); await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; } };
}
const call = async (c: Client, name: string, args: Record<string, unknown>) => (await c.callTool({ name, arguments: args })) as R;
const norm = (s: string) => s.replace(/[0-9A-HJKMNP-TV-Z]{26}/g, '<id>').replace(/"created_at":\d+/g, '"created_at":0').replace(/"tasks":\d+/g, '"tasks":0');   // the search count differs by the tasks the earlier mode created

describe('surface — task.list {about} · task.get with a non-task id · task.create about · summary ref · guidance · both modes behave the same', () => {
  test('both modes', async () => {
    const sql = await openTestDb();
    const ORG = `org:ab3-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:p', 'agent:w']);
    const ids = await history(sql, ORG, 12, 'Q-2077');
    const h = await harness(sql, ORG);
    try {
      const out: Record<string, Record<string, string>> = {};
      for (const mode of ['api', 'direct'] as const) {
        const c = await h.mk(mode);
        const o: Record<string, string> = {};
        const list = await call(c, 'task.list', { about: 'Q-2077' });
        expect(list.isError, mode).toBeFalsy();
        expect((JSON.parse(list.content[0]!.text) as { matches: Array<{ id: string }> }).matches.map(m => m.id), mode).toEqual([ids[0]!]);
        o['list'] = norm(list.content[0]!.text);
        const viaGet = await call(c, 'task.get', { id: 'Q-2077' });
        expect(viaGet.isError, mode).toBeFalsy();
        const g = JSON.parse(viaGet.content[0]!.text) as { not_a_task_id: string; matches: Array<{ id: string }> };
        expect(g.not_a_task_id, mode).toContain('is not a task id');
        expect(g.matches.map(m => m.id), mode).toEqual([ids[0]!]);
        o['get'] = norm(viaGet.content[0]!.text);
        const nf = await call(c, 'task.get', { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' });
        expect(nf.isError, mode).toBe(true);
        o['nf'] = nf.content[0]!.text;
        expect(nf.content[0]!.text, mode).toBe('task not found: 01ARZ3NDEKTSV4RRFFQ69G5FAV — if this is a work-target string rather than a task id, use task.list {about}');
        const missing = await call(c, 'task.create', { ref: `new-${mode}`, execution_purpose: 'MAINTENANCE' });
        expect(missing.isError, mode).toBe(true);
        expect(missing.content[0]!.text, mode).toContain('- missing required field "about"');
        const empty = JSON.parse((await call(c, 'task.create', { ref: `new0-${mode}`, about: [], execution_purpose: 'MAINTENANCE' })).content[0]!.text) as Record<string, unknown>;
        expect([empty['created'], 'about_matches' in empty], mode).toEqual([true, false]);
        const made = JSON.parse((await call(c, 'task.create', { ref: `new1-${mode}`, about: ['q-2077'], execution_purpose: 'MAINTENANCE' })).content[0]!.text) as { id: string; about_matches: Array<{ about: string; matches: Array<{ id: string }> }> };
        expect(made.about_matches.map(a => [a.about, a.matches.map(m => m.id)]), mode).toEqual([['q-2077', [ids[0]!]]]);
        const [au] = await sql<Array<{ meta_json: Record<string, unknown> }>>`SELECT meta_json FROM audit_log WHERE op = 'TASK_CREATED' AND target_id = ${made.id}`;
        expect([au!.meta_json['about'], au!.meta_json['about_matches']], mode).toEqual([['q-2077'], [ids[0]!]]);
        expect((await sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'execution_tasks' AND column_name LIKE 'about%'`).length).toBe(0);
        const mine = JSON.parse((await call(c, 'task.list', { mine: true, limit: 3 })).content[0]!.text) as { rows: Array<Record<string, unknown>>; more?: string };
        expect(mine.rows.every(r => typeof r['ref'] === 'string'), mode).toBe(true);
        expect(mine.more, mode).toContain('earlier tasks on one work target: task.list {about}');
        o['mine_more'] = mine.more!;
        out[mode] = o;
      }
      expect(out['api']).toEqual(out['direct']);
    } finally { await h.close(); }
  });

  test('prior_closed — also reports a cancelled task with the same ref', async () => {
    const sql = await openTestDb();
    const a = await enqueueTask(sql, { org_id: 'org:ab4', kind: 'work', ref: 'again', producer: 'agent:p' }, T0);
    expect((await cancelTask(sql, { id: a.id, actor: 'agent:p', reason: '중복' })).ok).toBe(true);
    const b = await enqueueTask(sql, { org_id: 'org:ab4', kind: 'work', ref: 'again', producer: 'agent:p' }, T0 + 1);
    expect(b.prior_closed).toMatchObject({ id: a.id, status: 'cancelled' });
  });
});
