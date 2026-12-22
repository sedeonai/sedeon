import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { createMeeting, closeMeeting } from '../src/meetings.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

type Out = { meetings: Array<{ id: string; state: string }>; omitted_closed?: number; more?: string };

describe('meeting.list cap', () => {
  test('open meetings are all returned however old; closed ones are the newest limit plus the omitted count; state filter; both modes give the same answer', async () => {
    const sql = await openTestDb();
    const ORG = `org:mlist-${Date.now()}`;
    const ME = 'agent:me', PEER = 'agent:peer';
    await seedOrg(sql, ORG, [ME, PEER]);
    const t0 = Date.now() - 3_600_000;
    const open = await createMeeting(sql, { org_id: ORG, topic: '오래 열린 회의', kind: 'discussion', convener: ME, participants: [{ agent_id: PEER }], ts: t0 });
    const closed: string[] = [];
    for (let i = 0; i < 15; i++) {
      const id = await createMeeting(sql, { org_id: ORG, topic: `닫힌 회의 ${i}`, kind: 'sync', convener: ME, ts: t0 + 1000 * (i + 1) });
      await closeMeeting(sql, { meeting_id: id, outcome: 'decided', actor: ME, ts: t0 + 1000 * (i + 1) + 500 });
      closed.push(id);
    }
    const newestClosed = [...closed].reverse();

    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const token = (await issueToken(sql, { sub: ME, caps: ['meeting:convene', 'memory:read'], org: ORG, privateKey })).token;
    const clients: Client[] = [];
    try {
      const rest = await (await fetch(`${base}/api/meetings`, { headers: { authorization: `Bearer ${token}` } })).json() as { rows: Array<{ id: string }>; omitted_closed: number };
      expect(rest.rows.map(r => r.id)).toEqual([open, ...newestClosed]);
      expect(rest.omitted_closed).toBe(0);

      for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: ORG }], ['direct', { sql, apiToken: token, userId: ORG, publicKey }]] as const) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'mlist', version: '0' });
        await client.connect(ct); clients.push(client);
        const call = async (args: Record<string, unknown>) =>
          JSON.parse(((await client.callTool({ name: 'meeting.list', arguments: args })) as { content: Array<{ text: string }> }).content[0]!.text) as Out;

        const dflt = await call({});
        expect(dflt.meetings.map(m => m.id), label).toEqual([open, ...newestClosed.slice(0, 10)]);
        expect(dflt.omitted_closed, label).toBe(5);
        expect(dflt.more, label).toBeDefined();

        const all = await call({ limit: 20 });
        expect(all.meetings.map(m => m.id), label).toEqual([open, ...newestClosed]);
        expect(all.omitted_closed, label).toBeUndefined();

        const live = await call({ state: 'in_session', limit: 1 });
        expect(live.meetings.map(m => m.id), label).toEqual([open]);
        expect(live.omitted_closed, label).toBeUndefined();

        const hist = await call({ state: 'closed', limit: 3 });
        expect(hist.meetings.map(m => m.id), label).toEqual(newestClosed.slice(0, 3));
        expect(hist.omitted_closed, label).toBe(12);
      }
    } finally {
      for (const c of clients) await c.close();
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });

  test('the default response stays small with many closed meetings and long topics; limit cannot exceed 100', async () => {
    const sql = await openTestDb();
    const ORG = `org:mlist-size-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:me']);
    const t0 = Date.now() - 3_600_000;
    for (let i = 0; i < 120; i++) {
      const id = await createMeeting(sql, { org_id: ORG, topic: `회의 ${i} — `.padEnd(200, '가'), kind: 'sync', convener: 'agent:me', ts: t0 + i * 1000 });
      await closeMeeting(sql, { meeting_id: id, outcome: 'decided', actor: 'agent:me', ts: t0 + i * 1000 + 500 });
    }
    const { privateKey, publicKey } = await generateTestKeyPair();
    const token = (await issueToken(sql, { sub: 'agent:me', caps: ['memory:read'], org: ORG, privateKey })).token;
    const server = await buildMcpServer({ sql, apiToken: token, userId: ORG, publicKey });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'mlist-size', version: '0' });
    await client.connect(ct);
    try {
      const text = ((await client.callTool({ name: 'meeting.list', arguments: {} })) as { content: Array<{ text: string }> }).content[0]!.text;
      const body = JSON.parse(text) as Out;
      expect(body.meetings.length).toBe(10);
      expect(body.omitted_closed).toBe(110);
      expect(text.length).toBeLessThan(7_000);   // cap of 7,000 characters — about 6,100 for 10 rows (note, window, waiting_on_you, closed_at on every row).
      const over = await client.callTool({ name: 'meeting.list', arguments: { limit: 101 } }) as { isError?: boolean };
      expect(over.isError).toBe(true);
    } finally { await client.close(); }
  });
});
