import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { enqueueTask, claimTask, deliverTask, submitTask, acceptTask, nearestPassage, checkQuotes } from '../src/execqueue.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

type R = { content: Array<{ text: string }>; isError?: boolean };
const OUT = '안녕하세요. 문의 주신 내용을 확인하고 있습니다.\n담당 부서에 바로 전달했습니다 — 결과는 곧 알려 드리겠습니다.\n\n불편을 드려 죄송합니다.';

describe('matching — folding · nearest span', () => {
  test('finds it folding case and whitespace · when absent, the nearest span of the original text', () => {
    expect(checkQuotes('Hello   World\nagain', ['hello world', 'WORLD AGAIN'])).toBeNull();
    const miss = checkQuotes(OUT, ['담당 부서에 즉시 전달했습니다']);
    expect(miss!.quote).toBe('담당 부서에 즉시 전달했습니다');
    expect(OUT.includes(miss!.nearest)).toBe(true);
    expect(miss!.nearest).toContain('담당 부서에');
    expect(nearestPassage('aaa bbb ccc ddd', 'ccc dd')).toBe('ccc dd');
  });
});

async function harness(sql: DB, org: string) {
  const { privateKey, publicKey } = await generateTestKeyPair();
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { handle, base } = await startTestServer(sql, publicKey);
  const tok = async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, org, privateKey })).token;
  const acc = await tok('agent:acc', ['task:complete', 'memory:read']);
  const prod = await tok('agent:p', ['task:claim', 'memory:read']);
  const clients: Client[] = [];
  const mk = async (mode: 'api' | 'direct', token: string) => {
    const server = await buildMcpServer(mode === 'api' ? { apiUrl: base, apiToken: token, userId: org } : { sql, apiToken: token, userId: org, publicKey });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: 'rw', version: '0' }); await c.connect(ct); clients.push(c); return c;
  };
  return { mk, acc, prod, close: async () => { for (const c of clients) await c.close(); await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; } };
}
const call = async (c: Client, name: string, args: Record<string, unknown>) => (await c.callTool({ name, arguments: args })) as R;

describe('accept verb — a quote not in the original is refused · only for rework · the view of the producing resident · both modes alike', () => {
  test('both modes', async () => {
    const sql = await openTestDb();
    const ORG = `org:rw-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:acc', 'agent:p']);
    const h = await harness(sql, ORG);
    try {
      const texts: Record<string, unknown> = {};
      for (const mode of ['api', 'direct'] as const) {
        const A = await h.mk(mode, h.acc), P = await h.mk(mode, h.prod);
        const t = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: `rw-${mode}`, producer: 'agent:o' });
        await claimTask(sql, { id: t.id, worker_id: 'agent:p', grants: { org_id: ORG } });
        await deliverTask(sql, { id: t.id, worker_id: 'agent:p', output: OUT });

        const miss = await call(A, 'task.accept', { id: t.id, decision: 'rework', note: '하지 않은 조치', quotes: ['담당 부서에 즉시 전달했습니다'] });
        expect(miss.isError, mode).toBe(true);
        expect(miss.content[0]!.text, mode).toMatch(/^not decided — this quote is not in the deliverable \(matching ignores case and spacing\): "담당 부서에 즉시 전달했습니다"\. The closest passage in the deliverable is: "[^"]*담당 부서에[^"]*"\. Nothing was changed\./);
        const [st] = await sql<Array<{ status: string }>>`SELECT status FROM execution_tasks WHERE id = ${t.id}`;
        expect(st!.status, mode).toBe('submitted');
        expect((await sql`SELECT 1 FROM task_acceptances WHERE task_id = ${t.id}`).length, mode).toBe(0);

        const acceptedWithQuotes = await call(A, 'task.accept', { id: t.id, decision: 'accepted', quotes: ['불편을 드려'] });
        expect(acceptedWithQuotes.isError, mode).toBe(true);
        expect(acceptedWithQuotes.content[0]!.text, mode).toContain('quotes and keep are for a rework decision');

        const ok = await call(A, 'task.accept', { id: t.id, decision: 'rework', note: '하지 않은 조치를 했다고 썼다', quotes: ['담당   부서에 바로 전달했습니다'], keep: '사과 문장은 그대로' });
        expect(ok.isError, `${mode}: ${ok.content[0]!.text}`).toBeFalsy();

        const detail = JSON.parse((await call(P, 'task.get', { id: t.id })).content[0]!.text) as { acceptances: Array<Record<string, unknown>> };
        expect(detail.acceptances.map(a => [a['decision'], a['note'], a['quotes'], a['keep']]), mode)
          .toEqual([['rework', '하지 않은 조치를 했다고 썼다', ['담당   부서에 바로 전달했습니다'], '사과 문장은 그대로']]);
        const mine = JSON.parse((await call(P, 'task.list', { mine: true })).content[0]!.text) as { rows: Array<Record<string, unknown>> };
        const row = mine.rows.find(r => r['id'] === t.id)!;
        expect([row['rework_note'], row['rework_quotes'], row['rework_keep']], mode).toEqual(['하지 않은 조치를 했다고 썼다', ['담당   부서에 바로 전달했습니다'], '사과 문장은 그대로']);
        texts[mode] = { miss: miss.content[0]!.text, acc: acceptedWithQuotes.content[0]!.text };
      }
      expect(texts['api']).toEqual(texts['direct']);
    } finally { await h.close(); }
  });

  test('a deliverable submitted as observations is matched against the observation text', async () => {
    const sql = await openTestDb();
    const ORG = `org:rw2-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:p']);
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'probe', ref: 'rw-obs', producer: 'agent:o' });
    await claimTask(sql, { id: t.id, worker_id: 'agent:p', grants: { org_id: ORG } });
    await submitTask(sql, { id: t.id, agent_id: 'agent:p', observations: [{ content: '외부 화면에서 오류 문구를 직접 봤다' }] });
    const miss = await acceptTask(sql, { id: t.id, actor: 'agent:acc', decision: 'rework', note: 'n', quotes: ['없는 문장'] });
    expect(miss).toMatchObject({ ok: false, reason: 'quote_not_found' });
    const ok = await acceptTask(sql, { id: t.id, actor: 'agent:acc', decision: 'rework', note: 'n', quotes: ['오류 문구를 직접 봤다'] });
    expect(ok.ok).toBe(true);
  });
});
