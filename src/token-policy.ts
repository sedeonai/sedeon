import type { DB } from './db.ts';

/** On by default ('off' is for operator diagnostics) — the issuing side must follow this value too, so the server never mints a token it would refuse. */
export const orgClaimRequired = (env: Record<string, string | undefined> = process.env): boolean => env['SEDEON_REQUIRE_ORG_CLAIM'] !== 'off';

const ADMIN_FAMILY = new Set(['admin:*', 'admin:read', 'admin:write']);

/** admin:* covers only the admin family — so a governance cap (agent:suspend etc.) cannot be minted through admin:*. */
function covers(have: readonly string[], cap: string): boolean {
  if (have.includes(cap)) return true;
  return have.includes('admin:*') && ADMIN_FAMILY.has(cap);
}

export interface CapSource {
  caps: string[];
  from: Array<'profile' | 'login'>;
}

export async function capSourceOf(sql: DB, agent_id: string): Promise<CapSource> {
  const caps = new Set<string>();
  const from: CapSource['from'] = [];
  const [a] = await sql<Array<{ execution_profile: Record<string, unknown> | null }>>`
    SELECT execution_profile FROM agents WHERE agent_id = ${agent_id}`;
  const pc = a?.execution_profile?.['caps'];
  if (Array.isArray(pc) && pc.length > 0) {
    from.push('profile');
    for (const c of pc) if (typeof c === 'string') caps.add(c);
  }
  const ids = await sql<Array<{ caps: string[] | null }>>`SELECT caps FROM oidc_identities WHERE agent_id = ${agent_id}`;
  if (ids.some(r => (r.caps ?? []).length > 0)) from.push('login');
  for (const r of ids) for (const c of r.caps ?? []) caps.add(c);
  return { caps: [...caps].sort(), from };
}

export type IssuanceVerdict =
  | { ok: true; kind: 'self' | 'delegate' }
  | { ok: false; status: 403 | 409; error: string; rule: IssuanceRefusal; missing?: string[] };
export type IssuanceRefusal = 'suspended_issuer' | 'org_boundary' | 'self_exceeds' | 'no_source' | 'delegate_exceeds_source';

/** Judges member issuance only — the root path (CLI, supervisor, bootstrap) holds the signing key and is outside this policy. The route signs only on ok. */
export async function checkMemberIssuance(
  sql: DB,
  opts: { actor: string; actorCaps: readonly string[]; actorOrg?: string; sub: string; caps: readonly string[]; org?: string },
): Promise<IssuanceVerdict> {
  // An unregistered actor has no state and passes — the same verdict as assertNotSuspended.
  const [me] = await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = ${opts.actor}`;
  if (me?.status === 'suspended') {
    return { ok: false, status: 403, error: `a suspended actor ('${opts.actor}') cannot issue tokens`, rule: 'suspended_issuer' };
  }
  if (opts.actorOrg && opts.org !== opts.actorOrg) {
    return { ok: false, status: 403, error: `organization boundary: tokens are not issued outside the issuer's organization '${opts.actorOrg}' (org='${opts.org ?? '(none)'}')`, rule: 'org_boundary' };
  }
  if (opts.sub === opts.actor) {
    const missing = opts.caps.filter(c => !covers(opts.actorCaps, c));
    if (missing.length > 0) {
      return { ok: false, status: 403, error: `a self-issued token can only carry caps the current token has — missing caps: ${missing.join(', ')}`, rule: 'self_exceeds', missing };
    }
    return { ok: true, kind: 'self' };
  }
  // When issuing to someone else the issuer need not hold the cap — so the supervisor need not hold every worker cap, and the real authority sits in the audited cap-source write.
  const src = await capSourceOf(sql, opts.sub);
  if (src.caps.length === 0) {
    return { ok: false, status: 409, error: `'${opts.sub}' has no cap source — declare caps in the resident profile (execution_profile.caps) or the login identity first`, rule: 'no_source' };
  }
  const missing = opts.caps.filter(c => !src.caps.includes(c));
  if (missing.length > 0) {
    return { ok: false, status: 403, error: `caps not in the cap source of '${opts.sub}': ${missing.join(', ')} — change the source (profile · login identity) first`, rule: 'delegate_exceeds_source', missing };
  }
  return { ok: true, kind: 'delegate' };
}
