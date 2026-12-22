import { test, expect, describe } from 'bun:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { installResponseGuard, measure, fits, splitUnits, verifyCursor, type GuardEvent, type Budget } from '../src/mcp-budget.ts';

type Res = { content: Array<{ type: string; text: string }>; isError?: boolean };
const BUDGET: Budget = { chars: 6_000, bytes: 12_000 };
const KEY = new Uint8Array(32).fill(7);

const item = (i: number) => ({ id: `id-${String(i).padStart(4, '0')}`, title: `항목 ${i} — 한국어 본문이 섞인 제목`, body: 'x'.repeat(40 + (i % 7) * 13) });

async function setup(opts: { sub?: string; org?: string | null; key?: Uint8Array; now?: () => number; state?: { items: Array<Record<string, unknown>> } } = {}) {
  const server = new McpServer({ name: 't', version: '0' }, { capabilities: { tools: {} } });
  const events: GuardEvent[] = [];
  let n = 0;
  const guard = installResponseGuard(server, { sub: opts.sub ?? 'agent:a', org: opts.org === undefined ? 'org:t' : opts.org, budget: BUDGET,
    key: opts.key ?? KEY, now: opts.now ?? (() => 1_000), record: (e) => { events.push(e); }, newId: () => `root-${++n}` });
  const items = Array.from({ length: 220 }, (_, i) => item(i));
  const state = opts.state ?? { items };
  server.registerTool('small', { description: 'small', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: '{"ok":true}' }] }));
  server.registerTool('big.array', { description: 'array', inputSchema: { tag: z.string().optional() } }, async () => ({ content: [{ type: 'text', text: JSON.stringify(state.items) }] }));
  server.registerTool('big.field', { description: 'field' }, async () => ({ content: [{ type: 'text', text: JSON.stringify({ note: '봉투는 첫 쪽에만', rows: state.items, more: false }) }] }));
  server.registerTool('big.text', { description: 'text', inputSchema: {} }, async () => ({ content: [{ type: 'text', text:
    Array.from({ length: 400 }, (_, i) => `## 줄 ${i}\n` + (i % 50 === 0 ? 'w'.repeat(4_000) + ' 긴 줄의 끝\n' : `본문 ${'가'.repeat(30)} ${i}\n`)).join('') }] }));
  server.registerTool('big.noarray', { description: 'noarray', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: JSON.stringify(Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, 'y'.repeat(150)]))) }] }));
  server.registerTool('big.giant', { description: 'giant', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: JSON.stringify([
    item(1), { id: 'giant', huge: 'z'.repeat(9_000), small: 'keep me' }, ...Array.from({ length: 80 }, (_, i) => item(i + 2))]) }] }));
  server.registerTool('big.noid', { description: 'noid', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: JSON.stringify(state.items.map(({ id: _id, ...rest }) => rest)) }] }));
  server.registerTool('big.error', { description: 'error', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'E'.repeat(30_000) }], isError: true }));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'c', version: '0' });
  await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Res> => (await client.callTool({ name, arguments: args })) as unknown as Res;
  return { server, client, guard, events, state, items, call, close: async () => { await client.close(); await server.close(); } };
}
const cursorOf = (r: Res): string | null => r.content[0]?.text.match(/result\.read \{"cursor":"([^"]+)"\}/)?.[1] ?? null;

describe('response budget guard', () => {
  test('a small response is left alone · every page fits the budget · concatenating the arrays gives the original (lossless round trip) · the record is chained', async () => {
    const t = await setup();
    try {
      const small = await t.call('small');
      expect(small.content).toEqual([{ type: 'text', text: '{"ok":true}' }]);
      expect(t.events).toEqual([]);

      const got: Array<{ id: string }> = [];
      let r = await t.call('big.array', { tag: 'x' });
      expect(r.content[0]!.text).toContain('[split into pages] the big.array response');
      expect(r.content[0]!.text).toMatch(/items 1–\d+ of 220/);
      let pages = 0;
      for (;;) {
        pages++;
        expect(fits(measure(r), BUDGET)).toBe(true);
        expect(r.isError).toBeFalsy();
        got.push(...(JSON.parse(r.content[1]!.text) as Array<{ id: string }>));
        const c = cursorOf(r);
        if (!c) { expect(r.content[0]!.text).toContain('last page'); break; }
        r = await t.call('result.read', { cursor: c });
      }
      expect(pages).toBeGreaterThan(2);
      expect(got.map(x => x.id)).toEqual(t.items.map(x => x.id));
      expect(JSON.stringify(got)).toBe(JSON.stringify(t.items));
      const paged = t.events.filter(e => e.event === 'paged');
      expect(paged.length).toBe(1);
      expect(paged[0]!.chars).toBeGreaterThan(BUDGET.chars);
      const reads = t.events.filter(e => e.event === 'read');
      expect(reads.length).toBe(pages - 1);
      expect(new Set(t.events.map(e => e.root_id))).toEqual(new Set([paged[0]!.root_id]));
      expect(reads.at(-1)!.done).toBe(true);
      expect(reads.map(e => e.page)).toEqual(Array.from({ length: pages - 1 }, (_, i) => i + 2));
    } finally { await t.close(); }
  });

  test('field shape: the envelope only on the first page · names the array · concatenating gives the original', async () => {
    const t = await setup();
    try {
      let r = await t.call('big.field');
      expect(r.content[0]!.text).toMatch(/"rows" items 1–\d+ of 220/);
      const first = JSON.parse(r.content[1]!.text) as { note?: string; more?: boolean; rows: Array<{ id: string }> };
      expect(first.note).toBe('봉투는 첫 쪽에만');
      expect(first.more).toBe(false);
      const ids = first.rows.map(x => x.id);
      for (let c = cursorOf(r); c; c = cursorOf(r)) {
        r = await t.call('result.read', { cursor: c });
        const page = JSON.parse(r.content[1]!.text) as { note?: string; rows: Array<{ id: string }> };
        expect(page.note).toBeUndefined();
        ids.push(...page.rows.map(x => x.id));
        expect(fits(measure(r), BUDGET)).toBe(true);
      }
      expect(ids).toEqual(t.items.map(x => x.id));
    } finally { await t.close(); }
  });

  test('text: by line (a long line at whitespace boundaries) · concatenating gives the raw text', async () => {
    const t = await setup();
    try {
      let r = await t.call('big.text');
      let text = r.content[1]!.text;
      for (let c = cursorOf(r); c; c = cursorOf(r)) {
        r = await t.call('result.read', { cursor: c });
        expect(fits(measure(r), BUDGET)).toBe(true);
        text += r.content[1]!.text;
      }
      const expected = Array.from({ length: 400 }, (_, i) => `## 줄 ${i}\n` + (i % 50 === 0 ? 'w'.repeat(4_000) + ' 긴 줄의 끝\n' : `본문 ${'가'.repeat(30)} ${i}\n`)).join('');
      expect(text).toBe(expected);
    } finally { await t.close(); }
  });

  test('splitUnits: joining gives the raw text · each piece is at or under the cap · whitespace boundaries first', () => {
    const s = `짧은 줄\n${'단어 '.repeat(3_000)}\n${'q'.repeat(2_500)}\n끝`;
    const u = splitUnits(s, 1_000);
    expect(u.join('')).toBe(s);
    expect(Math.max(...u.map(x => x.length))).toBeLessThanOrEqual(1_000);
    expect(u.filter(x => x.startsWith('단어') || x.startsWith(' ')).length).toBeGreaterThan(3);
  });

  test('when it cannot split, an explicit failure (no silent truncation) · it is recorded', async () => {
    const t = await setup();
    try {
      const r = await t.call('big.noarray');
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toContain('cannot be split while keeping its structure');
      expect(r.content[0]!.text).toContain('Nothing was cut silently');
      expect(r.content[0]!.text).not.toContain('y'.repeat(100));
      expect(t.events.map(e => e.event)).toEqual(['failed']);
      const e = await t.call('big.error');
      expect(e.isError).toBe(true);
      expect(e.content[0]!.text).toContain('the rest was cut');
      expect(fits(measure(e), BUDGET)).toBe(true);
    } finally { await t.close(); }
  });

  test('an item larger than the budget leaves only a placeholder (_omitted) and the rest continues · result.query picks fields to read', async () => {
    const t = await setup();
    try {
      const r = await t.call('big.giant');
      expect(r.content[0]!.text).toContain('_omitted');
      const page = JSON.parse(r.content[1]!.text) as Array<Record<string, unknown>>;
      const g = page.find(x => x['id'] === 'giant')!;
      expect(g['_omitted']).toBe(true);
      expect(g['huge']).toBeUndefined();
      expect(fits(measure(r), BUDGET)).toBe(true);
      const q = await t.call('result.query', { cursor: cursorOf(r)!, ids: ['giant'], fields: ['small'] });
      expect(JSON.parse(q.content[0]!.text)).toEqual([{ id: 'giant', small: 'keep me' }]);
      expect(t.events.map(e => e.event)).toEqual(['paged', 'query']);
    } finally { await t.close(); }
  });

  test('result.query: select by ids · calling with no selection is refused', async () => {
    const t = await setup();
    try {
      const r = await t.call('big.array');
      const c = cursorOf(r)!;
      const q = await t.call('result.query', { cursor: c, ids: ['id-0003', 'id-0200'] });
      expect((JSON.parse(q.content[0]!.text) as Array<{ id: string }>).map(x => x.id)).toEqual(['id-0003', 'id-0200']);
      const none = await t.call('result.query', { cursor: c });
      expect(none.isError).toBe(true);
    } finally { await t.close(); }
  });

  test('a cursor is not authority — a tampered cursor, another session (another secret), another identity, expiry and an unknown tool are all refused', async () => {
    let clock = 1_000;
    const a = await setup({ now: () => clock });
    const other = await setup({ key: new Uint8Array(32).fill(9) });
    const otherSub = await setup({ sub: 'agent:b' });
    const otherOrg = await setup({ org: 'org:else' });
    try {
      const c = cursorOf(await a.call('big.array'))!;
      const [body, mac] = c.split('.');
      const p = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8')) as Record<string, unknown>;
      const forged = `${Buffer.from(JSON.stringify({ ...p, p: 0, a: { tag: 'evil' } })).toString('base64url')}.${mac}`;
      for (const [label, r] of [
        ['tampered', await a.call('result.read', { cursor: forged })],
        ['different session', await other.call('result.read', { cursor: c })],
        ['different identity', await otherSub.call('result.read', { cursor: c })],
        ['different organization', await otherOrg.call('result.read', { cursor: c })],
        ['garbage', await a.call('result.read', { cursor: 'not-a-cursor' })],
      ] as const) {
        expect(r.isError, label).toBe(true);
      }
      expect((await otherSub.call('result.read', { cursor: c })).content[0]!.text).toContain('different identity');
      clock += 3_600_001;
      const expired = await a.call('result.read', { cursor: c });
      expect(expired.isError).toBe(true);
      expect(expired.content[0]!.text).toContain('expired');
      expect(verifyCursor(c, KEY, 1_000).ok).toBe(true);
    } finally { await a.close(); await other.close(); await otherSub.close(); await otherOrg.close(); }
  });

  test('change between pages — items appended later continue without gaps · it says so when the anchor item disappears · it flags a change in the earlier part', async () => {
    const state = { items: Array.from({ length: 220 }, (_, i) => item(i)) as Array<Record<string, unknown>> };
    const t = await setup({ state });
    try {
      let r = await t.call('big.array');
      const ids = (JSON.parse(r.content[1]!.text) as Array<{ id: string }>).map(x => x.id);
      state.items.push(item(9001), item(9002));
      for (let c = cursorOf(r); c; c = cursorOf(r)) { r = await t.call('result.read', { cursor: c }); ids.push(...(JSON.parse(r.content[1]!.text) as Array<{ id: string }>).map(x => x.id)); }
      expect(ids.length).toBe(222);
      expect(new Set(ids).size).toBe(222);
      expect(r.content[0]!.text).not.toContain('the start of the list changed');
      r = await t.call('big.array');
      const last = (JSON.parse(r.content[1]!.text) as Array<{ id: string }>).at(-1)!.id;
      state.items = state.items.filter(x => x['id'] !== last);
      const gone = await t.call('result.read', { cursor: cursorOf(r)! });
      expect(gone.isError).toBe(true);
      expect(gone.content[0]!.text).toContain('is gone from the list');
      r = await t.call('big.array');
      state.items = state.items.slice(1);
      const changed = await t.call('result.read', { cursor: cursorOf(r)! });
      expect(changed.isError).toBeFalsy();
      expect(changed.content[0]!.text).toContain('the start of the list changed after the first page');
      r = await t.call('big.noid');
      state.items = [item(7777), ...state.items];
      const noid = await t.call('result.read', { cursor: cursorOf(r)! });
      expect(noid.isError).toBe(true);
      expect(noid.content[0]!.text).toContain('list changed after the first page — paging by position is not possible');
    } finally { await t.close(); }
  });

  test('invariant: tools that pass the wrapper are all registered tools (including result.read and query)', async () => {
    const t = await setup();
    try {
      const registered = Object.keys((t.server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
      expect(new Set(registered)).toEqual(t.guard.guarded);
      const listed = (await t.client.listTools()).tools.map(x => x.name);
      expect(listed).toContain('result.read');
      expect(listed).toContain('result.query');
    } finally { await t.close(); }
  });
});
