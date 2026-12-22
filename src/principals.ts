import type { DB } from './db.ts';
import { ulid, now, inTx } from './db.ts';
import { audit } from './perms.ts';
import { capsOfProfile, recordCapSourceChange, type CapWriter } from './cap-source.ts';
import { switchOn } from './switches.ts';
import { isServerSenderId, ReservedAgentIdError } from './server-senders.ts';

export const AGENT_KINDS = ['human', 'service', 'system', 'external'] as const;
export type AgentKind = typeof AGENT_KINDS[number];
export type BindingPurpose = 'authentication' | 'resource_access';
export type BindingStatus = 'proposed' | 'active' | 'revoked';

/** Another principal already has the name this id would get for its container, state volume and vault drawer. The other id is not named. */
export class AgentIdTakenError extends Error {
  constructor(agent_id: string) {
    super(`agent_id ${agent_id} is already in use — another id differs from it only in case or in characters other than letters, digits, _ . and -, `
      + 'and would share its container, state volume and vault drawer; choose another id');
  }
}

export interface RegisterAgentOpts {
  agent_id: string; kind?: AgentKind; display_name?: string;
  owner?: string; purpose?: string; execution_profile?: Record<string, unknown> | null;
  org_id?: string; created_by?: string; ts?: number;
  /** If not passed, the capability-source change is recorded as 'source unknown'. */
  writer?: CapWriter;
}
/** The default kind 'service' is used only when creating — if re-registering turned a human into a service, human owners would silently shrink.
 *  When the profile's capabilities change (including at first creation), the capability-source change is recorded in the same transaction. */
export async function registerAgent(sql: DB, opts: RegisterAgentOpts): Promise<void> {
  if (!opts.agent_id?.trim()) throw new Error('registerAgent: agent_id required');
  if (isServerSenderId(opts.agent_id.trim())) throw new ReservedAgentIdError(opts.agent_id.trim());
  const ts = opts.ts ?? now();
  const profile = opts.execution_profile === undefined ? null : opts.execution_profile;
  await sql.begin(async (tx) => {
    const [prev] = await tx<Array<{ execution_profile: unknown; org_id: string | null }>>`
      SELECT execution_profile, org_id FROM agents WHERE agent_id = ${opts.agent_id} FOR UPDATE`;
    if (!prev) {
      const [clash] = await tx<Array<{ x: number }>>`
        SELECT 1 AS x FROM agents
         WHERE lower(regexp_replace(agent_id, '[^A-Za-z0-9_.-]', '-', 'g')) = lower(regexp_replace(${opts.agent_id}, '[^A-Za-z0-9_.-]', '-', 'g'))
         LIMIT 1`;
      if (clash) throw new AgentIdTakenError(opts.agent_id);
    }
    await tx`
      INSERT INTO agents (agent_id, display_name, kind, owner, purpose, execution_profile, status, org_id, created_by, created_at, updated_at)
      VALUES (${opts.agent_id}, ${opts.display_name ?? null}, ${opts.kind ?? 'service'}, ${opts.owner ?? null},
              ${opts.purpose ?? null}, ${profile == null ? null : tx.json(profile as never)}, 'active', ${opts.org_id ?? null}, ${opts.created_by ?? null}, ${ts}, ${ts})
      ON CONFLICT (agent_id) DO UPDATE SET
        display_name = COALESCE(EXCLUDED.display_name, agents.display_name),
        kind = COALESCE(${opts.kind ?? null}, agents.kind), owner = COALESCE(EXCLUDED.owner, agents.owner),
        purpose = COALESCE(EXCLUDED.purpose, agents.purpose),
        execution_profile = COALESCE(EXCLUDED.execution_profile, agents.execution_profile), updated_at = ${ts}`;
    const before = prev ? capsOfProfile(prev.execution_profile) : null;
    const after = profile != null ? capsOfProfile(profile) : (before ?? []);
    await recordCapSourceChange(tx, {
      target: opts.agent_id, source: 'profile', before, after, t: ts,
      ...(opts.writer ? { writer: opts.writer } : {}), org_id: opts.org_id ?? prev?.org_id ?? null,
    });
  }).catch((e: unknown) => {
    // Two registrations at once both pass the check above — the index refuses the second.
    if ((e as { constraint_name?: string }).constraint_name === 'uq_agents_runtime_name') throw new AgentIdTakenError(opts.agent_id);
    throw e;
  });
}

export interface AgentRow {
  agent_id: string; display_name: string | null; kind: AgentKind; owner: string | null;
  purpose: string | null; execution_profile: Record<string, unknown> | null; status: string; org_id: string | null;
  standing: boolean; backend: string | null; last_seen_at: number | null;
}
export async function getAgent(sql: DB, agent_id: string): Promise<AgentRow | null> {
  const rows = await sql<AgentRow[]>`SELECT agent_id, display_name, kind, owner, purpose, execution_profile, status, org_id FROM agents WHERE agent_id = ${agent_id}`;
  return rows[0] ?? null;
}

/** Only suspended blocks — an unregistered principal has no status and passes. */
export async function assertNotSuspended(sql: DB, agent_id: string): Promise<void> {
  if (isServerSenderId(agent_id)) return;   // the server's own senders are not principals — a row left for one must not silence the server
  const rows = await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = ${agent_id}`;
  if (rows[0]?.status === 'suspended') throw new Error(`agent '${agent_id}' is suspended (usage restricted)`);
}

export async function listAgents(sql: DB, opts: { kind?: AgentKind; org_id?: string } = {}): Promise<AgentRow[]> {
  return sql<AgentRow[]>`
    SELECT agent_id, display_name, kind, owner, purpose, execution_profile, status, org_id,
           standing, backend, last_seen_at FROM agents
     WHERE (${opts.kind ?? null}::text IS NULL OR kind = ${opts.kind ?? null})
       AND (${opts.org_id ?? null}::text IS NULL OR org_id = ${opts.org_id ?? null})
     ORDER BY created_at DESC`;
}

function identityReviewGate(): boolean {
  return switchOn('SEDEON_IDENTITY_REVIEW');
}

export interface BindIdentityOpts {
  agent_id: string; provider: string; subject: string;
  purpose?: BindingPurpose; bound_by?: string; reason?: string; org_id?: string; ts?: number;
}
/** The identity:bind capability is not checked here — the caller checks it.
 *  When SEDEON_IDENTITY_REVIEW is on, the binding starts as proposed and does not resolve before ratification. */
export async function bindIdentity(sql: DB, opts: BindIdentityOpts): Promise<{ id: string; status: BindingStatus }> {
  const ts = opts.ts ?? now();
  const purpose: BindingPurpose = opts.purpose ?? 'resource_access';
  const id = ulid(ts);
  const status: BindingStatus = identityReviewGate() ? 'proposed' : 'active';
  // there is one valid binding per (agent, provider, purpose) — enforced by this revocation, not by a DB constraint.
  // The revoke and the insert are one transaction and bindings of one key run one at a time — two at once left two valid bindings.
  await inTx(sql, async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`identity_bindings|${opts.agent_id}|${opts.provider}|${purpose}`}))`;
    await tx`UPDATE identity_bindings SET status = 'revoked', revoked_at = ${ts}
               WHERE agent_id = ${opts.agent_id} AND provider = ${opts.provider} AND purpose = ${purpose}
                 AND status IN ('active','proposed')`;
    await tx`
      INSERT INTO identity_bindings (id, agent_id, provider, subject, purpose, status, bound_by, reason, bound_at, org_id)
      VALUES (${id}, ${opts.agent_id}, ${opts.provider}, ${opts.subject}, ${purpose}, ${status},
              ${opts.bound_by ?? null}, ${opts.reason ?? null}, ${ts}, ${opts.org_id ?? null})`;
    await audit(tx, { actor: opts.bound_by ?? 'system', op: 'IDENTITY_BOUND', target_kind: 'identity_binding',
      target_id: id, ts, org_id: opts.org_id, meta: { agent_id: opts.agent_id, provider: opts.provider, purpose, status } });
  });
  return { id, status };
}

/** The caller checks cap identity:bind. Ratification takes a second person: the one who proposed the binding matches no row. */
export async function ratifyIdentityBinding(sql: DB, id: string, opts: { actor?: string; org_id?: string; ts?: number } = {}): Promise<boolean> {
  const ts = opts.ts ?? now();
  const rows = await sql<Array<{ id: string }>>`
    UPDATE identity_bindings SET status = 'active'
     WHERE id = ${id} AND status = 'proposed'
       AND (${opts.actor ?? null}::text IS NULL OR bound_by IS DISTINCT FROM ${opts.actor ?? null})
    RETURNING id`;
  if (rows.length === 0) return false;
  await audit(sql, { actor: opts.actor ?? 'system', op: 'IDENTITY_RATIFIED', target_kind: 'identity_binding', target_id: id, ts, org_id: opts.org_id, meta: { binding_id: id } });
  return true;
}

export async function proposedBindingAuthor(sql: DB, id: string): Promise<string | null> {
  const [row] = await sql<Array<{ bound_by: string | null }>>`SELECT bound_by FROM identity_bindings WHERE id = ${id} AND status = 'proposed'`;
  return row?.bound_by ?? null;
}

/** The identity:bind capability check is done by the caller. */
export async function revokeIdentity(sql: DB, opts: { agent_id: string; provider: string; purpose?: BindingPurpose; actor?: string; org_id?: string; ts?: number }): Promise<number> {
  const ts = opts.ts ?? now();
  const purpose: BindingPurpose = opts.purpose ?? 'resource_access';
  const rows = await sql<Array<{ id: string }>>`
    UPDATE identity_bindings SET status = 'revoked', revoked_at = ${ts}
     WHERE agent_id = ${opts.agent_id} AND provider = ${opts.provider} AND purpose = ${purpose}
       AND status IN ('active','proposed') RETURNING id`;
  for (const r of rows) await audit(sql, { actor: opts.actor ?? 'system', op: 'IDENTITY_REVOKED', target_kind: 'identity_binding', target_id: r.id, ts, org_id: opts.org_id, meta: { agent_id: opts.agent_id, provider: opts.provider, purpose } });
  return rows.length;
}

export interface IdentityBindingRow {
  id: string; agent_id: string; provider: string; subject: string;
  purpose: BindingPurpose; status: BindingStatus; bound_by: string | null;
  reason: string | null; bound_at: number; revoked_at: number | null;
}
export async function listIdentityBindings(sql: DB, opts: { agent_id?: string; status?: BindingStatus; org_id?: string } = {}): Promise<IdentityBindingRow[]> {
  const rows = await sql<Array<IdentityBindingRow & { bound_at: string | number; revoked_at: string | number | null }>>`
    SELECT id, agent_id, provider, subject, purpose, status, bound_by, reason, bound_at, revoked_at FROM identity_bindings
     WHERE (${opts.agent_id ?? null}::text IS NULL OR agent_id = ${opts.agent_id ?? null})
       AND (${opts.status ?? null}::text IS NULL OR status = ${opts.status ?? null})
       AND (${opts.org_id ?? null}::text IS NULL OR org_id = ${opts.org_id ?? null})
     ORDER BY bound_at DESC`;
  return rows.map(r => ({ ...r, bound_at: Number(r.bound_at), revoked_at: r.revoked_at == null ? null : Number(r.revoked_at) }));
}

export async function resolveVendorSubject(sql: DB, agent_id: string, provider: string): Promise<string | null> {
  const rows = await sql<Array<{ subject: string }>>`
    SELECT subject FROM identity_bindings
     WHERE agent_id = ${agent_id} AND provider = ${provider} AND purpose = 'resource_access' AND status = 'active'
     ORDER BY bound_at DESC LIMIT 1`;
  return rows[0]?.subject ?? null;
}

/** Every subject goes through identity_bindings, whatever its shape — an id that merely looks like an email must not borrow that mailbox's vendor access without a reviewed binding. */
export function makeBindingIdentityMap(sql: DB, provider: string): (subject: string) => Promise<string | null> {
  return async (subject: string): Promise<string | null> => {
    return resolveVendorSubject(sql, subject, provider);
  };
}
