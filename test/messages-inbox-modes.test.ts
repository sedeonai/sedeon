import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { sendMessage, ackMessage } from '../src/messages.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

type Row = { id: string; from_agent: string };

describe('messages.inbox in both modes', () => {
  test('only the ack queue (sent and acked items excluded, cc included), oldest first, limit, since, scope, and REST is self only', async () => {
    const sql = await openTestDb();
    const ORG = `org:inbox-modes-${Date.now()}`;
    const ME = 'agent:me', PEER = 'agent:peer', BOSS = 'user:boss';
    await seedOrg(sql, ORG, [ME, PEER, BOSS]);
    const t0 = Date.now();
    const old = await sendMessage(sql, { from_agent: PEER, to_agent: ME, speech_act: 'INFORM', subject: '오래된 것', scope: 'work', org_id: ORG, ts: t0 - 60_000 });
    const open1 = await sendMessage(sql, { from_agent: PEER, to_agent: ME, speech_act: 'REQUEST', subject: '열린 것', scope: 'work', org_id: ORG, ts: t0 });
    const acked = await sendMessage(sql, { from_agent: BOSS, to_agent: ME, speech_act: 'INFORM', subject: '이미 읽음', scope: 'work', org_id: ORG, ts: t0 + 1 });
    const ccOpen = await sendMessage(sql, { from_agent: BOSS, to_agent: PEER, cc_agents: [ME], speech_act: 'INFORM', subject: 'cc 열린 것', scope: 'work', org_id: ORG, ts: t0 + 2 });
    const ccAcked = await sendMessage(sql, { from_agent: BOSS, to_agent: PEER, cc_agents: [ME], speech_act: 'INFORM', subject: 'cc 읽음', scope: 'work', org_id: ORG, ts: t0 + 3 });
    const mine = await sendMessage(sql, { from_agent: ME, to_agent: PEER, speech_act: 'REQUEST', subject: '내가 보낸 것', scope: 'work', org_id: ORG, ts: t0 + 4 });
    const other = await sendMessage(sql, { from_agent: PEER, to_agent: ME, speech_act: 'INFORM', subject: '다른 scope', scope: 'side', org_id: ORG, ts: t0 + 5 });
    await ackMessage(sql, { message_id: acked, actor: ME });
    await ackMessage(sql, { message_id: ccAcked, actor: ME });

    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    const token = (await issueToken(sql, { sub: ME, caps: ['messages:read', 'messages:send'], org: ORG, privateKey })).token;
    const clients: Client[] = [];
    try {
      const peerTok = (await issueToken(sql, { sub: PEER, caps: ['messages:read'], org: ORG, privateKey })).token;
      const peerRows = (await (await fetch(`${base}/api/inbox?limit=100`, { headers: { authorization: `Bearer ${peerTok}` } })).json() as { rows: Row[] }).rows;
      expect(peerRows.map(r => r.id).sort()).toEqual([ccOpen, ccAcked, mine].sort());
      const noCap = (await issueToken(sql, { sub: ME, caps: ['memory:read'], org: ORG, privateKey })).token;
      expect((await fetch(`${base}/api/inbox`, { headers: { authorization: `Bearer ${noCap}` } })).status).toBe(403);

      for (const [label, opts] of [['api', { apiUrl: base, apiToken: token, userId: ORG }], ['direct', { sql, apiToken: token, userId: ORG, publicKey }]] as const) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'inbox-modes', version: '0' });
        await client.connect(ct); clients.push(client);
        const call = async (args: Record<string, unknown>) =>
          (JSON.parse(((await client.callTool({ name: 'messages.inbox', arguments: args })) as { content: Array<{ text: string }> }).content[0]!.text) as { rows: Row[] }).rows.map(r => r.id);

        expect(await call({}), label).toEqual([old, open1, ccOpen, other]);
        expect(await call({ limit: 2 }), label).toEqual([old, open1]);
        expect(await call({ since: t0 }), label).toEqual([open1, ccOpen, other]);
        expect(await call({ scope: 'side' }), label).toEqual([other]);
      }
    } finally {
      for (const c of clients) await c.close();
      await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});
