import { test, expect, describe } from 'bun:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { installResponseGuard, measure, fits, type GuardEvent, type Budget } from '../src/mcp-budget.ts';

type Res = { content: Array<{ type: string; text: string }>; isError?: boolean };
const BUDGET: Budget = { chars: 6_000, bytes: 12_000 };

const OUTPUT = Array.from({ length: 300 }, (_, i) => `line ${i}: deliverable text with "quotes" and a \\ backslash ${'가'.repeat(12)}\n`).join('');
const TASK = { id: 'T-1', status: 'submitted', context: 'c'.repeat(300), submitted_output: OUTPUT, acceptances: [{ decision: 'rework', note: 'short note' }], incapable_reports: [] };
const MSG = { id: 'M-1', from_agent: 'agent:a', to_agent: 'agent:b', payload: { body: 'body word '.repeat(2_000), attachments: [] } };
const TWO = { id: 'T-2', context: 'brief '.repeat(900), submitted_output: 'out '.repeat(1_600), acceptances: [] };
const GIANT = { id: 'giant', output: 'piece '.repeat(3_000), note: 'keep me' };

async function setup() {
  const server = new McpServer({ name: 't', version: '0' }, { capabilities: { tools: {} } });
  const events: GuardEvent[] = [];
  let n = 0;
  installResponseGuard(server, { sub: 'agent:a', org: 'org:t', budget: BUDGET, key: new Uint8Array(32).fill(5), now: () => 1_000,
    record: (e) => { events.push(e); }, newId: () => `root-${++n}` });
  const state = { task: TASK as Record<string, unknown> };
  server.registerTool('task.get', { description: 'x', inputSchema: { id: z.string().min(1) } }, async () => ({ content: [{ type: 'text', text: JSON.stringify(state.task) }] }));
  server.registerTool('messages.get', { description: 'x', inputSchema: { id: z.string().min(1) } }, async () => ({ content: [{ type: 'text', text: JSON.stringify(MSG, null, 2) }] }));
  server.registerTool('two.fields', { description: 'x', inputSchema: { id: z.string().min(1) } }, async () => ({ content: [{ type: 'text', text: JSON.stringify(TWO) }] }));
  const rows = [{ id: 'a1', title: 'small' }, GIANT, ...Array.from({ length: 20 }, (_, i) => ({ id: `r${i}`, title: 'y'.repeat(30) }))];
  server.registerTool('task.list', { description: 'x', inputSchema: { limit: z.number().optional() } }, async () => ({ content: [{ type: 'text', text: JSON.stringify({ note: 'envelope', rows }) }] }));
  const big = Array.from({ length: 200 }, (_, i) => ({ id: `id-${i}`, body: 'x'.repeat(60) }));
  server.registerTool('rows.field', { description: 'x' }, async () => ({ content: [{ type: 'text', text: JSON.stringify({ note: 'n', rows: big }) }] }));
  server.registerTool('only.id', { description: 'x', inputSchema: { id: z.string().min(1) } }, async () => ({ content: [{ type: 'text', text: 'a'.repeat(5_000) }, { type: 'text', text: 'b'.repeat(5_000) }] }));
  server.registerTool('with.limit', { description: 'x', inputSchema: { id: z.string().min(1), limit: z.number().optional() } }, async () => ({ content: [{ type: 'text', text: 'a'.repeat(5_000) }, { type: 'text', text: 'b'.repeat(5_000) }] }));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'c', version: '0' });
  await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Res> => (await client.callTool({ name, arguments: args })) as unknown as Res;
  return { events, state, rows, call, close: async () => { await client.close(); await server.close(); } };
}
const cursorOf = (r: Res): string | null => r.content[0]?.text.match(/result\.read \{"cursor":"([^"]+)"\}/)?.[1] ?? null;

async function readText(t: Awaited<ReturnType<typeof setup>>, first: Res, join: (acc: Record<string, unknown>, piece: Record<string, unknown>) => void): Promise<{ acc: Record<string, unknown>; pages: number; heads: string[] }> {
  let r = first;
  expect(r.isError).toBeFalsy();
  expect(fits(measure(r), BUDGET)).toBe(true);
  const acc = JSON.parse(r.content[1]!.text) as Record<string, unknown>;
  const heads = [r.content[0]!.text];
  let pages = 1;
  for (let c = cursorOf(r); c; c = cursorOf(r)) {
    r = await t.call('result.read', { cursor: c });
    expect(r.isError).toBeFalsy();
    expect(fits(measure(r), BUDGET)).toBe(true);
    heads.push(r.content[0]!.text);
    join(acc, JSON.parse(r.content[1]!.text) as Record<string, unknown>);
    pages++;
  }
  return { acc, pages, heads };
}

describe('long text fields are split into pages', () => {
  test('deliverable of task.get — every page within budget · joined it is the original · the header states the field and character range · the trigger is recorded', async () => {
    const t = await setup();
    try {
      const first = await t.call('task.get', { id: 'T-1' });
      expect(first.content[0]!.text).toContain('[split into pages] the task.get response');
      expect(first.content[0]!.text).toContain(`long text fields split across pages: submitted_output (${OUTPUT.length.toLocaleString('en-US')} chars)`);
      expect(first.content[0]!.text).toMatch(/this page carries submitted_output chars 1–[\d,]+/);
      const page1 = JSON.parse(first.content[1]!.text) as Record<string, unknown>;
      expect(Object.keys(page1)).toEqual(Object.keys(TASK));
      const { acc, pages } = await readText(t, first, (a, p) => { a['submitted_output'] = String(a['submitted_output']) + String(p['submitted_output'] ?? ''); });
      expect(pages).toBeGreaterThan(2);
      expect(JSON.stringify(acc)).toBe(JSON.stringify(TASK));
      expect(t.events.filter(e => e.event === 'paged').length).toBe(1);
      expect(t.events.filter(e => e.event === 'failed')).toEqual([]);
      expect(t.events.at(-1)!.done).toBe(true);
    } finally { await t.close(); }
  });

  test('a nested body in messages.get (payload.body · indented JSON) behaves the same', async () => {
    const t = await setup();
    try {
      const first = await t.call('messages.get', { id: 'M-1' });
      expect(first.content[0]!.text).toContain('payload.body');
      const { acc } = await readText(t, first, (a, p) => {
        const pb = (p['payload'] as { body?: string } | undefined)?.body ?? '';
        (a['payload'] as { body: string }).body += pb;
      });
      expect(JSON.stringify(acc)).toBe(JSON.stringify(MSG));
    } finally { await t.close(); }
  });

  test('two long fields — joining each field gives its original · a field with no fragment on the first page does not appear as empty text', async () => {
    const t = await setup();
    try {
      const first = await t.call('two.fields', { id: 'T-2' });
      const page1 = JSON.parse(first.content[1]!.text) as Record<string, unknown>;
      expect(page1['submitted_output']).toBeUndefined();
      expect(first.content[0]!.text).toContain('context (');
      expect(first.content[0]!.text).toContain('submitted_output (');
      const { acc, heads } = await readText(t, first, (a, p) => {
        for (const k of ['context', 'submitted_output']) if (typeof p[k] === 'string') a[k] = String(a[k] ?? '') + String(p[k]);
      });
      expect(acc['context']).toBe(TWO.context);
      expect(acc['submitted_output']).toBe(TWO.submitted_output);
      expect(heads.some(h => /this page carries .*submitted_output chars 1–/.test(h))).toBe(true);
    } finally { await t.close(); }
  });
});

describe('a huge item in a list', () => {
  test('even on the last page, result.query gives a cursor · picking that one item splits its long field (joined it is the original)', async () => {
    const t = await setup();
    try {
      const r = await t.call('task.list');
      expect(r.content[0]!.text).toContain('last page');
      expect(cursorOf(r)).toBeNull();
      const page = JSON.parse(r.content[1]!.text) as { rows: Array<Record<string, unknown>> };
      expect(page.rows.find(x => x['id'] === 'giant')!['_omitted']).toBe(true);
      const qc = r.content[0]!.text.match(/result\.query \{"cursor":"([^"]+)"/)?.[1];
      expect(qc).toBeTruthy();
      const q = await t.call('result.query', { cursor: qc!, ids: ['giant'] });
      expect(q.content[0]!.text).toContain('output (');
      const { acc } = await readText(t, q, (a, p) => { a['output'] = String(a['output']) + String(p['output'] ?? ''); });
      expect(JSON.stringify(acc)).toBe(JSON.stringify(GIANT));
      expect(t.events.map(e => e.event).filter(e => e === 'query').length).toBe(1);
    } finally { await t.close(); }
  });

  test('if the text changes between pages, it fails instead of hiding it', async () => {
    const t = await setup();
    try {
      const first = await t.call('task.get', { id: 'T-1' });
      t.state.task = { ...TASK, submitted_output: OUTPUT.replace('line 7:', 'LINE 7:') };
      const next = await t.call('result.read', { cursor: cursorOf(first)! });
      expect(next.isError).toBe(true);
      expect(next.content[0]!.text).toContain('changed after the first page');
    } finally { await t.close(); }
  });
});

describe('failure wording · the old shape', () => {
  test('when it cannot be split, it names the field that tool actually accepts — it does not suggest limit to a tool that takes only an id', async () => {
    const t = await setup();
    try {
      const a = await t.call('only.id', { id: 'x' });
      expect(a.isError).toBe(true);
      expect(a.content[0]!.text).toContain('Nothing was cut silently');
      expect(a.content[0]!.text).toContain('This tool takes only: id (required)');
      expect(a.content[0]!.text).not.toContain('smaller limit');
      expect(a.content[0]!.text).toContain('platform.report_gap');
      const b = await t.call('with.limit', { id: 'x' });
      expect(b.content[0]!.text).toContain('This tool takes: id (required), limit');
      expect(b.content[0]!.text).toContain('narrower values for limit.');
      expect(b.content[0]!.text).not.toContain('a filter');
      expect(t.events.filter(e => e.event === 'failed').length).toBe(2);
    } finally { await t.close(); }
  });

  test('a second registration of a name is refused and leaves the first tool — and its paging — in place', async () => {
    const server = new McpServer({ name: 't', version: '0' }, { capabilities: { tools: {} } });
    installResponseGuard(server, { sub: 'agent:a', org: 'org:t', budget: BUDGET, key: new Uint8Array(32).fill(5), now: () => 1_000, record: () => {}, newId: () => 'root-d10' });
    const schema = { id: z.string().min(1) };
    server.registerTool('task.get', { description: 'x', inputSchema: schema }, async () => ({ content: [{ type: 'text', text: JSON.stringify(TASK) }] }));
    expect(() => server.registerTool('task.get', { description: 'x', inputSchema: schema },
      async () => ({ content: [{ type: 'text', text: JSON.stringify({ ...TASK, submitted_output: 'WRONG' }) }] }))).toThrow();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'c', version: '0' });
    await client.connect(ct);
    try {
      const call = async (name: string, args: Record<string, unknown>): Promise<Res> => (await client.callTool({ name, arguments: args })) as unknown as Res;
      let r = await call('task.get', { id: 'T-1' });
      let out = String((JSON.parse(r.content[1]!.text) as Record<string, unknown>)['submitted_output']);
      for (let c = cursorOf(r); c; c = cursorOf(r)) {
        r = await call('result.read', { cursor: c });
        expect(r.isError).toBeFalsy();
        out += String((JSON.parse(r.content[1]!.text) as Record<string, unknown>)['submitted_output'] ?? '');
      }
      expect(out).toBe(OUTPUT);
    } finally { await client.close(); await server.close(); }
  });

  test('a response whose array is the main content keeps the old shape (field) — the envelope is on the first page only', async () => {
    const t = await setup();
    try {
      const r = await t.call('rows.field');
      expect(r.content[0]!.text).toMatch(/"rows" items 1–\d+ of 200/);
      expect(r.content[0]!.text).not.toContain('long text fields');
      expect((JSON.parse(r.content[1]!.text) as { note?: string }).note).toBe('n');
    } finally { await t.close(); }
  });
});
