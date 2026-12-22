import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { sendMessage } from '../src/messages.ts';
import { createUrgentReport, URGENT_SENDER } from '../src/urgent-reports.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg } from './adversarial/_helpers.ts';

// Resident tools that read the database themselves (no server address) keep to the token's organization as the server does.

const A = 'org:orgmcp-a', B = 'org:orgmcp-b';
const DUAL = 'agent:orgmcp-dual', AONLY = 'agent:orgmcp-aonly', BONLY = 'agent:orgmcp-bonly';
type R = { content: Array<{ type: string; text: string }>; isError?: boolean };

afterAll(async () => { await closeTestDb(); });

describe('direct-mode resident tools of a member of two organizations', () => {
  test('messages.inbox · messages.sent · events.wait keep to the token\'s organization, and a run of the other\'s events does not stall the wait', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, A, [DUAL, AONLY]);
    await seedOrg(sql, B, [DUAL, BONLY]);
    // A person who convenes meetings, so an urgent report in either organization reaches it.
    const t = now();
    await sql`INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
              VALUES (${DUAL}, 'human', ${sql.json({ caps: ['meeting:convene'] } as never)}, 'active', ${A}, ${t}, ${t})`;
    const { privateKey, publicKey } = await generateTestKeyPair();
    const token = (await issueToken(sql, { sub: DUAL, caps: ['messages:read', 'messages:send', 'memory:read'], org: A, privateKey })).token;
    const send = (from: string, to: string, subject: string, o: { org?: string; reply_to?: string } = {}) => sendMessage(sql, {
      from_agent: from, to_agent: to, speech_act: 'INFORM', scope: 'work', subject, payload: { body: subject },
      ...(o.org ? { org_id: o.org } : {}), ...(o.reply_to ? { reply_to: o.reply_to } : {}) });
    const inA = await send(AONLY, DUAL, 'orgmcp A in', { org: A });
    const inB = await send(BONLY, DUAL, 'orgmcp B in', { org: B });
    // An open urgent report in B: its notice is B's, so a session of A is not shown it first.
    await createUrgentReport(sql, { org_id: B, actor: BONLY, actorCaps: [], reason: 'a control failed', source_ref: `message:${inB}`, t: now() });
    const [notice] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM messages WHERE to_agent = ${DUAL} AND from_agent = ${URGENT_SENDER} AND org_id = ${B}`;
    expect(notice!.n).toBe(1);
    const none = await send('system:orgmcp', DUAL, 'orgmcp none in');
    const outA = await send(DUAL, AONLY, 'orgmcp A out', { org: A });
    await send(DUAL, BONLY, 'orgmcp B out', { org: B });
    const outNone = await send(DUAL, BONLY, 'orgmcp none out');
    await send(BONLY, DUAL, 'orgmcp B answer', { org: B, reply_to: outNone });

    const server = await buildMcpServer({ sql, apiToken: token, userId: A, publicKey });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: 'orgmcp', version: '0' });
    await c.connect(ct);
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await c.callTool({ name, arguments: args }) as R;
      if (r.isError) throw new Error(r.content[0]!.text);
      return { raw: r.content[0]!.text, json: JSON.parse(r.content[0]!.text) as Record<string, unknown> };
    };
    const ids = (rows: unknown): string[] => (rows as Array<{ id: string }>).map((r) => r.id).sort();
    try {
      const box = await call('messages.inbox', {});
      expect(ids(box.json['rows'])).toEqual([inA, none].sort());
      expect(box.json['pinned']).toBe(0);
      expect(box.raw).not.toContain('orgmcp B');
      const sent = await call('messages.sent', {});
      expect(ids(sent.json['rows'])).toEqual([outA, outNone].sort());
      expect(sent.raw).not.toContain('orgmcp B');

      // The first wait sets the session's place at the newest event and says what is open now, within the organization.
      const first = await call('events.wait', { timeout_s: 0 });
      expect(first.json['state']).toEqual(expect.stringContaining('now: 2 open messages'));

      // More of the other organization's events than one read holds, then one of this organization's: the session gets past them.
      const theirs = new Set<string>();
      for (let i = 0; i < 55; i++) theirs.add(await send(BONLY, DUAL, `orgmcp B burst ${i}`, { org: B }));
      const lastA = await send(AONLY, DUAL, 'orgmcp A after', { org: A });
      const seen: string[] = [];
      for (let k = 0; k < 3 && !seen.includes(lastA); k++) {
        const w = await call('events.wait', { timeout_s: 1 });
        for (const e of (w.json['events'] as Array<{ line: string }> | undefined) ?? []) seen.push(/message (\S+)$/.exec(e.line)?.[1] ?? e.line);
      }
      expect(seen.filter((id) => theirs.has(id))).toEqual([]);
      expect(seen).toEqual([lastA]);
    } finally { await c.close(); }
  }, 60_000);
});
