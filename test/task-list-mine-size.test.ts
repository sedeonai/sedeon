import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { enqueueTask, claimTask, deliverTask, acceptTask, cancelTask } from '../src/execqueue.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

type Row = { id: string; label: string; status: string; context?: string; context_preview?: string; context_chars: number; output_chars?: number; rework_note?: string; acceptance_decision?: string | null };
type Out = { rows: Row[]; omitted_closed?: number; more?: string };
type Detail = { id: string; context: string; submitted_output: string | null; acceptances: Array<{ decision: string; note: string | null }> };

async function mcpClients(sql: DB, ORG: string, sub: string, caps: string[]) {
  const { privateKey, publicKey } = await generateTestKeyPair();
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { handle, base } = await startTestServer(sql, publicKey);
  const token = (await issueToken(sql, { sub, caps, org: ORG, privateKey })).token;
  const clients: Array<[string, Client]> = [];
  for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: ORG }], ['direct', { sql, apiToken: token, userId: ORG, publicKey }]] as const) {
    const server = await buildMcpServer(opts);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'task-list', version: '0' });
    await client.connect(ct); clients.push([label, client]);
  }
  const stop = async () => { for (const [, c] of clients) await c.close(); await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; };
  return { base, token, clients, stop };
}
const call = async (client: Client, name: string, args: Record<string, unknown>) => {
  const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  return { text: r.content[0]!.text, isError: r.isError === true };
};
const mine = async (client: Client, args: Record<string, unknown> = {}) => {
  const { text } = await call(client, 'task.list', { mine: true, ...args });
  return { text, out: JSON.parse(text) as Out };
};

describe('task.list summary ⊥ task.get detail', () => {
  test('mine is a summary without bodies · open tasks are not cut by limit · task.get gives the raw text · REST is unchanged · another org cannot be read', async () => {
    const sql = await openTestDb();
    const ORG = `org:tl-${Date.now()}`, OTHER = `org:tl-other-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:me']);
    await seedOrg(sql, OTHER, ['agent:x']);
    const long = 'x'.repeat(5000);
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) ids.push((await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: `t${String(i).padStart(2, '0')}`, label: `작업 ${i}`, producer: 'agent:me', context: long }, Date.now() + i)).id);
    const foreign = (await enqueueTask(sql, { org_id: OTHER, kind: 'work', ref: 'secret', producer: 'agent:x', context: '남의 조직 일' })).id;
    const { base, token, clients, stop } = await mcpClients(sql, ORG, 'agent:me', ['memory:read', 'task:claim']);
    try {
      const rest = await (await fetch(`${base}/api/tasks?mine=1`, { headers: { authorization: `Bearer ${token}` } })).json() as { rows: Array<{ context: string }> };
      expect(rest.rows.length).toBe(25);
      expect(rest.rows[0]!.context.length).toBe(5000);

      for (const [label, client] of clients) {
        const { text, out } = await mine(client);
        expect(out.rows.length, label).toBe(25);
        expect(out.rows[0]!.label, label).toBe('작업 24');
        expect(out.rows.every(r => r.context === undefined), label).toBe(true);
        expect(out.rows[0]!.context_chars, label).toBe(5000);
        expect(text.length, label).toBeLessThan(11_000);

        const got = await call(client, 'task.get', { id: ids[24]! });
        expect(got.isError, label).toBe(false);
        expect((JSON.parse(got.text) as Detail).context.length, label).toBe(5000);
        const notId = await call(client, 'task.get', { id: 'no-such-task' });
        expect(notId.isError, label).toBe(false);
        expect(notId.text, label).toContain('is not a task id');
        expect((await call(client, 'task.get', { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' })).isError, label).toBe(true);
        expect((await call(client, 'task.get', { id: foreign })).isError, label).toBe(true);
      }
    } finally { await stop(); }
  });

  test('all open tasks + the latest closed up to limit + omitted_closed · a returned task carries the start of the rework note · detail has the verdict history · status filter', async () => {
    const sql = await openTestDb();
    const ORG = `org:tl-cap-${Date.now()}`;
    const ME = 'agent:me', ACC = 'agent:acc';
    await seedOrg(sql, ORG, [ME, ACC]);
    const grants = { org_id: ORG, agent_id: ME, caps: ['task:claim'], acl: ['task:claim'], tools: [] as string[] };
    const long = 'y'.repeat(3000);
    let ts = Date.now() - 3_600_000;
    const mk = async (ref: string) => (await enqueueTask(sql, { org_id: ORG, kind: 'work', ref, label: ref, producer: ME, context: long }, ts++)).id;
    await mk('open-pending');
    const rw = await mk('open-rework');
    await claimTask(sql, { id: rw, worker_id: ME, grants, ts: ts++ });
    await deliverTask(sql, { id: rw, worker_id: ME, output: long, ts: ts++ });
    await acceptTask(sql, { id: rw, actor: ACC, decision: 'rework', note: '근거가 빠졌다 — '.padEnd(1000, '보강'), ts: ts++ });
    const s = await mk('open-submitted'); await claimTask(sql, { id: s, worker_id: ME, grants, ts: ts++ });
    await deliverTask(sql, { id: s, worker_id: ME, output: long, ts: ts++ });
    const closedRefs: string[] = [];
    let doneId = '';
    for (let i = 0; i < 15; i++) {
      const ref = `closed-${String(i).padStart(2, '0')}`;
      const id = await mk(ref);
      if (i % 5 === 4) await cancelTask(sql, { id, actor: ME, reason: '취소', ts: ts++ });
      else {
        await claimTask(sql, { id, worker_id: ME, grants, ts: ts++ });
        await deliverTask(sql, { id, worker_id: ME, output: long, ts: ts++ });
        await acceptTask(sql, { id, actor: ACC, decision: 'accepted', note: '좋다', ts: ts++ });
        doneId = id;
      }
      closedRefs.push(ref);
    }
    const newestClosed = [...closedRefs].reverse();
    const { clients, stop } = await mcpClients(sql, ORG, ME, ['memory:read', 'task:claim']);
    try {
      for (const [label, client] of clients) {
        const { text, out } = await mine(client);
        const open = out.rows.filter(r => r.label.startsWith('open-'));
        expect(open.map(r => r.label).sort(), label).toEqual(['open-pending', 'open-rework', 'open-submitted']);
        expect(out.rows.filter(r => r.label.startsWith('closed-')).map(r => r.label), label).toEqual(newestClosed.slice(0, 10));
        expect(out.omitted_closed, label).toBe(5);
        const rework = out.rows.find(r => r.label === 'open-rework')!;
        expect(rework.acceptance_decision, label).toBe('rework');
        expect(rework.rework_note, label).toContain('근거가 빠졌다');
        expect(rework.rework_note, label).toContain('more chars — task.get');
        expect(out.rows.find(r => r.label === newestClosed[0])!.rework_note, label).toBeUndefined();
        expect(text.includes('\n'), label).toBe(false);

        const d = JSON.parse((await call(client, 'task.get', { id: doneId })).text) as Detail;
        expect(d.submitted_output!.length, label).toBe(3000);
        expect(d.acceptances.map(a => a.decision), label).toEqual(['accepted']);
        const rd = JSON.parse((await call(client, 'task.get', { id: rw })).text) as Detail;
        expect(rd.acceptances[0]!.note!.length, label).toBe(1000);

        expect((await mine(client, { limit: 20 })).out.rows.length, label).toBe(18);
        const done3 = (await mine(client, { status: 'done', limit: 3 })).out;
        expect(done3.rows.every(r => r.status === 'done') && done3.rows.length === 3, label).toBe(true);
        expect(done3.omitted_closed, label).toBe(9);
      }
    } finally { await stop(); }
  });

  test('the claimable list is a summary + the start of context (160 characters) · the default mine response stays small even with many closed tasks', async () => {
    const sql = await openTestDb();
    const ORG = `org:tl-big-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:me', 'agent:acc', 'agent:boss']);
    const grants = { org_id: ORG, agent_id: 'agent:me', caps: ['task:claim'], acl: ['task:claim'], tools: [] as string[] };
    const long = '본문 '.repeat(2000);
    let ts = Date.now() - 3_600_000;
    for (let i = 0; i < 60; i++) {
      const id = (await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: `big-${i}`, label: `작업 ${i} — `.padEnd(80, '가'), producer: 'agent:me', context: long }, ts++)).id;
      await claimTask(sql, { id, worker_id: 'agent:me', grants, ts: ts++ });
      await deliverTask(sql, { id, worker_id: 'agent:me', output: long, ts: ts++ });
      await acceptTask(sql, { id, actor: 'agent:acc', decision: 'accepted', note: long, ts: ts++ });
    }
    await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'claimable-1', label: '집을 수 있는 일', producer: 'agent:boss', context: long }, ts++);
    const { clients, stop } = await mcpClients(sql, ORG, 'agent:me', ['memory:read', 'task:claim']);
    try {
      for (const [label, client] of clients) {
        const { text, out } = await mine(client);
        expect(out.rows.length, label).toBe(10);
        expect(out.omitted_closed, label).toBe(50);
        expect(text.length, label).toBeLessThan(7_000);

        const claimable = JSON.parse((await call(client, 'task.list', {})).text) as Out;
        const row = claimable.rows.find(r => r.label === '집을 수 있는 일')!;
        expect(row.context, label).toBeUndefined();
        expect(row.context_preview!.length, label).toBeLessThan(200);
        expect(row.context_preview, label).toContain('more chars — task.get');
      }
    } finally { await stop(); }
  });
});
