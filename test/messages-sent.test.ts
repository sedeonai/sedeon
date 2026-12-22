import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { sendMessage, ackMessage, sentMessages } from '../src/messages.ts';
import { measure, fits, responseBudget } from '../src/mcp-budget.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

type Sent = { id: string; to_agent: string; subject: string; acked_at: number | null; replies: Array<{ id: string; from_agent: string }>; payload_full_chars?: number };

describe('messages.sent', () => {
  test('only sent items, newest first, ack status, replies, to_agent filter, both modes give the same answer, REST is self only', async () => {
    const sql = await openTestDb();
    const ORG = `org:sent-${Date.now()}`;
    const ME = 'agent:me', BOSS = 'user:boss', PEER = 'agent:peer';
    await seedOrg(sql, ORG, [ME, BOSS, PEER]);
    const t0 = Date.now();
    const r1 = await sendMessage(sql, { from_agent: ME, to_agent: BOSS, speech_act: 'REQUEST', subject: 'metric 판정 요청 #1', payload: { body: 'x'.repeat(2000) }, scope: 'work', org_id: ORG, ts: t0 });
    const r2 = await sendMessage(sql, { from_agent: ME, to_agent: PEER, speech_act: 'INFORM', subject: '공유', scope: 'work', org_id: ORG, ts: t0 + 1 });
    const r3 = await sendMessage(sql, { from_agent: ME, to_agent: BOSS, speech_act: 'REQUEST', subject: 'metric 판정 요청 #2', scope: 'work', org_id: ORG, ts: t0 + 2 });
    await sendMessage(sql, { from_agent: PEER, to_agent: ME, speech_act: 'INFORM', subject: '받은 것', scope: 'work', org_id: ORG, ts: t0 + 3 });
    await ackMessage(sql, { message_id: r1, actor: BOSS });
    const reply = await sendMessage(sql, { from_agent: BOSS, to_agent: ME, speech_act: 'INFORM', subject: 'Re: 판정', reply_to: r1, scope: 'work', org_id: ORG, ts: t0 + 4 });
    // Replies I do not take part in are not included — they would leak other people's message subjects.
    await sendMessage(sql, { from_agent: BOSS, to_agent: PEER, speech_act: 'INFORM', subject: '비공개 곁가지', reply_to: r1, scope: 'work', org_id: ORG, ts: t0 + 5 });

    const fn = await sentMessages(sql, { agent_id: ME });
    expect(fn.map(r => r.id)).toEqual([r3, r2, r1]);
    expect(fn.find(r => r.id === r3)!.acked_at).toBeNull();
    expect(fn.find(r => r.id === r1)!.acked_at).not.toBeNull();
    expect(fn.find(r => r.id === r1)!.replies.map(x => x.id)).toEqual([reply]);
    expect((await sentMessages(sql, { agent_id: ME, to_agent: BOSS })).map(r => r.id)).toEqual([r3, r1]);
    expect((await sentMessages(sql, { agent_id: ME, limit: 1 })).map(r => r.id)).toEqual([r3]);

    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const token = (await issueToken(sql, { sub: ME, caps: ['messages:read', 'messages:send'], org: ORG, privateKey })).token;
    const clients: Client[] = [];
    try {
      const peerTok = (await issueToken(sql, { sub: PEER, caps: ['messages:read'], org: ORG, privateKey })).token;
      const peerRows = (await (await fetch(`${base}/api/outbox`, { headers: { authorization: `Bearer ${peerTok}` } })).json() as { rows: Sent[] }).rows;
      expect(peerRows.every(r => r.id !== r1 && r.id !== r3)).toBe(true);
      const noCap = (await issueToken(sql, { sub: ME, caps: ['memory:read'], org: ORG, privateKey })).token;
      expect((await fetch(`${base}/api/outbox`, { headers: { authorization: `Bearer ${noCap}` } })).status).toBe(403);

      for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: ORG }], ['direct', { sql, apiToken: token, userId: ORG, publicKey }]] as const) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'sent', version: '0' });
        await client.connect(ct); clients.push(client);
        const raw = async (args: Record<string, unknown>) => ((await client.callTool({ name: 'messages.sent', arguments: args })) as { content: Array<{ text: string }> }).content[0]!.text;
        const call = async (args: Record<string, unknown>) => (JSON.parse(await raw(args)) as { rows: Sent[] }).rows;

        const all = await call({});
        expect(all.map(r => r.id), label).toEqual([r3, r2, r1]);
        expect(all.find(r => r.id === r1)!.replies.map(x => x.from_agent), label).toEqual([BOSS]);
        expect(all.find(r => r.id === r3)!.acked_at, label).toBeNull();
        expect(all.find(r => r.id === r1)!.payload_full_chars, label).toBeGreaterThan(240);
        expect((await call({ to_agent: BOSS })).map(r => r.id), label).toEqual([r3, r1]);
        const one = JSON.parse(await raw({ limit: 1 })) as { rows: Sent[]; more?: string };
        expect(one.rows.length, label).toBe(1);
        expect(one.more, label).toBeDefined();
      }
    } finally {
      for (const c of clients) await c.close();
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });

  // Response size cap — rows stay small (data for 50 rows totals under 30K); a default call returns one page and following it yields all 50.
  test('the default is one page; with the maximum limit (50) and long bodies it is split into pages and following them yields all 50 (data within 30K); limit cannot exceed 50', async () => {
    const sql = await openTestDb();
    const ORG = `org:sent-size-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:me', 'user:boss', 'agent:c1', 'agent:c2']);
    for (let i = 0; i < 60; i++) await sendMessage(sql, { from_agent: 'agent:me', to_agent: 'user:boss', cc_agents: ['agent:c1', 'agent:c2'], speech_act: 'REQUEST', subject: `요청 ${i} — `.padEnd(80, '가'), payload: { body: '본문 '.repeat(1000) }, scope: 'work', org_id: ORG, ts: Date.now() + i });
    const { privateKey, publicKey } = await generateTestKeyPair();
    const token = (await issueToken(sql, { sub: 'agent:me', caps: ['messages:read'], org: ORG, privateKey })).token;
    const server = await buildMcpServer({ sql, apiToken: token, userId: ORG, publicKey });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'sent-size', version: '0' });
    await client.connect(ct);
    try {
      type R = { content: Array<{ text: string }>; isError?: boolean };
      const budget = responseBudget();
      const d = await client.callTool({ name: 'messages.sent', arguments: {} }) as R;
      expect(d.content[0]!.text.startsWith('[split into pages]')).toBe(false);
      expect((JSON.parse(d.content[0]!.text) as { rows: unknown[] }).rows.length).toBe(20);
      let r = await client.callTool({ name: 'messages.sent', arguments: { limit: 50 } }) as R;
      const paged = r.content[0]!.text.startsWith('[split into pages]');
      const first = JSON.parse(r.content[paged ? 1 : 0]!.text) as { rows: unknown[]; more?: string; hint?: string };
      expect(first.more).toBeDefined();
      expect(first.hint).toBeDefined();
      const rows = [...first.rows];
      expect(fits(measure(r), budget)).toBe(true);
      for (let c = r.content[0]!.text.match(/result\.read \{"cursor":"([^"]+)"\}/)?.[1]; c; c = r.content[0]!.text.match(/result\.read \{"cursor":"([^"]+)"\}/)?.[1]) {
        r = await client.callTool({ name: 'result.read', arguments: { cursor: c } }) as R;
        expect(r.isError).toBeFalsy();
        expect(fits(measure(r), budget)).toBe(true);
        rows.push(...(JSON.parse(r.content[1]!.text) as { rows: unknown[] }).rows);
      }
      expect(rows.length).toBe(50);
      // Readable time fields add a fixed length — the body-size contract applies to the content without the time fields.
      const stripIso = (v: unknown): unknown => Array.isArray(v) ? v.map(stripIso)
        : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !k.endsWith('_iso')).map(([k, x]) => [k, stripIso(x)])) : v;
      const content = JSON.stringify(stripIso(rows)).length;
      expect(content).toBeLessThan(30_000);
      const isoChars = JSON.stringify(rows).length - content;
      expect(isoChars).toBeGreaterThan(0);
      expect(isoChars).toBeLessThanOrEqual(rows.length * 3 * 40);                           // a few time fields per row × fixed length
      const over = await client.callTool({ name: 'messages.sent', arguments: { limit: 100 } }) as { isError?: boolean };
      expect(over.isError).toBe(true);
    } finally { await client.close(); }
  });
});
