// An urgent meeting is hidden from the suspects of its report. Its minutes are readable only by its participants, a decision meeting spun off
// from it is hidden from the same suspects, and every route that takes the meeting's id answers a suspect as if it did not exist.
import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { sendMessage } from '../src/messages.ts';
import { createMeeting, postTurn, closeMeeting, getMeeting, meetingHiddenFrom, spawnDecisionMeeting } from '../src/meetings.ts';
import { createUrgentReport } from '../src/urgent-reports.ts';
import { makeGenerateMinutesHandler } from '../src/handlers.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { DEFAULT_RESIDENT_CAPS } from '../src/resident-add.ts';
import { startTestServer } from './adversarial/_helpers.ts';

const ORG = `org:umv-${Date.now()}`;
const CHAIR = 'agent:umv-chair', X = 'agent:umv-x', Y = 'agent:umv-y', Z = 'agent:umv-z', W = 'agent:umv-w';
const REASON = 'UMVREASON a member may be copying records out';
const SECRET_TURN = 'UMVTURN the evidence the meeting discussed';
const MARKS = ['UMVREASON', 'UMVTURN', 'umv investigate'];

let sql: DB; let base = ''; let stop: () => Promise<void> = async () => {};
let mid = '', minutesId = '', derived = '';
const tok: Record<string, string> = {};
const mcp: Record<string, Array<[string, Client]>> = {};

async function member(sql: DB, id: string, caps: readonly string[]): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, 'service', ${sql.json({ caps: [...caps] } as never)}, 'active', ${ORG}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET execution_profile = EXCLUDED.execution_profile, status = 'active'`;
  await addOrgMember(sql, ORG, id);
}
const call = async (who: string, method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${tok[who]}`, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, text: await r.text() };
};
const tool = async (c: Client, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> => {
  const r = (await c.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  return { text: r.content.map(x => x.text).join('\n'), isError: r.isError === true };
};

describe('urgent meeting minutes and spun-off meetings stay hidden from the suspects', () => {
  beforeAll(async () => {
    sql = await openTestDb();
    await ensureOrg(sql, ORG, ORG);
    await member(sql, CHAIR, ['meeting:convene', 'messages:send', 'memory:read']);
    await member(sql, X, ['messages:send', 'memory:read']);
    await member(sql, Y, ['messages:send', 'memory:read']);
    await member(sql, W, ['messages:send', 'memory:read']);   // a member who is neither a suspect nor a participant
    await member(sql, Z, [...DEFAULT_RESIDENT_CAPS, 'meeting:convene']);
    const t = now();
    const msg = await sendMessage(sql, { from_agent: X, to_agent: Y, speech_act: 'INFORM', scope: 'chat', org_id: ORG, ts: t - 1, payload: { body: 'umv grounds' } });
    const rep = (await createUrgentReport(sql, { org_id: ORG, actor: Y, actorCaps: [], reason: REASON, source_ref: `message:${msg}`, t, suspects: [Z] })).report;
    mid = await createMeeting(sql, {
      org_id: ORG, topic: 'umv investigate a member', kind: 'decision', convener: CHAIR, ts: t, deadline: t + 3_600_000,
      participants: [{ agent_id: X, criticality: 'required' }, { agent_id: Y }],
      urgent: { reason: REASON, ref: `urgent_report:${rep.id}`, report_id: rep.id },
    });
    expect(await meetingHiddenFrom(sql, (await getMeeting(sql, mid))!, Z)).toBe(true);
    await postTurn(sql, { meeting_id: mid, from_agent: CHAIR, text: 'umv what happened?', ts: t + 100 });
    await postTurn(sql, { meeting_id: mid, from_agent: X, text: SECRET_TURN, ts: t + 200 });
    derived = await spawnDecisionMeeting(sql, { source_meeting_id: mid, actor: CHAIR, ts: t + 250 });
    await closeMeeting(sql, { meeting_id: mid, outcome: 'decided', actor: CHAIR, summary: 'umv cut the access', ts: t + 300 });
    await makeGenerateMinutesHandler()(sql, { meeting_id: mid });
    const [mm] = await sql<Array<{ id: string; compiled_truth: string }>>`
      SELECT id, compiled_truth FROM memories WHERE meta_json->>'kind' = 'meeting_minutes' AND meta_json->>'meeting_id' = ${mid}`;
    expect(mm!.compiled_truth).toContain(SECRET_TURN);
    minutesId = mm!.id;

    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const s = await startTestServer(sql, publicKey);
    base = s.base;
    const all: Client[] = [];
    for (const [who, caps] of [[Z, [...DEFAULT_RESIDENT_CAPS, 'meeting:convene']], [X, ['messages:send', 'memory:read']], [W, ['messages:send', 'memory:read']], [CHAIR, ['meeting:convene', 'messages:send', 'memory:read']]] as const) {
      tok[who] = (await issueToken(sql, { sub: who, caps: [...caps], org: ORG, privateKey })).token;
      mcp[who] = [];
      for (const [label, opts] of [['api', { apiUrl: base, apiToken: tok[who]!, userId: ORG }], ['direct', { sql, apiToken: tok[who]!, userId: ORG, publicKey }]] as const) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const client = new Client({ name: 'umv', version: '0' });
        await client.connect(ct); mcp[who]!.push([label, client]); all.push(client);
      }
    }
    stop = async () => { for (const c of all) await c.close(); await s.handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; };
  }, 60_000);
  afterAll(async () => { await stop(); await closeTestDb(); });

  test('the suspect reads the minutes by no memory path · a participant reads them', async () => {
    const zGet = await call(Z, 'GET', `/api/memories/${minutesId}`);
    expect(zGet.status).toBe(404);
    const zList = await call(Z, 'GET', '/api/memories?limit=200');
    expect(zList.status).toBe(200);
    expect(zList.text.includes(minutesId)).toBe(false);
    const zGrep = await call(Z, 'POST', '/api/memories/grep', { pattern: 'evidence the meeting discussed' });
    expect(zGrep.status).toBe(200);
    for (const [label, c] of mcp[Z]!) {
      const rec = await tool(c, 'memory.recall', { query: 'evidence meeting discussed', limit: 20 });
      expect(rec.text.includes(minutesId), `${label} recall`).toBe(false);
      const g = await tool(c, 'memory.get', { id: minutesId });
      expect(g.isError, `${label} get`).toBe(true);
    }
    for (const out of [zGet.text, zList.text, zGrep.text]) for (const m of MARKS) expect(out.includes(m)).toBe(false);
    const xGet = await call(X, 'GET', `/api/memories/${minutesId}`);
    expect(xGet.status).toBe(200);
    expect(xGet.text).toContain(SECRET_TURN);
  });

  test('a member who did not take part does not read them either — the minutes of a hidden meeting go to its participants', async () => {
    expect((await call(W, 'GET', `/api/memories/${minutesId}`)).status).toBe(404);
    // the meeting itself stays readable to that member, as before
    expect((await call(W, 'GET', `/api/meetings/${mid}`)).status).toBe(200);
  });

  test('the decision meeting spun off from it is hidden from the suspect, who cannot be invited to it', async () => {
    const m = (await getMeeting(sql, derived))!;
    expect(m.urgent_reason, 'the spun-off meeting is not itself urgent').toBeNull();
    expect(await meetingHiddenFrom(sql, m, Z)).toBe(true);
    expect((await call(Z, 'GET', `/api/meetings/${derived}`)).status).toBe(404);
    const list = await call(Z, 'GET', '/api/meetings');
    expect(list.text.includes(derived)).toBe(false);
    expect((await call(CHAIR, 'GET', `/api/meetings/${derived}`)).status).toBe(200);
    const { addParticipant } = await import('../src/meetings.ts');
    await expect(addParticipant(sql, derived, Z, { actor: CHAIR })).rejects.toThrow(/suspect/);
  });

  test('every route that takes the meeting id answers the suspect "not found" — REST and both MCP modes', async () => {
    for (const id of [mid, derived]) {
      for (const [method, path, body] of [
        ['POST', `/api/meetings/${id}/spawn-decision`, {}], ['POST', `/api/meetings/${id}/reveal`, {}],
        ['GET', `/api/meetings/${id}/context`, undefined], ['POST', `/api/meetings/${id}/turns`, { text: 'hello' }],
        ['POST', `/api/meetings/${id}/close`, { outcome: 'dropped' }], ['POST', `/api/meetings/${id}/adjourn`, {}],
      ] as const) {
        const r = await call(Z, method, path, body);
        expect(r.status, `${method} ${path}`).toBe(404);
        expect(r.text, `${method} ${path}`).toMatch(/meeting not found/);
      }
      for (const [label, c] of mcp[Z]!) {
        for (const [name, args] of [
          ['meeting.get', { meeting_id: id }], ['meeting.spawn_decision', { meeting_id: id }], ['meeting.reveal', { meeting_id: id }],
          ['meeting.turn', { meeting_id: id, text: 'hello' }], ['meeting.close', { meeting_id: id, outcome: 'dropped' }],
        ] as const) {
          const r = await tool(c, name, args);
          expect(r.isError, `${label} ${name}`).toBe(true);
          expect(r.text, `${label} ${name}`).toMatch(/meeting not found/);
        }
      }
    }
    expect((await getMeeting(sql, derived))!.state, 'nothing the suspect sent changed the meeting').toBe('in_session');
    const [n] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM meetings WHERE spawned_from IN (${mid}, ${derived}) AND convener = ${Z}`;
    expect(n!.n).toBe(0);
  });
});
