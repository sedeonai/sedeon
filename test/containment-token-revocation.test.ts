import { wsProtocols } from './_ws.ts';
import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import {
  generateTestKeyPair, issueToken, verifyToken, revokeWithAudit, cutOffSubjectTokens, clearRevokedForTest, TokenRefusedError,
} from '../src/auth.ts';
import { registerAgent } from '../src/principals.ts';
import { linkIdentity, unlinkIdentity } from '../src/oidc.ts';
import { listStandingAgents } from '../src/execution-backend.ts';
import { suspendAgent } from '../src/agent-suspension.ts';
import { decisionStakeholders } from '../src/stakeholders.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { startServer } from '../src/server.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:cr';
async function fresh(): Promise<{ sql: DB; privateKey: CryptoKey | Uint8Array; publicKey: CryptoKey | Uint8Array }> {
  const sql = await openTestDb();
  clearRevokedForTest();
  await ensureOrg(sql, ORG, ORG);
  await ensureOrg(sql, 'org:other', 'org:other');
  for (const a of ['agent:a', 'agent:b', 'agent:admin', 'agent:s', 'agent:r']) await addOrgMember(sql, ORG, a);
  await addOrgMember(sql, 'org:other', 'agent:x');
  const { privateKey, publicKey } = await generateTestKeyPair();
  return { sql, privateKey, publicKey };
}
const mint = (sql: DB, privateKey: CryptoKey | Uint8Array, sub: string, o: { caps?: string[]; org?: string; ts?: number; ttl_sec?: number } = {}) =>
  issueToken(sql, { sub, caps: o.caps ?? ['memory:read'], privateKey, org: o.org ?? ORG, ...(o.ts != null ? { ts: o.ts } : {}), ...(o.ttl_sec != null ? { ttl_sec: o.ttl_sec } : {}) });
async function withServer<T>(sql: DB, publicKey: CryptoKey | Uint8Array, fn: (base: string, port: number) => Promise<T>): Promise<T> {
  const prev = process.env['SEDEON_API_REQUIRE_TOKEN'];
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const port = 23000 + Math.floor(Math.random() * 2000);
  const handle = await startServer({ sql, publicKey, port, kek: null });
  try { return await fn(`http://localhost:${port}`, port); } finally {
    await handle.stop();
    if (prev === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev;
  }
}
const bearer = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

describe('persistent revocation and cutoff time', () => {
  test('revocation survives across processes — even with memory cleared (restart, CLI revocation from another process), a verification given the DB refuses', async () => {
    const { sql, privateKey, publicKey } = await fresh();
    const { token, jti } = await mint(sql, privateKey, 'agent:a');
    const r = await revokeWithAudit(sql, jti, 'system:operator');
    expect(r).toEqual({ found: true, sub: 'agent:a', org_id: ORG });
    clearRevokedForTest();                                                         // another process = the in-memory set is empty
    expect(await verifyToken(sql, token, { publicKey })).toMatchObject({ ok: false, reason: 'revoked' });
    const [row] = await sql<Array<{ sub: string; org_id: string; revoked_by: string }>>`SELECT sub, org_id, revoked_by FROM token_revocations WHERE jti = ${jti}`;
    expect(row).toEqual({ sub: 'agent:a', org_id: ORG, revoked_by: 'system:operator' });
    const [a] = await sql<Array<{ org_id: string; meta_json: { sub: string } }>>`SELECT org_id, meta_json FROM audit_log WHERE op = 'TOKEN_REVOKED' AND target_id = ${jti}`;
    expect(a).toMatchObject({ org_id: ORG, meta_json: { sub: 'agent:a' } });
  });

  test('per-principal cutoff time — tokens issued before it are invalid (cutoff), those issued in the same millisecond or later are valid, other principals are unaffected', async () => {
    const { sql, privateKey, publicKey } = await fresh();
    const t0 = now() - 10_000;
    const old = await mint(sql, privateKey, 'agent:a', { ts: t0 });
    const other = await mint(sql, privateKey, 'agent:b', { ts: t0 });
    const nb = await cutOffSubjectTokens(sql, { sub: 'agent:a', actor: 'agent:admin', t: t0 + 5_000, reason: 'test' });
    expect(nb).toBe(t0 + 5_000);
    const same = await mint(sql, privateKey, 'agent:a', { ts: t0 + 5_000 });
    expect(await verifyToken(sql, old.token, { publicKey })).toMatchObject({ ok: false, reason: 'cutoff' });
    expect((await verifyToken(sql, same.token, { publicKey })).ok).toBe(true);
    expect((await verifyToken(sql, other.token, { publicKey })).ok).toBe(true);
    await cutOffSubjectTokens(sql, { sub: 'agent:a', actor: 'agent:admin', t: t0 + 1_000 });
    const [k] = await sql<Array<{ not_before: string }>>`SELECT not_before FROM subject_token_cutoffs WHERE sub = 'agent:a'`;
    expect(Number(k!.not_before)).toBe(t0 + 5_000);
  });

  test('an old token without a millisecond claim is compared by the second — it reads as earlier, so it errs only toward invalid', async () => {
    const { sql, privateKey, publicKey } = await fresh();
    const { SignJWT } = await import('jose');
    const t = Math.floor(now() / 1000) * 1000 + 700;                                 // an old token issued at 700 ms of that second
    const legacy = await new SignJWT({ caps: ['memory:read'], org: ORG }).setProtectedHeader({ alg: 'EdDSA' })
      .setSubject('agent:a').setIssuer('sedeon-auth').setIssuedAt(Math.floor(t / 1000)).setExpirationTime(Math.floor(t / 1000) + 3600)
      .setJti('LEGACYJTI0000000000000000').sign(privateKey);
    await cutOffSubjectTokens(sql, { sub: 'agent:a', actor: 'agent:admin', t: t - 200 });
    expect(await verifyToken(sql, legacy, { publicKey })).toMatchObject({ ok: false, reason: 'cutoff' });
  });

  test('a resident\'s direct MCP re-checks on every tool call — a call after revocation does not run, and the block is audited only once', async () => {
    const { sql, privateKey, publicKey } = await fresh();
    const { token, jti } = await mint(sql, privateKey, 'agent:a');
    const server = await buildMcpServer({ sql, apiToken: token, userId: ORG, publicKey });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'cr', version: '0' });
    await client.connect(ct);
    try {
      const call = async () => (await client.callTool({ name: 'urgent.list', arguments: {} })) as { isError?: boolean; content: Array<{ text: string }> };
      expect((await call()).isError).toBeFalsy();
      await sql`INSERT INTO token_revocations (jti, iss, sub, org_id, revoked_at, revoked_by) VALUES (${jti}, 'sedeon-auth', 'agent:a', ${ORG}, ${now()}, 'system:operator')`;
      const r1 = await call();
      expect(r1.isError).toBe(true);
      expect(r1.content[0]!.text).toContain('token rejected: revoked');
      await call();
      const fails = await sql`SELECT 1 FROM audit_log WHERE op = 'TOKEN_VERIFY_FAILED' AND target_id = ${jti} AND reason = 'revoked'`;
      expect(fails.length).toBe(1);
    } finally { await client.close(); }
  });

  test('WebSocket re-checks on every message (including revocation from another process), and when the server revokes it closes the open connection', async () => {
    const { sql, privateKey, publicKey } = await fresh();
    const one = await mint(sql, privateKey, 'agent:a');
    const two = await mint(sql, privateKey, 'agent:b');
    await withServer(sql, publicKey, async (base, port) => {
      const open = async (token: string) => {
        const ws = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(token));
        await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error('ws error')); });
        return ws;
      };
      const closed = (ws: WebSocket) => new Promise<number>((res) => { ws.onclose = (e) => res(e.code); });
      const next = (ws: WebSocket) => new Promise<Record<string, unknown>>((res) => { ws.onmessage = (e) => res(JSON.parse(String(e.data))); });
      const w1 = await open(one.token);
      let msg = next(w1);
      w1.send(JSON.stringify({ type: 'ping' }));
      expect((await msg)['type']).toBe('pong');
      await sql`INSERT INTO token_revocations (jti, iss, sub, org_id, revoked_at, revoked_by) VALUES (${one.jti}, 'sedeon-auth', 'agent:a', ${ORG}, ${now()}, 'system:operator')`;
      msg = next(w1);
      const c1 = closed(w1);
      w1.send(JSON.stringify({ type: 'ping' }));
      expect((await msg)['error']).toBe('token rejected: revoked');
      expect(await c1).toBe(4401);
      const w2 = await open(two.token);
      const c2 = closed(w2);
      const admin = await mint(sql, privateKey, 'agent:admin', { caps: ['token:write'] });
      expect((await fetch(`${base}/api/tokens/${two.jti}`, { method: 'DELETE', headers: bearer(admin.token) })).status).toBe(200);
      expect(await c2).toBe(4401);
    });
  });

  test('single revocation — a missing token gives 404, a token issued by another organization also gives 404 (same answer as a missing token), and a revoked token is still refused by REST after a restart', async () => {
    const { sql, privateKey, publicKey } = await fresh();
    const mine = await mint(sql, privateKey, 'agent:a');
    const theirs = await mint(sql, privateKey, 'agent:x', { org: 'org:other' });
    const admin = await mint(sql, privateKey, 'agent:admin', { caps: ['token:write', 'admin:read'] });
    await withServer(sql, publicKey, async (base) => {
      expect((await fetch(`${base}/api/tokens/NOPE`, { method: 'DELETE', headers: bearer(admin.token) })).status).toBe(404);
      // A token issued by another organization gets the same answer as a missing one — a 403 would reveal that the token exists.
      expect((await fetch(`${base}/api/tokens/${theirs.jti}`, { method: 'DELETE', headers: bearer(admin.token) })).status).toBe(404);
      expect((await fetch(`${base}/api/tokens/${mine.jti}`, { method: 'DELETE', headers: bearer(admin.token) })).status).toBe(200);
      clearRevokedForTest();                                                       // server restart = the in-memory set is empty — the table must block it
      const r = await fetch(`${base}/api/me`, { headers: bearer(mine.token) });
      expect(r.status).toBe(401);
      expect(await r.text()).toContain('revoked');
    });
  });

  test('bulk revocation (REST) — raises the cutoff time to cut earlier tokens, new tokens work, a principal of another organization gets 403', async () => {
    const { sql, privateKey, publicKey } = await fresh();
    const old = await mint(sql, privateKey, 'agent:a', { ts: now() - 5_000 });
    const admin = await mint(sql, privateKey, 'agent:admin', { caps: ['token:write'] });
    await withServer(sql, publicKey, async (base) => {
      expect((await fetch(`${base}/api/agents/agent:x/revoke-tokens`, { method: 'POST', headers: bearer(admin.token), body: '{}' })).status).toBe(403);
      const r = await fetch(`${base}/api/agents/agent:a/revoke-tokens`, { method: 'POST', headers: bearer(admin.token), body: JSON.stringify({ reason: 'leaked' }) });
      expect(r.status).toBe(200);
      const after = await mint(sql, privateKey, 'agent:a');
      expect((await fetch(`${base}/api/me`, { headers: bearer(old.token) })).status).toBe(401);
      expect((await fetch(`${base}/api/me`, { headers: bearer(after.token) })).status).toBe(200);
      const [a] = await sql<Array<{ actor: string; meta_json: { reason: string } }>>`SELECT actor, meta_json FROM audit_log WHERE op = 'TOKEN_CUTOFF' AND target_id = 'agent:a'`;
      expect(a).toMatchObject({ actor: 'agent:admin', meta_json: { reason: 'leaked' } });
    });
  });
});

describe('no issuance to a suspended principal', () => {
  test('the issuance function refuses — member issuance (REST) gives 409, calling it directly throws TokenRefusedError', async () => {
    const { sql } = await fresh();
    await registerAgent(sql, { agent_id: 'agent:a', org_id: ORG });
    await sql`UPDATE agents SET status = 'suspended' WHERE agent_id = 'agent:a'`;
    // The member issuance path runs only with the server's signing key — pass it as PEM (passing only the public key starts the server without a signing key)
    const { privateKey, privatePem, publicPem } = await generateTestKeyPair();
    await expect(mint(sql, privateKey, 'agent:a')).rejects.toBeInstanceOf(TokenRefusedError);
    const issuer = await mint(sql, privateKey, 'agent:admin', { caps: ['token:write', 'memory:read'] });
    await registerAgent(sql, { agent_id: 'agent:a', org_id: ORG, execution_profile: { caps: ['memory:read'] } });
    const prev = { priv: process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'], pub: process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'], req: process.env['SEDEON_API_REQUIRE_TOKEN'] };
    process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] = privatePem;
    process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] = publicPem;
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const port = 23000 + Math.floor(Math.random() * 2000);
    const handle = await startServer({ sql, port, kek: null });
    try {
      const r = await fetch(`http://localhost:${port}/api/tokens`, { method: 'POST', headers: bearer(issuer.token),
        body: JSON.stringify({ sub: 'agent:a', caps: ['memory:read'], ttl_sec: 600, org: ORG }) });
      expect(r.status).toBe(409);
      expect(await r.text()).toContain('suspended');
    } finally {
      await handle.stop();
      for (const [k, v] of [['SEDEON_AUTH_PRIVATE_KEY_PEM', prev.priv], ['SEDEON_AUTH_PUBLIC_KEY_PEM', prev.pub], ['SEDEON_API_REQUIRE_TOKEN', prev.req]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
    expect((await sql`SELECT 1 FROM audit_log WHERE op = 'TOKEN_ISSUED' AND meta_json->>'sub' = 'agent:a'`).length).toBe(0);
  });

  test('the supervisor\'s standing list contains only active principals — a suspended one drops off the list (stopped on the next round)', async () => {
    const { sql } = await fresh();
    for (const id of ['agent:w1', 'agent:w2']) {
      await registerAgent(sql, { agent_id: id, org_id: ORG, execution_profile: { caps: ['memory:read'] } });
      await sql`UPDATE agents SET standing = TRUE WHERE agent_id = ${id}`;
    }
    expect((await listStandingAgents(sql)).map(a => a.agent_id)).toEqual(['agent:w1', 'agent:w2']);
    await sql`UPDATE agents SET status = 'suspended' WHERE agent_id = 'agent:w2'`;
    expect((await listStandingAgents(sql)).map(a => a.agent_id)).toEqual(['agent:w1']);
  });
});

describe('listing', () => {
  test('the principal field is the token\'s principal, the issuer is separate, status is the same judgement as verification (revocation, cutoff, expiry), organization-scoped', async () => {
    const { sql, privateKey, publicKey } = await fresh();
    const t = now();
    const live = await issueToken(sql, { sub: 'agent:a', caps: ['memory:read'], privateKey, org: ORG, actor: 'system:operator', issuer_kind: 'operator' });
    const rev = await mint(sql, privateKey, 'agent:b');
    await revokeWithAudit(sql, rev.jti, 'agent:admin');
    const cut = await mint(sql, privateKey, 'agent:s', { ts: t - 5_000 });
    await cutOffSubjectTokens(sql, { sub: 'agent:s', actor: 'agent:admin', t: t - 1_000 });
    const exp = await mint(sql, privateKey, 'agent:r', { ts: t - 7_200_000, ttl_sec: 60 });
    await mint(sql, privateKey, 'agent:x', { org: 'org:other' });
    const reader = await mint(sql, privateKey, 'agent:admin', { caps: ['admin:read'] });
    await withServer(sql, publicKey, async (base) => {
      const body = await (await fetch(`${base}/api/tokens`, { headers: bearer(reader.token) })).json() as { rows: Array<{ jti: string; sub: string; issued_by: string; state: string; org_id: string }> };
      const by = Object.fromEntries(body.rows.map(r => [r.jti, r]));
      expect(by[live.jti]).toMatchObject({ sub: 'agent:a', issued_by: 'system:operator', state: 'active' });
      expect(by[rev.jti]!.state).toBe('revoked');
      expect(by[cut.jti]!.state).toBe('cut_off');
      expect(by[exp.jti]!.state).toBe('expired');
      expect(body.rows.every(r => r.org_id === ORG)).toBe(true);
    });
  });
});

describe('capability source record', () => {
  type Change = { actor: string; meta_json: { source: string; email?: string; before: string[] | null; after: string[] | null; added: string[]; removed: string[]; writer_kind?: string } };
  const changes = (sql: DB, target: string) =>
    sql<Change[]>`SELECT actor, meta_json FROM audit_log WHERE op = 'CAP_SOURCE_CHANGED' AND target_id = ${target} ORDER BY ts, id`;

  test('profile — the first creation is recorded (no before-state), adding only records, removing raises the cutoff so old tokens are cut, unchanged leaves no record', async () => {
    const { sql, privateKey, publicKey } = await fresh();
    const w = { actor: 'agent:admin', kind: 'member' as const };
    const t = now();
    await registerAgent(sql, { agent_id: 'agent:a', org_id: ORG, execution_profile: { caps: ['memory:read'] }, writer: w, ts: t - 4_000 });
    await registerAgent(sql, { agent_id: 'agent:a', org_id: ORG, execution_profile: { caps: ['memory:read', 'task:claim'] }, writer: w, ts: t - 3_000 });
    const tok = await mint(sql, privateKey, 'agent:a', { ts: t - 2_000, caps: ['memory:read', 'task:claim'] });
    expect((await verifyToken(sql, tok.token, { publicKey })).ok).toBe(true);
    await registerAgent(sql, { agent_id: 'agent:a', org_id: ORG, execution_profile: { caps: ['memory:read'] }, writer: w, ts: t });
    await registerAgent(sql, { agent_id: 'agent:a', org_id: ORG, execution_profile: { caps: ['memory:read'] }, writer: w });
    await registerAgent(sql, { agent_id: 'agent:a', org_id: ORG, display_name: 'A' });
    const rows = await changes(sql, 'agent:a');
    expect(rows.map(r => [r.meta_json.before, r.meta_json.added, r.meta_json.removed])).toEqual([
      [null, ['memory:read'], []], [['memory:read'], ['task:claim'], []], [['memory:read', 'task:claim'], [], ['task:claim']],
    ]);
    expect(rows.every(r => r.actor === 'agent:admin' && r.meta_json.writer_kind === 'member')).toBe(true);
    expect(await verifyToken(sql, tok.token, { publicKey })).toMatchObject({ ok: false, reason: 'cutoff' });
  });

  test('login identity — create, change, move to another principal (the old principal loses it and gets a cutoff), unlink', async () => {
    const { sql } = await fresh();
    const w = { actor: 'agent:admin', kind: 'member' as const };
    const t = now();
    await linkIdentity(sql, 'Who@Example.com', 'agent:a', ['memory:read'], t - 4_000, ORG, w);
    await linkIdentity(sql, 'who@example.com', 'agent:a', ['memory:read', 'messages:send'], t - 3_000, ORG, w);
    await linkIdentity(sql, 'who@example.com', 'agent:b', ['memory:read'], t - 2_000, ORG, w);
    await unlinkIdentity(sql, 'who@example.com', w, t - 1_000);
    const a = await changes(sql, 'agent:a');
    expect(a.map(r => [r.meta_json.email, r.meta_json.before, r.meta_json.after])).toEqual([
      ['who@example.com', null, ['memory:read']], ['who@example.com', ['memory:read'], ['memory:read', 'messages:send']],
      ['who@example.com', ['memory:read', 'messages:send'], null],
    ]);
    const b = await changes(sql, 'agent:b');
    expect(b.map(r => [r.meta_json.before, r.meta_json.after])).toEqual([[null, ['memory:read']], [['memory:read'], null]]);
    const cut = await sql<Array<{ sub: string; not_before: string }>>`SELECT sub, not_before FROM subject_token_cutoffs ORDER BY sub`;
    expect(cut.map(c => [c.sub, Number(c.not_before)])).toEqual([['agent:a', t - 2_000], ['agent:b', t - 1_000]]);
  });

  test('stakeholder — a member who changed the target\'s source cannot release it, and the root path gives a lineage warning', async () => {
    const { sql } = await fresh();
    await registerAgent(sql, { agent_id: 'agent:a', org_id: ORG, execution_profile: { caps: ['memory:read'] }, writer: { actor: 'system:operator', kind: 'operator' } });
    await registerAgent(sql, { agent_id: 'agent:a', org_id: ORG, execution_profile: { caps: ['memory:read', 'task:claim'] }, writer: { actor: 'agent:r', kind: 'member' } });
    await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:s', reason: 'test', org_id: ORG });
    const check = await decisionStakeholders(sql, { org_id: ORG, target: 'agent:a', decision: 'resume' });
    expect(check.forbidden).toContainEqual({ agent_id: 'agent:r', why: 'source_changer' });
    expect(check.lineage_warnings).toContain('cap source changed via the root path (operator)');
  });

  test('a source written via REST — the writer is that token\'s identity (member path), for profile and login identity alike', async () => {
    const { sql, privateKey, publicKey } = await fresh();
    const admin = await mint(sql, privateKey, 'agent:admin', { caps: ['admin:write'] });
    await withServer(sql, publicKey, async (base) => {
      expect((await fetch(`${base}/api/service-agents`, { method: 'POST', headers: bearer(admin.token),
        body: JSON.stringify({ agent_id: 'agent:n', org_id: ORG, execution_profile: { caps: ['memory:read'] } }) })).status).toBe(200);
      expect((await fetch(`${base}/api/oidc/identities`, { method: 'POST', headers: bearer(admin.token),
        body: JSON.stringify({ email: 'n@example.com', agent_id: 'agent:n', caps: ['memory:read'] }) })).status).toBe(200);
      expect((await fetch(`${base}/api/oidc/identities`, { method: 'DELETE', headers: bearer(admin.token),
        body: JSON.stringify({ email: 'n@example.com' }) })).status).toBe(200);
    });
    const rows = await changes(sql, 'agent:n');
    expect(rows.map(r => [r.meta_json.source, r.actor, r.meta_json.writer_kind])).toEqual([
      ['profile', 'agent:admin', 'member'], ['login', 'agent:admin', 'member'], ['login', 'agent:admin', 'member'],
    ]);
  });

  test('only a holder can add the suspend or release capability to a source (member path) — without it 403, neither write nor record remains, removing and the root path work', async () => {
    const { sql, privateKey, publicKey } = await fresh();
    const admin = await mint(sql, privateKey, 'agent:admin', { caps: ['admin:write'] });
    const holder = await mint(sql, privateKey, 'agent:r', { caps: ['admin:write', 'agent:resume'] });
    await registerAgent(sql, { agent_id: 'agent:p', org_id: ORG, execution_profile: { caps: ['memory:read'] }, writer: { actor: 'system:operator', kind: 'script' } });
    const profileCaps = async () => ((await sql<Array<{ caps: string[] }>>`SELECT execution_profile->'caps' AS caps FROM agents WHERE agent_id = 'agent:p'`)[0]!.caps);
    await withServer(sql, publicKey, async (base) => {
      const put = (tok: string, caps: string[]) => fetch(`${base}/api/service-agents`, { method: 'POST', headers: bearer(tok),
        body: JSON.stringify({ agent_id: 'agent:p', org_id: ORG, execution_profile: { caps } }) });
      const r = await put(admin.token, ['memory:read', 'agent:resume']);
      expect(r.status).toBe(403);
      expect(await r.text()).toContain('agent:resume');
      expect(await profileCaps()).toEqual(['memory:read']);
      expect((await put(admin.token, ['memory:read', 'task:claim'])).status).toBe(200);
      expect((await put(holder.token, ['memory:read', 'task:claim', 'agent:resume'])).status).toBe(200);
      expect((await put(admin.token, ['memory:read'])).status).toBe(200);
      const link = await fetch(`${base}/api/oidc/identities`, { method: 'POST', headers: bearer(admin.token),
        body: JSON.stringify({ email: 'p@example.com', agent_id: 'agent:p', caps: ['agent:suspend'] }) });
      expect(link.status).toBe(403);
      expect((await sql`SELECT 1 FROM oidc_identities WHERE email = 'p@example.com'`).length).toBe(0);
    });
    await registerAgent(sql, { agent_id: 'agent:p', org_id: ORG, execution_profile: { caps: ['memory:read', 'agent:suspend'] }, writer: { actor: 'system:operator', kind: 'script' } });
    expect(await profileCaps()).toEqual(['memory:read', 'agent:suspend']);
    const refused = await sql`SELECT 1 FROM audit_log WHERE op = 'CAP_SOURCE_CHANGED' AND target_id = 'agent:p' AND meta_json->'added' ? 'agent:resume' AND actor = 'agent:admin'`;
    expect(refused.length).toBe(0);
  });

  test('independence — confirmed when history is recorded from the start and the issuance path is known; unconfirmed for a source that predates the record or whose writer is unknown', async () => {
    const { sql, privateKey } = await fresh();
    await registerAgent(sql, { agent_id: 'agent:a', org_id: ORG, execution_profile: { caps: ['memory:read'] }, writer: { actor: 'system:operator', kind: 'operator' } });
    await issueToken(sql, { sub: 'agent:a', caps: ['memory:read'], privateKey, org: ORG, actor: 'system:operator', issuer_kind: 'operator' });
    await suspendAgent(sql, { agent_id: 'agent:a', actor: 'agent:s', reason: 'test', org_id: ORG });
    const ok = await decisionStakeholders(sql, { org_id: ORG, target: 'agent:a', decision: 'resume' });
    expect(ok.independence).toBe('verified');
    expect(ok.unverified_reasons).toEqual([]);
    await sql`INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
              VALUES ('agent:b', 'service', ${sql.json({ caps: ['memory:read'] } as never)}, 'active', ${ORG}, ${now()}, ${now()})`;
    const pre = await decisionStakeholders(sql, { org_id: ORG, target: 'agent:b', decision: 'dismiss' });
    expect(pre.independence).toBe('unverified');
    expect(pre.unverified_reasons.join(' ')).toContain('unknown history');
    await registerAgent(sql, { agent_id: 'agent:c', org_id: ORG, execution_profile: { caps: ['memory:read'] } });
    const unknown = await decisionStakeholders(sql, { org_id: ORG, target: 'agent:c', decision: 'dismiss' });
    expect(unknown.unverified_reasons.join(' ')).toContain('unknown origin');
  });
});
