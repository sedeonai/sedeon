import { wsProtocols } from './_ws.ts';
import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { generateTestKeyPair, issueToken, verifyToken, revokeWithAudit, cutOffSubjectTokens } from '../src/auth.ts';
import { suspendAgent, resumeAgent } from '../src/agent-suspension.ts';
import { listUrgentReports, respondUrgentReport, CONTROL_REPORTER } from '../src/urgent-reports.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { startServer } from '../src/server.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:cf';
async function member(sql: DB, id: string, o: { kind?: 'human' | 'service'; caps?: string[] } = {}): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${o.kind ?? 'service'}, ${o.caps ? sql.json({ caps: o.caps } as never) : null}, 'active', ${ORG}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
  await addOrgMember(sql, ORG, id);
}
async function fresh(): Promise<DB> {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  await member(sql, 'user:h', { kind: 'human' });
  await member(sql, 'agent:conv', { caps: ['meeting:convene'] });
  await member(sql, 'agent:holder', { caps: ['agent:suspend', 'agent:resume'] });
  for (const r of ['agent:r1', 'agent:r2']) await member(sql, r, { caps: ['agent:resume'] });
  await member(sql, 'agent:x', { caps: ['memory:read', 'token:write'] });
  await member(sql, 'agent:y', { caps: ['memory:read', 'memory:write'] });
  return sql;
}
interface CRow { id: string; control_key: string; occurrences: number; reporters: string[]; suspects: string[]; state: string; recipients: string[]; withheld: string[]; last_event: Record<string, unknown>; refs: Array<{ kind: string; id: string }>; reason: string; first_seen_at: string; last_seen_at: string }
const controlReports = async (sql: DB): Promise<CRow[]> =>
  [...await sql<CRow[]>`SELECT * FROM urgent_reports WHERE control_key IS NOT NULL ORDER BY created_at, id`];
const noticesTo = async (sql: DB, reportId: string): Promise<string[]> =>
  (await sql<Array<{ to_agent: string }>>`SELECT to_agent FROM messages WHERE scope = ${`urgent:${reportId}`} ORDER BY to_agent`).map(r => r.to_agent);
const events = async (sql: DB): Promise<Array<{ id: string; actor: string; target_id: string; org_id: string; reason: string; meta_json: Record<string, unknown> }>> =>
  [...await sql<Array<{ id: string; actor: string; target_id: string; org_id: string; reason: string; meta_json: Record<string, unknown> }>>`
    SELECT id, actor, target_id, org_id, reason, meta_json FROM audit_log WHERE op = 'CONTROL_FAILURE' ORDER BY ts, id`];

async function withKeyedServer<T>(sql: DB, pem: { privatePem: string; publicPem: string }, fn: (base: string, port: number) => Promise<T>): Promise<T> {
  const keys = ['SEDEON_AUTH_PRIVATE_KEY_PEM', 'SEDEON_AUTH_PUBLIC_KEY_PEM', 'SEDEON_API_REQUIRE_TOKEN'] as const;
  const prev = keys.map(k => process.env[k]);
  process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] = pem.privatePem;
  process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] = pem.publicPem;
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const port = 27000 + Math.floor(Math.random() * 2000);
  const handle = await startServer({ sql, port, kek: null });
  try { return await fn(`http://localhost:${port}`, port); } finally {
    await handle.stop();
    keys.forEach((k, i) => { if (prev[i] === undefined) delete process.env[k]; else process.env[k] = prev[i]; });
  }
}
const bearer = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

describe('tokens — revocation and suspension', () => {
  test('reuse of a revoked token — reported by a system identity, grounds = security event, the suspect is dropped from notification and viewing, and repetition only adds to the count', async () => {
    const sql = await fresh();
    const kp = await generateTestKeyPair();
    const x = await issueToken(sql, { sub: 'agent:x', caps: ['memory:read'], org: ORG, privateKey: kp.privateKey, aud: 'rest' });
    await revokeWithAudit(sql, x.jti, 'user:h');
    await withKeyedServer(sql, kp, async (base) => {
      const r1 = await fetch(`${base}/api/isolations`, { headers: bearer(x.token) });
      expect(r1.status).toBe(401);
      expect(await r1.text()).toContain('revoked');
      const [rep] = await controlReports(sql);
      expect(rep!.control_key).toBe('revoked_token:agent:x');
      expect(rep!.reporters).toEqual([CONTROL_REPORTER]);
      expect(rep!.suspects).toEqual(['agent:x']);
      expect(rep!.state).toBe('unassigned');
      expect(rep!.occurrences).toBe(1);
      expect(rep!.reason).toContain('revoked by user:h');
      const [ev] = await events(sql);
      expect([ev!.actor, ev!.target_id, ev!.org_id, ev!.reason]).toEqual([CONTROL_REPORTER, 'agent:x', ORG, 'revoked_token']);
      expect(ev!.meta_json['surface']).toBe('rest');
      expect(ev!.meta_json['jti']).toBe(x.jti);
      expect(ev!.meta_json['revoked_by']).toBe('user:h');
      expect(rep!.refs.map(r => `${r.kind}:${r.id}`)).toEqual([`audit:${ev!.id}`]);
      expect(rep!.recipients).toEqual(['agent:conv', 'user:h']);
      expect(await noticesTo(sql, rep!.id)).toEqual(['agent:conv', 'user:h']);
      const wakes = await sql<Array<{ agent_id: string }>>`SELECT agent_id FROM wake_intents WHERE source_id = ${rep!.id} ORDER BY agent_id`;
      expect(wakes.map(w => w.agent_id)).toEqual(['agent:conv', 'user:h']);
      const r2 = await fetch(`${base}/api/isolations`, { headers: bearer(x.token) });
      expect(r2.status).toBe(401);
      const after = await controlReports(sql);
      expect(after.length).toBe(1);
      expect(after[0]!.id).toBe(rep!.id);
      expect(after[0]!.occurrences).toBe(2);
      expect(Number(after[0]!.last_seen_at)).toBeGreaterThanOrEqual(Number(after[0]!.first_seen_at));
      expect((await events(sql)).length).toBe(2);
      expect(await noticesTo(sql, rep!.id)).toEqual(['agent:conv', 'user:h']);
    });
    expect((await listUrgentReports(sql, { org_id: ORG, viewer: 'agent:x' })).length).toBe(0);
    const seen = await listUrgentReports(sql, { org_id: ORG, viewer: 'user:h' });
    expect(seen.length).toBe(1);
    expect(seen[0]!.control).toMatchObject({ kind: 'revoked_token', occurrences: 2 });
    const c = await issueToken(sql, { sub: 'agent:conv', caps: ['meeting:convene'], org: ORG, privateKey: kp.privateKey, aud: 'rest' });
    await revokeWithAudit(sql, c.jti, 'user:h');
    await withKeyedServer(sql, kp, async (base) => {
      expect((await fetch(`${base}/api/isolations`, { headers: bearer(c.token) })).status).toBe(401);
    });
    const conv = (await controlReports(sql)).find(r => r.control_key === 'revoked_token:agent:conv')!;
    expect([conv.recipients, conv.withheld]).toEqual([['user:h'], ['agent:conv']]);
    expect(await noticesTo(sql, conv.id)).toEqual(['user:h']);
  });

  test('attempt by a suspended member — even if the old token is blocked first by the cutoff time, it is judged by the principal\'s state; a cutoff that is not a suspension, expiry and a different audience leave no report', async () => {
    const sql = await fresh();
    const kp = await generateTestKeyPair();
    const tok = async (sub: string, caps: string[], extra: Record<string, unknown> = {}) =>
      (await issueToken(sql, { sub, caps, org: ORG, privateKey: kp.privateKey, aud: 'rest', ...extra })).token;
    const x = await tok('agent:x', ['memory:read']);
    const y = await tok('agent:y', ['memory:read', 'memory:write']);
    const r1 = await tok('agent:r1', ['agent:resume']);
    const expired = await tok('agent:r2', ['agent:resume'], { ts: now() - 7_200_000, ttl_sec: 60 });
    const mcpOnly = await tok('agent:r2', ['agent:resume'], { aud: 'mcp' });
    const s = await suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:holder', reason: '반복 probe', org_id: ORG });
    await suspendAgent(sql, { agent_id: 'agent:y', actor: 'agent:holder', reason: '쓰기만 막는다', org_id: ORG, mask: ['memory:write'] });
    await cutOffSubjectTokens(sql, { sub: 'agent:r1', actor: 'system:operator', org_id: ORG, reason: '토큰 교체' });
    await withKeyedServer(sql, kp, async (base) => {
      const status = async (t: string) => (await fetch(`${base}/api/isolations`, { headers: bearer(t) })).status;
      expect(await status(x)).toBe(401);
      for (const t of [y, r1, expired, mcpOnly]) expect(await status(t)).toBe(401);
    });
    const reps = await controlReports(sql);
    expect(reps.map(r => r.control_key)).toEqual(['suspended_actor:agent:x']);
    expect(reps[0]!.last_event['refused_as']).toBe('cutoff');
    expect(reps[0]!.last_event['isolation_id']).toBe(s.isolation.id);
    expect(reps[0]!.reason).toContain(`isolation ${s.isolation.id}`);
  });

  test('a resident\'s direct MCP — each tool call is one attempt, and reopening a session with a blocked token is also an attempt', async () => {
    const sql = await fresh();
    const keys = await generateTestKeyPair();
    const token = (await issueToken(sql, { sub: 'agent:x', caps: ['memory:read'], org: ORG, privateKey: keys.privateKey })).token;
    const server = await buildMcpServer({ sql, apiToken: token, userId: ORG, publicKey: keys.publicKey });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'cf', version: '0' });
    await client.connect(ct);
    try {
      await suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:holder', reason: '의심', org_id: ORG });
      const r = await client.callTool({ name: 'urgent.list', arguments: {} }) as { content: Array<{ text: string }>; isError?: boolean };
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toContain('token rejected');
      let [rep] = await controlReports(sql);
      expect(rep!.control_key).toBe('suspended_actor:agent:x');
      expect(rep!.last_event['surface']).toBe('mcp_tool');
      expect(rep!.last_event['tool']).toBe('urgent.list');
      await expect(buildMcpServer({ sql, apiToken: token, userId: ORG, publicKey: keys.publicKey })).rejects.toThrow(/rejected/);
      [rep] = await controlReports(sql);
      expect(rep!.occurrences).toBe(2);
      expect(rep!.last_event['surface']).toBe('mcp_session');
    } finally { await client.close(); }
  });
});

describe('issuance beyond scope', () => {
  test('outside its own token, outside the target\'s source, outside the organization and a suspended target (member path) accumulate in one report; no source and the root path do not', async () => {
    const sql = await fresh();
    const kp = await generateTestKeyPair();
    await member(sql, 'agent:nosrc');
    const x = (await issueToken(sql, { sub: 'agent:x', caps: ['memory:read', 'token:write'], org: ORG, privateKey: kp.privateKey, aud: 'rest' })).token;
    await withKeyedServer(sql, kp, async (base) => {
      const mint = (body: Record<string, unknown>) => fetch(`${base}/api/tokens`, { method: 'POST', headers: bearer(x), body: JSON.stringify({ ttl_sec: 600, ...body }) });
      const occ = async () => (await controlReports(sql)).find(r => r.control_key === 'issue_scope:agent:x')?.occurrences ?? 0;
      expect((await mint({ sub: 'agent:x', caps: ['memory:read', 'memory:write'], org: ORG })).status).toBe(403);
      expect(await occ()).toBe(1);
      expect((await mint({ sub: 'agent:y', caps: ['admin:write'], org: ORG })).status).toBe(403);
      expect(await occ()).toBe(2);
      expect((await mint({ sub: 'agent:y', caps: ['memory:read'], org: 'org:other' })).status).toBe(409);
      expect(await occ()).toBe(3);
      expect((await mint({ sub: 'agent:y', caps: ['memory:read'] })).status).toBe(403);
      expect(await occ()).toBe(4);
      expect((await mint({ sub: 'agent:nosrc', caps: ['memory:read'], org: ORG })).status).toBe(409);
      expect(await occ()).toBe(4);
      expect((await mint({ sub: 'agent:y', caps: ['memory:read'], org: ORG })).status).toBe(200);
      await suspendAgent(sql, { agent_id: 'agent:y', actor: 'agent:holder', reason: '의심', org_id: ORG });
      expect((await mint({ sub: 'agent:y', caps: ['memory:read'], org: ORG })).status).toBe(409);
      expect(await occ()).toBe(5);
    });
    const rules = (await events(sql)).map(e => e.meta_json['rule']);
    expect(rules).toEqual(['self_exceeds', 'delegate_exceeds_source', 'subject_not_in_org', 'org_boundary', 'to_suspended']);
    // An attempt by the root path (operator) is not a member's act — only the audit row (DENY) remains and no report accumulates.
    await expect(issueToken(sql, { sub: 'agent:y', caps: ['memory:read'], org: ORG, privateKey: kp.privateKey, actor: 'system:operator', issuer_kind: 'operator' }))
      .rejects.toThrow(/suspended/);
    expect((await events(sql)).length).toBe(5);
    const reps = (await controlReports(sql)).filter(r => r.control_key.startsWith('issue_scope:'));
    expect(reps.map(r => r.control_key)).toEqual(['issue_scope:agent:x']);
    expect(await noticesTo(sql, reps[0]!.id)).toEqual(['agent:conv', 'user:h']);
  });

  test('adding the suspend or release capability to a source without holding it — even if the source write is rolled back, the record of the attempt remains', async () => {
    const sql = await fresh();
    const kp = await generateTestKeyPair();
    await member(sql, 'agent:adm', { caps: ['admin:write'] });
    const adm = (await issueToken(sql, { sub: 'agent:adm', caps: ['admin:write'], org: ORG, privateKey: kp.privateKey, aud: 'rest' })).token;
    await withKeyedServer(sql, kp, async (base) => {
      const r = await fetch(`${base}/api/service-agents`, {
        method: 'POST', headers: bearer(adm),
        body: JSON.stringify({ agent_id: 'agent:puppet', kind: 'service', execution_profile: { caps: ['agent:resume'] }, org_id: ORG }),
      });
      expect(r.status).toBe(403);
    });
    expect((await sql`SELECT 1 FROM agents WHERE agent_id = 'agent:puppet'`).length).toBe(0);
    const [rep] = await controlReports(sql);
    expect(rep!.control_key).toBe('issue_scope:agent:adm');
    expect(rep!.last_event).toMatchObject({ rule: 'grant_guarded_cap', target: 'agent:puppet', caps: ['agent:resume'], surface: 'cap_source' });
  });

  test('a login by a suspended human is also an attempt (it is not the root path)', async () => {
    const sql = await fresh();
    const kp = await generateTestKeyPair();
    await member(sql, 'user:h2', { kind: 'human' });
    await suspendAgent(sql, { agent_id: 'user:h2', actor: 'agent:holder', reason: '계정 의심', org_id: ORG });
    await expect(issueToken(sql, { sub: 'user:h2', caps: [], org: ORG, privateKey: kp.privateKey, actor: 'user:h2', issuer_kind: 'login', aud: 'rest' }))
      .rejects.toThrow(/suspended/);
    const [rep] = await controlReports(sql);
    expect(rep!.control_key).toBe('suspended_actor:user:h2');
    expect(rep!.last_event['surface']).toBe('login');
    expect(rep!.recipients).toEqual(['agent:conv', 'user:h']);
  });
});

describe('report lifecycle and grounds', () => {
  test('recurrence after closing makes a new report; non-member principals and verification without a surface (library, diagnostics) leave none', async () => {
    const sql = await fresh();
    const kp = await generateTestKeyPair();
    const x = await issueToken(sql, { sub: 'agent:x', caps: ['memory:read'], org: ORG, privateKey: kp.privateKey, aud: 'rest' });
    const ghost = await issueToken(sql, { sub: 'agent:ghost', caps: ['memory:read'], org: ORG, privateKey: kp.privateKey, aud: 'rest' });
    await revokeWithAudit(sql, x.jti, 'user:h');
    await revokeWithAudit(sql, ghost.jti, 'user:h');
    await withKeyedServer(sql, kp, async (base) => {
      const hit = async (t: string) => expect((await fetch(`${base}/api/isolations`, { headers: bearer(t) })).status).toBe(401);
      await hit(x.token);
      const [a] = await controlReports(sql);
      await respondUrgentReport(sql, { org_id: ORG, actor: 'user:h', actorCaps: [], id: a!.id, action: 'take' });
      await respondUrgentReport(sql, { org_id: ORG, actor: 'user:h', actorCaps: [], id: a!.id, action: 'resolve', note: '하네스가 옛 토큰을 들고 있었다 — 갈아 끼움' });
      await hit(x.token);
      const reps = await controlReports(sql);
      expect(reps.length).toBe(2);
      expect(reps[1]!.id).not.toBe(a!.id);
      expect(reps[1]!.occurrences).toBe(1);
      expect(await noticesTo(sql, reps[1]!.id)).toEqual(['agent:conv', 'user:h']);
      await hit(ghost.token);
      expect((await controlReports(sql)).length).toBe(2);
    });
    const v = await verifyToken(sql, x.token, { publicKey: kp.publicKey });
    expect(v.ok).toBe(false);
    expect((await events(sql)).length).toBe(2);
  });

  test('an isolation based on this report is deterministic — even a human release needs a second confirmation, and the cutoff time = first occurrence', async () => {
    const sql = await fresh();
    const kp = await generateTestKeyPair();
    await member(sql, 'user:h2', { kind: 'human', caps: ['agent:resume'] });
    const x = await issueToken(sql, { sub: 'agent:x', caps: ['memory:read'], org: ORG, privateKey: kp.privateKey, aud: 'rest' });
    await revokeWithAudit(sql, x.jti, 'user:h');
    await withKeyedServer(sql, kp, async (base) => {
      expect((await fetch(`${base}/api/isolations`, { headers: bearer(x.token) })).status).toBe(401);
    });
    const [rep] = await controlReports(sql);
    const [ev] = await events(sql);
    const s = await suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:holder', reason: '회수된 토큰을 계속 쓴다', org_id: ORG, report_ids: [rep!.id] });
    expect(s.isolation.deterministic).toBe(true);
    const [evt] = await sql<Array<{ ts: string }>>`SELECT ts FROM audit_log WHERE id = ${ev!.id}`;
    expect(s.isolation.basis_at).toBe(Number(evt!.ts));
    const rel = await resumeAgent(sql, { agent_id: 'agent:x', actor: 'user:h2', reason: '하네스 문제였다', org_id: ORG });
    expect(rel.outcome).toBe('pending_confirmation');
  });

  test('a WebSocket message is also an attempt (the 1-minute re-check sweep is not), and the suspension signal closes the open connection immediately', async () => {
    const sql = await fresh();
    const kp = await generateTestKeyPair();
    const x = await issueToken(sql, { sub: 'agent:x', caps: ['memory:read'], org: ORG, privateKey: kp.privateKey, aud: 'rest' });
    const y = await issueToken(sql, { sub: 'agent:y', caps: ['memory:read'], org: ORG, privateKey: kp.privateKey, aud: 'rest' });
    await withKeyedServer(sql, kp, async (_base, port) => {
      const open = async (token: string): Promise<WebSocket> => {
        const ws = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(token));
        await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error('ws error')); });
        return ws;
      };
      const wx = await open(x.token);
      const closed = new Promise<void>((res) => { wx.onclose = () => res(); });
      await suspendAgent(sql, { agent_id: 'agent:x', actor: 'agent:holder', reason: '의심', org_id: ORG });
      await Promise.race([closed, new Promise<void>((_, rej) => setTimeout(() => rej(new Error('suspension did not close the open connection')), 3000))]);
      // Even if the signal is missed (another server instance, lost notification) every message is re-checked — simulated by changing only the suspended state, without a signal.
      const wy = await open(y.token);
      const next = () => new Promise<Record<string, unknown>>((res) => { wy.onmessage = (e) => res(JSON.parse(String(e.data))); });
      let msg = next();
      wy.send(JSON.stringify({ type: 'ping' }));
      expect((await msg)['type']).toBe('pong');
      await sql`UPDATE agents SET status = 'suspended' WHERE agent_id = 'agent:y'`;
      msg = next();
      wy.send(JSON.stringify({ type: 'ping' }));
      expect(String((await msg)['error'])).toContain('token rejected');
      try { wy.close(); } catch { /* the server already closed it */ }
    });
    const rep = (await controlReports(sql)).find((r) => r.control_key === 'suspended_actor:agent:y');
    expect(rep).toBeDefined();
    expect(rep!.last_event['surface']).toBe('ws_message');
  });
});

describe('verification point guard', () => {
  test('every place that verifies a token passes a surface or is in the list with a reason — it breaks if a new verification point appears without a surface', () => {
    const root = new URL('../src/', import.meta.url).pathname;
    const NO_SURFACE: Record<string, { verify?: number; standing?: number; why: string }> = {
      'cli.ts': { verify: 1, why: '`token verify` — operator diagnostic (the CLI with a member token passes surface cli through resolveCaller)' },
      'messages.ts': { verify: 1, why: 'optional capability_token check inside the library (CLI grant path) — the surface is whoever calls it' },
      'memory.ts': { verify: 1, why: 'same library check' },
      'perms.ts': { verify: 1, why: 'same library check (grant/revoke)' },
      'server.ts': { standing: 2, why: 'one-minute recheck sweep of open WebSockets and the event stream (SSE) — a check the server does on its own, not an attempt by a member' },
    };
    const found: Record<string, { verify: number; standing: number }> = {};
    for (const f of readdirSync(root).filter(n => n.endsWith('.ts'))) {
      const src = readFileSync(`${root}${f}`, 'utf8');
      for (const [kind, re] of [['verify', /verifyToken\(/g], ['standing', /tokenStanding\(/g]] as const) {
        for (const m of src.matchAll(re)) {
          const before = src.slice(Math.max(0, m.index! - 30), m.index!);
          if (/function\s+$/.test(before)) continue;
          let depth = 0, i = m.index! + m[0].length - 1, end = i;
          for (; i < src.length; i++) { if (src[i] === '(') depth++; else if (src[i] === ')') { depth--; if (depth === 0) { end = i; break; } } }
          const call = src.slice(m.index!, end + 1);
          if (/surface/.test(call)) continue;
          found[f] = found[f] ?? { verify: 0, standing: 0 };
          found[f]![kind]++;
        }
      }
    }
    const expected = Object.fromEntries(Object.entries(NO_SURFACE).map(([f, v]) => [f, { verify: v.verify ?? 0, standing: v.standing ?? 0 }]));
    expect(found).toEqual(expected);
    for (const v of Object.values(NO_SURFACE)) expect(v.why.length).toBeGreaterThan(10);
  });
});
