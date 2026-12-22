// OAuth 2.1 authorization server for MCP clients — metadata (RFC 8414, RFC 9728), dynamic registration (RFC 7591), PKCE S256 (RFC 7636),
// rotating refresh tokens and revocation (RFC 7009). A registered client holds nothing: a connection (grant) exists only after a person
// consents in the people's app, and every access token of it is an ordinary signed token from issueToken — suspension, isolation masks,
// cutoffs and the audit apply unchanged. Every verification also checks the connection, so ending it stops its tokens at once.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CryptoKey } from 'jose';
import type { DB } from './db.ts';
import { now, ulid } from './db.ts';
import { audit, isOrgMember } from './perms.ts';
import { issueToken, TokenRefusedError } from './auth.ts';
import { capSourceOf, checkMemberIssuance } from './token-policy.ts';
import { notifyControl } from './agent-events.ts';
import { MIN_TOKEN_LIFE_SEC } from './mcp-http.ts';

/** `sedeon` is everything the subject may do — a person chooses who to connect as, not a part of it; `offline_access` asks for a refresh token. */
export const OAUTH_SCOPES = ['sedeon', 'offline_access'] as const;

export interface OAuthConfig {
  /** Access token lifetime (default 15 min). */
  accessTtlSec: number;
  /** A connection unused for this long expires — counted from its last use (a person 7 days, a resident 30 days by default). */
  humanIdleSec: number;
  residentIdleSec: number;
  /** A refresh token that was already exchanged is accepted again within this many seconds (default 60) — two client processes sharing one login refresh at the same moment. Later, it ends the connection. */
  graceSec: number;
  codeTtlMs: number;
  requestTtlMs: number;
  registerPerIpPerHour: number;
  maxClients: number;
  unusedClientMs: number;
}

const positive = (v: string | undefined, d: number): number => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n > 0 ? Math.floor(n) : d; };
const nonNegative = (v: string | undefined, d: number): number => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : d; };

export function oauthConfig(env: Record<string, string | undefined> = process.env): OAuthConfig {
  return {
    // The MCP entrance refuses a token with under MIN_TOKEN_LIFE_SEC left — a shorter access token could never be used there.
    accessTtlSec: Math.max(2 * MIN_TOKEN_LIFE_SEC, positive(env['SEDEON_OAUTH_ACCESS_TTL_SEC'], 900)),
    humanIdleSec: positive(env['SEDEON_OAUTH_IDLE_SEC_HUMAN'], 7 * 86_400),
    residentIdleSec: positive(env['SEDEON_OAUTH_IDLE_SEC_RESIDENT'], 30 * 86_400),
    graceSec: nonNegative(env['SEDEON_OAUTH_REFRESH_GRACE_SEC'], 60),
    codeTtlMs: 60_000,
    requestTtlMs: 600_000,
    registerPerIpPerHour: positive(env['SEDEON_OAUTH_REGISTER_PER_IP_HOUR'], 20),
    maxClients: positive(env['SEDEON_OAUTH_MAX_CLIENTS'], 10_000),
    unusedClientMs: 86_400_000,
  };
}

/** Signs an access token for an organization — its own key when it has one, as POST /api/tokens does. null = this server cannot sign. */
export type OAuthSigner = (org: string) => Promise<{ privateKey: CryptoKey | Uint8Array; iss: string; kid?: string; key_fp?: string } | null>;

export interface OAuthDeps {
  /** The address clients use — issuer, resource and endpoint URLs are made from it. */
  base: string;
  cfg: OAuthConfig;
  signer: OAuthSigner;
}

const resourceOf = (base: string): string => `${base}/api/mcp`;

export function protectedResourceMetadata(base: string): Record<string, unknown> {
  return { resource: resourceOf(base), authorization_servers: [base], scopes_supported: [...OAUTH_SCOPES], bearer_methods_supported: ['header'], resource_name: 'sedeon' };
}

export function authorizationServerMetadata(base: string): Record<string, unknown> {
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...OAUTH_SCOPES],
    authorization_response_iss_parameter_supported: true,
  };
}

const digest = (s: string): string => createHash('sha256').update(s).digest('hex');
const randomToken = (): string => randomBytes(32).toString('base64url');
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Loopback http (any port) or https — the MCP authorization rules; custom schemes and plain http elsewhere are refused. */
export function redirectUriAllowed(uri: string): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && LOOPBACK.has(u.hostname);
}

/** Exact match, except that a loopback address may change its port between registration and use (RFC 8252 section 7.3). */
export function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  let a: URL, b: URL;
  try { a = new URL(registered); b = new URL(requested); } catch { return false; }
  if (a.protocol !== 'http:' || b.protocol !== 'http:' || !LOOPBACK.has(a.hostname) || a.hostname !== b.hostname) return false;
  return a.pathname === b.pathname && a.search === b.search && !b.hash;
}

function withParams(uri: string, params: Record<string, string>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

const canIssue = (caps: readonly string[]): boolean => caps.includes('admin:*') || caps.includes('admin:write') || caps.includes('token:write');
const sameResource = (a: string, b: string): boolean => a.replace(/\/$/, '') === b.replace(/\/$/, '');

export interface Outcome { status: number; body: Record<string, unknown> }
const oauthError = (status: number, error: string, description: string): Outcome => ({ status, body: { error, error_description: description } });

/** Registrations per address in the last hour — kept in memory; a restart forgets it, the overall cap does not. */
export function makeRateLimiter(perHour: number): { take(key: string, t: number): boolean } {
  const hits = new Map<string, number[]>();
  return {
    take(key, t) {
      const since = t - 3_600_000;
      const recent = (hits.get(key) ?? []).filter((x) => x > since);
      if (recent.length >= perHour) { hits.set(key, recent); return false; }
      recent.push(t); hits.set(key, recent);
      if (hits.size > 10_000) for (const [k, v] of hits) if (!v.some((x) => x > since)) hits.delete(k);
      return true;
    },
  };
}

// ── Registration (RFC 7591) ─────────────────────────────────────────────

export async function createClient(
  sql: DB, body: unknown, o: { ip: string | null; cfg: OAuthConfig; limiter: { take(key: string, t: number): boolean }; t?: number },
): Promise<Outcome> {
  const t = o.t ?? now();
  if (!o.limiter.take(o.ip ?? 'unknown', t)) return oauthError(429, 'temporarily_unavailable', `too many registrations from this address — at most ${o.cfg.registerPerIpPerHour} an hour`);
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const uris = b['redirect_uris'];
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || uris.some((u) => typeof u !== 'string' || u.length > 2000)) {
    return oauthError(400, 'invalid_redirect_uri', 'redirect_uris: one to ten redirect URIs are required');
  }
  const refused = (uris as string[]).filter((u) => !redirectUriAllowed(u));
  if (refused.length) return oauthError(400, 'invalid_redirect_uri', `only loopback http (any port) or https redirect URIs are accepted — refused: ${refused[0]}`);
  const gt = b['grant_types'];
  if (gt !== undefined && (!Array.isArray(gt) || !gt.includes('authorization_code'))) return oauthError(400, 'invalid_client_metadata', 'grant_types must include authorization_code');
  const rt = b['response_types'];
  if (rt !== undefined && (!Array.isArray(rt) || !rt.includes('code'))) return oauthError(400, 'invalid_client_metadata', 'response_types must include code');
  const name = typeof b['client_name'] === 'string' && b['client_name'].trim() ? b['client_name'].trim().slice(0, 100) : null;
  // A registration that never reached a consent screen is removed after a day, so the overall cap counts real clients.
  await sql`
    DELETE FROM oauth_clients c
     WHERE c.last_used_at IS NULL AND c.registered_at < ${t - o.cfg.unusedClientMs}
       AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = c.client_id)`;
  const [count] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM oauth_clients`;
  if ((count?.n ?? 0) >= o.cfg.maxClients) return oauthError(503, 'temporarily_unavailable', 'this server holds as many registered clients as it allows — try again later');
  const client_id = `mcp_${randomBytes(16).toString('base64url')}`;
  await sql`
    INSERT INTO oauth_clients (client_id, client_name, redirect_uris, registered_at, registered_ip)
    VALUES (${client_id}, ${name}, ${uris as string[]}, ${t}, ${o.ip})`;
  await audit(sql, { actor: 'system:oauth', op: 'OAUTH', target_kind: 'oauth_client', target_id: client_id, ts: t,
    meta: { action: 'client_registered', client_name: name, redirect_uris: uris, ip: o.ip } });
  // A client asking for a secret-based method still gets a public registration — this server has no client secrets (RFC 7591 section 3.2.1 lets it replace values).
  return { status: 201, body: {
    client_id, client_id_issued_at: Math.floor(t / 1000), ...(name ? { client_name: name } : {}), redirect_uris: uris,
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
  } };
}

// ── Authorization (the consent screen is in the people's app) ───────────

export type AuthorizeOutcome = { kind: 'page'; status: number; message: string } | { kind: 'redirect'; to: string };

export async function startAuthorization(sql: DB, q: URLSearchParams, o: { base: string; cfg: OAuthConfig; t?: number }): Promise<AuthorizeOutcome> {
  const t = o.t ?? now();
  const clientId = q.get('client_id') ?? '';
  const redirectUri = q.get('redirect_uri') ?? '';
  const [client] = await sql<Array<{ client_id: string; redirect_uris: string[] }>>`
    SELECT client_id, redirect_uris FROM oauth_clients WHERE client_id = ${clientId}`;
  // Until the client and its redirect address check out, nothing is sent anywhere — an error goes to our own page, never to an unchecked address.
  if (!client) return { kind: 'page', status: 400, message: 'This connection request names a client this server does not know. Start the connection again from your MCP client.' };
  if (!redirectUri || !client.redirect_uris.some((r) => redirectMatches(r, redirectUri))) {
    return { kind: 'page', status: 400, message: 'This connection request asks to return to an address the client did not register. Nothing was sent there.' };
  }
  const state = q.get('state');
  const back = (error: string, description: string): AuthorizeOutcome =>
    ({ kind: 'redirect', to: withParams(redirectUri, { error, error_description: description, ...(state !== null ? { state } : {}), iss: o.base }) });
  if (q.get('response_type') !== 'code') return back('unsupported_response_type', 'response_type must be code');
  const challenge = q.get('code_challenge') ?? '';
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return back('invalid_request', 'a PKCE code_challenge (S256) is required');
  if (q.get('code_challenge_method') !== 'S256') return back('invalid_request', 'code_challenge_method must be S256');
  const resource = q.get('resource');
  if (resource !== null && !sameResource(resource, resourceOf(o.base))) return back('invalid_target', `resource must be ${resourceOf(o.base)}`);
  const id = randomToken();
  await sql`
    INSERT INTO oauth_requests (id, client_id, redirect_uri, state, scope, resource, code_challenge, created_at, expires_at)
    VALUES (${id}, ${clientId}, ${redirectUri}, ${state}, ${q.get('scope')}, ${resource}, ${challenge}, ${t}, ${t + o.cfg.requestTtlMs})`;
  await sql`UPDATE oauth_clients SET last_used_at = ${t} WHERE client_id = ${clientId}`;
  await sql`DELETE FROM oauth_requests WHERE expires_at < ${t - 86_400_000}`;
  return { kind: 'redirect', to: `/app/oauth/consent?request=${encodeURIComponent(id)}` };
}

/** The signed-in member answering a request — exp is the expiry (seconds) of the token it signed in with. */
export interface Viewer { sub: string; caps: readonly string[]; org?: string; jti?: string; exp?: number; grant?: string }

interface RequestRow {
  id: string; client_id: string; client_name: string | null; redirect_uri: string; state: string | null; scope: string | null;
  code_challenge: string; created_at: string | number; expires_at: string | number; decided_at: string | number | null; grant_id: string | null;
  code_expires_at: string | number | null; code_used_at: string | number | null;
}

async function loadRequest(sql: DB, id: string): Promise<RequestRow | null> {
  const [r] = await sql<RequestRow[]>`
    SELECT r.*, c.client_name FROM oauth_requests r JOIN oauth_clients c ON c.client_id = r.client_id WHERE r.id = ${id}`;
  return r ?? null;
}

/** Residents of the viewer's organization that the viewer may issue tokens for — the same rule as POST /api/tokens (a cap source must exist). */
/**
 * Whether a member's cap source still lets it issue tokens — what every refresh of a resident connection it approved checks again. An empty source is
 * not checked: that member's right lives in its tokens alone.
 */
async function sourceMayIssue(sql: DB, agent_id: string): Promise<boolean> {
  const src = await capSourceOf(sql, agent_id);
  return src.caps.length === 0 || canIssue(src.caps);
}

/**
 * The caps a connection as yourself carries: those of the token you sign in with — and, when you have a cap source, only those also in it, as each
 * refresh narrows them. The rest are named, so the consent screen shows what the client will really hold.
 */
async function selfCaps(sql: DB, v: Viewer): Promise<{ caps: string[]; notCarried: string[] }> {
  const src = await capSourceOf(sql, v.sub);
  const caps = src.caps.length > 0 ? v.caps.filter((c) => src.caps.includes(c)) : [...v.caps];
  return { caps, notCarried: v.caps.filter((c) => !caps.includes(c)) };
}

async function delegateTargets(sql: DB, v: Viewer): Promise<Array<{ agent_id: string; display_name: string | null; caps: string[] }>> {
  if (!v.org || !canIssue(v.caps) || !(await sourceMayIssue(sql, v.sub))) return [];
  const rows = await sql<Array<{ agent_id: string; display_name: string | null }>>`
    SELECT a.agent_id, a.display_name FROM org_members m JOIN agents a ON a.agent_id = m.agent_id
     WHERE m.org_id = ${v.org} AND a.kind = 'service' AND a.status = 'active' AND a.agent_id <> ${v.sub}
     ORDER BY a.agent_id`;
  const out: Array<{ agent_id: string; display_name: string | null; caps: string[] }> = [];
  for (const r of rows) {
    const src = await capSourceOf(sql, r.agent_id);
    if (src.caps.length > 0) out.push({ ...r, caps: src.caps });
  }
  return out;
}

/**
 * A token can name an organization its subject has left, or never joined when the signing key alone issued it — only a member connects, so the
 * consent screen says so at sign-in instead of the client hearing it when the code is exchanged.
 */
async function notMember(sql: DB, v: Viewer): Promise<Outcome | null> {
  if (!v.org || (await isOrgMember(sql, v.sub, v.org))) return null;
  return oauthError(403, 'access_denied', `'${v.sub}' is not a member of ${v.org} — ask an admin of ${v.org} to add you, then sign in again`);
}

/**
 * A connection request is answered by a person signed in to the app. A token issued to an MCP client could otherwise approve new connections of
 * its own, with no one asked — and they would outlive the connection it came from.
 */
function fromConnection(v: Viewer): Outcome | null {
  return v.grant ? oauthError(403, 'access_denied', 'a connection request is answered by a person signed in to the app — a token an MCP client holds cannot answer it') : null;
}

export async function describeRequest(sql: DB, id: string, v: Viewer, cfg: OAuthConfig, t: number = now()): Promise<Outcome> {
  { const no = fromConnection(v); if (no) return no; }
  { const no = await notMember(sql, v); if (no) return no; }
  const r = await loadRequest(sql, id);
  if (!r) return oauthError(404, 'not_found', 'no such connection request — start the connection again from your MCP client');
  if (r.decided_at != null) return oauthError(409, 'already_answered', 'this connection request was already answered');
  if (Number(r.expires_at) < t) return oauthError(410, 'expired', 'this connection request expired — start the connection again from your MCP client');
  const residents = await delegateTargets(sql, v);
  const self = await isPerson(sql, v.sub);
  const mine = self ? await selfCaps(sql, v) : null;
  const selfIdleSec = Math.round(await idleMsFor(sql, v.sub, cfg) / 1000);
  const selfEnd = await fixedEndFor(sql, v.sub, v);
  return { status: 200, body: {
    request: id,
    client: { client_id: r.client_id, name: r.client_name, self_reported_name: true, redirect_uri: r.redirect_uri },
    scope: r.scope, expires_at: Number(r.expires_at),
    org: v.org ?? null,
    access_ttl_sec: cfg.accessTtlSec,
    connect_as: [
      ...(mine && mine.caps.length > 0 ? [{
        agent_id: v.sub, kind: 'self', caps: mine.caps, idle_sec: selfIdleSec,
        ...(mine.notCarried.length > 0 ? { not_carried: mine.notCarried } : {}), ...(selfEnd !== null ? { ends_at: selfEnd } : {}),
      }] : []),
      ...residents.map((s) => ({ agent_id: s.agent_id, display_name: s.display_name, kind: 'resident', caps: s.caps, idle_sec: cfg.residentIdleSec })),
    ],
  } };
}

/**
 * When a connection must end with the token that approved it. A member who may issue tokens renews its own access anyway, and one with a cap source
 * has its caps re-read at every refresh — for anyone else the access would end with the sign-in token, so the connection does too.
 */
async function fixedEndFor(sql: DB, subject: string, v: Viewer): Promise<number | null> {
  if (subject !== v.sub || canIssue(v.caps) || v.exp === undefined) return null;
  return (await capSourceOf(sql, subject)).caps.length > 0 ? null : v.exp * 1000;
}
/** A connection this close to its fixed end is ended instead of issuing a token too short to use. */
const FIXED_END_MARGIN_MS = 120_000;

/**
 * Connecting as yourself is for people. A resident's access comes from the members who issue its tokens — a connection of its own would renew it
 * outside that lineage, where isolating them would not reach it.
 */
async function isPerson(sql: DB, agent_id: string): Promise<boolean> {
  const [a] = await sql<Array<{ kind: string }>>`SELECT kind FROM agents WHERE agent_id = ${agent_id}`;
  return a?.kind === 'human';
}

async function idleMsFor(sql: DB, subject: string, cfg: OAuthConfig): Promise<number> {
  const [a] = await sql<Array<{ kind: string }>>`SELECT kind FROM agents WHERE agent_id = ${subject}`;
  // An unregistered subject gets the shorter (person's) limit.
  return (a && a.kind !== 'human' ? cfg.residentIdleSec : cfg.humanIdleSec) * 1000;
}

export async function approveRequest(sql: DB, id: string, v: Viewer, as: string, o: { base: string; cfg: OAuthConfig; t?: number }): Promise<Outcome> {
  const t = o.t ?? now();
  { const no = fromConnection(v); if (no) return no; }
  if (!v.org) return oauthError(403, 'access_denied', 'a connection belongs to an organization — sign in with a token of your organization');
  { const no = await notMember(sql, v); if (no) return no; }
  const r = await loadRequest(sql, id);
  if (!r) return oauthError(404, 'not_found', 'no such connection request');
  if (r.decided_at != null) return oauthError(409, 'already_answered', 'this connection request was already answered');
  if (Number(r.expires_at) < t) return oauthError(410, 'expired', 'this connection request expired — start the connection again from your MCP client');
  let caps: string[];
  if (as === v.sub) {
    if (!(await isPerson(sql, v.sub))) return oauthError(403, 'access_denied', 'only a person connects as themself — a resident is connected by a member who may issue its tokens');
    caps = (await selfCaps(sql, v)).caps;
    if (caps.length === 0) return oauthError(403, 'access_denied', 'none of the caps of the token you signed in with are in your cap source — a connection as you would hold nothing');
  } else {
    if (!canIssue(v.caps)) return oauthError(403, 'access_denied', 'you may connect as yourself, or as a resident of your organization when you may issue its tokens (token:write)');
    // The same check every refresh makes — approving what the first token would end helps no one.
    if (!(await sourceMayIssue(sql, v.sub))) {
      return oauthError(403, 'access_denied', 'your cap source does not let you issue tokens (token:write) — a resident connection you approved would end at its first token; a member whose cap source has token:write can connect it');
    }
    const [a] = await sql<Array<{ kind: string }>>`SELECT kind FROM agents WHERE agent_id = ${as}`;
    if (!a || a.kind !== 'service' || !(await isOrgMember(sql, as, v.org))) return oauthError(404, 'not_found', `'${as}' is not a resident of ${v.org}`);
    caps = (await capSourceOf(sql, as)).caps;
  }
  const verdict = await checkMemberIssuance(sql, { actor: v.sub, actorCaps: v.caps, actorOrg: v.org, sub: as, caps, org: v.org });
  if (!verdict.ok) {
    if (verdict.rule === 'self_exceeds' || verdict.rule === 'delegate_exceeds_source' || verdict.rule === 'org_boundary') {
      const { recordControlFailure } = await import('./control-failures.ts');
      await recordControlFailure(sql, { kind: 'issue_scope', subject: v.sub, org_id: v.org, surface: 'oauth_consent',
        detail: { rule: verdict.rule, target: as, ...(verdict.missing ? { caps: verdict.missing } : {}) } });
    }
    return oauthError(verdict.status, 'access_denied', verdict.error);
  }
  const notAfter = await fixedEndFor(sql, as, v);
  if (notAfter !== null && notAfter - t < FIXED_END_MARGIN_MS) {
    return oauthError(403, 'access_denied', 'the token you signed in with expires within two minutes — sign in again, then connect');
  }
  const grantId = ulid(t);
  const code = randomToken();
  const decided = await sql.begin(async (tx) => {
    const upd = await tx`
      UPDATE oauth_requests SET decided_at = ${t}, decided_by = ${v.sub}, grant_id = ${grantId},
             code_hash = ${digest(code)}, code_expires_at = ${t + o.cfg.codeTtlMs}
       WHERE id = ${id} AND decided_at IS NULL AND expires_at >= ${t} RETURNING id`;
    if (upd.length === 0) return false;
    // Until the client exchanges the code the connection lives only as long as the code — an unused consent leaves nothing behind.
    await tx`
      INSERT INTO oauth_grants (id, client_id, client_name, subject, org_id, approver, approver_jti, caps, created_at, last_used_at, expires_at, not_after)
      VALUES (${grantId}, ${r.client_id}, ${r.client_name}, ${as}, ${v.org!}, ${v.sub}, ${v.jti ?? null}, ${caps}, ${t}, ${t}, ${t + o.cfg.codeTtlMs}, ${notAfter})`;
    await audit(tx as unknown as DB, { actor: v.sub, op: 'OAUTH', target_kind: 'oauth_grant', target_id: grantId, ts: t, org_id: v.org!,
      meta: { action: 'grant_created', client_id: r.client_id, client_name: r.client_name, subject: as, approver: v.sub, kind: as === v.sub ? 'self' : 'resident', caps } });
    return true;
  });
  if (!decided) return oauthError(409, 'already_answered', 'this connection request was already answered');
  await sql`UPDATE oauth_clients SET last_used_at = ${t} WHERE client_id = ${r.client_id}`;
  return { status: 200, body: { redirect_to: withParams(r.redirect_uri, { code, ...(r.state !== null ? { state: r.state } : {}), iss: o.base }), grant_id: grantId } };
}

export async function denyRequest(sql: DB, id: string, v: Viewer, o: { base: string; t?: number }): Promise<Outcome> {
  { const no = fromConnection(v); if (no) return no; }
  const t = o.t ?? now();
  const r = await loadRequest(sql, id);
  if (!r) return oauthError(404, 'not_found', 'no such connection request');
  const upd = await sql`UPDATE oauth_requests SET decided_at = ${t}, decided_by = ${v.sub} WHERE id = ${id} AND decided_at IS NULL RETURNING id`;
  if (upd.length === 0) return oauthError(409, 'already_answered', 'this connection request was already answered');
  return { status: 200, body: { redirect_to: withParams(r.redirect_uri, { error: 'access_denied', error_description: 'the person declined the connection', ...(r.state !== null ? { state: r.state } : {}), iss: o.base }) } };
}

// ── Connections (grants) ────────────────────────────────────────────────

interface GrantRow {
  id: string; client_id: string; client_name: string | null; subject: string; org_id: string; approver: string; approver_jti: string | null;
  caps: string[]; created_at: string | number; last_used_at: string | number; expires_at: string | number; not_after: string | number | null;
  ended_at: string | number | null; ended_by: string | null; end_reason: string | null;
}

/** Ends a connection: its refresh tokens stop working and so do its access tokens (every verification checks the connection). */
export async function endGrant(sql: DB, id: string, actor: string, reason: string, t: number = now()): Promise<boolean> {
  const [g] = await sql<Array<{ org_id: string; subject: string; approver: string; client_id: string }>>`
    UPDATE oauth_grants SET ended_at = ${t}, ended_by = ${actor}, end_reason = ${reason}
     WHERE id = ${id} AND ended_at IS NULL RETURNING org_id, subject, approver, client_id`;
  if (!g) return false;
  // The reason starts with 'token revoked' — an event stream of these tokens is told to stop, not to reattach.
  await notifyControl(sql, { grant: id, reason: `token revoked: connection ended (${reason})`.slice(0, 100) });
  await audit(sql, { actor, op: 'OAUTH', target_kind: 'oauth_grant', target_id: id, ts: t, org_id: g.org_id, reason,
    meta: { action: 'grant_ended', subject: g.subject, approver: g.approver, client_id: g.client_id } });
  return true;
}

const grantState = (g: GrantRow, t: number): 'active' | 'ended' | 'expired' =>
  g.ended_at != null ? 'ended' : Number(g.expires_at) <= t ? 'expired' : 'active';

const grantView = (g: GrantRow, t: number) => ({
  id: g.id, client_id: g.client_id, client_name: g.client_name, subject: g.subject, approver: g.approver, org_id: g.org_id,
  kind: g.subject === g.approver ? 'self' : 'resident', caps: g.caps,
  created_at: Number(g.created_at), last_used_at: Number(g.last_used_at), expires_at: Number(g.expires_at),
  not_after: g.not_after != null ? Number(g.not_after) : null,
  ended_at: g.ended_at != null ? Number(g.ended_at) : null, ended_by: g.ended_by, end_reason: g.end_reason, state: grantState(g, t),
});

export const GRANT_LIST_LIMIT = 200;

/** mine = connections that act as the viewer or that the viewer approved; org = every connection of the organization. */
export async function listGrants(sql: DB, o: { viewer: string; org?: string; scope: 'mine' | 'org'; t?: number }) {
  const t = o.t ?? now();
  const where = o.scope === 'org'
    ? sql`g.org_id = ${o.org ?? ''}`
    : sql`(g.subject = ${o.viewer} OR g.approver = ${o.viewer}) ${o.org ? sql`AND g.org_id = ${o.org}` : sql``}`;
  const rows = await sql<GrantRow[]>`
    SELECT g.* FROM oauth_grants g WHERE ${where}
     ORDER BY (g.ended_at IS NULL AND g.expires_at > ${t}) DESC, g.last_used_at DESC, g.id DESC
     LIMIT ${GRANT_LIST_LIMIT + 1}`;
  const [total] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM oauth_grants g WHERE ${where}`;
  return { rows: rows.slice(0, GRANT_LIST_LIMIT).map((g) => grantView(g, t)), total: total?.n ?? 0, more: rows.length > GRANT_LIST_LIMIT };
}

/** The subject, the approver, or someone who may issue tokens in that organization may end a connection. */
export async function revokeGrantBy(sql: DB, id: string, v: Viewer, t: number = now()): Promise<Outcome> {
  const [g] = await sql<GrantRow[]>`SELECT * FROM oauth_grants WHERE id = ${id}`;
  if (!g || (v.org && g.org_id !== v.org)) return oauthError(404, 'not_found', 'no such connection');
  if (g.subject !== v.sub && g.approver !== v.sub && !canIssue(v.caps)) return oauthError(403, 'access_denied', 'only its subject, the person who approved it, or someone with token:write may end a connection');
  if (g.ended_at != null) return { status: 200, body: { ended: false, connection: grantView(g, t) } };
  await endGrant(sql, id, v.sub, `ended by ${v.sub}`, t);
  const [after] = await sql<GrantRow[]>`SELECT * FROM oauth_grants WHERE id = ${id}`;
  return { status: 200, body: { ended: true, connection: grantView(after!, t) } };
}

// ── Token endpoint ──────────────────────────────────────────────────────

/** Issues the access token of a connection after re-checking everything a refresh must not bypass — any failure ends the connection. */
async function mintFor(sql: DB, g: GrantRow, d: OAuthDeps, t: number): Promise<{ ok: true; token: string; expiresIn: number } | { ok: false; reason: string }> {
  const end = async (reason: string): Promise<{ ok: false; reason: string }> => {
    await endGrant(sql, g.id, 'system:oauth', reason, t);
    return { ok: false, reason };
  };
  const notAfter = g.not_after != null ? Number(g.not_after) : null;
  if (notAfter !== null && notAfter - t < FIXED_END_MARGIN_MS) return end('the token that approved this connection has expired — sign in again and reconnect');
  const created = Number(g.created_at);
  // A cutoff after the connection was made must not be bypassed by refreshing — the connection ends with it.
  const [cut] = await sql<Array<{ not_before: string | number }>>`SELECT not_before FROM subject_token_cutoffs WHERE sub = ${g.subject}`;
  if (cut && Number(cut.not_before) > created) return end('the subject\'s tokens were cut off after this connection was made');
  // Revoking the token that approved a connection ends it — revocation does so at once, this catches a revocation written another way.
  if (g.approver_jti) {
    const [rev] = await sql<Array<{ x: number }>>`SELECT 1 AS x FROM token_revocations WHERE jti = ${g.approver_jti} LIMIT 1`;
    if (rev) return end('the token that approved this connection was revoked');
  }
  if (!(await isOrgMember(sql, g.subject, g.org_id))) return end('the subject is no longer a member of the organization');
  if (g.approver !== g.subject) {
    const [ap] = await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = ${g.approver}`;
    if (ap?.status === 'suspended') return end('the member who approved this connection is suspended');
    if (!(await isOrgMember(sql, g.approver, g.org_id))) return end('the member who approved this connection left the organization');
    if (!(await sourceMayIssue(sql, g.approver))) return end('the member who approved this connection may no longer issue tokens');
  }
  // What was allowed at consent, narrowed to the subject's current cap source — a cap removed from the source leaves at the next refresh.
  const src = await capSourceOf(sql, g.subject);
  const caps = src.caps.length > 0 ? g.caps.filter((c) => src.caps.includes(c)) : [...g.caps];
  const signer = await d.signer(g.org_id);
  if (!signer) throw new Error('this server holds no signing key (set SEDEON_AUTH_PRIVATE_KEY_PEM)');
  try {
    const ttl = notAfter !== null ? Math.min(d.cfg.accessTtlSec, Math.floor((notAfter - t) / 1000)) : d.cfg.accessTtlSec;
    const out = await issueToken(sql, {
      sub: g.subject, caps, ttl_sec: ttl, iss: signer.iss, privateKey: signer.privateKey, actor: g.approver,
      issuer_kind: 'oauth', org: g.org_id, grant: g.id, aud: 'rest', ts: t,
      ...(signer.kid ? { kid: signer.kid } : signer.key_fp ? { key_fp: signer.key_fp } : {}),
    });
    return { ok: true, token: out.token, expiresIn: out.exp - Math.floor(t / 1000) };
  } catch (e) {
    if (e instanceof TokenRefusedError) return end('the subject is suspended');
    throw e;
  }
}

/** Each use moves the idle end — never past a fixed end. */
async function slide(sql: DB, g: GrantRow, cfg: OAuthConfig, t: number): Promise<void> {
  const idleEnd = t + await idleMsFor(sql, g.subject, cfg);
  const end = g.not_after != null ? Math.min(idleEnd, Number(g.not_after)) : idleEnd;
  await sql`UPDATE oauth_grants SET last_used_at = ${t}, expires_at = ${end} WHERE id = ${g.id}`;
}

async function newRefreshToken(sql: DB, grantId: string, t: number): Promise<string> {
  const token = randomToken();
  await sql`INSERT INTO oauth_refresh_tokens (token_hash, grant_id, created_at) VALUES (${digest(token)}, ${grantId}, ${t})`;
  return token;
}

const tokenResponse = (access: { token: string; expiresIn: number }, refresh: string): Outcome => ({ status: 200, body: {
  access_token: access.token, token_type: 'Bearer', expires_in: access.expiresIn, refresh_token: refresh, scope: OAUTH_SCOPES.join(' '),
} });

export async function tokenRequest(sql: DB, form: URLSearchParams, d: OAuthDeps, tIn?: number): Promise<Outcome> {
  const t = tIn ?? now();
  const grantType = form.get('grant_type');
  const clientId = form.get('client_id') ?? '';
  if (!clientId) return oauthError(400, 'invalid_request', 'client_id is required (this server has public clients only)');

  if (grantType === 'authorization_code') {
    const code = form.get('code') ?? '', verifier = form.get('code_verifier') ?? '', redirectUri = form.get('redirect_uri') ?? '';
    if (!code || !verifier || !redirectUri) return oauthError(400, 'invalid_request', 'code, code_verifier and redirect_uri are required');
    const [r] = await sql<RequestRow[]>`SELECT r.*, NULL AS client_name FROM oauth_requests r WHERE r.code_hash = ${digest(code)}`;
    if (!r || r.client_id !== clientId || !r.grant_id) return oauthError(400, 'invalid_grant', 'unknown authorization code');
    // One use only — a code that comes back is a stolen copy or a replay, and the connection made with it ends (OAuth 2.1 section 4.1.3).
    const claimed = await sql`UPDATE oauth_requests SET code_used_at = ${t} WHERE id = ${r.id} AND code_used_at IS NULL RETURNING id`;
    if (claimed.length === 0) {
      const [owner] = await sql<Array<{ org_id: string; ended_at: string | number | null; end_reason: string | null }>>`
        SELECT org_id, ended_at, end_reason FROM oauth_grants WHERE id = ${r.grant_id}`;
      await endGrant(sql, r.grant_id, 'system:oauth', 'its authorization code was used twice', t);
      await audit(sql, { actor: 'system:oauth', op: 'OAUTH', target_kind: 'oauth_grant', target_id: r.grant_id, ts: t, ...(owner ? { org_id: owner.org_id } : {}),
        reason: 'authorization code replayed', meta: { action: 'replayed', what: 'code', client_id: r.client_id } });
      // A client retries an exchange that failed (the MCP SDK does after invalid_grant) — without the first reason, the retry's answer hides it.
      const why = owner?.ended_at != null && owner.end_reason ? ` (it had already ended: ${owner.end_reason})` : '';
      return oauthError(400, 'invalid_grant', `this authorization code was already used — the connection made with it has been ended${why}`);
    }
    if (Number(r.code_expires_at ?? 0) < t) return oauthError(400, 'invalid_grant', 'the authorization code expired');
    if (r.redirect_uri !== redirectUri) return oauthError(400, 'invalid_grant', 'redirect_uri does not match the authorization request');
    if (!pkceMatches(verifier, r.code_challenge)) return oauthError(400, 'invalid_grant', 'PKCE verification failed');
    const resource = form.get('resource');
    if (resource !== null && !sameResource(resource, resourceOf(d.base))) return oauthError(400, 'invalid_target', `resource must be ${resourceOf(d.base)}`);
    const [g] = await sql<GrantRow[]>`SELECT * FROM oauth_grants WHERE id = ${r.grant_id}`;
    if (!g || g.ended_at != null) return oauthError(400, 'invalid_grant', `the connection was ended${g?.end_reason ? ` (${g.end_reason})` : ''}`);
    const access = await mintFor(sql, g, d, t);
    if (!access.ok) return oauthError(400, 'invalid_grant', `connection refused: ${access.reason}`);
    const refresh = await newRefreshToken(sql, g.id, t);
    await slide(sql, g, d.cfg, t);
    return tokenResponse(access, refresh);
  }

  if (grantType === 'refresh_token') {
    const presented = form.get('refresh_token') ?? '';
    if (!presented) return oauthError(400, 'invalid_request', 'refresh_token is required');
    const h = digest(presented);
    const [row] = await sql<Array<GrantRow & { token_hash: string; rotated_at: string | number | null }>>`
      SELECT g.*, rt.token_hash, rt.rotated_at FROM oauth_refresh_tokens rt JOIN oauth_grants g ON g.id = rt.grant_id WHERE rt.token_hash = ${h}`;
    if (!row || row.client_id !== clientId) return oauthError(400, 'invalid_grant', 'unknown refresh token');
    if (row.ended_at != null) return oauthError(400, 'invalid_grant', `the connection was ended (${row.end_reason ?? 'ended'})`);
    if (Number(row.expires_at) <= t) return oauthError(400, 'invalid_grant', 'the connection expired — it was not used for too long; connect again');
    const won = await sql`UPDATE oauth_refresh_tokens SET rotated_at = ${t} WHERE token_hash = ${h} AND rotated_at IS NULL RETURNING token_hash`;
    if (won.length === 0) {
      const rotatedAt = Number((await sql<Array<{ rotated_at: string | number }>>`SELECT rotated_at FROM oauth_refresh_tokens WHERE token_hash = ${h}`)[0]?.rotated_at ?? 0);
      // A used refresh token coming back after the grace period is the sign of a stolen copy — the whole connection ends (OAuth 2.1 section 4.3.1).
      if (t - rotatedAt > d.cfg.graceSec * 1000) {
        await endGrant(sql, row.id, 'system:oauth', 'a refresh token was used again after it had been exchanged', t);
        await audit(sql, { actor: 'system:oauth', op: 'OAUTH', target_kind: 'oauth_grant', target_id: row.id, ts: t, org_id: row.org_id,
          reason: 'refresh token replayed', meta: { action: 'replayed', what: 'refresh_token', subject: row.subject, rotated_at: rotatedAt } });
        return oauthError(400, 'invalid_grant', 'this refresh token was already used — the connection has been ended; connect again');
      }
    }
    const access = await mintFor(sql, row, d, t);
    if (!access.ok) return oauthError(400, 'invalid_grant', `connection refused: ${access.reason}`);
    const refresh = await newRefreshToken(sql, row.id, t);
    await slide(sql, row, d.cfg, t);
    return tokenResponse(access, refresh);
  }

  return oauthError(400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
}

/** RFC 7009 — a refresh token ends its connection. Anything else is accepted and ignored (the answer never says whether a token existed). */
export async function revokeRequest(sql: DB, form: URLSearchParams, tIn?: number): Promise<Outcome> {
  const t = tIn ?? now();
  const token = form.get('token') ?? '';
  if (!token) return oauthError(400, 'invalid_request', 'token is required');
  const [row] = await sql<Array<{ grant_id: string; client_id: string }>>`
    SELECT rt.grant_id, g.client_id FROM oauth_refresh_tokens rt JOIN oauth_grants g ON g.id = rt.grant_id WHERE rt.token_hash = ${digest(token)}`;
  const clientId = form.get('client_id');
  if (row && (clientId === null || clientId === row.client_id)) await endGrant(sql, row.grant_id, `client:${row.client_id}`, 'the client revoked its refresh token', t);
  return { status: 200, body: {} };
}
