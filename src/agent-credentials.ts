import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { createHash } from 'node:crypto';
import { encryptPrivate, decryptPrivate, loadKek } from './orgkeys.ts';
import { audit } from './perms.ts';

/** This is the source of truth — the CHECK on agent_credentials.kind in the schema is a copy, so change both together (a test cross-checks). */
export const CREDENTIAL_KINDS = ['sa_key', 'oauth_refresh', 'raw_token'] as const;
export type CredentialKind = typeof CREDENTIAL_KINDS[number];
export type CredentialStatus = 'active' | 'revoked';

export interface CredentialMeta {
  id: string;
  org_id: string;
  agent_id: string | null;
  adapter: string;
  kind: CredentialKind;
  fingerprint: string | null;
  status: CredentialStatus;
  expires_at: number;
  expired: boolean;
  last_used_at: number | null;
  created_at: number;
  created_by: string | null;
  reason: string | null;
  revoked_at: number | null;
  revoked_by: string | null;
  rotated_from: string | null;
}

/** Without agent_id, or with null, it is the tenant credential (the eye that observes ACLs); with one, it is that resident's credential. */
export interface CredentialScope { org_id: string; agent_id?: string | null; adapter: string }

/** Keeps only identity — for judging rotation and duplicates, and it must not be reversible to the value. */
export function credentialFingerprint(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 16);
}

/** The KEK is the switch — without opening the envelope DB credentials are unusable, so there is no separate setting to turn on. */
export function credentialsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return loadKek(env) !== null;
}
function requireKek(kek?: Buffer | null): Buffer {
  const k = kek ?? loadKek();
  if (!k) throw new Error('agent_credentials: SEDEON_KEK is required (openssl rand -base64 32)');
  return k;
}

export interface PutCredentialOpts extends CredentialScope {
  kind: CredentialKind;
  secret: string;
  /** Must be in the future — the product must not be able to create a credential that never expires. */
  expires_at: number;
  actor?: string;
  reason?: string;
  ts?: number;
}
export interface PutCredentialResult {
  id: string;
  fingerprint: string;
  rotated_from: string | null;
  expires_at: number;
}

/** Inserting is rotation — the active credential of the same scope is revoked in the same transaction and linked through rotated_from. */
export async function putCredential(
  sql: DB, opts: PutCredentialOpts, kek?: Buffer | null,
): Promise<PutCredentialResult> {
  const k = requireKek(kek);
  const ts = opts.ts ?? now();
  if (!opts.org_id?.trim()) throw new Error('putCredential: org_id required');
  if (!opts.adapter?.trim()) throw new Error('putCredential: adapter required');
  if (!opts.secret) throw new Error('putCredential: secret required');
  if (!Number.isFinite(opts.expires_at) || opts.expires_at <= ts) {
    // Do not put the value in error messages — this value is not a secret, but making an exception to the discipline would let secrets leak too.
    throw new Error('putCredential: expires_at must be in the future (credentials without an expiry are not allowed)');
  }
  const agent = opts.agent_id ?? null;
  const enc = encryptPrivate(opts.secret, k);
  const fingerprint = credentialFingerprint(opts.secret);
  const id = ulid(ts);

  let rotated_from: string | null = null;
  await sql.begin(async (tx) => {
    // Because of the FK a tenant missing from orgs cannot get a credential, so the org row is ensured first.
    await tx`INSERT INTO orgs (id, name, created_at) VALUES (${opts.org_id}, ${opts.org_id}, ${ts}) ON CONFLICT (id) DO NOTHING`;
    const prev = await tx<Array<{ id: string }>>`
      UPDATE agent_credentials SET status = 'revoked', revoked_at = ${ts}, revoked_by = ${opts.actor ?? null}
       WHERE org_id = ${opts.org_id} AND adapter = ${opts.adapter} AND status = 'active'
         AND agent_id IS NOT DISTINCT FROM ${agent}
       RETURNING id`;
    rotated_from = prev[0]?.id ?? null;
    await tx`
      INSERT INTO agent_credentials
        (id, org_id, agent_id, adapter, kind, enc, fingerprint, status, expires_at,
         created_at, created_by, reason, rotated_from)
      VALUES (${id}, ${opts.org_id}, ${agent}, ${opts.adapter}, ${opts.kind}, ${enc}, ${fingerprint},
              'active', ${opts.expires_at}, ${ts}, ${opts.actor ?? null}, ${opts.reason ?? null}, ${rotated_from})`;
  });

  // Record the fact, not the value — neither plaintext nor enc goes into the audit meta.
  await audit(sql, {
    actor: opts.actor ?? 'system', op: rotated_from ? 'CREDENTIAL_ROTATED' : 'CREDENTIAL_PUT',
    target_kind: 'agent_credential', target_id: id, ts, org_id: opts.org_id,
    ...(opts.reason ? { reason: opts.reason } : {}),
    meta: { adapter: opts.adapter, kind: opts.kind, agent_id: agent, fingerprint,
            expires_at: opts.expires_at, ...(rotated_from ? { rotated_from } : {}) },
  });
  return { id, fingerprint, rotated_from, expires_at: opts.expires_at };
}

export type CredentialMissReason = 'none' | 'expired' | 'agent_suspended' | 'undecryptable' | 'held';
export interface ResolvedCredential { id: string; kind: CredentialKind; secret: string; expires_at: number }

/** Returns the decrypted plaintext — only the adapter (host) calls it, and plaintext is not cached. */
export async function resolveCredential(
  sql: DB, scope: CredentialScope, kek?: Buffer | null, ts: number = now(),
): Promise<{ cred: ResolvedCredential | null; miss: CredentialMissReason }> {
  const k = requireKek(kek);
  const agent = scope.agent_id ?? null;
  const rows = await sql<Array<{
    id: string; kind: CredentialKind; enc: string; expires_at: string | number;
    last_used_at: string | number | null; agent_status: string | null;
  }>>`
    SELECT c.id, c.kind, c.enc, c.expires_at, c.last_used_at, a.status AS agent_status
      FROM agent_credentials c
      LEFT JOIN agents a ON a.agent_id = c.agent_id
     WHERE c.org_id = ${scope.org_id} AND c.adapter = ${scope.adapter}
       AND c.agent_id IS NOT DISTINCT FROM ${agent}
       AND c.status = 'active'
     LIMIT 1`;
  const row = rows[0];
  if (!row) return { cred: null, miss: 'none' };
  if (Number(row.expires_at) <= ts) return { cred: null, miss: 'expired' };
  // There is no path to delete a resident and suspension is the final stage, so a suspended resident's credential is blocked here — releasing the suspension restores it without re-registering.
  if (agent !== null && row.agent_status === 'suspended') return { cred: null, miss: 'agent_suspended' };
  // If a stop cord has bound this credential, it is not handed out — this also blocks other call paths that skip the refusal before the adapter call.
  const { findHold } = await import('./stop-cords.ts');
  if (await findHold(sql, { kind: 'credential', id: row.id, org_id: scope.org_id, t: ts })) return { cred: null, miss: 'held' };

  // Decryption failure is not thrown — observeAccess would swallow the exception as an observation failure and become a silent refusal, so the reason is returned for the caller to report.
  let secret: string;
  try { secret = decryptPrivate(row.enc, k); }
  catch { return { cred: null, miss: 'undecryptable' }; }

  await touchUsed(sql, row.id, Number(row.last_used_at ?? 0), ts);
  return {
    cred: { id: row.id, kind: row.kind, secret, expires_at: Number(row.expires_at) },
    miss: 'none',
  };
}

/** last_used_at is written at most once a minute — credential resolution is a hot path. */
const TOUCH_MS = 60_000;
async function touchUsed(sql: DB, id: string, last: number, ts: number): Promise<void> {
  if (ts - last < TOUCH_MS) return;
  await sql`UPDATE agent_credentials SET last_used_at = ${ts} WHERE id = ${id}`.catch(() => { /* a failure to leave the trace must not block reading */ });
}

/** The enc column is never SELECTed — a listing never exposes the value. */
export async function listCredentials(
  sql: DB, sel: { org_id?: string; agent_id?: string | null; adapter?: string; include_revoked?: boolean } = {},
  ts: number = now(),
): Promise<CredentialMeta[]> {
  const rows = await sql<Array<Record<string, unknown>>>`
    SELECT id, org_id, agent_id, adapter, kind, fingerprint, status, expires_at, last_used_at,
           created_at, created_by, reason, revoked_at, revoked_by, rotated_from
      FROM agent_credentials
     WHERE (${sel.org_id ?? null}::text IS NULL OR org_id = ${sel.org_id ?? null})
       AND (${sel.adapter ?? null}::text IS NULL OR adapter = ${sel.adapter ?? null})
       AND (${sel.agent_id === undefined ? true : false} OR agent_id IS NOT DISTINCT FROM ${sel.agent_id ?? null})
       AND (${sel.include_revoked ? true : false} OR status = 'active')
     ORDER BY created_at DESC`;
  return rows.map((r) => ({
    id: r['id'] as string,
    org_id: r['org_id'] as string,
    agent_id: (r['agent_id'] as string | null) ?? null,
    adapter: r['adapter'] as string,
    kind: r['kind'] as CredentialKind,
    fingerprint: (r['fingerprint'] as string | null) ?? null,
    status: r['status'] as CredentialStatus,
    expires_at: Number(r['expires_at']),
    expired: Number(r['expires_at']) <= ts,
    last_used_at: r['last_used_at'] == null ? null : Number(r['last_used_at']),
    created_at: Number(r['created_at']),
    created_by: (r['created_by'] as string | null) ?? null,
    reason: (r['reason'] as string | null) ?? null,
    revoked_at: r['revoked_at'] == null ? null : Number(r['revoked_at']),
    revoked_by: (r['revoked_by'] as string | null) ?? null,
    rotated_from: (r['rotated_from'] as string | null) ?? null,
  }));
}

export async function revokeCredential(
  sql: DB, sel: { id?: string; org_id?: string; agent_id?: string | null; scope?: CredentialScope }, opts: { actor?: string; reason?: string; ts?: number } = {},
): Promise<number> {
  const ts = opts.ts ?? now();
  const rows = sel.id
    ? await sql<Array<{ id: string; org_id: string; adapter: string; agent_id: string | null }>>`
        UPDATE agent_credentials SET status = 'revoked', revoked_at = ${ts}, revoked_by = ${opts.actor ?? null}
         WHERE id = ${sel.id} AND status = 'active'
           AND (${sel.org_id ?? null}::text IS NULL OR org_id = ${sel.org_id ?? null})
           AND (${sel.agent_id === undefined ? true : false} OR agent_id IS NOT DISTINCT FROM ${sel.agent_id ?? null})
         RETURNING id, org_id, adapter, agent_id`
    : await sql<Array<{ id: string; org_id: string; adapter: string; agent_id: string | null }>>`
        UPDATE agent_credentials SET status = 'revoked', revoked_at = ${ts}, revoked_by = ${opts.actor ?? null}
         WHERE org_id = ${sel.scope!.org_id} AND adapter = ${sel.scope!.adapter}
           AND agent_id IS NOT DISTINCT FROM ${sel.scope!.agent_id ?? null}
           AND status = 'active' RETURNING id, org_id, adapter, agent_id`;
  for (const r of rows) {
    await audit(sql, {
      actor: opts.actor ?? 'system', op: 'CREDENTIAL_REVOKED', target_kind: 'agent_credential',
      target_id: r.id, ts, org_id: r.org_id, ...(opts.reason ? { reason: opts.reason } : {}),
      meta: { adapter: r.adapter, agent_id: r.agent_id },
    });
  }
  return rows.length;
}
