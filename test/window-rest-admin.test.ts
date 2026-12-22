import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken, revokeWithAudit } from '../src/auth.ts';
import { startServer } from '../src/server.ts';
import { audit, grantUserAgent } from '../src/perms.ts';
import { registerAgent } from '../src/principals.ts';
import { sendMessage } from '../src/messages.ts';
import { createMeeting, postTurn } from '../src/meetings.ts';
import { believe } from '../src/memory.ts';
import { seedOrg, insertFact } from './adversarial/_helpers.ts';

const prevReq = process.env['SEDEON_API_REQUIRE_TOKEN'];
beforeAll(() => { process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on'; });
afterAll(async () => {
  if (prevReq === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevReq;
  await closeTestDb();
});

type W = { shown: number; total: number | null; omitted: number | null; more: boolean; limit: number; order: string };
type Body = Record<string, unknown>;

async function serverFor(sql: DB, ORG: string) {
  const keys = await generateTestKeyPair();
  const handle = await startServer({ sql, publicKey: keys.publicKey, port: 0, kek: null });
  const base = `http://localhost:${handle.server.port}`;
  const mint = (sub: string, caps: string[], org: string = ORG) => issueToken(sql, { sub, caps, privateKey: keys.privateKey, org });
  const tok = async (sub: string, caps: string[], org: string = ORG) => (await mint(sub, caps, org)).token;
  const get = async (t: string, path: string): Promise<{ status: number; body: Body }> => {
    const res = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${t}` } });
    const text = await res.text();
    let body: Body;
    try { body = JSON.parse(text) as Body; } catch { body = { raw: text }; }
    return { status: res.status, body };
  };
  const send = async (t: string, method: string, path: string, payload: unknown): Promise<{ status: number; body: Body }> => {
    const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const text = await res.text();
    let body: Body;
    try { body = JSON.parse(text) as Body; } catch { body = { raw: text }; }
    return { status: res.status, body };
  };
  return { mint, tok, get, send, stop: () => handle.stop() };
}

describe('GET /api/tokens — all live tokens · closed ones by page', () => {
  test('even with a small limit all live tokens appear · total = COUNT · counts per state · closed ones page through before with none missing', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrt1';
    await seedOrg(sql, ORG, ['agent:a', 'agent:b', 'human:owner']);
    const s = await serverFor(sql, ORG);
    try {
      const live = [await s.mint('agent:a', ['memory:read']), await s.mint('agent:a', ['memory:read'])];
      const closed: string[] = [];
      for (let i = 0; i < 5; i++) { const x = await s.mint('agent:b', ['memory:read']); await revokeWithAudit(sql, x.jti, 'human:owner'); closed.push(x.jti); }
      await s.mint('agent:x', ['memory:read'], 'org:other');                       // an issuance in another organization is not shown
      const ADMIN = await s.tok('human:owner', ['admin:read']);                    // this is also a live issuance of this organization
      const p1 = await s.get(ADMIN, '/api/tokens?limit=2');
      expect(p1.status).toBe(200);
      const rows = p1.body['rows'] as Array<{ jti: string; state: string; org_id: string }>;
      const counts = p1.body['counts'] as Record<string, number>;
      expect(counts).toEqual({ active: 3, revoked: 5, cut_off: 0, expired: 0, active_without_org_claim: 0 });
      expect(p1.body['total']).toBe(8);
      expect(rows.filter(r => r.state === 'active').length).toBe(3);
      for (const l of live) expect(rows.some(r => r.jti === l.jti)).toBe(true);
      expect(rows.filter(r => r.state !== 'active').length).toBe(2);
      expect(rows.every(r => r.org_id === ORG)).toBe(true);
      const w = p1.body['window'] as W;
      expect([w.shown, w.total, w.omitted, w.more]).toEqual([5, 8, 3, true]);
      expect(p1.body['omitted_closed']).toBe(3);
      const seen = new Set(rows.filter(r => r.state !== 'active').map(r => r.jti));
      let cur = p1.body['next_before'] as string | null;
      for (let i = 0; cur && i < 10; i++) {
        const p = await s.get(ADMIN, `/api/tokens?limit=2&before=${encodeURIComponent(cur)}`);
        for (const r of p.body['rows'] as Array<{ jti: string; state: string }>) {
          expect(r.state).not.toBe('active');
          expect(seen.has(r.jti)).toBe(false);
          seen.add(r.jti);
        }
        cur = p.body['next_before'] as string | null;
      }
      expect([...seen].sort()).toEqual([...closed].sort());
      const revoked = await s.get(ADMIN, '/api/tokens?state=revoked');
      expect((revoked.body['rows'] as Array<{ state: string }>).every(r => r.state === 'revoked')).toBe(true);
      expect(revoked.body['total']).toBe(5);
      const active = await s.get(ADMIN, '/api/tokens?state=active');
      expect((active.body['rows'] as unknown[]).length).toBe(3);
      expect((await s.get(ADMIN, '/api/tokens?state=bogus')).status).toBe(400);
      expect((await s.get(ADMIN, '/api/tokens?before=nope')).status).toBe(400);
      expect((await s.get(ADMIN, '/api/tokens?limit=0')).status).toBe(400);
    } finally { await s.stop(); }
  });
});

describe('GET /api/audit — organization scope · count of the same condition · cursor', () => {
  test('total is counted by organization and filter · continued reading by next_cursor · target_id filtering · order=asc · invalid input is 400', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrau1';
    await seedOrg(sql, ORG, ['human:owner']);
    for (let i = 0; i < 7; i++) await audit(sql, { actor: 'agent:z', op: 'WRITE', target_kind: 'memory', target_id: `T${i}`, org_id: ORG });
    await audit(sql, { actor: 'agent:z', op: 'WRITE', target_kind: 'memory', target_id: 'ELSEWHERE', org_id: 'org:other' });
    const s = await serverFor(sql, ORG);
    try {
      const ADMIN = await s.tok('human:owner', ['admin:read']);
      const p1 = await s.get(ADMIN, '/api/audit?actor=agent:z&limit=3');
      expect(p1.status).toBe(200);
      const w = p1.body['window'] as W;
      expect([w.shown, w.total, w.omitted, w.more]).toEqual([3, 7, 4, true]);
      expect(p1.body['total']).toBe(7);
      expect((p1.body['rows'] as Array<{ target_id: string }>).map(r => r.target_id)).toEqual(['T6', 'T5', 'T4']);
      expect(String(p1.body['note'])).toContain('showing 3 of 7 audit rows');
      const p2 = await s.get(ADMIN, `/api/audit?actor=agent:z&limit=3&cursor=${encodeURIComponent(String(p1.body['next_cursor']))}`);
      expect((p2.body['rows'] as Array<{ target_id: string }>).map(r => r.target_id)).toEqual(['T3', 'T2', 'T1']);
      expect((p2.body['window'] as W).total).toBe(4);
      const one = await s.get(ADMIN, '/api/audit?target_id=T1&target_kind=memory');
      expect((one.body['rows'] as Array<{ target_id: string }>).map(r => r.target_id)).toEqual(['T1']);
      const asc = await s.get(ADMIN, '/api/audit?actor=agent:z&order=asc&limit=2');
      expect((asc.body['rows'] as Array<{ target_id: string }>).map(r => r.target_id)).toEqual(['T0', 'T1']);
      const all = await s.get(ADMIN, '/api/audit?actor=agent:z&limit=50');
      expect((all.body['rows'] as Array<{ target_id: string }>).some(r => r.target_id === 'ELSEWHERE')).toBe(false);
      expect((await s.get(ADMIN, '/api/audit?limit=abc')).status).toBe(400);
      expect((await s.get(ADMIN, '/api/audit?order=sideways')).status).toBe(400);
      expect((await s.get(ADMIN, '/api/audit?cursor=nope')).status).toBe(400);
    } finally { await s.stop(); }
  });
});

describe('GET /api/grants/uag · GET /api/agents · GET /api/agents/directory (REST-13 · REST-14 · ORG-9)', () => {
  test('grants — total is COUNT (not the length of the truncated page) · the next page by offset', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrgr1';
    await seedOrg(sql, ORG, ['human:owner']);
    for (let i = 0; i < 5; i++) await grantUserAgent(sql, { user_id: ORG, agent_id: `agent:g${i}`, actor: 'human:owner' });
    const s = await serverFor(sql, ORG);
    try {
      const ADMIN = await s.tok('human:owner', ['admin:read']);
      const p1 = await s.get(ADMIN, '/api/grants/uag?limit=2');
      expect((p1.body['rows'] as unknown[]).length).toBe(2);
      expect(p1.body['total']).toBe(5);
      expect((p1.body['window'] as W).omitted).toBe(3);
      const p3 = await s.get(ADMIN, '/api/grants/uag?limit=2&offset=4');
      expect((p3.body['rows'] as unknown[]).length).toBe(1);
      expect((p3.body['window'] as W).more).toBe(false);
      expect((await s.get(ADMIN, '/api/grants/uag?limit=x')).status).toBe(400);
    } finally { await s.stop(); }
  });

  test('agents — total is COUNT · the next page in id order by next_after · the received count includes cc · a meeting id is not a resident', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrag1';
    await seedOrg(sql, ORG, ['agent:a', 'agent:b', 'agent:c', 'human:owner']);
    await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'agent:b', cc_agents: ['agent:c'], speech_act: 'INFORM', scope: 'wrag', org_id: ORG });
    const mid = await createMeeting(sql, { org_id: ORG, topic: 'sync', kind: 'discussion', convener: 'agent:a' });
    await postTurn(sql, { meeting_id: mid, from_agent: 'agent:a', text: 'turn' });   // the recipient field of a turn = the meeting id
    const s = await serverFor(sql, ORG);
    try {
      const ADMIN = await s.tok('human:owner', ['admin:read']);
      const p1 = await s.get(ADMIN, '/api/agents?limit=2');
      expect((p1.body['rows'] as Array<{ agent_id: string }>).map(r => r.agent_id)).toEqual(['agent:a', 'agent:b']);
      expect(p1.body['total']).toBe(3);
      expect(p1.body['next_after']).toBe('agent:b');
      const p2 = await s.get(ADMIN, `/api/agents?limit=2&after=${encodeURIComponent('agent:b')}`);
      const rest = p2.body['rows'] as Array<{ agent_id: string; recv: number }>;
      expect(rest.map(r => r.agent_id)).toEqual(['agent:c']);
      expect(rest[0]!.recv).toBe(1);
      expect((p2.body['window'] as W).more).toBe(false);
      expect(p2.body['next_after']).toBeNull();
      const all = await s.get(ADMIN, '/api/agents');
      expect((all.body['rows'] as Array<{ agent_id: string }>).some(r => r.agent_id === mid)).toBe(false);
    } finally { await s.stop(); }
  });

  test('organization boundary: an admin lists only its own organization\'s agents, counts and grants, and cannot grant or revoke under another tenant', async () => {
    const sql = await openTestDb();
    const A = 'org:wrb-a', B = 'org:wrb-b';
    await seedOrg(sql, A, ['human:a-owner', 'agent:a1']);
    await seedOrg(sql, B, ['human:b-owner', 'agent:b1', 'agent:b2', 'agent:a1']);   // agent:a1 belongs to both
    await sendMessage(sql, { from_agent: 'agent:a1', to_agent: 'human:a-owner', speech_act: 'INFORM', scope: 'wrb', org_id: A });
    await sendMessage(sql, { from_agent: 'agent:a1', to_agent: 'agent:b1', speech_act: 'INFORM', scope: 'wrb', org_id: B });
    await sendMessage(sql, { from_agent: 'agent:b1', to_agent: 'agent:b2', cc_agents: ['agent:a1'], speech_act: 'INFORM', scope: 'wrb', org_id: B });
    await believe(sql, { user_id: A, holder: 'agent:a1', parent_id: await insertFact(sql, { org_id: A, topic: 'wrb release date' }), content: 'on time', confidence: 0.7 });
    await believe(sql, { user_id: B, holder: 'agent:a1', parent_id: await insertFact(sql, { org_id: B, topic: 'wrb vendor choice' }), content: 'vendor two', confidence: 0.6 });
    await grantUserAgent(sql, { user_id: A, agent_id: 'agent:a1', actor: 'human:a-owner' });
    await grantUserAgent(sql, { user_id: B, agent_id: 'agent:b1', actor: 'human:b-owner' });
    const s = await serverFor(sql, A);
    try {
      const ADMIN_A = await s.tok('human:a-owner', ['admin:read', 'admin:write']);
      const ADMIN_B = await s.tok('human:b-owner', ['admin:read', 'admin:write'], B);
      type AgentRow = { agent_id: string; sent: number; recv: number; beliefs: number; granted: boolean };
      const agentsA = await s.get(ADMIN_A, '/api/agents');
      expect(agentsA.status).toBe(200);
      const rowsA = agentsA.body['rows'] as AgentRow[];
      expect(rowsA.map(r => r.agent_id)).toEqual(['agent:a1', 'human:a-owner']);
      expect(agentsA.body['total']).toBe(2);
      // agent:a1 also sent, received and believed in organization B — none of it is counted here
      expect(rowsA.find(r => r.agent_id === 'agent:a1')).toMatchObject({ sent: 1, recv: 0, beliefs: 1, granted: true });
      const rowsB = (await s.get(ADMIN_B, '/api/agents')).body['rows'] as AgentRow[];
      expect(rowsB.map(r => r.agent_id)).toEqual(['agent:a1', 'agent:b1', 'agent:b2']);
      expect(rowsB.find(r => r.agent_id === 'agent:a1')).toMatchObject({ sent: 1, recv: 1, beliefs: 1, granted: false });

      type GrantRow = { user_id: string; agent_id: string; revoked_at: number | null };
      const grantsA = await s.get(ADMIN_A, '/api/grants/uag');
      expect((grantsA.body['rows'] as GrantRow[]).map(r => `${r.user_id}|${r.agent_id}`)).toEqual([`${A}|agent:a1`]);
      expect(grantsA.body['total']).toBe(1);

      // writing: user_id may be left out (the grant goes under the token's organization); another tenant is refused
      const foreign = await s.send(ADMIN_A, 'POST', '/api/grants/uag', { user_id: B, agent_id: 'agent:x' });
      expect(foreign.status).toBe(403);
      expect(String(foreign.body['error'])).toContain(A);
      const own = await s.send(ADMIN_A, 'POST', '/api/grants/uag', { agent_id: 'agent:a2' });
      expect(own.status).toBe(200);
      expect(own.body['user_id']).toBe(A);
      expect((await s.send(ADMIN_A, 'DELETE', '/api/grants/uag', { user_id: B, agent_id: 'agent:b1' })).status).toBe(403);
      const grantsB = (await s.get(ADMIN_B, '/api/grants/uag')).body['rows'] as GrantRow[];
      expect(grantsB.map(r => `${r.user_id}|${r.agent_id}|${r.revoked_at === null ? 'active' : 'revoked'}`)).toEqual([`${B}|agent:b1|active`]);
      expect((await s.send(ADMIN_A, 'DELETE', '/api/grants/uag', { agent_id: 'agent:a2' })).status).toBe(200);
      const after = (await s.get(ADMIN_A, '/api/grants/uag')).body['rows'] as GrantRow[];
      expect(after.find(r => r.agent_id === 'agent:a2')?.revoked_at).not.toBeNull();
    } finally { await s.stop(); }
  });

  test('D20: agents — no agent is hidden by the shape of its id', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrag-d20';
    await seedOrg(sql, ORG, ['agent:p1:sim:x', 'agent:q:sim:n1:y', 'human:owner']);
    await sendMessage(sql, { from_agent: 'agent:p1:sim:x', to_agent: 'agent:q:sim:n1:y', speech_act: 'INFORM', scope: 'wrag', org_id: ORG });
    const s = await serverFor(sql, ORG);
    try {
      const ADMIN = await s.tok('human:owner', ['admin:read']);
      const all = await s.get(ADMIN, '/api/agents');
      expect((all.body['rows'] as Array<{ agent_id: string }>).map(r => r.agent_id)).toEqual(['agent:p1:sim:x', 'agent:q:sim:n1:y']);
    } finally { await s.stop(); }
  });

  test('directory — a suspended member is not in the roster, and the fact (count) that it was dropped is given in note · not_shown', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wrd1';
    await seedOrg(sql, ORG, ['agent:a', 'agent:b', 'agent:s']);
    for (const a of ['agent:a', 'agent:b', 'agent:s']) await registerAgent(sql, { agent_id: a, org_id: ORG });
    await sql`UPDATE agents SET status = 'suspended' WHERE agent_id = 'agent:s'`;
    const s = await serverFor(sql, ORG);
    try {
      const r = await s.get(await s.tok('agent:a', ['messages:read']), '/api/agents/directory');
      expect(r.status).toBe(200);
      expect((r.body['agents'] as string[]).sort()).toEqual(['agent:a', 'agent:b']);
      expect(r.body['count']).toBe(2);
      expect(r.body['not_shown']).toEqual({ suspended: 1 });
      expect(String(r.body['note'])).toContain('1 suspended or isolated member is not listed');
      expect(JSON.stringify(r.body)).not.toContain('agent:s');                  // ids are not included — only the count
    } finally { await s.stop(); }
  });
});
