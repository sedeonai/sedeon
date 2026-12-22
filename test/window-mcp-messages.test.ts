import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, now, type DB } from '../src/db.ts';
import { sendMessage, inboxNote, sentNote, INBOX_ORDER_TEXT } from '../src/messages.ts';
import { setObjective } from '../src/okr.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import type { ListWindow } from '../src/list-window.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';

type R = { content: Array<{ text: string }>; isError?: boolean };
const SAVED = { req: process.env['SEDEON_API_REQUIRE_TOKEN'] };
afterAll(async () => {
  if (SAVED.req === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = SAVED.req;
  await closeTestDb();
});

async function modes(sql: DB, org: string, sub: string, caps: string[]) {
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const { privateKey, publicKey } = await generateTestKeyPair();
  const { handle, base } = await startTestServer(sql, publicKey);
  const token = (await issueToken(sql, { sub, caps, org, privateKey })).token;
  const clients: Array<[string, Client]> = [];
  for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: org }], ['direct', { sql, apiToken: token, userId: org, publicKey }]] as const) {
    const server = await buildMcpServer(opts);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: `wmcp-${label}`, version: '0' });
    await c.connect(ct);
    clients.push([label, c]);
  }
  return { clients, stop: async () => { for (const [, c] of clients) await c.close(); await handle.stop(); } };
}
const call = async (c: Client, name: string, args: Record<string, unknown> = {}): Promise<R> => (await c.callTool({ name, arguments: args })) as R;
const json = <T>(r: R): T => JSON.parse(r.content[0]!.text) as T;

describe('messages.inbox — how many of how many · latest time of the unseen · to/cc', () => {
  test('of 25 open (21 to + 4 cc), default 20 — window · note · role · order newest · same lines in both modes', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp1';
    const ME = 'agent:me', PEER = 'agent:peer', BOSS = 'user:boss';
    await seedOrg(sql, ORG, [ME, PEER, BOSS]);
    const t0 = now() - 1_000_000;
    const to: string[] = [];
    for (let i = 0; i < 21; i++) to.push(await sendMessage(sql, { from_agent: PEER, to_agent: ME, speech_act: 'INFORM', subject: `to-${i}`, scope: 'work', org_id: ORG, ts: t0 + i * 10 }));
    const cc: string[] = [];
    for (let i = 0; i < 4; i++) cc.push(await sendMessage(sql, { from_agent: BOSS, to_agent: PEER, cc_agents: [ME], speech_act: 'INFORM', subject: `cc-${i}`, scope: 'work', org_id: ORG, ts: t0 + 1000 + i * 10 }));
    type Inbox = { note: string; window: ListWindow; newest_omitted_ts: number | null; pinned?: number; rows: Array<{ id: string; role: string; to_agent: string }> };
    const { clients, stop } = await modes(sql, ORG, ME, ['messages:read', 'messages:send']);
    const notes: Record<string, string[]> = {};
    try {
      for (const [label, c] of clients) {
        const d = json<Inbox>(await call(c, 'messages.inbox'));
        expect(d.window, label).toEqual({ shown: 20, total: 25, omitted: 5, more: true, limit: 20, order: INBOX_ORDER_TEXT.oldest });
        expect(d.rows.map(r => r.id), label).toEqual(to.slice(0, 20));
        expect(d.newest_omitted_ts, label).toBe(t0 + 1030);
        expect(d.pinned, label).toBe(0);
        expect(d.note, label).toBe(inboxNote(d.window, t0 + 1030, 'mcp'));
        expect(d.note, label).toContain('showing 20 of 25 open messages');
        expect(d.rows.every(r => r.role === 'to' && r.to_agent === ME), label).toBe(true);
        const n = json<Inbox>(await call(c, 'messages.inbox', { order: 'newest', limit: 5 }));
        expect(n.rows.map(r => r.id), label).toEqual([cc[3]!, cc[2]!, cc[1]!, cc[0]!, to[20]!]);
        expect(n.rows.map(r => r.role), label).toEqual(['cc', 'cc', 'cc', 'cc', 'to']);
        expect(n.rows[0]!.to_agent, label).toBe(PEER);
        expect(n.window.order, label).toBe(INBOX_ORDER_TEXT.newest);
        expect(n.newest_omitted_ts, label).toBe(t0 + 190);
        notes[label] = [d.note, n.note];
      }
      expect(notes['api']).toEqual(notes['direct']);
    } finally { await stop(); }
  });

  test('the tool description states order · default · maximum · unseen count', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp1d';
    await seedOrg(sql, ORG, ['agent:me']);
    const { clients, stop } = await modes(sql, ORG, 'agent:me', ['messages:read']);
    try {
      const tools = (await clients[1]![1].listTools()).tools as Array<{ name: string; description?: string; inputSchema: { properties?: Record<string, unknown> } }>;
      const t = tools.find(x => x.name === 'messages.inbox')!;
      expect(t.description).toContain(INBOX_ORDER_TEXT.oldest);
      expect(t.description).toContain('default 20, max 100');
      expect(t.description).toContain('not shown');
      expect(t.description).toContain("role 'to'");
      expect(Object.keys(t.inputSchema.properties ?? {})).toContain('order');
    } finally { await stop(); }
  });
});

describe('messages.sent — before cursor', () => {
  test('25 sent — through to the end 10 at a time by before · window · more is one English line · same lines in both modes', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp2';
    const ME = 'agent:me', PEER = 'agent:peer';
    await seedOrg(sql, ORG, [ME, PEER]);
    const t0 = now() - 1_000_000;
    const sent: string[] = [];
    for (let i = 0; i < 25; i++) sent.push(await sendMessage(sql, { from_agent: ME, to_agent: PEER, speech_act: 'INFORM', subject: `s-${i}`, scope: 'work', org_id: ORG, ts: t0 + i * 10 }));
    const newest = [...sent].reverse();
    type Sent = { note: string; window: ListWindow; next_before: string | null; more?: string; rows: Array<{ id: string }> };
    const { clients, stop } = await modes(sql, ORG, ME, ['messages:read', 'messages:send']);
    const notes: Record<string, string[]> = {};
    try {
      for (const [label, c] of clients) {
        const p1 = json<Sent>(await call(c, 'messages.sent', { limit: 10 }));
        expect(p1.rows.map(r => r.id), label).toEqual(newest.slice(0, 10));
        expect(p1.window, label).toEqual({ shown: 10, total: null, omitted: null, more: true, limit: 10, order: 'newest first' });
        expect(p1.next_before, label).toBe(newest[9]!);
        expect(p1.note, label).toBe(sentNote(p1.window, newest[9]!, 'mcp'));
        expect(p1.more, label).toBe(p1.note);
        expect(p1.note, label).toContain(`before:'${newest[9]}'`);
        const p2 = json<Sent>(await call(c, 'messages.sent', { limit: 10, before: p1.next_before }));
        expect(p2.rows.map(r => r.id), label).toEqual(newest.slice(10, 20));
        const p3 = json<Sent>(await call(c, 'messages.sent', { limit: 10, before: p2.next_before }));
        expect(p3.rows.map(r => r.id), label).toEqual(newest.slice(20));
        expect(p3.window.more, label).toBe(false);
        expect(p3.next_before, label).toBeNull();
        expect(p3.more, label).toBeUndefined();
        expect(p3.note, label).toBe('5 sent messages (all shown · newest first)');
        notes[label] = [p1.note, p2.note, p3.note];
      }
      expect(notes['api']).toEqual(notes['direct']);
    } finally { await stop(); }
  });
});

describe('api mode errors — the error sentence of the server is not cut', () => {
  test('task.create OBJECTIVE with no objective_id → the active objective list in full (same sentence as direct)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wmcp3';
    const ME = 'agent:me';
    await seedOrg(sql, ORG, [ME]);
    const titles: string[] = [];
    for (let i = 0; i < 4; i++) {
      const title = `Objective number ${i} — ${'a long descriptive title '.repeat(3)}`;
      titles.push(title);
      await setObjective(sql, { org_id: ORG, objective_ref: `O${i + 1}`, title, status: 'active' });
    }
    const { clients, stop } = await modes(sql, ORG, ME, ['task:create']);
    const texts: Record<string, string> = {};
    try {
      for (const [label, c] of clients) {
        const r = await call(c, 'task.create', { ref: 'wmcp3', about: [], execution_purpose: 'OBJECTIVE' });
        expect(r.isError, label).toBe(true);
        texts[label] = r.content[0]!.text;
        expect(texts[label], label).toContain(titles[3]!);
        expect(texts[label]!.length, label).toBeGreaterThan(300);
      }
      expect(texts['api']).toMatch(/^POST \/api\/tasks → 400: objective_id required/);
      expect(texts['api']).not.toContain('{"error"');
      expect(texts['api']!.replace(/^POST \/api\/tasks → 400: /, '')).toBe(texts['direct']!);
    } finally { await stop(); }
  });
});
