import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { enqueueTask, claimTask, deliverTask, acceptTask, submitTask } from '../src/execqueue.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

type Aw = { id: string; label: string; submitted_by: string; output_chars: number; observations: number; prior_decisions: number; submitted_by_you?: boolean; output?: unknown };
type Out = { rows: Array<{ id: string }>; awaiting_your_decision?: Aw[]; awaiting_how?: string; awaiting_total?: number };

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
      const client = new Client({ name: 'aw', version: '0' });
      await client.connect(ct); out[sub]!.push([label, client]); all.push(client);
    }
  }
  const stop = async () => { for (const c of all) await c.close(); await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; };
  return { clients: out, stop };
}
const callDefault = async (client: Client): Promise<{ text: string; out: Out }> => {
  const text = ((await client.callTool({ name: 'task.list', arguments: {} })) as { content: Array<{ text: string }> }).content[0]!.text;
  return { text, out: JSON.parse(text) as Out };
};

describe('default task.list call — carries pending verdicts for the acceptor', () => {
  test('only task:complete holders · summary only (no raw text) · rows stay the claimable list as is · it disappears after the verdict · same answer in both modes', async () => {
    const sql = await openTestDb();
    const ORG = `org:aw-default-${Date.now()}`;
    const B = 'agent:b', CH = 'agent:ch', X = 'agent:x';
    await seedOrg(sql, ORG, [B, CH, X]);
    const grants = { org_id: ORG, agent_id: B, caps: ['task:claim'], acl: ['task:claim'], tools: [] as string[] };
    let ts = Date.now() - 3_600_000;
    const out = 'z'.repeat(4000);
    const sub = (await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'o8-find', label: 'O8 발견', producer: B, context: 'ctx' }, ts++)).id;
    await claimTask(sql, { id: sub, worker_id: B, grants, ts: ts++ });
    await deliverTask(sql, { id: sub, worker_id: B, output: out, ts: ts++ });
    const open = (await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'open-one', producer: B, context: 'ctx2' }, ts++)).id;

    const { clients, stop } = await clientsFor(sql, ORG, [[CH, ['memory:read', 'task:claim', 'task:complete']], [X, ['memory:read', 'task:claim']]]);
    try {
      for (const [label, c] of clients[CH]!) {
        const { text, out: d } = await callDefault(c);
        expect(d.rows.map(r => r.id), label).toEqual([open]);
        expect(d.awaiting_your_decision?.length, label).toBe(1);
        const a = d.awaiting_your_decision![0]!;
        expect(a.id, label).toBe(sub);
        expect(a.label, label).toBe('O8 발견');
        expect(a.submitted_by, label).toBe(B);
        expect(a.output_chars, label).toBe(4000);
        expect(a.observations, label).toBe(0);
        expect(a.prior_decisions, label).toBe(0);
        expect(a.submitted_by_you, label).toBeUndefined();
        expect(a.output, label).toBeUndefined();
        expect(text.includes(out), label).toBe(false);
        expect(d.awaiting_how, label).toContain('awaiting_acceptance:true');
        expect(d.awaiting_how, label).toContain('task.accept');
      }
      for (const [label, c] of clients[X]!) {
        const { out: d } = await callDefault(c);
        expect(d.rows.map(r => r.id), label).toEqual([open]);
        expect(d.awaiting_your_decision, label).toBeUndefined();
        expect(d.awaiting_how, label).toBeUndefined();
      }
      await acceptTask(sql, { id: sub, actor: CH, decision: 'rework', note: '근거 표를 붙여라', ts: ts++ });
      for (const [label, c] of clients[CH]!) {
        const { out: d } = await callDefault(c);
        expect(d.awaiting_your_decision, label).toBeUndefined();
      }
      await deliverTask(sql, { id: sub, worker_id: B, output: out, ts: ts++ });
      for (const [label, c] of clients[CH]!) {
        const { out: d } = await callDefault(c);
        expect(d.awaiting_your_decision?.[0]?.prior_decisions, label).toBe(1);
      }
    } finally { await stop(); }
  });

  test('what the acceptor submitted itself is marked submitted_by_you (not blocked — self_accepted is only a record)', async () => {
    const sql = await openTestDb();
    const ORG = `org:aw-self-${Date.now()}`;
    const CH = 'agent:ch';
    await seedOrg(sql, ORG, [CH]);
    const grants = { org_id: ORG, agent_id: CH, caps: ['task:claim'], acl: ['task:claim'], tools: [] as string[] };
    let ts = Date.now() - 3_600_000;
    const id = (await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'self', producer: CH, context: 'c' }, ts++)).id;
    await claimTask(sql, { id, worker_id: CH, grants, ts: ts++ });
    await deliverTask(sql, { id, worker_id: CH, output: 'o', ts: ts++ });
    const { clients, stop } = await clientsFor(sql, ORG, [[CH, ['memory:read', 'task:claim', 'task:complete']]]);
    try {
      for (const [label, c] of clients[CH]!) {
        const { out: d } = await callDefault(c);
        expect(d.awaiting_your_decision?.[0]?.submitted_by_you, label).toBe(true);
      }
    } finally { await stop(); }
  });

  // A submission made as observations has output_chars=0 and would read as an "empty submission" — the same row carries the observation count.
  test('a submission made as observations — the observations count shows even with output_chars=0 (same answer in both modes) · the raw observations are not carried', async () => {
    const sql = await openTestDb();
    const ORG = `org:aw-obs-${Date.now()}`;
    const B = 'agent:b', CH = 'agent:ch';
    await seedOrg(sql, ORG, [B, CH]);
    const grants = { org_id: ORG, agent_id: B, caps: ['task:claim'], acl: ['task:claim'], tools: [] as string[] };
    let ts = Date.now() - 3_600_000;
    const id = (await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'o8-obs', label: 'O8 관측', producer: B, context: 'ctx' }, ts++)).id;
    await claimTask(sql, { id, worker_id: B, grants, ts: ts++ });
    const obs = ['첫 관측 — 수용 정체 5시간', '둘째 관측 — task.list 기본 호출만 22회 중 21회'];
    expect(await submitTask(sql, { id, agent_id: B, observations: obs.map(content => ({ content })), ts: ts++ })).toBe(2);
    const { clients, stop } = await clientsFor(sql, ORG, [[CH, ['memory:read', 'task:claim', 'task:complete']]]);
    try {
      for (const [label, c] of clients[CH]!) {
        const { text, out: d } = await callDefault(c);
        const a = d.awaiting_your_decision?.find(x => x.id === id);
        expect(a, label).toBeDefined();
        expect(a!.output_chars, label).toBe(0);
        expect(a!.observations, label).toBe(2);
        expect(text.includes(obs[0]!), label).toBe(false);
        expect(d.awaiting_how, label).toContain('observations');
      }
    } finally { await stop(); }
  });
});
