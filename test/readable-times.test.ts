import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { isTimeKey, isoOf, addIsoTimes, withIsoTimes } from '../src/readable-times.ts';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { sendMessage } from '../src/messages.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { measure, fits, responseBudget } from '../src/mcp-budget.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.UTC(2026, 9, 8, 16, 49, 10, 325);

describe('rules', () => {
  test('time keys · epoch ms detection (number or 13-digit numeric string) · UTC to the second', () => {
    for (const k of ['ts', 'created_at', 'acked_at', 'end_time', 'since', 'until', 'deadline', 'event_ts']) expect(isTimeKey(k), k).toBe(true);
    for (const k of ['count', 'limit', 'turn_count', 'open_for_hours', 'atlas', 'status']) expect(isTimeKey(k), k).toBe(false);
    expect(isoOf(T)).toBe('2026-10-08T16:49:10Z');
    expect(isoOf(String(T))).toBe('2026-10-08T16:49:10Z');
    expect(isoOf(1791478150)).toBeNull();
    expect(isoOf('1791478150325x')).toBeNull();
    expect(isoOf(null)).toBeNull();
    expect(isoOf(0)).toBeNull();
  });

  test('appended right after the time field · nested · original keys, values and order unchanged · an existing _iso and non-time keys are left alone', () => {
    const { value, added } = addIsoTimes({
      id: 'X', created_at: T, count: T, rows: [{ ts: String(T), acked_at: null }],
      meta: { decided_at: T, decided_at_iso: '손대지 마' },
    });
    expect(added).toBe(2);
    expect(Object.keys(value as object)).toEqual(['id', 'created_at', 'created_at_iso', 'count', 'rows', 'meta']);
    expect(value).toEqual({
      id: 'X', created_at: T, created_at_iso: '2026-10-08T16:49:10Z', count: T,
      rows: [{ ts: String(T), ts_iso: '2026-10-08T16:49:10Z', acked_at: null }],
      meta: { decided_at: T, decided_at_iso: '손대지 마' },
    });
  });

  test('tool result — only JSON changes · indentation shape kept · the original object as is when nothing was appended', () => {
    const prose = { content: [{ type: 'text', text: `message sent: X at ${T}` }] };
    expect(withIsoTimes(prose)).toBe(prose);
    const noTime = { content: [{ type: 'text', text: JSON.stringify({ a: 1 }, null, 2) }] };
    expect(withIsoTimes(noTime)).toBe(noTime);
    const compact = withIsoTimes({ content: [{ type: 'text', text: JSON.stringify([{ ts: T }]) }] });
    expect(compact.content[0]!.text).toBe(`[{"ts":${T},"ts_iso":"2026-10-08T16:49:10Z"}]`);
    const pretty = withIsoTimes({ content: [{ type: 'text', text: JSON.stringify({ ts: T }, null, 2) }], isError: false });
    expect(pretty.content[0]!.text).toBe(JSON.stringify({ ts: T, ts_iso: '2026-10-08T16:49:10Z' }, null, 2));
    expect(pretty.isError).toBe(false);
  });
});

describe('MCP tool responses', () => {
  test('both modes apply to every tool (registration point) — _iso on messages.inbox · messages.sent · meeting.list, prose responses unchanged', async () => {
    const sql = await openTestDb();
    const ORG = `org:iso-${Date.now()}`;
    const ME = 'agent:me', PEER = 'agent:peer';
    await seedOrg(sql, ORG, [ME, PEER]);
    const ts = Date.now() - 60_000;
    await sendMessage(sql, { from_agent: PEER, to_agent: ME, speech_act: 'REQUEST', subject: '받은 것', scope: 'work', org_id: ORG, ts });
    await sendMessage(sql, { from_agent: ME, to_agent: PEER, speech_act: 'INFORM', subject: '보낸 것', scope: 'work', org_id: ORG, ts: ts + 1 });

    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const token = (await issueToken(sql, { sub: ME, caps: ['messages:read', 'messages:send', 'meeting:convene', 'memory:read'], org: ORG, privateKey })).token;
    const clients: Client[] = [];
    try {
      for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: ORG }], ['direct', { sql, apiToken: token, userId: ORG, publicKey }]] as const) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'iso', version: '0' });
        await client.connect(ct); clients.push(client);
        const text = async (name: string, args: Record<string, unknown> = {}) =>
          ((await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }).content[0]!.text;

        const inboxRows = (JSON.parse(await text('messages.inbox')) as { rows: Array<{ ts: number; ts_iso?: string }> }).rows;
        expect(inboxRows.length, label).toBe(1);
        expect(inboxRows[0]!.ts, label).toBe(ts);
        expect(inboxRows[0]!.ts_iso, label).toBe(new Date(ts).toISOString().replace(/\.\d{3}Z$/, 'Z'));

        // find that message instead of rows[0] — messages.send of the earlier mode makes a more recent row.
        const sent = JSON.parse(await text('messages.sent')) as { rows: Array<{ ts: number; ts_iso?: string }> };
        const mine = sent.rows.find(x => Number(x.ts) === ts + 1);
        expect(mine?.ts_iso, label).toBe(new Date(ts + 1).toISOString().replace(/\.\d{3}Z$/, 'Z'));

        const opened = JSON.parse(await text('meeting.open', { topic: `iso ${label}`, kind: 'sync' })) as { id?: string };
        expect(typeof opened.id, label).toBe('string');
        const ml = JSON.parse(await text('meeting.list')) as { meetings: Array<{ id: string; created_at: number; created_at_iso?: string }> };
        const m = ml.meetings.find(x => x.id === opened.id)!;
        expect(m.created_at_iso, label).toBe(new Date(m.created_at).toISOString().replace(/\.\d{3}Z$/, 'Z'));

        expect(await text('messages.send', { to_agent: PEER, speech_act: 'INFORM', subject: 'x', scope: 'work' }), label).toMatch(/^message sent: \S+ — stored: subject yes · body 0 chars · 0 cited belief\(s\) · cc 0$/);
      }
    } finally {
      for (const c of clients) await c.close();
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});

// the appending wrapper must be installed after the response budget guard — placed before it, the guard builds pages from the size before appending and the pages exceed the limit.
describe('order relative to the response budget guard', () => {
  test('messages.sent split under a small budget — every page within the limit · _iso on the rows of every page · reading on collects everything (both modes)', async () => {
    const sql = await openTestDb();
    const ORG = `org:iso-guard-${Date.now()}`;
    const ME = 'agent:me', PEER = 'agent:peer';
    await seedOrg(sql, ORG, [ME, PEER]);
    const N = 40;
    const t0 = Date.now() - 3_600_000;
    for (let i = 0; i < N; i++) {
      await sendMessage(sql, { from_agent: ME, to_agent: PEER, speech_act: 'INFORM', subject: `보낸 것 ${i} ${'x'.repeat(60)}`, scope: 'work', org_id: ORG, ts: t0 + i * 1000 });
    }
    // set the budget so the header (two cursors ≈1.5K) does not eat the whole page — at the minimum budget (2,000) even a 300-character item leaves room for little else.
    process.env['SEDEON_MCP_BUDGET_CHARS'] = '6000';
    process.env['SEDEON_MCP_BUDGET_BYTES'] = '12000';
    const budget = responseBudget();
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const token = (await issueToken(sql, { sub: ME, caps: ['messages:read', 'messages:send'], org: ORG, privateKey })).token;
    const clients: Client[] = [];
    type Res = { content: Array<{ text: string }>; isError?: boolean };
    try {
      for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: ORG }], ['direct', { sql, apiToken: token, userId: ORG, publicKey }]] as const) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'iso-guard', version: '0' });
        await client.connect(ct); clients.push(client);
        const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as unknown as Res;
        const cursorOf = (r: Res): string | null => r.content[0]?.text.match(/result\.read \{"cursor":"([^"]+)"\}/)?.[1] ?? null;
        let r = await call('messages.sent', { limit: N });
        expect(r.content[0]!.text.startsWith('[split into pages]'), label).toBe(true);
        const seen: Array<{ ts: number; ts_iso?: string }> = [];
        let pages = 0;
        for (;;) {
          pages++;
          expect(r.isError, label).toBeFalsy();
          expect(fits(measure(r), budget), `${label} page ${pages} is within the limit`).toBe(true);
          const rows = (JSON.parse(r.content[1]!.text) as { rows: Array<{ ts: number; ts_iso?: string }> }).rows;
          expect(rows.length, label).toBeGreaterThan(0);
          expect(rows.some(x => '_omitted' in x), `${label} page ${pages}: no omitted items (premise)`).toBe(false);
          for (const x of rows) expect(x.ts_iso, `${label} page ${pages}`).toBe(new Date(Number(x.ts)).toISOString().replace(/\.\d{3}Z$/, 'Z'));
          seen.push(...rows);
          const cur = cursorOf(r);
          if (!cur) break;
          r = await call('result.read', { cursor: cur });
        }
        expect(pages, label).toBeGreaterThan(1);
        expect(new Set(seen.map(x => Number(x.ts))).size, label).toBe(N);
      }
    } finally {
      for (const c of clients) await c.close();
      await handle.stop();
      delete process.env['SEDEON_API_REQUIRE_TOKEN']; delete process.env['SEDEON_MCP_BUDGET_CHARS']; delete process.env['SEDEON_MCP_BUDGET_BYTES'];
    }
  });

  // an ordering error shows only in a response that is under the budget before appending and over it after — a page fills only about 70% of the budget, so slightly larger is still within the limit.
  test('threshold band — a response under budget before appending and over it after is split (the guard measures after appending)', async () => {
    const sql = await openTestDb();
    const ORG = `org:iso-band-${Date.now()}`;
    const ME = 'agent:me', PEER = 'agent:peer';
    await seedOrg(sql, ORG, [ME, PEER]);
    const N = 16;
    const t0 = Date.now() - 3_600_000;
    for (let i = 0; i < N; i++) {
      await sendMessage(sql, { from_agent: ME, to_agent: PEER, speech_act: 'INFORM', subject: `띠 ${i} ${'y'.repeat(60)}`, scope: 'work', org_id: ORG, ts: t0 + i * 1000 });
    }
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const token = (await issueToken(sql, { sub: ME, caps: ['messages:read', 'messages:send'], org: ORG, privateKey })).token;
    const clients: Client[] = [];
    type Res = { content: Array<{ type: string; text: string }>; isError?: boolean };
    const stripIso = (v: unknown): unknown => Array.isArray(v) ? v.map(stripIso)
      : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !k.endsWith('_iso')).map(([k, x]) => [k, stripIso(x)])) : v;
    const connect = async (opts: Parameters<typeof buildMcpServer>[0]) => {
      const server = await buildMcpServer(opts);
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await server.connect(st);
      const client = new Client({ name: 'iso-band', version: '0' });
      await client.connect(ct); clients.push(client);
      return async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as unknown as Res;
    };
    try {
      for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: ORG }], ['direct', { sql, apiToken: token, userId: ORG, publicKey }]] as const) {
        const full = await (await connect(opts))('messages.sent', { limit: N });
        expect(full.content[0]!.text.startsWith('['), label).toBe(false);
        const after = measure(full).chars;
        const t = full.content[0]!.text;
        const before = measure({ ...full, content: [{ ...full.content[0]!, text: JSON.stringify(stripIso(JSON.parse(t)), null, t.includes('\n') ? 2 : undefined) }] }).chars;
        expect(after - before, `${label}: grows by what was appended`).toBeGreaterThan(N * 20);
        const band = Math.floor((before + after) / 2);
        expect(band, label).toBeGreaterThanOrEqual(2_000);
        process.env['SEDEON_MCP_BUDGET_CHARS'] = String(band);
        const r = await (await connect(opts))('messages.sent', { limit: N });
        delete process.env['SEDEON_MCP_BUDGET_CHARS'];
        expect(r.content[0]!.text.startsWith('[split into pages]'), `${label}: after appending (${after}) > budget (${band}) > before appending (${before}) — must be split`).toBe(true);
        expect(fits(measure(r), { ...responseBudget(), chars: band }), label).toBe(true);
      }
    } finally {
      for (const c of clients) await c.close();
      await handle.stop();
      delete process.env['SEDEON_API_REQUIRE_TOKEN']; delete process.env['SEDEON_MCP_BUDGET_CHARS'];
    }
  });
});
