// OAuth for MCP clients (src/oauth.ts): a client registers, a person consents in the people's app, and the client then renews its own
// short-lived tokens. Each token is an ordinary signed token of the connection — ending the connection stops it at once, and every refresh
// checks again what a token issuance would check (cutoff, suspension, membership, the approver's right, the cap source).
import { test, expect, afterAll, describe } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { startServer, type ServerOpts } from '../src/server.ts';
import { generateTestKeyPair, issueToken, verifyToken, cutOffSubjectTokens } from '../src/auth.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { tokensIssuedBy } from '../src/member-isolation.ts';
import { suspendAgent } from '../src/agent-suspension.ts';
import { decisionStakeholders } from '../src/stakeholders.ts';
import { oauthConfig } from '../src/oauth.ts';
import { MIN_TOKEN_LIFE_SEC } from '../src/mcp-http.ts';

const ORG = 'org:oa';
const OTHER_ORG = 'org:oa-other';
const PERSON = 'user:oa-person';     // may issue tokens (token:write)
const PLAIN = 'user:oa-plain';       // may not
const RES = 'agent:oa-resident';
const FOREIGN = 'agent:oa-foreign';  // a resident of another organization
const HOLDER = 'agent:oa-holder';
const NOSRC = 'user:oa-nosource';  // no cap source and no right to issue — its access ends with its sign-in token
const MID = 'agent:oa-mid';         // receives a token from PERSON and approves with it
const OUTSIDER = 'user:oa-outsider'; // a member of OTHER_ORG only, signing in with a token that names ORG
const RES_CAPS = ['memory:read', 'messages:read', 'messages:send'];
const PERSON_CAPS = ['admin:read', 'memory:read', 'messages:read', 'messages:send', 'token:write'];
const PLAIN_CAPS = ['memory:read', 'messages:read'];
const REDIRECT = 'http://127.0.0.1:43123/callback';
type J = Record<string, unknown>;

afterAll(async () => { await closeTestDb(); });

async function member(sql: DB, id: string, kind: 'human' | 'service', caps: string[] | null, org = ORG): Promise<void> {
  const t = now();
  await sql`
    INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
    VALUES (${id}, ${kind}, ${caps ? sql.json({ caps } as never) : null}, 'active', ${org}, ${t}, ${t})
    ON CONFLICT (agent_id) DO UPDATE SET kind = EXCLUDED.kind, execution_profile = EXCLUDED.execution_profile, status = 'active'`;
  await addOrgMember(sql, org, id);
}

async function setup(oauth: ServerOpts['oauth'] = {}, mcpHttp: ServerOpts['mcpHttp'] = {}) {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  await ensureOrg(sql, OTHER_ORG, OTHER_ORG);
  await member(sql, PERSON, 'human', PERSON_CAPS);
  await member(sql, PLAIN, 'human', PLAIN_CAPS);
  await member(sql, RES, 'service', RES_CAPS);
  await member(sql, HOLDER, 'service', ['agent:suspend', 'agent:resume']);
  await member(sql, FOREIGN, 'service', RES_CAPS, OTHER_ORG);
  const keys = await generateTestKeyPair();
  const handle = await startServer({ sql, publicKey: keys.publicKey, privateKey: keys.privateKey, kek: null, port: 0, oauth, mcpHttp });
  const base = `http://localhost:${handle.server.port}`;
  // The person's own sign-in token for the people's app.
  const login = async (sub: string, caps: string[]): Promise<string> =>
    (await issueToken(sql, { sub, caps, org: ORG, privateKey: keys.privateKey, ttl_sec: 3600, aud: 'rest', actor: sub, issuer_kind: 'login' })).token;
  return { sql, handle, base, keys, login };
}
type S = Awaited<ReturnType<typeof setup>>;

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};
const payloadOf = (token: string): J => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as J;

async function register(base: string, redirect_uris: string[] = [REDIRECT], name = 'test client') {
  const res = await fetch(`${base}/oauth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris, client_name: name, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
  });
  return { status: res.status, body: await res.json() as J };
}
async function authorize(base: string, p: Record<string, string>) {
  const res = await fetch(`${base}/oauth/authorize?${new URLSearchParams(p)}`, { redirect: 'manual' });
  return { status: res.status, location: res.headers.get('location'), text: res.status >= 400 ? await res.text() : '' };
}
const requestIdOf = (location: string | null): string => new URL(location!, 'http://x').searchParams.get('request')!;
async function api(base: string, token: string, path: string, method = 'GET', body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) as J };
}
async function tokenCall(base: string, form: Record<string, string>) {
  const res = await fetch(`${base}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
  return { status: res.status, body: await res.json() as J, headers: res.headers };
}

/** What an MCP client and the person do together: register, authorize, consent (as `as`), exchange the code. */
async function connectFlow(s: S, o: { approver?: string; approverCaps?: string[]; approverToken?: string; as?: string; redirect?: string } = {}) {
  const redirect = o.redirect ?? REDIRECT;
  const client_id = (await register(s.base, [redirect])).body['client_id'] as string;
  const { verifier, challenge } = pkce();
  const state = randomBytes(8).toString('hex');
  const a = await authorize(s.base, {
    response_type: 'code', client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256',
    state, scope: 'sedeon offline_access', resource: `${s.base}/api/mcp`,
  });
  expect(a.status).toBe(302);
  const request = requestIdOf(a.location);
  const personToken = o.approverToken ?? await s.login(o.approver ?? PERSON, o.approverCaps ?? PERSON_CAPS);
  const ok = await api(s.base, personToken, `/api/oauth/requests/${request}/approve`, 'POST', o.as ? { as: o.as } : {});
  expect(ok.status).toBe(200);
  const back = new URL(ok.body['redirect_to'] as string);
  const code = back.searchParams.get('code')!;
  const t = await tokenCall(s.base, { grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: redirect, resource: `${s.base}/api/mcp` });
  expect(t.status).toBe(200);
  return {
    client_id, code, verifier, redirect, state, back, personToken, grant: ok.body['grant_id'] as string,
    access: t.body['access_token'] as string, refresh: t.body['refresh_token'] as string, tokenRes: t,
  };
}
const refresh = (s: S, client_id: string, refresh_token: string) => tokenCall(s.base, { grant_type: 'refresh_token', client_id, refresh_token });
const verifies = async (s: S, token: string): Promise<boolean> => (await verifyToken(s.sql, token, { publicKey: s.keys.publicKey })).ok;
const grantRow = async (s: S, id: string) => (await s.sql<Array<{ ended_at: string | null; end_reason: string | null; expires_at: string; not_after: string | null }>>`
  SELECT ended_at, end_reason, expires_at, not_after FROM oauth_grants WHERE id = ${id}`)[0]!;

/** An MCP client's view of OAuth, kept in memory — what Claude Code keeps in its credential store. */
class MemoryProvider implements OAuthClientProvider {
  info: OAuthClientInformationMixed | undefined;
  saved: OAuthTokens | undefined;
  verifier = '';
  authUrl: URL | null = null;
  saves = 0;
  get redirectUrl(): string { return REDIRECT; }
  get clientMetadata(): OAuthClientMetadata {
    return { redirect_uris: [REDIRECT], client_name: 'sdk test client', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
  }
  state(): string { return 'st-1'; }
  clientInformation() { return this.info; }
  saveClientInformation(i: OAuthClientInformationMixed): void { this.info = i; }
  tokens() { return this.saved; }
  saveTokens(t: OAuthTokens): void { this.saved = t; this.saves++; }
  redirectToAuthorization(u: URL): void { this.authUrl = u; }
  saveCodeVerifier(v: string): void { this.verifier = v; }
  codeVerifier(): string { return this.verifier; }
}

describe('discovery and the SDK client', () => {
  test('the 401 challenge points to the resource metadata, which names this server as the authorization server', async () => {
    const s = await setup();
    try {
      const res = await fetch(`${s.base}/api/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' });
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain(`resource_metadata="${s.base}/.well-known/oauth-protected-resource/api/mcp"`);
      const prm = await (await fetch(`${s.base}/.well-known/oauth-protected-resource/api/mcp`)).json() as J;
      expect(prm['resource']).toBe(`${s.base}/api/mcp`);
      expect(prm['authorization_servers']).toEqual([s.base]);
      expect(prm['scopes_supported']).toEqual(['sedeon', 'offline_access']);
      const asm = await (await fetch(`${s.base}/.well-known/oauth-authorization-server`)).json() as J;
      expect(asm['issuer']).toBe(s.base);
      expect(asm['registration_endpoint']).toBe(`${s.base}/oauth/register`);
      expect(asm['code_challenge_methods_supported']).toEqual(['S256']);
      expect(asm['token_endpoint_auth_methods_supported']).toEqual(['none']);
      expect(asm['grant_types_supported']).toEqual(['authorization_code', 'refresh_token']);
    } finally { await s.handle.stop(); }
  });

  test('the MCP SDK client goes from 401 to a working session: it registers, the person consents, it exchanges the code — and later refreshes by itself', async () => {
    // 62 s tokens with a 60 s floor at the entrance: after a few seconds the client must refresh on its own to go on.
    const s = await setup({ accessTtlSec: 62 });
    try {
      const p = new MemoryProvider();
      const url = new URL(`${s.base}/api/mcp`);
      const first = new Client({ name: 'sdk', version: '0' });
      let refused: unknown = null;
      try { await first.connect(new StreamableHTTPClientTransport(url, { authProvider: p })); } catch (e) { refused = e; }
      expect(refused).toBeInstanceOf(UnauthorizedError);
      expect(p.info?.client_id).toMatch(/^mcp_/);
      expect(p.authUrl!.searchParams.get('code_challenge_method')).toBe('S256');
      expect(p.authUrl!.searchParams.get('resource')).toBe(`${s.base}/api/mcp`);
      // The person's browser follows the link, signs in to the people's app and approves.
      const a = await fetch(p.authUrl!, { redirect: 'manual' });
      expect(a.status).toBe(302);
      expect(a.headers.get('location')).toStartWith('/app/oauth/consent?request=');
      const request = requestIdOf(a.headers.get('location'));
      const personToken = await s.login(PERSON, PERSON_CAPS);
      const seen = await api(s.base, personToken, `/api/oauth/requests/${request}`);
      expect(seen.status).toBe(200);
      expect((seen.body['client'] as J)['name']).toBe('sdk test client');
      // Yourself first, then every resident of the organization with a cap source (a member with token:write may connect as one).
      expect((seen.body['connect_as'] as J[]).map((x) => x['agent_id'])).toEqual([PERSON, HOLDER, RES]);
      const ok = await api(s.base, personToken, `/api/oauth/requests/${request}/approve`, 'POST', {});
      const back = new URL(ok.body['redirect_to'] as string);
      expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
      expect(back.searchParams.get('state')).toBe('st-1');
      expect(back.searchParams.get('iss')).toBe(s.base);
      const transport = new StreamableHTTPClientTransport(url, { authProvider: p });
      await transport.finishAuth(back.searchParams.get('code')!);
      const claims = payloadOf(p.saved!.access_token);
      expect(claims['sub']).toBe(PERSON);
      expect(claims['org']).toBe(ORG);
      expect(claims['grant']).toBe(ok.body['grant_id']);
      expect(Number(claims['exp']) - Number(claims['iat'])).toBe(62);
      expect(p.saved!.refresh_token).toBeTruthy();
      const c = new Client({ name: 'sdk', version: '0' });
      await c.connect(new StreamableHTTPClientTransport(url, { authProvider: p }));
      const r1 = await c.callTool({ name: 'messages.inbox', arguments: {} }) as { isError?: boolean };
      expect(r1.isError ?? false).toBe(false);
      const savesBefore = p.saves;
      await Bun.sleep(3_000);
      // The token now has less than 60 s left: the entrance answers 401, the client refreshes and retries on its own.
      const r2 = await c.callTool({ name: 'messages.inbox', arguments: {} }) as { isError?: boolean };
      expect(r2.isError ?? false).toBe(false);
      expect(p.saves).toBeGreaterThan(savesBefore);
      expect(payloadOf(p.saved!.access_token)['grant']).toBe(ok.body['grant_id']);
      await c.close();
      const issued = await s.sql<Array<{ actor: string; issuer_kind: string; grant: string }>>`
        SELECT actor, meta_json->>'issuer_kind' AS issuer_kind, meta_json->>'grant' AS grant FROM audit_log WHERE op = 'TOKEN_ISSUED' AND meta_json->>'grant' IS NOT NULL`;
      expect(issued.length).toBeGreaterThanOrEqual(2);
      expect(issued.every((r) => r.actor === PERSON && r.issuer_kind === 'oauth' && r.grant === ok.body['grant_id'])).toBe(true);
    } finally { await s.handle.stop(); }
  }, 60_000);
});

describe('registration and authorization', () => {
  test('only loopback http (any port) or https redirect addresses are registered; the client gets no secret; registrations are limited per address', async () => {
    const s = await setup({ registerPerIpPerHour: 4 });
    try {
      expect((await register(s.base, ['http://example.com/cb'])).body['error']).toBe('invalid_redirect_uri');
      expect((await register(s.base, ['myapp://cb'])).body['error']).toBe('invalid_redirect_uri');
      const ok = await register(s.base, ['https://client.example/cb', 'http://localhost:9/cb']);
      expect(ok.status).toBe(201);
      expect(ok.body['token_endpoint_auth_method']).toBe('none');
      expect(ok.body['client_secret']).toBeUndefined();
      expect((await register(s.base)).status).toBe(201);
      const over = await register(s.base);
      expect(over.status).toBe(429);
      const [a] = await s.sql<Array<{ action: string; ip: string | null }>>`
        SELECT meta_json->>'action' AS action, meta_json->>'ip' AS ip FROM audit_log WHERE op = 'OAUTH' LIMIT 1`;
      expect(a!.action).toBe('client_registered');
      expect(a!.ip).toBeTruthy();
    } finally { await s.handle.stop(); }
  });

  test('an unknown client or an unregistered return address gets our own error page and nothing is sent there; other errors go back to the client with state and iss', async () => {
    const s = await setup();
    try {
      const client_id = (await register(s.base)).body['client_id'] as string;
      const { challenge } = pkce();
      const base = { response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz' };
      const unknown = await authorize(s.base, { ...base, client_id: 'mcp_nope' });
      expect(unknown.status).toBe(400);
      expect(unknown.location).toBeNull();
      expect(unknown.text).toContain('does not know');
      const elsewhere = await authorize(s.base, { ...base, redirect_uri: 'https://attacker.example/cb' });
      expect(elsewhere.status).toBe(400);
      expect(elsewhere.location).toBeNull();
      // A loopback address may change its port, not its path.
      expect((await authorize(s.base, { ...base, redirect_uri: 'http://127.0.0.1:50999/callback' })).location).toStartWith('/app/oauth/consent?request=');
      expect((await authorize(s.base, { ...base, redirect_uri: 'http://127.0.0.1:50999/other' })).status).toBe(400);
      for (const [p, err] of [
        [{ code_challenge: '' }, 'invalid_request'],
        [{ code_challenge_method: 'plain' }, 'invalid_request'],
        [{ response_type: 'token' }, 'unsupported_response_type'],
        [{ resource: 'https://elsewhere.example/api/mcp' }, 'invalid_target'],
      ] as const) {
        const r = await authorize(s.base, { ...base, ...p });
        expect(r.status).toBe(302);
        const back = new URL(r.location!);
        expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
        expect(back.searchParams.get('error')).toBe(err);
        expect(back.searchParams.get('state')).toBe('xyz');
        expect(back.searchParams.get('iss')).toBe(s.base);
      }
    } finally { await s.handle.stop(); }
  });

  test('a request is answered once; declining returns access_denied with the state; an expired request is refused', async () => {
    const s = await setup({ requestTtlMs: 1_000 });
    try {
      const client_id = (await register(s.base)).body['client_id'] as string;
      const start = async () => requestIdOf((await authorize(s.base, {
        response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: 'S256', state: 'st',
      })).location);
      const t = await s.login(PERSON, PERSON_CAPS);
      const r1 = await start();
      const no = await api(s.base, t, `/api/oauth/requests/${r1}/deny`, 'POST', {});
      const back = new URL(no.body['redirect_to'] as string);
      expect(back.searchParams.get('error')).toBe('access_denied');
      expect(back.searchParams.get('state')).toBe('st');
      expect((await api(s.base, t, `/api/oauth/requests/${r1}/approve`, 'POST', {})).status).toBe(409);
      const r2 = await start();
      expect((await api(s.base, t, `/api/oauth/requests/${r2}/approve`, 'POST', {})).status).toBe(200);
      expect((await api(s.base, t, `/api/oauth/requests/${r2}/approve`, 'POST', {})).status).toBe(409);
      const r3 = await start();
      await Bun.sleep(1_300);
      expect((await api(s.base, t, `/api/oauth/requests/${r3}`)).status).toBe(410);
      expect((await api(s.base, t, `/api/oauth/requests/${r3}/approve`, 'POST', {})).status).toBe(410);
      expect((await api(s.base, t, '/api/oauth/requests/no-such-request')).status).toBe(404);
    } finally { await s.handle.stop(); }
  });
});

describe('the code and the refresh token', () => {
  test('the code needs the PKCE verifier and the same return address; a code used twice ends the connection made with it', async () => {
    const s = await setup();
    try {
      const f = await connectFlow(s);
      expect(f.tokenRes.headers.get('cache-control')).toBe('no-store');
      expect(await verifies(s, f.access)).toBe(true);
      const again = await tokenCall(s.base, { grant_type: 'authorization_code', client_id: f.client_id, code: f.code, code_verifier: f.verifier, redirect_uri: f.redirect });
      expect(again.status).toBe(400);
      expect(again.body['error']).toBe('invalid_grant');
      expect((await grantRow(s, f.grant)).ended_at).not.toBeNull();
      expect(await verifies(s, f.access)).toBe(false);
      expect((await refresh(s, f.client_id, f.refresh)).status).toBe(400);
      // A wrong verifier or return address gets nothing.
      for (const bad of [{ code_verifier: pkce().verifier }, { redirect_uri: 'http://127.0.0.1:43123/other' }]) {
        const client_id = (await register(s.base)).body['client_id'] as string;
        const { verifier, challenge } = pkce();
        const id = requestIdOf((await authorize(s.base, { response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })).location);
        const ok = await api(s.base, f.personToken, `/api/oauth/requests/${id}/approve`, 'POST', {});
        const code = new URL(ok.body['redirect_to'] as string).searchParams.get('code')!;
        const r = await tokenCall(s.base, { grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: REDIRECT, ...bad });
        expect(r.status).toBe(400);
        expect(r.body['error']).toBe('invalid_grant');
        expect(r.body['access_token']).toBeUndefined();
      }
    } finally { await s.handle.stop(); }
  });

  test('a refresh token is replaced on every use; a used one within the grace period gets another successor, after it the whole connection ends', async () => {
    const s = await setup({ graceSec: 1 });
    try {
      const f = await connectFlow(s);
      const r1 = await refresh(s, f.client_id, f.refresh);
      expect(r1.status).toBe(200);
      expect(r1.headers.get('cache-control')).toBe('no-store');
      expect(r1.body['refresh_token']).not.toBe(f.refresh);
      expect(r1.body['expires_in']).toBe(900);
      // Another client cannot use this client's refresh token, and trying does not end the connection.
      const other = (await register(s.base)).body['client_id'] as string;
      expect((await refresh(s, other, r1.body['refresh_token'] as string)).status).toBe(400);
      expect((await grantRow(s, f.grant)).ended_at).toBeNull();
      // Two processes sharing one login refresh at the same moment: the second gets a token too.
      const r2 = await refresh(s, f.client_id, f.refresh);
      expect(r2.status).toBe(200);
      await Bun.sleep(1_200);
      const replay = await refresh(s, f.client_id, f.refresh);
      expect(replay.status).toBe(400);
      expect(String(replay.body['error_description'])).toContain('already used');
      const g = await grantRow(s, f.grant);
      expect(g.ended_at).not.toBeNull();
      // Every token of the connection stops at once, the newest included.
      expect(await verifies(s, r2.body['access_token'] as string)).toBe(false);
      expect(await verifies(s, r1.body['access_token'] as string)).toBe(false);
      expect((await refresh(s, f.client_id, r1.body['refresh_token'] as string)).status).toBe(400);
      const actions = (await s.sql<Array<{ action: string }>>`
        SELECT meta_json->>'action' AS action FROM audit_log WHERE op = 'OAUTH' AND target_id = ${f.grant} ORDER BY id`).map((r) => r.action);
      expect(actions).toEqual(['grant_created', 'grant_ended', 'replayed']);
    } finally { await s.handle.stop(); }
  });

  test('a person who could not renew their own access (no cap source, no right to issue) gets a connection that ends with their sign-in token', async () => {
    const s = await setup();
    try {
      await member(s.sql, NOSRC, 'human', null);
      const signIn = (await issueToken(s.sql, { sub: NOSRC, caps: PLAIN_CAPS, org: ORG, privateKey: s.keys.privateKey, ttl_sec: 124, aud: 'rest', actor: 'system:test', issuer_kind: 'operator' })).token;
      const exp = Number(payloadOf(signIn)['exp']) * 1000;
      const client_id = (await register(s.base)).body['client_id'] as string;
      const id = requestIdOf((await authorize(s.base, { response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: 'S256' })).location);
      expect(((await api(s.base, signIn, `/api/oauth/requests/${id}`)).body['connect_as'] as J[])[0]!['ends_at']).toBe(exp);
      const f = await connectFlow(s, { approverToken: signIn });
      expect(Number((await grantRow(s, f.grant)).not_after)).toBe(exp);
      expect(Number(payloadOf(f.access)['exp']) * 1000).toBeLessThanOrEqual(exp);
      expect(Number((await grantRow(s, f.grant)).expires_at)).toBeLessThanOrEqual(exp);
      await Bun.sleep(4_500);
      const r = await refresh(s, f.client_id, f.refresh);
      expect(r.status).toBe(400);
      expect(String(r.body['error_description'])).toContain('has expired');
      // One who may issue tokens, or whose caps come from a cap source, renews its access anyway — no fixed end.
      expect((await grantRow(s, (await connectFlow(s)).grant)).not_after).toBeNull();
      expect((await grantRow(s, (await connectFlow(s, { approver: PLAIN, approverCaps: PLAIN_CAPS })).grant)).not_after).toBeNull();
    } finally { await s.handle.stop(); }
  }, 30_000);

  test('a connection not used for its idle limit expires; each refresh moves the limit', async () => {
    const s = await setup({ humanIdleSec: 2 });
    try {
      const f = await connectFlow(s);
      const before = Number((await grantRow(s, f.grant)).expires_at);
      await Bun.sleep(1_200);
      const r1 = await refresh(s, f.client_id, f.refresh);
      expect(r1.status).toBe(200);
      expect(Number((await grantRow(s, f.grant)).expires_at)).toBeGreaterThan(before);
      await Bun.sleep(2_300);
      const r2 = await refresh(s, f.client_id, r1.body['refresh_token'] as string);
      expect(r2.status).toBe(400);
      expect(String(r2.body['error_description'])).toContain('not used for too long');
    } finally { await s.handle.stop(); }
  });
});

describe('connecting as a resident', () => {
  test('a member who may issue tokens connects as a resident within its cap source; others cannot; a resident of another organization is not offered', async () => {
    const s = await setup();
    try {
      const f = await connectFlow(s, { as: RES });
      const c = payloadOf(f.access);
      expect(c['sub']).toBe(RES);
      expect((c['caps'] as string[]).slice().sort()).toEqual([...RES_CAPS].sort());
      const [row] = await s.sql<Array<{ actor: string; issuer_kind: string }>>`
        SELECT actor, meta_json->>'issuer_kind' AS issuer_kind FROM audit_log WHERE op = 'TOKEN_ISSUED' AND meta_json->>'grant' = ${f.grant}`;
      expect(row).toEqual({ actor: PERSON, issuer_kind: 'oauth' });
      const client_id = (await register(s.base)).body['client_id'] as string;
      const start = async () => requestIdOf((await authorize(s.base, {
        response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: pkce().challenge, code_challenge_method: 'S256',
      })).location);
      const plain = await s.login(PLAIN, PLAIN_CAPS);
      const id1 = await start();
      expect(((await api(s.base, plain, `/api/oauth/requests/${id1}`)).body['connect_as'] as J[]).map((x) => x['agent_id'])).toEqual([PLAIN]);
      expect((await api(s.base, plain, `/api/oauth/requests/${id1}/approve`, 'POST', { as: RES })).status).toBe(403);
      // Connecting as yourself grants your own caps and no more.
      expect((await api(s.base, plain, `/api/oauth/requests/${id1}/approve`, 'POST', {})).status).toBe(200);
      const id2 = await start();
      expect((await api(s.base, f.personToken, `/api/oauth/requests/${id2}/approve`, 'POST', { as: FOREIGN })).status).toBe(404);
      // A resident cannot connect as itself — its connection would renew it outside the lineage of those who issue its tokens.
      const id3 = await start();
      const resident = await s.login(RES, RES_CAPS);
      expect(((await api(s.base, resident, `/api/oauth/requests/${id3}`)).body['connect_as'] as J[])).toEqual([]);
      expect((await api(s.base, resident, `/api/oauth/requests/${id3}/approve`, 'POST', {})).status).toBe(403);
      // Nor does its connection's own token answer a request at all.
      expect((await api(s.base, f.access, `/api/oauth/requests/${id3}`)).status).toBe(403);
      expect((await api(s.base, f.access, `/api/oauth/requests/${id3}/approve`, 'POST', {})).status).toBe(403);
    } finally { await s.handle.stop(); }
  });

  test('every refresh checks again: a cap leaving the source leaves the next token; the approver losing the right to issue, being suspended or leaving ends the connection', async () => {
    const s = await setup();
    try {
      const f = await connectFlow(s, { as: RES });
      await s.sql`UPDATE agents SET execution_profile = ${s.sql.json({ caps: ['memory:read', 'messages:read'] } as never)} WHERE agent_id = ${RES}`;
      const r1 = await refresh(s, f.client_id, f.refresh);
      expect(r1.status).toBe(200);
      expect((payloadOf(r1.body['access_token'] as string)['caps'] as string[]).slice().sort()).toEqual(['memory:read', 'messages:read']);
      await s.sql`UPDATE agents SET execution_profile = ${s.sql.json({ caps: PERSON_CAPS.filter((c) => c !== 'token:write') } as never)} WHERE agent_id = ${PERSON}`;
      const r2 = await refresh(s, f.client_id, r1.body['refresh_token'] as string);
      expect(r2.status).toBe(400);
      expect((await grantRow(s, f.grant)).end_reason).toContain('may no longer issue tokens');
      expect(await verifies(s, r1.body['access_token'] as string)).toBe(false);

      await s.sql`UPDATE agents SET execution_profile = ${s.sql.json({ caps: PERSON_CAPS } as never)} WHERE agent_id = ${PERSON}`;
      const g2 = await connectFlow(s, { as: RES });
      await s.sql`UPDATE agents SET status = 'suspended' WHERE agent_id = ${PERSON}`;
      expect((await refresh(s, g2.client_id, g2.refresh)).status).toBe(400);
      expect((await grantRow(s, g2.grant)).end_reason).toContain('suspended');
      await s.sql`UPDATE agents SET status = 'active' WHERE agent_id = ${PERSON}`;

      const g3 = await connectFlow(s, { as: RES });
      await s.sql`DELETE FROM org_members WHERE org_id = ${ORG} AND agent_id = ${PERSON}`;
      expect((await refresh(s, g3.client_id, g3.refresh)).status).toBe(400);
      expect((await grantRow(s, g3.grant)).end_reason).toContain('left the organization');
    } finally { await s.handle.stop(); }
  });
});

describe('what the consent screen shows is what the connection holds', () => {
  const newRequest = async (s: S) => {
    const client_id = (await register(s.base)).body['client_id'] as string;
    const { verifier, challenge } = pkce();
    const id = requestIdOf((await authorize(s.base, { response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256' })).location);
    return { client_id, verifier, id };
  };
  const exchange = (s: S, r: { client_id: string; verifier: string }, code: string) =>
    tokenCall(s.base, { grant_type: 'authorization_code', client_id: r.client_id, code, code_verifier: r.verifier, redirect_uri: REDIRECT });
  const codeOf = (approved: { body: J }): string => new URL(approved.body['redirect_to'] as string).searchParams.get('code')!;

  test('a sign-in token naming an organization its subject is not a member of is told so at sign-in and cannot approve — the client does not hear it first', async () => {
    const s = await setup();
    try {
      await member(s.sql, OUTSIDER, 'human', PLAIN_CAPS, OTHER_ORG);
      const outsider = await s.login(OUTSIDER, PLAIN_CAPS);
      const r = await newRequest(s);
      const seen = await api(s.base, outsider, `/api/oauth/requests/${r.id}`);
      expect(seen.status).toBe(403);
      expect(String(seen.body['error'])).toContain(`'${OUTSIDER}' is not a member of ${ORG}`);
      const approved = await api(s.base, outsider, `/api/oauth/requests/${r.id}/approve`, 'POST', {});
      expect(approved.status).toBe(403);
      expect(String(approved.body['error'])).toContain(`'${OUTSIDER}' is not a member of ${ORG}`);
      expect((await s.sql`SELECT count(*)::int AS n FROM oauth_grants`)[0]!['n']).toBe(0);
      // The request is still open for a member.
      expect((await api(s.base, await s.login(PLAIN, PLAIN_CAPS), `/api/oauth/requests/${r.id}`)).status).toBe(200);
    } finally { await s.handle.stop(); }
  });

  test('connecting as yourself shows the caps of your token that are also in your cap source, names the rest, and the tokens carry exactly what was shown', async () => {
    const s = await setup();
    try {
      // A sign-in token with a cap its holder's cap source lacks — as the token of the first admin carries admin:*.
      const wide = await s.login(PLAIN, ['admin:*', ...PLAIN_CAPS]);
      const r = await newRequest(s);
      const shown = ((await api(s.base, wide, `/api/oauth/requests/${r.id}`)).body['connect_as'] as J[]);
      expect(shown.map((x) => x['agent_id'])).toEqual([PLAIN]);
      expect((shown[0]!['caps'] as string[]).slice().sort()).toEqual([...PLAIN_CAPS].sort());
      expect(shown[0]!['not_carried']).toEqual(['admin:*']);
      const approved = await api(s.base, wide, `/api/oauth/requests/${r.id}/approve`, 'POST', {});
      expect(approved.status).toBe(200);
      const t = await exchange(s, r, codeOf(approved));
      expect(t.status).toBe(200);
      expect((payloadOf(t.body['access_token'] as string)['caps'] as string[]).slice().sort()).toEqual([...PLAIN_CAPS].sort());
      // A token none of whose caps are in the source offers no connection as yourself, and approving one is refused.
      const r2 = await newRequest(s);
      const bare = await s.login(PLAIN, ['admin:*']);
      expect((await api(s.base, bare, `/api/oauth/requests/${r2.id}`)).body['connect_as']).toEqual([]);
      const refused = await api(s.base, bare, `/api/oauth/requests/${r2.id}/approve`, 'POST', {});
      expect(refused.status).toBe(403);
      expect(String(refused.body['error'])).toContain('none of the caps of the token you signed in with are in your cap source');
    } finally { await s.handle.stop(); }
  });

  test('the first admin connects their own client with everything init-admin gave them except admin:* — reading and sending included', async () => {
    const s = await setup();
    try {
      // The list init-admin issues (test/first-admin-person.test.ts runs the real command); the person it registers holds it less admin:* as cap source.
      const cli = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
      const start = cli.indexOf('const FIRST_ADMIN_DEFAULT_CAPS = [');
      const firstAdmin = [...cli.slice(start, cli.indexOf('];', start)).matchAll(/'([a-z]+:[a-z*]+)'/g)].map((m) => m[1]!);
      expect(firstAdmin).toContain('admin:*');
      const FIRST = 'user:oa-first-admin';
      await member(s.sql, FIRST, 'human', firstAdmin.filter((c) => c !== 'admin:*'));
      const r = await newRequest(s);
      const approved = await api(s.base, await s.login(FIRST, firstAdmin), `/api/oauth/requests/${r.id}/approve`, 'POST', {});
      expect(approved.status).toBe(200);
      const t = await exchange(s, r, codeOf(approved));
      expect(t.status).toBe(200);
      const caps = payloadOf(t.body['access_token'] as string)['caps'] as string[];
      expect(caps).toEqual(expect.arrayContaining(['messages:read', 'messages:send', 'memory:read', 'agent:suspend', 'meeting:convene']));
      expect(caps).not.toContain('admin:*');
      expect(caps.slice().sort()).toEqual(firstAdmin.filter((c) => c !== 'admin:*').sort());
    } finally { await s.handle.stop(); }
  });

  test('a member whose token may issue but whose cap source may not is offered no resident — the first token would end that connection', async () => {
    const s = await setup();
    try {
      const tokenOnly = await s.login(PLAIN, [...PLAIN_CAPS, 'token:write']);
      const r = await newRequest(s);
      expect(((await api(s.base, tokenOnly, `/api/oauth/requests/${r.id}`)).body['connect_as'] as J[]).map((x) => x['agent_id'])).toEqual([PLAIN]);
      const refused = await api(s.base, tokenOnly, `/api/oauth/requests/${r.id}/approve`, 'POST', { as: RES });
      expect(refused.status).toBe(403);
      expect(String(refused.body['error'])).toContain('your cap source does not let you issue tokens');
      // Choosing someone else without the right to issue is refused in words that fit any choice, not only a resident.
      const other = await api(s.base, await s.login(PLAIN, PLAIN_CAPS), `/api/oauth/requests/${r.id}/approve`, 'POST', { as: PERSON });
      expect(other.status).toBe(403);
      expect(String(other.body['error'])).toContain('you may connect as yourself, or as a resident');
    } finally { await s.handle.stop(); }
  });

  test('a client told its code exchange failed, retrying with the same code (the MCP SDK does), is still told why the connection ended', async () => {
    const s = await setup();
    try {
      const r = await newRequest(s);
      const approved = await api(s.base, await s.login(PLAIN, PLAIN_CAPS), `/api/oauth/requests/${r.id}/approve`, 'POST', {});
      expect(approved.status).toBe(200);
      await cutOffSubjectTokens(s.sql, { sub: PLAIN, actor: HOLDER, reason: 'test' });
      const reason = (await grantRow(s, approved.body['grant_id'] as string)).end_reason!;
      expect(reason).toContain('cut off');
      const first = await exchange(s, r, codeOf(approved));
      expect(first.status).toBe(400);
      expect(String(first.body['error_description'])).toContain(reason);
      const again = await exchange(s, r, codeOf(approved));
      expect(again.status).toBe(400);
      expect(String(again.body['error_description'])).toContain('already used');
      expect(String(again.body['error_description'])).toContain(`(it had already ended: ${reason})`);
    } finally { await s.handle.stop(); }
  });

  test('the consent page asks again when the signed-in account changes — its answer is cached per account', () => {
    const page = readFileSync(new URL('../agent-web/src/Consent.tsx', import.meta.url), 'utf8');
    expect(page).toMatch(/queryKey: \['oauth-request', requestId, me\.sub, me\.org \?\? null\]/);
    expect(page).toContain('not_carried');
  });
});

describe('ending a connection', () => {
  test('cutting off the subject\'s tokens ends its connections at once; a connection made after the cutoff works', async () => {
    const s = await setup();
    try {
      const f = await connectFlow(s);
      await cutOffSubjectTokens(s.sql, { sub: PERSON, actor: HOLDER, reason: 'test' });
      expect((await grantRow(s, f.grant)).ended_at).not.toBeNull();
      expect(await verifies(s, f.access)).toBe(false);
      const r = await refresh(s, f.client_id, f.refresh);
      expect(r.status).toBe(400);
      expect(String(r.body['error_description'])).toContain('cut off');
      await Bun.sleep(5);
      const g = await connectFlow(s, { approver: PERSON });
      expect(await verifies(s, g.access)).toBe(true);
    } finally { await s.handle.stop(); }
  });

  test('ending a connection from the list stops its token at once and closes its open event stream', async () => {
    const s = await setup();
    try {
      const f = await connectFlow(s);
      expect((await api(s.base, f.access, '/api/me')).status).toBe(200);
      const ac = new AbortController();
      const stream = await fetch(`${s.base}/api/events/stream?consumer=oauth-test`, { headers: { Authorization: `Bearer ${f.access}` }, signal: ac.signal });
      expect(stream.status).toBe(200);
      const reader = stream.body!.getReader();
      const dec = new TextDecoder();
      let text = '';
      const until = async (needle: string, ms: number): Promise<boolean> => {
        const end = Date.now() + ms;
        while (Date.now() < end && !text.includes(needle)) {
          const r = await Promise.race([reader.read(), Bun.sleep(end - Date.now()).then(() => null)]);
          if (!r || r.done) break;
          text += dec.decode(r.value);
        }
        return text.includes(needle);
      };
      expect(await until('event: summary', 5_000)).toBe(true);
      const mine = await api(s.base, f.personToken, '/api/oauth/grants');
      expect((mine.body['rows'] as J[]).map((r) => r['id'])).toEqual([f.grant]);
      const end = await api(s.base, f.personToken, `/api/oauth/grants/${f.grant}/revoke`, 'POST');
      expect(end.status).toBe(200);
      expect(end.body['ended']).toBe(true);
      expect(await until('connection ended', 5_000)).toBe(true);
      ac.abort();
      expect((await api(s.base, f.access, '/api/me')).status).toBe(401);
      expect((await refresh(s, f.client_id, f.refresh)).status).toBe(400);
      expect(((await api(s.base, f.personToken, '/api/oauth/grants')).body['rows'] as J[])[0]!['state']).toBe('ended');
    } finally { await s.handle.stop(); }
  }, 30_000);

  test('the client revokes its refresh token (RFC 7009) — the connection ends; an unknown token is answered the same way', async () => {
    const s = await setup();
    try {
      const f = await connectFlow(s);
      const revoke = (form: Record<string, string>) =>
        fetch(`${s.base}/oauth/revoke`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
      expect((await revoke({ token: 'not-a-token', client_id: f.client_id })).status).toBe(200);
      expect((await grantRow(s, f.grant)).ended_at).toBeNull();
      expect((await revoke({ token: f.refresh, client_id: 'mcp_someone-else' })).status).toBe(200);
      expect((await grantRow(s, f.grant)).ended_at).toBeNull();
      expect((await revoke({ token: f.refresh, client_id: f.client_id })).status).toBe(200);
      expect((await grantRow(s, f.grant)).ended_at).not.toBeNull();
      expect(await verifies(s, f.access)).toBe(false);
    } finally { await s.handle.stop(); }
  });

  test('the organization list is for those who manage tokens; who may end a connection; connection tokens stay out of the token list', async () => {
    const s = await setup();
    try {
      const f = await connectFlow(s, { as: RES });
      const plain = await s.login(PLAIN, PLAIN_CAPS);
      expect((await api(s.base, plain, '/api/oauth/grants?scope=org')).status).toBe(403);
      expect(((await api(s.base, plain, '/api/oauth/grants')).body['rows'] as J[]).length).toBe(0);
      const org = await api(s.base, f.personToken, '/api/oauth/grants?scope=org');
      expect((org.body['rows'] as J[]).map((r) => [r['subject'], r['approver'], r['kind']])).toEqual([[RES, PERSON, 'resident']]);
      expect((await api(s.base, plain, `/api/oauth/grants/${f.grant}/revoke`, 'POST')).status).toBe(403);
      const tokens = await api(s.base, f.personToken, '/api/tokens');
      const jti = payloadOf(f.access)['jti'];
      expect((tokens.body['rows'] as J[]).some((r) => r['jti'] === jti)).toBe(false);
      // The resident itself may end the connection that acts as it.
      expect((await api(s.base, f.access, `/api/oauth/grants/${f.grant}/revoke`, 'POST')).status).toBe(200);
    } finally { await s.handle.stop(); }
  });
});

describe('isolation and stakeholders', () => {
  test('a connection a member approved for a resident is in that member\'s issuance lineage — isolating the member ends one approved after the basis time', async () => {
    const s = await setup();
    try {
      const f = await connectFlow(s, { as: RES });
      const self = await connectFlow(s);
      // The member gives another member a token, which approves a connection as the resident with it — the lineage goes on through it.
      await member(s.sql, MID, 'service', ['memory:read', 'token:write']);
      const mid = await api(s.base, f.personToken, '/api/tokens', 'POST', { sub: MID, caps: ['memory:read', 'token:write'], org: ORG, ttl_sec: 600 });
      expect(mid.status).toBe(200);
      const deep = await connectFlow(s, { approverToken: mid.body['token'] as string, as: RES });
      const lineage = (await tokensIssuedBy(s.sql, PERSON, now())).lineage;
      expect(lineage.find((x) => x.jti === f.grant)).toMatchObject({ kind: 'grant', depth: 1, sub: RES, live: true });
      expect(lineage.find((x) => x.jti === payloadOf(f.access)['jti'])).toMatchObject({ depth: 2, parent: f.grant, sub: RES, live: true });
      expect(lineage.find((x) => x.jti === mid.body['jti'])).toMatchObject({ depth: 1, sub: MID, live: true });
      expect(lineage.find((x) => x.jti === deep.grant)).toMatchObject({ kind: 'grant', depth: 2, parent: mid.body['jti'], sub: RES, live: true });
      expect(lineage.find((x) => x.jti === payloadOf(deep.access)['jti'])).toMatchObject({ depth: 3, parent: deep.grant, live: true });
      expect(lineage.some((x) => x.jti === self.grant)).toBe(false);
      // Evidence from two minutes ago sets the basis time before both connections.
      const tB = now() - 120_000;
      await s.sql`
        INSERT INTO execution_tasks (id, org_id, kind, ref, status, created_at, updated_at)
        VALUES ('T-oa', ${ORG}, 'generic', 'ref:T-oa', 'pending', ${tB}, ${tB})`;
      await s.sql`
        INSERT INTO urgent_reports (id, org_id, reason, reporters, refs, ref_keys, state, created_at, updated_at)
        VALUES ('R-oa', ${ORG}, 'evidence', ${[HOLDER]}, ${s.sql.json([{ kind: 'task', id: 'T-oa', added_by: HOLDER, added_at: tB }] as never)},
                ${['task:T-oa']}, 'reported', ${tB}, ${tB})`;
      const r = await suspendAgent(s.sql, { agent_id: PERSON, actor: HOLDER, reason: 'test', org_id: ORG, report_ids: ['R-oa'] });
      expect(r.isolation.basis_at).toBe(tB);
      expect(r.revoked_tokens).toEqual(expect.arrayContaining([f.grant, deep.grant, mid.body['jti']]));
      expect(await verifies(s, deep.access)).toBe(false);
      expect((await grantRow(s, deep.grant)).ended_at).not.toBeNull();
      const g = await grantRow(s, f.grant);
      expect(g.ended_at).not.toBeNull();
      expect(g.end_reason).toContain('isolation');
      expect(await verifies(s, f.access)).toBe(false);
      expect((await refresh(s, f.client_id, f.refresh)).status).toBe(400);
      // The member's own connection ends with its suspension (the cutoff).
      expect((await grantRow(s, self.grant)).ended_at).not.toBeNull();
    } finally { await s.handle.stop(); }
  });

  test('the member who approved a live connection acting as the target is a stakeholder of decisions about it — even when its last token has expired', async () => {
    const s = await setup({ accessTtlSec: 1 });
    try {
      const f = await connectFlow(s, { as: RES });
      await Bun.sleep(1_500);
      expect(await verifies(s, f.access)).toBe(false);
      const before = await decisionStakeholders(s.sql, { org_id: ORG, target: RES, decision: 'resume' });
      expect(before.forbidden.some((x) => x.agent_id === PERSON && x.why === 'member_issuer')).toBe(true);
      await api(s.base, f.personToken, `/api/oauth/grants/${f.grant}/revoke`, 'POST');
      await Bun.sleep(5);
      const after = await decisionStakeholders(s.sql, { org_id: ORG, target: RES, decision: 'resume' });
      expect(after.forbidden.some((x) => x.agent_id === PERSON)).toBe(false);
    } finally { await s.handle.stop(); }
  });
});

describe('settings', () => {
  test('an access token lifetime too short for the MCP entrance is raised — a token with under a minute left is refused there', () => {
    expect(oauthConfig({ SEDEON_OAUTH_ACCESS_TTL_SEC: '30' }).accessTtlSec).toBe(2 * MIN_TOKEN_LIFE_SEC);
    expect(oauthConfig({ SEDEON_OAUTH_ACCESS_TTL_SEC: '300' }).accessTtlSec).toBe(300);
    expect(oauthConfig({}).accessTtlSec).toBe(900);
  });

  test('an empty public address is no public address — the metadata names this server on localhost', async () => {
    const sql = await openTestDb();
    const keys = await generateTestKeyPair();
    const handle = await startServer({ sql, publicKey: keys.publicKey, privateKey: keys.privateKey, kek: null, port: 0, publicUrl: '' });
    try {
      const prm = await (await fetch(`http://localhost:${handle.server.port}/.well-known/oauth-protected-resource`)).json() as J;
      expect(prm['resource']).toBe(`http://localhost:${handle.server.port}/api/mcp`);
    } finally { await handle.stop(); }
  });
});
