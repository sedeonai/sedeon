import { test, expect, afterAll, describe } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { generateTestKeyPair, issueToken, revokeWithAudit, clearRevokedForTest } from '../src/auth.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';

// A connection is answered by a person signed in to the app, and lives no longer than the token that approved it may.

const ORG = 'org:oauthhard';
const P = 'user:oauthhard-person';   // a person with a cap source and no issuing cap
const P_CAPS = ['memory:read', 'messages:read'];
const ADMIN = 'user:oauthhard-admin';
const ADMIN_CAPS = ['admin:read', 'admin:write', 'token:write'];
const REDIRECT = 'http://127.0.0.1:1/cb';
type J = Record<string, unknown>;

afterAll(async () => { await closeTestDb(); });

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
const payloadOf = (token: string): J => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as J;

async function api(base: string, token: string | null, path: string, method = 'GET', body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) as J };
}
async function tokenCall(base: string, form: Record<string, string>) {
  const res = await fetch(`${base}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
  return { status: res.status, body: await res.json() as J };
}
async function start(base: string, name: string) {
  const reg = await fetch(`${base}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT] }) });
  expect([200, 201]).toContain(reg.status);
  const client_id = (await reg.json() as J)['client_id'] as string;
  const { verifier, challenge } = pkce();
  const a = await fetch(`${base}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id, redirect_uri: REDIRECT,
    code_challenge: challenge, code_challenge_method: 'S256', state: 'x' })}`, { redirect: 'manual' });
  expect(a.status).toBe(302);
  const request = new URL(a.headers.get('location')!, 'http://x').searchParams.get('request')!;
  expect(request).toBeTruthy();
  return { client_id, verifier, request };
}
async function exchange(base: string, client_id: string, verifier: string, redirect_to: string) {
  const code = new URL(redirect_to).searchParams.get('code')!;
  return tokenCall(base, { grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: REDIRECT });
}

async function setup() {
  clearRevokedForTest();
  const sql: DB = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  const t = now();
  for (const [id, caps] of [[P, P_CAPS], [ADMIN, ADMIN_CAPS]] as const) {
    await sql`
      INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
      VALUES (${id}, 'human', ${sql.json({ caps } as never)}, 'active', ${ORG}, ${t}, ${t})
      ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
    await addOrgMember(sql, ORG, id);
  }
  const keys = await generateTestKeyPair();
  const handle = await startServer({ sql, publicKey: keys.publicKey, privateKey: keys.privateKey, kek: null, port: 0, oauth: {}, mcpHttp: {} });
  const base = `http://localhost:${handle.server.port}`;
  const login = async (sub = P, caps: readonly string[] = P_CAPS) =>
    (await issueToken(sql, { sub, caps: [...caps], org: ORG, privateKey: keys.privateKey, ttl_sec: 3600, aud: 'rest', actor: sub, issuer_kind: 'login' }));
  /** A connection approved with the given sign-in token, its code exchanged. */
  const connect = async (signIn: string, name: string) => {
    const c = await start(base, name);
    const ok = await api(base, signIn, `/api/oauth/requests/${c.request}/approve`, 'POST', {});
    expect(ok.status).toBe(200);
    const t = await exchange(base, c.client_id, c.verifier, ok.body['redirect_to'] as string);
    expect(t.status).toBe(200);
    return { grant: ok.body['grant_id'] as string, client_id: c.client_id, access: t.body['access_token'] as string, refresh: t.body['refresh_token'] as string };
  };
  const grantRow = async (id: string) =>
    (await sql<Array<{ ended_at: string | null; end_reason: string | null }>>`SELECT ended_at, end_reason FROM oauth_grants WHERE id = ${id}`)[0]!;
  return { sql, handle, base, login, connect, grantRow };
}

describe('OAuth consent and the token that approved a connection', () => {
  test('a token an MCP client holds cannot see, approve or decline a connection request', async () => {
    const s = await setup();
    try {
      const signIn = (await s.login()).token;
      const g1 = await s.connect(signIn, 'first client');
      expect(payloadOf(g1.access)['grant']).toBe(g1.grant);
      const c2 = await start(s.base, 'second client');
      for (const [method, path] of [['GET', `/api/oauth/requests/${c2.request}`], ['POST', `/api/oauth/requests/${c2.request}/approve`], ['POST', `/api/oauth/requests/${c2.request}/deny`]] as const) {
        const r = await api(s.base, g1.access, path, method, method === 'POST' ? {} : undefined);
        expect(r.status).toBe(403);
        expect(String(r.body['error_description'] ?? r.body['error'])).toContain('cannot answer it');
      }
      const [req] = await s.sql<Array<{ decided_at: string | null }>>`SELECT decided_at FROM oauth_requests WHERE id = ${c2.request}`;
      expect(req!.decided_at).toBeNull();
      const [cnt] = await s.sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM oauth_grants WHERE subject = ${P}`;
      expect(cnt!.n).toBe(1);
      // The person, signed in, still answers it.
      expect((await api(s.base, signIn, `/api/oauth/requests/${c2.request}/approve`, 'POST', {})).status).toBe(200);
    } finally { await s.handle.stop(); }
  });

  test('revoking the token that approved a connection ends that connection at once, and only those it approved', async () => {
    const s = await setup();
    try {
      const signIn = await s.login();
      const other = await s.login();
      const g1 = await s.connect(signIn.token, 'approved with the revoked token');
      const g2 = await s.connect(other.token, 'approved with another token');
      expect((await api(s.base, g1.access, '/api/oauth/grants')).status).toBe(200);
      const admin = (await s.login(ADMIN, ADMIN_CAPS)).token;
      expect((await api(s.base, admin, `/api/tokens/${signIn.jti}`, 'DELETE')).status).toBe(200);

      const row = await s.grantRow(g1.grant);
      expect(row.ended_at).not.toBeNull();
      expect(row.end_reason).toBe('the token that approved this connection was revoked');
      expect((await api(s.base, g1.access, '/api/oauth/grants')).status).toBe(401);
      expect((await tokenCall(s.base, { grant_type: 'refresh_token', client_id: g1.client_id, refresh_token: g1.refresh })).status).not.toBe(200);
      const [audit] = await s.sql<Array<{ meta_json: { ended_connections?: string[] } }>>`
        SELECT meta_json FROM audit_log WHERE op = 'TOKEN_REVOKED' AND target_id = ${signIn.jti}`;
      expect(audit!.meta_json.ended_connections).toEqual([g1.grant]);

      // The connection another token approved goes on.
      expect((await s.grantRow(g2.grant)).ended_at).toBeNull();
      expect((await tokenCall(s.base, { grant_type: 'refresh_token', client_id: g2.client_id, refresh_token: g2.refresh })).status).toBe(200);
    } finally { await s.handle.stop(); }
  });

  test('a revocation recorded another way ends the connection at its next renewal', async () => {
    const s = await setup();
    try {
      const signIn = await s.login();
      const g = await s.connect(signIn.token, 'renews after a quiet revocation');
      const iss = payloadOf(signIn.token)['iss'] as string;
      await s.sql`INSERT INTO token_revocations (jti, iss, sub, org_id, revoked_at, revoked_by) VALUES (${signIn.jti}, ${iss}, ${P}, ${ORG}, ${now()}, ${ADMIN})`;
      expect((await s.grantRow(g.grant)).ended_at).toBeNull();
      const r = await tokenCall(s.base, { grant_type: 'refresh_token', client_id: g.client_id, refresh_token: g.refresh });
      expect(r.status).not.toBe(200);
      const row = await s.grantRow(g.grant);
      expect(row.ended_at).not.toBeNull();
      expect(row.end_reason).toBe('the token that approved this connection was revoked');
    } finally { await s.handle.stop(); }
  });

  test('a token refused because its connection ended raises no urgent report — a revoked token still does', async () => {
    const s = await setup();
    try {
      const signIn = (await s.login()).token;
      const g = await s.connect(signIn, 'ended by the person');
      expect((await api(s.base, signIn, `/api/oauth/grants/${g.grant}/revoke`, 'POST')).status).toBe(200);
      const refused = await api(s.base, g.access, '/api/oauth/grants');
      expect(refused.status).toBe(401);
      const reports = async () => s.sql<Array<{ control_key: string }>>`SELECT control_key FROM urgent_reports WHERE control_key IS NOT NULL`;
      expect((await reports()).length).toBe(0);

      // Control: a token revoked itself is still reported when it is used.
      const revoked = await s.login();
      await revokeWithAudit(s.sql, revoked.jti, ADMIN);
      expect((await api(s.base, revoked.token, '/api/oauth/grants')).status).toBe(401);
      expect((await reports()).map(r => r.control_key)).toEqual([`revoked_token:${P}`]);
    } finally { await s.handle.stop(); }
  });
});
