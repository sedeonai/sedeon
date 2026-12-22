import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { computeReceiverRisk } from '../src/risk.ts';
import { riskSignals } from '../src/agent-suspension.ts';
import { createMeeting, getMeeting } from '../src/meetings.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { seedOrg, startTestServer, insertFact } from './adversarial/_helpers.ts';

const SAVED = { req: process.env['SEDEON_API_REQUIRE_TOKEN'] };
afterAll(async () => {
  if (SAVED.req === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = SAVED.req;
  await closeTestDb();
});

describe('meeting push', () => {
  test('a speech push has no body · every meeting push carries meeting_id', () => {
    const src = readFileSync(new URL('../src/server.ts', import.meta.url).pathname, 'utf8');
    const calls = [...src.matchAll(/pushToMeeting\(([^;]*?)\);/g)].map(m => m[1]!);
    expect(calls.length).toBeGreaterThanOrEqual(5);                                  // the comparison is not vacuous
    const turn = calls.filter(c => c.includes("event: 'turn'"));
    expect(turn.length).toBe(1);
    expect(turn[0]).not.toMatch(/\btext\b/);
    for (const c of calls.filter(x => x.includes('event:'))) expect(c).toContain('meeting_id');
  });
});

describe('credential list GET', () => {
  test('reads with the resident org · a token of another org gets 404', async () => {
    const sql = await openTestDb();
    const t = now();
    await sql`INSERT INTO agents (agent_id, kind, status, org_id, created_at, updated_at)
              VALUES ('agent:wf2-svc', 'service', 'active', 'org:wf2a', ${t}, ${t})
              ON CONFLICT (agent_id) DO UPDATE SET org_id = EXCLUDED.org_id`;
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const get = async (org: string) => fetch(`${base}/api/service-agents/agent:wf2-svc/credentials`, {
        headers: { authorization: `Bearer ${(await issueToken(sql, { sub: 'user:wf2', caps: ['admin:read'], org, privateKey })).token}` },
      });
      const same = await get('org:wf2a');
      expect(same.status).toBe(200);
      expect(((await same.json()) as { rows: unknown[] }).rows).toEqual([]);
      const other = await get('org:wf2b');
      expect(other.status).toBe(404);
    } finally { await handle.stop(); }
  });
});

describe('risk signals — old observations written with org NULL', () => {
  test('reads using the organization of the memory — both computeReceiverRisk and riskSignals', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wf3';
    await seedOrg(sql, ORG, ['agent:wf3-rx']);
    const mem = await insertFact(sql, { org_id: ORG, topic: 'restricted plan detail' });
    const t = now();
    for (let i = 0; i < 6; i++) {
      await sql`INSERT INTO disclosure_observations (ts, actor, channel, receiver_agent_id, reference_memory_ids, reference_confidence, decision, denied_json, org_id)
                VALUES (${t - i * 1000}, 'agent:sharer', 'belief_share', 'agent:wf3-rx', ${sql.json([mem])}, 1.0, 'deny',
                        ${sql.json([{ memory_id: mem, reason: 'acl' }])}, NULL)`;
    }
    const a = await computeReceiverRisk(sql, { receiver_agent: 'agent:wf3-rx', org_id: ORG, t });
    expect(a.deny_ratio).toBeGreaterThan(0);
    const other = await computeReceiverRisk(sql, { receiver_agent: 'agent:wf3-rx', org_id: 'org:wf3-other', t });
    expect(other.deny_ratio).toBe(0);
    const signals = await riskSignals(sql, { org_id: ORG, min_level: 'N0', t });
    const mine = signals.find(x => x.agent_id === 'agent:wf3-rx');
    expect(mine?.denied).toBe(6);
  });
});

describe('organization boundary of meeting state changes', () => {
  test('a token of another organization — reveal · recess · resume · cancel · close · decision-meeting spawn · MCP meeting.close all find nothing · the meeting is unchanged · its own organization works', async () => {
    const sql = await openTestDb();
    const A = 'org:wf4a', B = 'org:wf4b';
    await seedOrg(sql, A, ['agent:wf4-chair']);
    await seedOrg(sql, B, ['agent:wf4-outsider']);
    const theirs = await createMeeting(sql, { org_id: A, topic: 'blind round', kind: 'ideation', convener: 'agent:wf4-chair' });
    const before = (await getMeeting(sql, theirs))!;
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const clients: Client[] = [];
    try {
      const tok = async (sub: string, org: string) => (await issueToken(sql, { sub, caps: ['meeting:convene'], org, privateKey })).token;
      const outsider = await tok('agent:wf4-outsider', B);
      const post = (token: string, path: string, body: unknown = {}) => fetch(`${base}/api/meetings/${theirs}/${path}`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      for (const [path, body] of [['reveal', {}], ['adjourn', {}], ['reconvene', {}], ['cancel', { reason: 'not mine' }], ['close', { outcome: 'dropped' }], ['spawn-decision', {}]] as const) {
        const r = await post(outsider, path, body);
        expect(r.status, path).toBe(404);
        expect(((await r.json()) as { error: string }).error, path).toBe('meeting not found');
      }
      for (const opts of [{ apiUrl: base, apiToken: outsider, userId: B }, { sql, apiToken: outsider, userId: B, publicKey }]) {
        const server = await buildMcpServer(opts);
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await server.connect(st);
        const c = new Client({ name: 'wf4', version: '0' });
        await c.connect(ct);
        clients.push(c);
        const r = (await c.callTool({ name: 'meeting.close', arguments: { meeting_id: theirs, outcome: 'dropped' } })) as { isError?: boolean; content: Array<{ text: string }> };
        expect(r.isError).toBe(true);
        expect(r.content[0]!.text).toContain('meeting not found');
      }
      const after = (await getMeeting(sql, theirs))!;
      expect(after.state).toBe(before.state);
      expect(after.revealed).toBe(false);
      expect(after.outcome).toBeNull();
      const [spawned] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM meetings WHERE spawned_from = ${theirs}`;
      expect(spawned!.n).toBe(0);
      const own = await post(await tok('agent:wf4-chair', A), 'reveal');              // the comparison is not vacuous — its own organization works
      expect(own.status).toBe(200);
      expect(((await own.json()) as { ok: boolean }).ok).toBe(true);
    } finally {
      for (const c of clients) await c.close();
      await handle.stop();
    }
  });
});

describe('meeting scope of a token without an org claim — only organizations the caller is a member of', () => {
  test('REST — list · get · create · change state · meetings awaiting me are limited to member organizations (a member of two organizations sees both) · a direct MCP session does not start with such a token', async () => {
    const sql = await openTestDb();
    const A = 'org:wf5a', B = 'org:wf5b', C = 'org:wf5c';
    const ME = 'agent:wf5-both';
    await seedOrg(sql, A, [ME, 'agent:wf5-chair']);
    await seedOrg(sql, B, [ME]);
    await seedOrg(sql, C, ['agent:wf5-other', 'agent:wf5-other2']);
    const mA = await createMeeting(sql, { org_id: A, topic: 'a', kind: 'discussion', convener: 'agent:wf5-chair', participants: [{ agent_id: ME, criticality: 'required' }] });
    const mB = await createMeeting(sql, { org_id: B, topic: 'b', kind: 'discussion', convener: ME });
    const mC = await createMeeting(sql, { org_id: C, topic: 'c — not yours', kind: 'discussion', convener: 'agent:wf5-other', participants: [{ agent_id: 'agent:wf5-other2', criticality: 'required' }] });
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const clients: Client[] = [];
    try {
      const token = (await issueToken(sql, { sub: ME, caps: ['meeting:convene', 'memory:read'], privateKey })).token;
      const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      const list = (await (await fetch(`${base}/api/meetings`, { headers: H })).json()) as { rows: Array<{ id: string }>; waiting_on_you: { total: number; invites?: Array<{ meeting_id: string }> } };
      const ids = list.rows.map(r => r.id);
      expect(ids).toContain(mA);
      expect(ids).toContain(mB);
      expect(ids).not.toContain(mC);
      expect(list.waiting_on_you.total).toBe(1);
      expect((await fetch(`${base}/api/meetings/${mC}`, { headers: H })).status).toBe(404);
      expect((await fetch(`${base}/api/meetings/${mA}`, { headers: H })).status).toBe(200);
      const mk = (org_id: string) => fetch(`${base}/api/meetings`, { method: 'POST', headers: H, body: JSON.stringify({ org_id, topic: 'new', kind: 'discussion' }) });
      expect((await mk(C)).status).toBe(403);
      expect((await mk(B)).status).toBe(200);
      const close = await fetch(`${base}/api/meetings/${mC}/close`, { method: 'POST', headers: H, body: JSON.stringify({ outcome: 'dropped' }) });
      expect(close.status).toBe(404);
      expect((await getMeeting(sql, mC))!.state).not.toBe('closed');
      // A direct session keeps memories under the token's organization, so it does not start with a token that names none.
      await expect(buildMcpServer({ sql, apiToken: token, userId: A, publicKey })).rejects.toThrow('names no organization');
      const loner = (await issueToken(sql, { sub: 'agent:wf5-loner', caps: ['memory:read'], privateKey })).token;
      const none = (await (await fetch(`${base}/api/meetings`, { headers: { authorization: `Bearer ${loner}` } })).json()) as { rows: unknown[] };
      expect(none.rows).toEqual([]);
    } finally {
      for (const c of clients) await c.close();
      await handle.stop();
    }
  });
});

describe('org admin token screen — tokens of members without an org claim', () => {
  test('shown read-only (can_revoke=false · count · notice) · tokens of non-members are not shown · single revocation is still 403 · tenant operator unchanged', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wf6';
    await seedOrg(sql, ORG, ['agent:wf6-member']);
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const claimed = await issueToken(sql, { sub: 'agent:wf6-member', caps: ['memory:read'], org: ORG, privateKey });
      const unclaimedOfMember = await issueToken(sql, { sub: 'agent:wf6-member', caps: ['memory:read'], privateKey });
      const unclaimedOfStranger = await issueToken(sql, { sub: 'agent:wf6-stranger', caps: ['memory:read'], privateKey });
      const admin = (await issueToken(sql, { sub: 'user:wf6-admin', caps: ['admin:read', 'admin:write', 'token:write'], org: ORG, privateKey })).token;
      type Page = { rows: Array<{ jti: string; org_id: string | null; can_revoke: boolean }>; counts: { active_without_org_claim?: number }; note: string };
      const page = (await (await fetch(`${base}/api/tokens`, { headers: { authorization: `Bearer ${admin}` } })).json()) as Page;
      const row = (jti: string) => page.rows.find(r => r.jti === jti);
      expect(row(claimed.jti)?.can_revoke).toBe(true);
      expect(row(unclaimedOfMember.jti)).toBeDefined();
      expect(row(unclaimedOfMember.jti)!.org_id).toBeNull();
      expect(row(unclaimedOfMember.jti)!.can_revoke).toBe(false);
      expect(row(unclaimedOfStranger.jti)).toBeUndefined();
      expect(page.counts.active_without_org_claim).toBe(1);
      expect(page.note).toContain('Active member tokens without an org claim: 1');
      const del = await fetch(`${base}/api/tokens/${unclaimedOfMember.jti}`, { method: 'DELETE', headers: { authorization: `Bearer ${admin}` } });
      expect(del.status).toBe(403);
      const root = (await issueToken(sql, { sub: 'user:wf6-root', caps: ['admin:read'], privateKey })).token;
      const all = (await (await fetch(`${base}/api/tokens`, { headers: { authorization: `Bearer ${root}` } })).json()) as Page;
      expect(all.rows.find(r => r.jti === unclaimedOfStranger.jti)?.can_revoke).toBe(true);
      expect(all.counts.active_without_org_claim).toBeUndefined();
    } finally { await handle.stop(); }
  });
});
