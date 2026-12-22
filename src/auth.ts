import { assertUnsealed } from './seal.ts';
import {
  SignJWT, jwtVerify, generateKeyPair, importPKCS8, importSPKI, exportPKCS8, exportSPKI,
  exportJWK, calculateJwkThumbprint,
  type CryptoKey,
} from 'jose';
import type postgres from 'postgres';
import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { audit } from './perms.ts';
import { notifyControl } from './agent-events.ts';

const ALG = 'EdDSA';
const DEFAULT_ISS = 'sedeon-auth';
const DEFAULT_TTL_SEC = 3600;

/** Default 90 days — with no refresh token a short lifetime is a heavy reissue burden, and revocation is seen at once by every verification point, so the lifetime is only an upper bound on an undetected leak. */
export function maxTokenTtlSec(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env['SEDEON_TOKEN_MAX_TTL_SEC']);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 90 * 86_400;
}

/** A human's token sits in browser storage, leaks more easily and can be re-obtained by login, so it is kept shorter — it applies together with the overall maximum lifetime (the shorter wins). */
export function maxHumanTokenTtlSec(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env['SEDEON_HUMAN_TOKEN_MAX_TTL_SEC']);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 7 * 86_400;
}

/** rest = server (REST, WebSocket), mcp = resident MCP in direct mode — an api-mode MCP passes the token it received on to the server unchanged, so that token must be rest. */
export type TokenAudience = 'rest' | 'mcp';
export const TOKEN_AUDIENCES: readonly TokenAudience[] = ['rest', 'mcp'];

export interface CapabilityClaims {
  sub: string;
  caps: readonly string[];
  iss: string;
  iat: number;                           // epoch sec
  exp: number;                           // epoch sec
  jti: string;
  org?: string;
  iat_ms?: number;
  aud?: string[];
  masked?: string[];                     // caps masked out at verification — caps is the value after they were removed
  grant?: string;                        // an MCP client connection (src/oauth.ts) — the token stops when that connection ends
}

// The stakeholder separation reads the actor and path of the issuance audit row — without actor the subject (sub) is left as the issuer, without issuer_kind the source is unknown.
// A root path passes system:<path> as actor, login passes the person themself, member passes the identity of the calling token.
// oauth = an access token of an MCP client connection; actor is the member who consented, and the connection (grant) is its parent in the lineage.
export type IssuerKind = 'operator' | 'supervisor' | 'init-admin' | 'login' | 'member' | 'oauth';
/** Issuance through this path is treated only as a lineage warning in stakeholder separation, not as a reason to forbid — otherwise the operator who issued every token would be a stakeholder in every release. */
export const ROOT_ISSUER_KINDS: readonly IssuerKind[] = ['operator', 'supervisor', 'init-admin'];

export interface IssueOpts {
  sub: string;
  caps: readonly string[];
  ttl_sec?: number;
  iss?: string;
  ts?: number;
  privateKey: CryptoKey | Uint8Array;
  actor?: string;
  org?: string;                          // membership is not checked here — verification trusts the signed org as is, so the caller must check first
  kid?: string;
  issuer_kind?: IssuerKind;
  key_fp?: string;
  aud?: TokenAudience | readonly TokenAudience[];
  issuer_jti?: string;                   // the caller token used for a member issuance — isolation follows the issuance lineage by it (without it the issuance looks untraceable)
  grant?: string;                        // the MCP client connection this access token belongs to (issuer_kind oauth)
}

export type VerifyReason =
  | 'invalid_signature'
  | 'expired'
  | 'revoked'
  | 'malformed'
  | 'wrong_issuer'
  | 'missing_claim'
  | 'unknown_key'
  | 'org_mismatch'
  | 'cutoff'
  | 'wrong_audience'
  | 'suspended';

export interface VerifyOk {
  ok: true;
  claims: CapabilityClaims;
}
export interface VerifyFail {
  ok: false;
  reason: VerifyReason;
  detail?: string;
}
export type VerifyResult = VerifyOk | VerifyFail;

export interface VerifyOpts {
  publicKey: CryptoKey | Uint8Array;
  expectedIss?: string;
  ts?: number;
  // Find the organization signing key by kid — a missing or revoked key is null (refused as unknown_key); the returned org_id must equal the token's org to pass.
  keyResolver?: (kid: string) => Promise<{ publicKey: CryptoKey | Uint8Array; org_id: string } | null>;
  /** If not given, audience is not checked — a real verification point passes the audience it receives at. */
  expectedAud?: TokenAudience;
  /** Give it only when verifying a member's attempt (request, connection, session start) — if given, blocked use is reported as a control failure through an urgent report, so operator diagnostics and internal verification do not give it. */
  surface?: string;
  surfaceDetail?: Record<string, unknown>;
}

export async function loadKeysFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ privateKey: CryptoKey | Uint8Array; publicKey: CryptoKey | Uint8Array }> {
  const privPem = env['SEDEON_AUTH_PRIVATE_KEY_PEM'];
  const pubPem = env['SEDEON_AUTH_PUBLIC_KEY_PEM'];
  if (!privPem) throw new Error('loadKeysFromEnv: SEDEON_AUTH_PRIVATE_KEY_PEM required');
  if (!pubPem) throw new Error('loadKeysFromEnv: SEDEON_AUTH_PUBLIC_KEY_PEM required');
  const privateKey = await importPKCS8(privPem, ALG);
  const publicKey = await importSPKI(pubPem, ALG);
  return { privateKey, publicKey };
}

export async function generateTestKeyPair(): Promise<{
  privateKey: CryptoKey | Uint8Array;
  publicKey: CryptoKey | Uint8Array;
  privatePem: string;
  publicPem: string;
}> {
  const { privateKey, publicKey } = await generateKeyPair(ALG, { extractable: true });
  const privatePem = await exportPKCS8(privateKey);
  const publicPem = await exportSPKI(publicKey);
  return { privateKey, publicKey, privatePem, publicPem };
}

// The in-memory set is for verification without a DB (tests, etc.) and immediate effect within the same process — the basis of revocation is the persistent table token_revocations.
const REVOKED_JTIS = new Set<string>();

export function revoke(jti: string): void { REVOKED_JTIS.add(jti); }
export function isRevoked(jti: string): boolean { return REVOKED_JTIS.has(jti); }
export function revokedSize(): number { return REVOKED_JTIS.size; }
export function clearRevokedForTest(): void { assertUnsealed('clearRevokedForTest'); REVOKED_JTIS.clear(); }

export async function revokeWithAudit(
  sql: DB, jti: string, actor: string, ts?: number,
): Promise<{ found: boolean; sub: string | null; org_id: string | null }> {
  revoke(jti);
  const t = ts ?? now();
  const [issued] = await sql<Array<{ sub: string | null; iss: string | null; org_id: string | null }>>`
    SELECT meta_json->>'sub' AS sub, meta_json->>'iss' AS iss, org_id FROM audit_log
     WHERE op = 'TOKEN_ISSUED' AND target_kind = 'token' AND target_id = ${jti}
     ORDER BY ts DESC LIMIT 1`;
  const iss = issued?.iss ?? DEFAULT_ISS;
  await sql`
    INSERT INTO token_revocations (jti, iss, sub, org_id, revoked_at, revoked_by)
    VALUES (${jti}, ${iss}, ${issued?.sub ?? null}, ${issued?.org_id ?? null}, ${t}, ${actor})
    ON CONFLICT (jti, iss) DO NOTHING`;
  // MCP client connections this token approved end with it — a revoked token must not live on as the connections it opened.
  const ended = await sql<Array<{ id: string }>>`
    UPDATE oauth_grants SET ended_at = ${t}, ended_by = ${actor}, end_reason = 'the token that approved this connection was revoked'
     WHERE approver_jti = ${jti} AND ended_at IS NULL RETURNING id`;
  // Make every server instance close its open connections (WS, event stream) — whichever process revoked, CLI included. A missed signal is caught by the 1-minute recheck.
  await notifyControl(sql, { jti, reason: 'token revoked' });
  for (const g of ended) await notifyControl(sql, { grant: g.id, reason: 'token revoked: connection ended (its approving token was revoked)' });
  await audit(sql, {
    actor,
    op: 'TOKEN_REVOKED',
    target_kind: 'token',
    target_id: jti,
    ts: t,
    ...(issued?.org_id ? { org_id: issued.org_id } : {}),
    meta: { sub: issued?.sub ?? null, iss, ...(ended.length ? { ended_connections: ended.map(g => g.id) } : {}) },
  });
  return { found: !!issued, sub: issued?.sub ?? null, org_id: issued?.org_id ?? null };
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type SqlLike = postgres.ISql<{}>;

/** Whether something the subject set up — a personal channel, a Slack link — predates its tokens' cut-off: whoever held the token that was cut off may have set it. */
export async function predatesCutoff(sql: SqlLike, sub: string, at: number | string): Promise<boolean> {
  const [cut] = await sql<Array<{ not_before: string | number }>>`SELECT not_before FROM subject_token_cutoffs WHERE sub = ${sub}`;
  return !!cut && Number(at) < Number(cut.not_before);
}

/** Judged by issue time, so it also blocks tokens that were never recorded — the cutoff only moves forward, so an earlier value cannot revive a token already blocked. */
export async function cutOffSubjectTokens(
  sql: SqlLike, o: { sub: string; actor: string; t?: number; org_id?: string; reason?: string },
): Promise<number> {
  const t = o.t ?? now();
  await sql`
    INSERT INTO subject_token_cutoffs (sub, not_before, set_by, set_at, reason)
    VALUES (${o.sub}, ${t}, ${o.actor}, ${t}, ${o.reason ?? null})
    ON CONFLICT (sub) DO UPDATE SET not_before = GREATEST(subject_token_cutoffs.not_before, EXCLUDED.not_before),
      set_by = EXCLUDED.set_by, set_at = EXCLUDED.set_at, reason = EXCLUDED.reason`;
  // MCP client connections acting as the subject end too — they would otherwise go on issuing tokens (the next refresh would refuse them anyway).
  const ended = await sql<Array<{ id: string }>>`
    UPDATE oauth_grants SET ended_at = ${t}, ended_by = ${o.actor}, end_reason = ${`the subject's tokens were cut off${o.reason ? ` (${o.reason})` : ''}`.slice(0, 300)}
     WHERE subject = ${o.sub} AND ended_at IS NULL AND created_at <= ${t} RETURNING id`;
  // Suspension and isolation also pass through here — make every server instance close that principal's connections (if inside a transaction, sent at commit).
  await notifyControl(sql, { sub: o.sub, reason: o.reason ?? 'tokens cut off' });
  await audit(sql as unknown as DB, {
    actor: o.actor, op: 'TOKEN_CUTOFF', target_kind: 'agent', target_id: o.sub, ts: t,
    ...(o.org_id ? { org_id: o.org_id } : {}),
    meta: { not_before: t, ...(o.reason ? { reason: o.reason } : {}), ...(ended.length ? { ended_connections: ended.map(g => g.id) } : {}) },
  });
  return t;
}

/**
 * Ends what a principal holds in one organization: every unexpired token issued for it (each issuance is recorded), and the MCP client
 * connections there that act as the principal or that it approved. Its tokens for other organizations are left alone.
 */
export async function endOrgAccess(
  sql: DB, o: { org_id: string; sub: string; actor: string; t?: number },
): Promise<{ revoked_tokens: number; ended_connections: number }> {
  const t = o.t ?? now();
  const ended = await sql<Array<{ id: string }>>`
    UPDATE oauth_grants SET ended_at = ${t}, ended_by = ${o.actor}, end_reason = ${`${o.sub} was removed from the organization`.slice(0, 300)}
     WHERE org_id = ${o.org_id} AND (subject = ${o.sub} OR approver = ${o.sub}) AND ended_at IS NULL RETURNING id`;
  for (const g of ended) await notifyControl(sql, { grant: g.id, reason: 'token revoked: connection ended (removed from the organization)' });
  const live = await sql<Array<{ jti: string }>>`
    SELECT DISTINCT a.target_id AS jti FROM audit_log a
     WHERE a.op = 'TOKEN_ISSUED' AND a.target_kind = 'token' AND a.org_id = ${o.org_id} AND a.meta_json->>'sub' = ${o.sub}
       AND NOT (COALESCE(a.meta_json->>'exp', '') ~ '^[0-9]+([.][0-9]+)?$'
                AND (a.meta_json->>'exp')::numeric <> 0 AND (a.meta_json->>'exp')::numeric * 1000 <= ${t})
       AND NOT EXISTS (SELECT 1 FROM token_revocations r WHERE r.jti = a.target_id)`;
  for (const r of live) await revokeWithAudit(sql, r.jti, o.actor, t);
  return { revoked_tokens: live.length, ended_connections: ended.length };
}

/** Without iat_ms, use the second-resolution iat — it is rounded down so it reads earlier, and in the cutoff judgement it errs only toward invalid. */
export function issuedAtMs(c: Pick<CapabilityClaims, 'iat' | 'iat_ms'>): number {
  return typeof c.iat_ms === 'number' && Number.isFinite(c.iat_ms) ? c.iat_ms : c.iat * 1000;
}

// If there is a mask, also strip admin:* — hasCap and anyCap let admin:* pass even the caps it hides.
// A path that stands in for another cap, like admin:read or admin:write, is blocked only by putting that cap itself in the mask.
export function applyMask(caps: readonly string[], mask: readonly string[] | null | undefined): { caps: string[]; masked: string[] } {
  if (!mask || mask.length === 0) return { caps: [...caps], masked: [] };
  if (mask.includes('*')) return { caps: [], masked: [...caps] };
  const drop = (c: string): boolean => mask.includes(c) || c === 'admin:*';
  return { caps: caps.filter(c => !drop(c)), masked: caps.filter(drop) };
}

/** Suspension is checked separately from the cutoff — a token issued in the same millisecond as the cutoff, and races with other processes, are not blocked by the cutoff alone. */
async function persistedState(
  sql: SqlLike, c: Pick<CapabilityClaims, 'jti' | 'iss' | 'sub' | 'iat' | 'iat_ms' | 'grant'>,
): Promise<{ reject: 'revoked' | 'cutoff' | 'suspended' | null; mask: string[] | null }> {
  // A token of an MCP client connection is revoked with its connection — ending a connection stops its tokens without waiting for them to expire.
  const [r] = await sql<Array<{ revoked: boolean; not_before: string | number | null; status: string | null; mask: string[] | null }>>`
    SELECT (EXISTS (SELECT 1 FROM token_revocations WHERE jti = ${c.jti} AND iss = ${c.iss})
            OR (${c.grant ?? null}::text IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM oauth_grants WHERE id = ${c.grant ?? null} AND ended_at IS NULL))) AS revoked,
           (SELECT not_before FROM subject_token_cutoffs WHERE sub = ${c.sub}) AS not_before,
           (SELECT status FROM agents WHERE agent_id = ${c.sub}) AS status,
           (SELECT mask FROM member_isolations WHERE agent_id = ${c.sub} AND state = 'active') AS mask`;
  if (r?.revoked) return { reject: 'revoked', mask: null };
  if (r?.not_before != null && issuedAtMs(c) < Number(r.not_before)) return { reject: 'cutoff', mask: null };
  if (r?.status === 'suspended') return { reject: 'suspended', mask: null };
  return { reject: null, mask: r?.mask ?? null };
}

// A long-lived connection calls this on every call — the signature was settled at the first verification, so it is not checked again.
// The mask is not applied here — adding a mask would raise the cutoff and an open session would be blocked by it.
export async function tokenStanding(
  sql: SqlLike, c: Pick<CapabilityClaims, 'jti' | 'iss' | 'sub' | 'iat' | 'iat_ms' | 'exp' | 'grant'>, t: number = now(),
  /** Give it only for a member's attempt (tool call, message) — the server's own recheck (sweep) is not a control failure of the member. */
  note?: { surface: string; org?: string | null; detail?: Record<string, unknown> },
): Promise<'expired' | 'revoked' | 'cutoff' | 'suspended' | null> {
  if (c.exp * 1000 <= t) return 'expired';
  const why = isRevoked(c.jti) ? 'revoked' as const : (await persistedState(sql, c)).reject;
  if (why && note) await noteControl(sql as unknown as DB, { sub: c.sub, jti: c.jti, iss: c.iss, org: note.org ?? null, reason: why, surface: note.surface, ...(note.detail ? { detail: note.detail } : {}) });
  return why;
}

async function noteControl(sql: DB, o: Parameters<typeof import('./control-failures.ts').noteRejectedTokenUse>[1]): Promise<void> {
  const { noteRejectedTokenUse } = await import('./control-failures.ts');
  await noteRejectedTokenUse(sql, o);
}

export class TokenRefusedError extends Error {}

export interface IssuedToken {
  token: string;
  jti: string;
  exp: number;          // epoch sec
  /** Present only when the lifetime was shortened — then the requested lifetime (seconds). */
  clamped_from?: number;
  masked?: string[];
}

export async function issueToken(sql: DB, opts: IssueOpts): Promise<IssuedToken> {
  if (!opts.sub) throw new Error('issueToken: sub required');
  if (!Array.isArray(opts.caps)) throw new Error('issueToken: caps array required');
  // Never issue to a suspended principal by any path — every issuance path passes through this function, so block it here (guarding per path would miss one).
  const [subject] = await sql<Array<{ status: string; kind: string; mask: string[] | null; isolation_id: string | null; org_id: string | null }>>`
    SELECT a.status, a.kind, i.mask, i.id AS isolation_id, i.org_id FROM agents a
      LEFT JOIN member_isolations i ON i.agent_id = a.agent_id AND i.state = 'active'
     WHERE a.agent_id = ${opts.sub}`;
  if (subject?.status === 'suspended') {
    // The isolation detail counts blocked issuance attempts by this audit row (DENY · issue_to_suspended) — change reason together with it.
    await audit(sql, {
      actor: opts.actor ?? opts.sub, op: 'DENY', target_kind: 'agent', target_id: opts.sub, ts: opts.ts ?? now(),
      reason: 'issue_to_suspended', ...(subject.org_id ? { org_id: subject.org_id } : opts.org ? { org_id: opts.org } : {}),
      meta: { issuer_kind: opts.issuer_kind ?? null, ...(subject.isolation_id ? { isolation_id: subject.isolation_id } : {}) },
    });
    // Only a member's attempt (own login, member issuance) is recorded as a control failure — a root path is recorded only by the audit row above, not as a member action.
    if (opts.issuer_kind === 'login' || opts.issuer_kind === 'member') {
      const { recordControlFailure } = await import('./control-failures.ts');
      const org_id = opts.org ?? subject.org_id;
      await recordControlFailure(sql, opts.issuer_kind === 'login'
        ? { kind: 'suspended_actor', subject: opts.sub, org_id, surface: 'login', detail: subject.isolation_id ? { isolation_id: subject.isolation_id } : {}, ...(opts.ts !== undefined ? { t: opts.ts } : {}) }
        : { kind: 'issue_scope', subject: opts.actor ?? opts.sub, org_id, surface: 'issue', ...(opts.ts !== undefined ? { t: opts.ts } : {}),
            detail: { rule: 'to_suspended', target: opts.sub, ...(subject.isolation_id ? { isolation_id: subject.isolation_id } : {}) } });
    }
    throw new TokenRefusedError(`${opts.sub} is suspended — no token is issued to a suspended subject`);
  }
  // A masked cap is not put in the token — lifting the mask does not bring it back to tokens issued meanwhile; a lifted capability is obtained only by a new issuance.
  const { caps: issuedCaps, masked } = applyMask(opts.caps, subject?.mask);
  const tsMs = opts.ts ?? now();
  const iat = Math.floor(tsMs / 1000);
  // A target that is not registered is not treated as a human — same as the registry's default kind.
  const requested = opts.ttl_sec ?? DEFAULT_TTL_SEC;
  const maxTtl = subject?.kind === 'human' ? Math.min(maxHumanTokenTtlSec(), maxTokenTtlSec()) : maxTokenTtlSec();
  const ttl = Math.min(requested, maxTtl);
  const exp = iat + ttl;
  const jti = ulid(tsMs);
  const iss = opts.iss ?? DEFAULT_ISS;
  const aud = opts.aud === undefined ? undefined : [...new Set(Array.isArray(opts.aud) ? opts.aud : [opts.aud as TokenAudience])];
  if (aud && (aud.length === 0 || aud.some(a => !TOKEN_AUDIENCES.includes(a)))) {
    throw new Error(`issueToken: aud must be one or more of ${TOKEN_AUDIENCES.join(', ')}`);
  }

  const payload: Record<string, unknown> = { caps: issuedCaps, iat_ms: tsMs };   // put in to compare with the cutoff in milliseconds — with second-resolution iat, a token issued in the same second just after the cutoff would read as invalid
  if (opts.org) payload['org'] = opts.org;
  if (opts.grant) payload['grant'] = opts.grant;
  const header: Record<string, unknown> = { alg: ALG };
  if (opts.kid) header['kid'] = opts.kid;
  const signer = new SignJWT(payload)
    .setProtectedHeader(header as { alg: string })
    .setSubject(opts.sub)
    .setIssuer(iss)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .setJti(jti);
  if (aud) signer.setAudience(aud);
  const token = await signer.sign(opts.privateKey);

  await audit(sql, {
    actor: opts.actor ?? opts.sub,
    op: 'TOKEN_ISSUED',
    target_kind: 'token',
    target_id: jti,
    ...(opts.org ? { org_id: opts.org } : {}),   // the issuance audit row is the only record of the token — revocation and per-organization audit find the token's organization through this column
    ts: tsMs,
    meta: {
      sub: opts.sub, caps: issuedCaps, exp, iss, ...(opts.org ? { org: opts.org } : {}), ...(opts.kid ? { kid: opts.kid } : {}),
      ...(opts.issuer_kind ? { issuer_kind: opts.issuer_kind } : {}), ...(opts.key_fp ? { key_fp: opts.key_fp } : {}),
      ...(aud ? { aud } : {}), ...(requested > ttl ? { ttl_clamped_from: requested } : {}),
      ...(opts.issuer_jti ? { issuer_jti: opts.issuer_jti } : {}), ...(masked.length ? { masked } : {}),
      ...(opts.grant ? { grant: opts.grant } : {}),
    },
  });

  return { token, jti, exp, ...(requested > ttl ? { clamped_from: requested } : {}), ...(masked.length ? { masked } : {}) };
}

/** The operator's identity is only the fact of holding this key, so the audit records the key fingerprint — a username the process claims is not an identity. */
export async function keyFingerprint(publicKey: CryptoKey | Uint8Array): Promise<string> {
  return (await calculateJwkThumbprint(await exportJWK(publicKey))).slice(0, 16);
}

// A successful verification is not recorded in the audit — it happens on every request and the volume is too large.
export async function verifyToken(
  sql: DB | null, token: string, opts: VerifyOpts,
): Promise<VerifyResult> {
  if (typeof token !== 'string' || token.split('.').length !== 3) {
    await maybeAuditFail(sql, 'malformed', undefined, opts.ts);
    return { ok: false, reason: 'malformed' };
  }
  const expectedIss = opts.expectedIss ?? DEFAULT_ISS;
  const tsMs = opts.ts ?? now();
  const nowSec = Math.floor(tsMs / 1000);

  let resolvedKeyOrg: string | undefined;
  let resolverFailed = false;
  const keyInput = opts.keyResolver
    ? async (protectedHeader: { kid?: string }) => {
        const kid = protectedHeader.kid;
        if (!kid) return opts.publicKey;
        const vk = await opts.keyResolver!(kid);
        if (!vk) { resolverFailed = true; throw new Error('unknown_key'); }
        resolvedKeyOrg = vk.org_id;
        return vk.publicKey;
      }
    : opts.publicKey;

  try {
    const result = await jwtVerify(token, keyInput as Parameters<typeof jwtVerify>[1], {
      issuer: expectedIss,
      currentDate: new Date(tsMs),
    });
    const p = result.payload as Record<string, unknown>;
    const sub = typeof p['sub'] === 'string' ? p['sub'] as string : undefined;
    const iss = typeof p['iss'] === 'string' ? p['iss'] as string : undefined;
    const iat = typeof p['iat'] === 'number' ? p['iat'] as number : undefined;
    const exp = typeof p['exp'] === 'number' ? p['exp'] as number : undefined;
    const jti = typeof p['jti'] === 'string' ? p['jti'] as string : undefined;
    const capsRaw = p['caps'];
    if (!sub || !iss || iat == null || exp == null || !jti) {
      await maybeAuditFail(sql, 'missing_claim', jti, opts.ts);
      return { ok: false, reason: 'missing_claim', detail: 'sub/iss/iat/exp/jti required' };
    }
    if (!Array.isArray(capsRaw)) {
      await maybeAuditFail(sql, 'missing_claim', jti, opts.ts);
      return { ok: false, reason: 'missing_claim', detail: 'caps required (array)' };
    }
    const caps = capsRaw.filter((x): x is string => typeof x === 'string');
    const org = typeof p['org'] === 'string' ? p['org'] as string : undefined;
    const iat_ms = typeof p['iat_ms'] === 'number' ? p['iat_ms'] as number : undefined;
    const grant = typeof p['grant'] === 'string' ? p['grant'] as string : undefined;
    const audRaw = p['aud'];
    const aud = typeof audRaw === 'string' ? [audRaw] : Array.isArray(audRaw) ? audRaw.filter((x): x is string => typeof x === 'string') : undefined;
    // An old token without audience passes (it disappears with its own expiry) — so jose's audience option, which would also refuse such tokens, is not used.
    if (opts.expectedAud && aud && !aud.includes(opts.expectedAud)) {
      await maybeAuditFail(sql, 'wrong_audience', jti, opts.ts);
      return { ok: false, reason: 'wrong_audience', detail: `token audience ${aud.join(',')} does not include ${opts.expectedAud}` };
    }
    // After the signature matched, the principal and organization can be trusted and recorded as a control failure — only a verification that has a surface (a member's attempt) records it.
    const note = async (reason: VerifyReason): Promise<void> => {
      if (sql && opts.surface) {
        await noteControl(sql, { sub, jti, iss, org: org ?? null, reason, surface: opts.surface, ...(opts.surfaceDetail ? { detail: opts.surfaceDetail } : {}), ...(opts.ts !== undefined ? { t: opts.ts } : {}) });
      }
    };
    if (isRevoked(jti)) {
      await maybeAuditFail(sql, 'revoked', jti, opts.ts);
      await note('revoked');
      return { ok: false, reason: 'revoked' };
    }
    // A verification without sql cannot see persistent revocation, cutoff, suspension or mask — a real verification point must pass the DB.
    let mask: string[] | null = null;
    if (sql) {
      const st = await persistedState(sql, { jti, iss, sub, iat, ...(iat_ms !== undefined ? { iat_ms } : {}), ...(grant ? { grant } : {}) });
      if (st.reject) {
        await maybeAuditFail(sql, st.reject, jti, opts.ts);
        await note(st.reject);
        return { ok: false, reason: st.reject };
      }
      mask = st.mask;
    }
    // If the signature was verified with an organization key, that key's organization must equal the token's org — prevents the confusion of claiming this organization with another organization's key.
    if (resolvedKeyOrg !== undefined && resolvedKeyOrg !== org) {
      await maybeAuditFail(sql, 'org_mismatch', jti, opts.ts);
      return { ok: false, reason: 'org_mismatch', detail: `key org '${resolvedKeyOrg}' ≠ claim org '${org ?? '(none)'}'` };
    }
    // Expiry is checked by jose with currentDate (expired in the catch) — nowSec is not used.
    void nowSec;
    const eff = applyMask(caps, mask);
    return { ok: true, claims: { sub, caps: eff.caps, iss, iat, exp, jti, ...(org ? { org } : {}), ...(iat_ms !== undefined ? { iat_ms } : {}), ...(aud ? { aud } : {}), ...(eff.masked.length ? { masked: eff.masked } : {}), ...(grant ? { grant } : {}) } };
  } catch (e) {
    const code = (e as { code?: string }).code ?? '';
    const message = (e as Error).message ?? '';
    if (resolverFailed) {
      await maybeAuditFail(sql, 'unknown_key', extractJti(token), opts.ts);
      return { ok: false, reason: 'unknown_key' };
    }
    if (code === 'ERR_JWT_EXPIRED' || /expired/i.test(message)) {
      await maybeAuditFail(sql, 'expired', extractJti(token), opts.ts);
      return { ok: false, reason: 'expired' };
    }
    if (code === 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED' || /signature verification failed/i.test(message)) {
      await maybeAuditFail(sql, 'invalid_signature', extractJti(token), opts.ts);
      return { ok: false, reason: 'invalid_signature' };
    }
    if (code === 'ERR_JWT_CLAIM_VALIDATION_FAILED' && /iss/.test(message)) {
      await maybeAuditFail(sql, 'wrong_issuer', extractJti(token), opts.ts);
      return { ok: false, reason: 'wrong_issuer' };
    }
    await maybeAuditFail(sql, 'malformed', extractJti(token), opts.ts);
    return { ok: false, reason: 'malformed', detail: message.slice(0, 100) };
  }
}

// An unverified signature value — use it only in audit records.
function extractJti(token: string): string | undefined {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return undefined;
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    return typeof payload.jti === 'string' ? payload.jti : undefined;
  } catch { return undefined; }
}

async function maybeAuditFail(
  sql: DB | null, reason: VerifyReason, jti: string | undefined, ts?: number,
): Promise<void> {
  if (!sql) return;
  await audit(sql, {
    actor: 'system',
    op: 'TOKEN_VERIFY_FAILED',
    target_kind: 'token',
    target_id: jti ?? 'unknown',
    ts: ts ?? now(),
    reason,
  });
}

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** homeDefault: false skips ~/.sedeon/token — an MCP client acts only with a token it was given, never with the operator's file. */
export function loadTokenFromEnv(env: NodeJS.ProcessEnv = process.env, opts: { homeDefault?: boolean; home?: string } = {}): string | null {
  const direct = env['SEDEON_AGENT_TOKEN'];
  if (direct && direct.trim()) {
    const tok = direct.trim();
    if (tok.split('.').length !== 3) {
      throw new Error('loadTokenFromEnv: SEDEON_AGENT_TOKEN is not a valid JWT (expected header.payload.signature)');
    }
    return tok;
  }
  const filePath = env['SEDEON_AGENT_TOKEN_FILE'];
  if (filePath && existsSync(filePath)) {
    const tok = readFileSync(filePath, 'utf8').trim();
    if (!tok) return null;
    if (tok.split('.').length !== 3) {
      throw new Error(`loadTokenFromEnv: file '${filePath}' content is not a valid JWT`);
    }
    return tok;
  }
  if (opts.homeDefault === false) return null;
  const defaultPath = join(opts.home ?? homedir(), '.sedeon', 'token');
  if (existsSync(defaultPath)) {
    const tok = readFileSync(defaultPath, 'utf8').trim();
    if (!tok) return null;
    if (tok.split('.').length !== 3) {
      throw new Error(`loadTokenFromEnv: default file '${defaultPath}' content is not a valid JWT`);
    }
    return tok;
  }
  return null;
}
