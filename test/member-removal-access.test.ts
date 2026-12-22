import { test, expect, describe, afterAll } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { issueToken, clearRevokedForTest } from '../src/auth.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { makeKeys, insertFact } from './adversarial/_helpers.ts';

// A member's access to an organization ends with its membership — its tokens for that organization, its connections there, and its sign-in to it.

const A = 'org:rmacc-a';
const B = 'org:rmacc-b';
const ADMIN = 'user:rmacc-admin';
const ADMIN_CAPS = ['admin:read', 'admin:write', 'token:write'];
const Q = 'user:rmacc-q';      // a member of A and of B
const P = 'user:rmacc-p';      // registered in A (agents.org_id), with a Google link
const EMAIL = 'rmacc-p@example.invalid';
const SECRET = 'rmacc org A confidential fact';
const REDIRECT = 'http://127.0.0.1:1/cb';
type J = Record<string, unknown>;

afterAll(async () => { await closeTestDb(); });

async function human(sql: DB, id: string, caps: string[], org: string): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, 'human', ${sql.json({ caps } as never)}, 'active', ${org}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
}

async function setup() {
  clearRevokedForTest();
  const sql = await openTestDb();
  await ensureOrg(sql, A, A);
  await ensureOrg(sql, B, B);
  await human(sql, ADMIN, ADMIN_CAPS, A);
  await addOrgMember(sql, A, ADMIN);
  await human(sql, Q, ['memory:read', 'messages:read'], A);
  await addOrgMember(sql, A, Q);
  await addOrgMember(sql, B, Q);
  await insertFact(sql, { org_id: A, topic: SECRET });
  const keys = await makeKeys();
  const prev = { req: process.env['SEDEON_API_REQUIRE_TOKEN'] };
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  let signedIn = '';
  // Only Google's signature check is stubbed; the link lookup, the organization and the issuance are the product path.
  const handle = await startServer({ sql, publicKey: keys.publicKey, privateKey: keys.privateKey, kek: null, port: 0, oauth: {}, mcpHttp: {},
    googleVerifier: async () => ({ email: signedIn, email_verified: true, sub: 'g-rmacc', hd: 'example.invalid' }) });
  const base = `http://localhost:${handle.server.port}`;
  const tok = async (sub: string, caps: string[], org: string) =>
    (await issueToken(sql, { sub, caps, org, privateKey: keys.privateKey, ttl_sec: 3600, aud: 'rest', actor: ADMIN, issuer_kind: 'member' }));
  const call = async (t: string | null, method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { ...(t ? { Authorization: `Bearer ${t}` } : {}), 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const raw = await r.text();
    let b: J; try { b = JSON.parse(raw) as J; } catch { b = { raw }; }
    return { status: r.status, body: b, raw };
  };
  const signIn = async (email: string) => {
    signedIn = email;
    return call(null, 'POST', '/api/auth/google', { id_token: 'x' });
  };
  const stop = async () => {
    if (prev.req === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prev.req;
    await handle.stop();
  };
  return { sql, base, tok, call, signIn, stop };
}

/** A self-connection of the token's subject, its code exchanged. */
async function connect(base: string, signIn: string): Promise<{ grant: string; access: string }> {
  const reg = await fetch(`${base}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'c', redirect_uris: [REDIRECT] }) });
  const client_id = (await reg.json() as J)['client_id'] as string;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const a = await fetch(`${base}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'x' })}`, { redirect: 'manual' });
  const request = new URL(a.headers.get('location')!, 'http://x').searchParams.get('request')!;
  const ok = await fetch(`${base}/api/oauth/requests/${request}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${signIn}`, 'Content-Type': 'application/json' }, body: '{}' });
  expect(ok.status).toBe(200);
  const okBody = await ok.json() as J;
  const code = new URL(okBody['redirect_to'] as string).searchParams.get('code')!;
  const t = await fetch(`${base}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: REDIRECT }) });
  expect(t.status).toBe(200);
  return { grant: okBody['grant_id'] as string, access: (await t.json() as J)['access_token'] as string };
}

describe('removing a member from an organization', () => {
  test('revokes its tokens for that organization and ends its connections there, and leaves its other organization alone', async () => {
    const s = await setup();
    try {
      const admin = (await s.tok(ADMIN, ADMIN_CAPS, A)).token;
      const qA = await s.tok(Q, ['memory:read', 'messages:read'], A);
      const qB = (await s.tok(Q, ['memory:read'], B)).token;
      const conn = await connect(s.base, qA.token);
      const before = await s.call(qA.token, 'GET', '/api/memories');
      expect(before.status).toBe(200);
      expect(before.raw).toContain(SECRET);
      expect((await s.call(conn.access, 'GET', '/api/memories')).status).toBe(200);

      const rm = await s.call(admin, 'DELETE', `/api/orgs/${A}/members/${encodeURIComponent(Q)}`);
      expect(rm.status).toBe(200);
      expect(rm.body['removed']).toBe(true);

      const after = await s.call(qA.token, 'GET', '/api/memories');
      expect(after.status).toBe(401);
      expect(after.raw).not.toContain(SECRET);
      expect((await s.call(conn.access, 'GET', '/api/memories')).status).toBe(401);
      const [g] = await s.sql<Array<{ ended_at: string | null }>>`SELECT ended_at FROM oauth_grants WHERE id = ${conn.grant}`;
      expect(g!.ended_at).not.toBeNull();
      const [audit] = await s.sql<Array<{ meta_json: J }>>`
        SELECT meta_json FROM audit_log WHERE op = 'REVOKE' AND target_kind = 'org' AND target_id = ${Q} AND org_id = ${A}`;
      // the sign-in token, and the access token the connection was issued
      expect(audit!.meta_json).toMatchObject({ removed_from: A, revoked_tokens: 2, ended_connections: 1 });

      // Its membership of B is untouched.
      expect((await s.call(qB, 'GET', '/api/memories')).status).toBe(200);
    } finally { await s.stop(); }
  });

  test('a removed person no longer signs in to the organization with Google, and signs in again once added back', async () => {
    const s = await setup();
    try {
      const admin = (await s.tok(ADMIN, ADMIN_CAPS, A)).token;
      expect((await s.call(admin, 'POST', '/api/service-agents', { agent_id: P, kind: 'human' })).status).toBe(200);
      expect((await s.call(admin, 'POST', `/api/orgs/${A}/members`, { agent_id: P })).status).toBe(200);
      expect((await s.call(admin, 'POST', '/api/oidc/identities', { email: EMAIL, agent_id: P, caps: ['memory:read'] })).status).toBe(200);
      const first = await s.signIn(EMAIL);
      expect(first.status).toBe(200);
      const t1 = first.body['token'] as string;
      expect((await s.call(t1, 'GET', '/api/memories')).status).toBe(200);

      expect((await s.call(admin, 'DELETE', `/api/orgs/${A}/members/${encodeURIComponent(P)}`)).status).toBe(200);
      const refused = await s.signIn(EMAIL);
      expect(refused.status).toBe(403);
      expect(String(refused.body['error'])).toBe(`'${P}' is not a member of ${A} — ask an admin of ${A} to add you, then sign in again`);
      expect((await s.call(t1, 'GET', '/api/memories')).status).toBe(401);

      expect((await s.call(admin, 'POST', `/api/orgs/${A}/members`, { agent_id: P })).status).toBe(200);
      const again = await s.signIn(EMAIL);
      expect(again.status).toBe(200);
      expect((await s.call(again.body['token'] as string, 'GET', '/api/memories')).status).toBe(200);
    } finally { await s.stop(); }
  });
});
