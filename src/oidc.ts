import { createRemoteJWKSet, jwtVerify } from 'jose';
import type postgres from 'postgres';
import type { DB } from './db.ts';
import { now } from './db.ts';
import { recordCapSourceChange, type CapWriter } from './cap-source.ts';
import { homeOrgOf } from './perms.ts';

type SqlLike = postgres.ISql<{}>;

export interface OidcIdentity { email: string; agent_id: string; caps: string[]; org_id: string | null; created_at: number }

/** The organization Google login puts in the token and the one that decides whether an org admin may manage this connection must follow the same rule — so this one function decides it. */
export async function loginOrgOf(sql: SqlLike, row: { org_id: string | null; agent_id: string }): Promise<string | null> {
  return row.org_id ?? await homeOrgOf(sql, row.agent_id);
}

/** An email is unique across the whole server — overwriting another organization's connection would take that organization's member's login away and change the capability source of that principal. */
export class IdentityLinkedElsewhereError extends Error {}

export async function getIdentityByEmail(sql: DB, email: string): Promise<OidcIdentity | null> {
  const rows = await sql<OidcIdentity[]>`
    SELECT email, agent_id, caps, org_id, created_at FROM oidc_identities WHERE lower(email) = lower(${email})
  `;
  return rows[0] ?? null;
}

/** Ties the link to the Google account of its first sign-in. False when another account is already tied to it. Removing the link forgets the account. */
export async function bindGoogleAccount(sql: DB, email: string, sub: string): Promise<boolean> {
  const rows = await sql`
    UPDATE oidc_identities SET google_sub = ${sub}
     WHERE lower(email) = lower(${email}) AND (google_sub IS NULL OR google_sub = ${sub})
    RETURNING email`;
  return rows.length > 0;
}

const LINK_LOCK_NS = 0x4f494443;   // 'OIDC'

export async function linkIdentity(
  sql: DB, email: string, agentId: string, caps: string[], ts: number, org_id?: string, writer?: CapWriter,
  scope?: { within: string },
): Promise<void> {
  // A login identity is a capability source — a changed capability is recorded in the same transaction, and moving the identity to another principal leaves the old principal as having lost that capability.
  // With a scope, only an existing connection that logs in to that organization is changed — checked with the row locked FOR UPDATE, so nothing changes between the check and the write.
  const e = email.toLowerCase();
  await sql.begin(async (tx) => {
    // With no row yet FOR UPDATE locks nothing, so two links of one address would both pass the scope check and the later upsert would take the other's — the lock queues them.
    await tx`SELECT pg_advisory_xact_lock(${LINK_LOCK_NS}, hashtext(${e}))`;
    const [prev] = await tx<Array<{ agent_id: string; caps: string[]; org_id: string | null }>>`
      SELECT agent_id, caps, org_id FROM oidc_identities WHERE lower(email) = ${e} FOR UPDATE`;
    if (scope && prev && (await loginOrgOf(tx, prev)) !== scope.within) {
      throw new IdentityLinkedElsewhereError(`${e} is already linked outside this organization — it has to be unlinked there first`);
    }
    const org = org_id ?? await homeOrgOf(tx, agentId);
    const [row] = await tx<Array<{ org_id: string | null }>>`
      INSERT INTO oidc_identities (email, agent_id, caps, org_id, created_at)
      VALUES (${e}, ${agentId}, ${caps}, ${org}, ${ts})
      ON CONFLICT (email) DO UPDATE SET agent_id = ${agentId}, caps = ${caps}, created_at = ${ts}, org_id = ${org}
      RETURNING org_id`;
    const w = writer ? { writer } : {};
    if (prev && prev.agent_id !== agentId) {
      await recordCapSourceChange(tx, { target: prev.agent_id, source: 'login', email: e, before: prev.caps, after: null, t: ts, org_id: prev.org_id, ...w });
      await recordCapSourceChange(tx, { target: agentId, source: 'login', email: e, before: null, after: caps, t: ts, org_id: row?.org_id ?? null, ...w });
    } else {
      await recordCapSourceChange(tx, { target: agentId, source: 'login', email: e, before: prev ? prev.caps : null, after: caps, t: ts, org_id: row?.org_id ?? null, ...w });
    }
  });
}

/** With within, a connection of another organization and a missing connection both give false — it does not reveal whether the email exists in another organization. */
export async function unlinkIdentity(sql: DB, email: string, writer?: CapWriter, ts: number = now(), within?: string): Promise<boolean> {
  return sql.begin(async (tx) => {
    const [cur] = await tx<Array<{ agent_id: string; caps: string[]; org_id: string | null }>>`
      SELECT agent_id, caps, org_id FROM oidc_identities WHERE lower(email) = lower(${email}) FOR UPDATE`;
    if (!cur) return false;
    if (within !== undefined && (await loginOrgOf(tx, cur)) !== within) return false;
    await tx`DELETE FROM oidc_identities WHERE lower(email) = lower(${email})`;
    await recordCapSourceChange(tx, {
      target: cur.agent_id, source: 'login', email: email.toLowerCase(), before: cur.caps, after: null, t: ts, org_id: cur.org_id,
      ...(writer ? { writer } : {}),
    });
    return true;
  });
}

/** With org, only connections that log in to that organization are visible — a row with an empty org_id can only be told apart by loginOrgOf, so read wide and filter again. */
export async function listIdentities(sql: DB, org?: string): Promise<OidcIdentity[]> {
  if (org === undefined) return sql<OidcIdentity[]>`SELECT email, agent_id, caps, org_id, created_at FROM oidc_identities ORDER BY email`;
  const rows = await sql<OidcIdentity[]>`
    SELECT email, agent_id, caps, org_id, created_at FROM oidc_identities WHERE org_id = ${org} OR org_id IS NULL ORDER BY email`;
  const out: OidcIdentity[] = [];
  for (const r of rows) if ((await loginOrgOf(sql, r)) === org) out.push(r);
  return out;
}

/** email_verified can be false — the verifier checks the token, not the email; callers must reject unverified emails. */
export interface GoogleClaims { email: string; email_verified: boolean; sub: string; hd?: string }

export type GoogleVerifier = (idToken: string) => Promise<GoogleClaims>;

const GOOGLE_ISS = ['https://accounts.google.com', 'accounts.google.com'];
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

export function makeGoogleVerifier(clientId: string): GoogleVerifier {
  const jwks = createRemoteJWKSet(new URL(GOOGLE_JWKS_URL));
  return async (idToken: string): Promise<GoogleClaims> => {
    const { payload } = await jwtVerify(idToken, jwks, {
      issuer: GOOGLE_ISS,
      audience: clientId,
    });
    const email = typeof payload['email'] === 'string' ? payload['email'] : '';
    const email_verified = payload['email_verified'] === true || payload['email_verified'] === 'true';
    if (!email) throw new Error('google token has no email');
    const sub = typeof payload.sub === 'string' ? payload.sub : '';
    if (!sub) throw new Error('google token has no subject');
    const hd = typeof payload['hd'] === 'string' && payload['hd'] ? payload['hd'] : undefined;
    return { email, email_verified, sub, ...(hd ? { hd } : {}) };
  };
}

/**
 * Whether Google vouches that the address belongs to the account: it does for a Gmail address, and for a Google Workspace account, whose token
 * carries hd. For any other address, email_verified means only that the address was checked once, when the Google account was made.
 */
export function googleVouchesFor(c: { email: string; hd?: string }): boolean {
  const domain = c.email.slice(c.email.lastIndexOf('@') + 1).toLowerCase();
  return domain === 'gmail.com' || domain === 'googlemail.com' || !!c.hd;
}
