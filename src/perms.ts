import type postgres from 'postgres';
import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import type { MemoryType, TmtLevel } from './types.ts';
import { countedWindow, probeWindow, windowNote, type ListWindow } from './list-window.ts';
import { isServerSenderId, ReservedAgentIdError } from './server-senders.ts';
import type { CryptoKey } from 'jose';

/** Takes the common supertype ISql<{}> so it accepts both a tx (the sql.begin callback) and the outer Sql. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type SqlLike = postgres.ISql<{}>;

// change together with audit_log_op_check in the schema — an op added only here fails the CHECK on INSERT.
export type AuditOp =
  | 'READ' | 'WRITE' | 'DENY' | 'INVALIDATE' | 'GRANT' | 'REVOKE'
  | 'TOKEN_ISSUED' | 'TOKEN_REVOKED' | 'TOKEN_VERIFY_FAILED'
  | 'WS_CONNECT' | 'WS_DISCONNECT' | 'PUSH_SENT'
  | 'KEY_ROTATED' | 'KEY_PRUNED'
  | 'MEETING_OPENED' | 'MEETING_CLOSED'
  | 'MEETING_STARVED'
  | 'DIM_SUPPRESSED' | 'DIM_RESTORED' | 'DIM_SUPPRESS_PROPOSED'
  | 'HEARTBEAT'
  | 'WATCHDOG_ALERT'
  | 'ATTENTION_IGNORED'
  | 'MEETING_DEADLOCK'
  | 'ACTION_CREATED' | 'ACTION_STARTED' | 'ACTION_DONE' | 'ACTION_ABANDONED'
  | 'RESOLUTION_DECIDED' | 'RESOLUTION_EXECUTED'
  | 'RESOLUTION_RATIFIED' | 'RESOLUTION_REJECTED' | 'RESOLUTION_INVALIDATED'
  | 'RESOLUTION_STRANDED'
  | 'SLA_VIOLATED'
  | 'BELIEF_REVISION'
  | 'IDENTITY_BOUND' | 'IDENTITY_RATIFIED' | 'IDENTITY_REVOKED'
  | 'CREDENTIAL_PUT' | 'CREDENTIAL_ROTATED' | 'CREDENTIAL_REVOKED'
  | 'DECLASSIFY_REQUESTED' | 'DECLASSIFY_APPROVED' | 'DECLASSIFY_REJECTED'
  | 'DECLASSIFY_UNSERVICEABLE'
  | 'AGENT_SUSPEND_REQUESTED' | 'AGENT_SUSPEND_DISMISSED' | 'AGENT_SUSPENDED' | 'AGENT_RESUMED'
  | 'EXPLORATION_DEBT_HIGH'
  | 'TASK_REJECTED'
  | 'TASK_CANCELLED'
  | 'MEETING_LOOP_CAPPED'
  | 'FRICTION_DERIVED'
  | 'TASK_INCAPABLE'
  | 'TASK_COMPLETED'
  | 'TASK_SUBMITTED'
  | 'TASK_REWORK_REQUESTED'
  | 'TASK_CREATED'
  | 'TASK_RECLAIMED' | 'TASK_AUTO_COMPLETED' | 'TASK_EXPIRED'
  | 'PRODUCT_RULE_SERVED' | 'CANON_BLOCK_SERVED'
  | 'CONNECTOR_INSTALLED' | 'CONNECTOR_ENABLED' | 'CONNECTOR_DISABLED' | 'CONNECTOR_UPDATED'
  | 'ADAPTER_INSTALLED' | 'ADAPTER_ENABLED' | 'ADAPTER_DISABLED'
  | 'EXTENSION_INSTALL_REFUSED' | 'EXTENSION_LOAD_REFUSED' | 'EXTENSION_DECLARATION_VIOLATED'
  | 'PACK_INSTALLED' | 'PACK_ENABLED' | 'PACK_DISABLED'
  | 'PACK_APPLIED' | 'PACK_ITEM_DECIDED'
  | 'NEED_IMPLEMENTATION_LINKED' | 'NEED_IMPLEMENTATION_UNLINKED' | 'NEED_RETIRED'
  | 'NEED_REVIVED' | 'NEED_IMPLEMENTATION_FOLLOWED'
  | 'AGENT_STANDING_SET' | 'RUNTIME_DEBT_HIGH'
  | 'BUDGET_OVERSPEND'
  | 'PROPOSAL_WITHDRAWN'
  | 'URGENT_REPORT' | 'STOP_CORD'
  | 'EXTERNAL_ROUTING'
  | 'HUMAN_CHANNEL'
  /** MCP client connections (src/oauth.ts) — meta.action: client_registered · grant_created · grant_ended · replayed. */
  | 'OAUTH'
  | 'CAP_SOURCE_CHANGED' | 'TOKEN_CUTOFF'
  | 'MEMBER_ISOLATION'
  | 'CONTROL_FAILURE'
  | 'COST_ANOMALY';
export type AuditTargetKind = 'memory' | 'edge' | 'message' | 'grant' | 'token' | 'connection' | 'belief_perm' | 'org' | 'org_key' | 'meeting' | 'slack_user' | 'dimension' | 'action' | 'intent' | 'resolution' | 'belief' | 'agent' | 'identity_binding' | 'exploration' | 'execution_task' | 'connector' | 'adapter' | 'objective' | 'kr' | 'metric' | 'org_node' | 'budget' | 'execution' | 'agent_credential' | 'declassify_request' | 'suspension_request' | 'job' | 'objective_review' | 'review_request' | 'objective_challenge' | 'platform_gap' | 'pack' | 'pack_application' | 'need' | 'mcp_tool' | 'urgent_report' | 'stop_cord' | 'member_isolation' | 'external_source' | 'external_item' | 'oauth_client' | 'oauth_grant' | 'personal_channel';
export type IsolationScope = 'shared' | 'isolated';

export interface UserAgentGrantRow {
  user_id: string;
  agent_id: string;
  granted_at: number;
  revoked_at: number | null;
}
export interface AgentResourceGrantRow {
  agent_id: string;
  resource_id: string;
  granted_at: number;
  revoked_at: number | null;
}
export interface MemoryPermRow {
  memory_id: string;
  contributor_agents: string[];   // 𝒜(m)
  source_resources: string[];     // ℛ(m)
  isolation_scope: IsolationScope;
}
export interface AuditOpts {
  actor: string;
  op: AuditOp;
  target_kind: AuditTargetKind;
  target_id: string;
  reason?: string;
  meta?: Record<string, unknown>;
  ts?: number;
  org_id?: string;          // if left empty it is not caught by organization-scoped audit queries
}

async function verifyGrantToken(
  sql: DB,
  opts: {
    actor: string;
    capability_token?: string;
    verify_public_key?: CryptoKey | Uint8Array;
  },
  ts: number,
): Promise<void> {
  const requireMode = process.env['SEDEON_REQUIRE_TOKEN'] ?? 'off';
  const grantMandatory = /\b(grant|all)\b/.test(requireMode);
  if (!opts.capability_token) {
    if (grantMandatory) {
      throw new Error('grant/revoke: SEDEON_REQUIRE_TOKEN enforces token. capability_token required.');
    }
    return;                               // optional — trust-the-caller
  }
  if (!opts.verify_public_key) {
    throw new Error('grant/revoke: verify_public_key is required when capability_token is given');
  }
  // avoids a circular import — auth.ts imports perms.ts (audit); here a dynamic import is used.
  const { verifyToken } = await import('./auth.ts');
  const v = await verifyToken(sql, opts.capability_token, {
    publicKey: opts.verify_public_key, ts,
  });
  if (!v.ok) throw new Error(`grant/revoke: token rejected (${v.reason})`);
  if (v.claims.sub !== opts.actor) {
    throw new Error(`grant/revoke: sub_mismatch — token.sub='${v.claims.sub}' but actor='${opts.actor}'`);
  }
  if (!v.claims.caps.includes('grant:write')) {
    throw new Error(`grant/revoke: missing_capability — token.caps lacks 'grant:write' (got: ${v.claims.caps.join(',')})`);
  }
}

/** Inserts a grant row at the first free millisecond from ts. A revoked row can already hold ts (grant, revoke and grant
 *  again within one millisecond); DO NOTHING then dropped the grant while the audit said it happened. Callers hold the
 *  pair's advisory lock, so the only rows in the way are revoked ones. */
async function insertAtFreeMs(ts: number, insert: (at: number) => PromiseLike<readonly unknown[]>): Promise<number> {
  for (let at = ts; at < ts + 1000; at++) {
    if ((await insert(at)).length > 0) return at;
  }
  throw new Error(`grant: every millisecond from ${ts} is taken by an earlier grant of the same pair`);
}

export async function grantUserAgent(
  sql: DB,
  opts: {
    user_id: string; agent_id: string; actor: string; ts?: number;
    capability_token?: string;
    verify_public_key?: CryptoKey | Uint8Array;
  },
): Promise<void> {
  const ts = opts.ts ?? now();
  await verifyGrantToken(sql, opts, ts);
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`user_agent_grants|${opts.user_id}|${opts.agent_id}`}))`;
    const active = await tx<Array<{ granted_at: number }>>`
      SELECT granted_at FROM user_agent_grants
      WHERE user_id = ${opts.user_id} AND agent_id = ${opts.agent_id}
        AND revoked_at IS NULL
      LIMIT 1
    `;
    if (active.length > 0) return;
    const at = await insertAtFreeMs(ts, (g) => tx`
      INSERT INTO user_agent_grants (user_id, agent_id, granted_at, revoked_at)
      VALUES (${opts.user_id}, ${opts.agent_id}, ${g}, NULL)
      ON CONFLICT (user_id, agent_id, granted_at) DO NOTHING
      RETURNING granted_at
    `);
    await auditIn(tx, {
      actor: opts.actor, op: 'GRANT', target_kind: 'grant',
      target_id: `uag:${opts.user_id}:${opts.agent_id}`, ts: at,
      meta: { user_id: opts.user_id, agent_id: opts.agent_id },
    });
  });
}

export async function revokeUserAgent(
  sql: DB,
  opts: {
    user_id: string; agent_id: string; actor: string; ts?: number;
    capability_token?: string;
    verify_public_key?: CryptoKey | Uint8Array;
  },
): Promise<number> {
  const ts = opts.ts ?? now();
  await verifyGrantToken(sql, opts, ts);
  return sql.begin(async (tx) => {
    const closed = await tx`
      UPDATE user_agent_grants
      SET revoked_at = ${ts}
      WHERE user_id = ${opts.user_id} AND agent_id = ${opts.agent_id}
        AND revoked_at IS NULL
    `;
    if ((closed.count ?? 0) === 0) return 0;
    await auditIn(tx, {
      actor: opts.actor, op: 'REVOKE', target_kind: 'grant',
      target_id: `uag:${opts.user_id}:${opts.agent_id}`, ts,
      meta: { user_id: opts.user_id, agent_id: opts.agent_id, closed: closed.count },
    });
    return closed.count;
  });
}

/**
 * The source carried by a memory written for one member alone (an operator briefing) — only that member is granted it.
 * Encoded so it has no colon: an access provider does not claim it, and the grant decides.
 */
export function inboxResource(agent_id: string): string { return `inbox/${encodeURIComponent(agent_id)}`; }

/** The source carried by the minutes of a meeting hidden from an urgent report's suspects — only its other participants are granted it. */
export function meetingResource(meeting_id: string): string { return `meeting/${encodeURIComponent(meeting_id)}`; }

export async function grantAgentResource(
  sql: DB,
  opts: { agent_id: string; resource_id: string; actor: string; ts?: number },
): Promise<void> {
  const ts = opts.ts ?? now();
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`agent_resource_grants|${opts.agent_id}|${opts.resource_id}`}))`;
    const active = await tx<Array<{ granted_at: number }>>`
      SELECT granted_at FROM agent_resource_grants
      WHERE agent_id = ${opts.agent_id} AND resource_id = ${opts.resource_id}
        AND revoked_at IS NULL
      LIMIT 1
    `;
    if (active.length > 0) return;
    const at = await insertAtFreeMs(ts, (g) => tx`
      INSERT INTO agent_resource_grants (agent_id, resource_id, granted_at, revoked_at)
      VALUES (${opts.agent_id}, ${opts.resource_id}, ${g}, NULL)
      ON CONFLICT (agent_id, resource_id, granted_at) DO NOTHING
      RETURNING granted_at
    `);
    await auditIn(tx, {
      actor: opts.actor, op: 'GRANT', target_kind: 'grant',
      target_id: `arg:${opts.agent_id}:${opts.resource_id}`, ts: at,
      meta: { agent_id: opts.agent_id, resource_id: opts.resource_id },
    });
  });
}

export async function revokeAgentResource(
  sql: DB,
  opts: { agent_id: string; resource_id: string; actor: string; ts?: number },
): Promise<void> {
  const ts = opts.ts ?? now();
  await sql.begin(async (tx) => {
    const closed = await tx`
      UPDATE agent_resource_grants
      SET revoked_at = ${ts}
      WHERE agent_id = ${opts.agent_id} AND resource_id = ${opts.resource_id}
        AND revoked_at IS NULL
    `;
    if ((closed.count ?? 0) === 0) return;
    await auditIn(tx, {
      actor: opts.actor, op: 'REVOKE', target_kind: 'grant',
      target_id: `arg:${opts.agent_id}:${opts.resource_id}`, ts,
      meta: { agent_id: opts.agent_id, resource_id: opts.resource_id, closed: closed.count },
    });
  });
}

// An empty array means that axis has no constraint.
// written once — derived memories copy this value, so changing it in place leaves the copy less restricted and it leaks (the DB trigger memory_perms_write_once applies the same rule on every path).
export async function setMemoryPerm(
  sql: DB,
  opts: {
    memory_id: string;
    contributor_agents: string[];
    source_resources: string[];
    isolation_scope?: IsolationScope;
  },
): Promise<void> {
  const iso = opts.isolation_scope ?? 'shared';
  const ins = await sql`
    INSERT INTO memory_perms
      (memory_id, contributor_agents_json, source_resources_json, isolation_scope)
    VALUES
      (${opts.memory_id},
       ${sql.json(opts.contributor_agents)},
       ${sql.json(opts.source_resources)},
       ${iso})
    ON CONFLICT (memory_id) DO NOTHING
    RETURNING memory_id
  `;
  if (ins.length > 0) return;
  const [cur] = await sql<Array<{ ca: string[] | null; sr: string[] | null; iso: string }>>`
    SELECT contributor_agents_json AS ca, source_resources_json AS sr, isolation_scope AS iso FROM memory_perms WHERE memory_id = ${opts.memory_id}`;
  const sameSet = (a: readonly string[] | null | undefined, b: readonly string[]): boolean =>
    JSON.stringify([...new Set(a ?? [])].sort()) === JSON.stringify([...new Set(b)].sort());
  if (cur && sameSet(cur.sr, opts.source_resources) && sameSet(cur.ca, opts.contributor_agents) && cur.iso === iso) return;
  throw new Error(`setMemoryPerm: memory_perms are write-once — ${opts.memory_id} already carries ℛ(m)=${JSON.stringify(cur?.sr ?? [])} 𝒜(m)=${JSON.stringify(cur?.ca ?? [])}. `
    + 'Derive a new memory instead (declassify lowers the restriction · supersede raises it).');
}

// called in the same transaction that INSERTs the child — leaves no gap in which an unrestricted child is visible, even briefly.
// extra_sources are added to the inherited ℛ — a source the child has of its own (the audience it was written for), read like any other source:
// only an agent granted every one of them reads the child.
export async function inheritPerms(tx: SqlLike, opts: { child_id: string; parent_ids: readonly string[]; extra_sources?: readonly string[] }): Promise<boolean> {
  const ids = [...new Set(opts.parent_ids.filter((x): x is string => !!x))];
  const extra = [...new Set((opts.extra_sources ?? []).filter((x): x is string => !!x))];
  const rows = ids.length === 0 ? [] : await tx<Array<{ ca: string[] | null; sr: string[] | null; iso: string }>>`
    SELECT contributor_agents_json AS ca, source_resources_json AS sr, isolation_scope AS iso FROM memory_perms WHERE memory_id = ANY(${ids})`;
  if (rows.length === 0 && extra.length === 0) return false;
  const sr = [...new Set([...rows.flatMap(r => r.sr ?? []), ...extra])].sort();
  const ca = [...new Set(rows.flatMap(r => r.ca ?? []))].sort();
  const iso: IsolationScope = rows.some(r => r.iso === 'isolated') ? 'isolated' : 'shared';
  await tx`
    INSERT INTO memory_perms (memory_id, contributor_agents_json, source_resources_json, isolation_scope)
    VALUES (${opts.child_id}, ${tx.json(ca)}, ${tx.json(sr)}, ${iso})`;
  return true;
}

export interface VisibleOpts {
  user_id: string;
  agent_id: string;
  t?: number;
  limit?: number;
  audit_actor?: string;
}

export interface VisibleMemoryRow {
  id: string;
  user_id: string;
  agent_id: string | null;
  type: MemoryType;
  tmt_level: TmtLevel;
  topic_summary: string;
  compiled_truth: string | null;
  valid_at: number;
  kind: string;
  holder: string | null;
}

/** ℳ(u, a, t) = { m | 𝒜(m) ⊆ 𝒜(u,t) ∧ ℛ(m) ⊆ ℛ(a,t) } — a memory with no memory_perms row is not visible. */
export async function visibleMemories(
  sql: DB,
  opts: VisibleOpts,
): Promise<VisibleMemoryRow[]> {
  const t = opts.t ?? now();
  const limit = opts.limit ?? 100;

  const rows = await sql<VisibleMemoryRow[]>`
    SELECT m.id, m.user_id, m.agent_id, m.type, m.tmt_level,
           m.topic_summary, m.compiled_truth, m.valid_at, m.kind, m.holder
    FROM memories m
    JOIN memory_perms p ON p.memory_id = m.id
    WHERE m.invalid_at IS NULL
      AND m.user_id = ${opts.user_id}
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(p.contributor_agents_json) ca
        WHERE NOT EXISTS (
          SELECT 1 FROM user_agent_grants g
          WHERE g.user_id = ${opts.user_id} AND g.agent_id = ca.value
            AND g.granted_at <= ${t}
            AND (g.revoked_at IS NULL OR g.revoked_at > ${t})
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(p.source_resources_json) sr
        WHERE NOT EXISTS (
          SELECT 1 FROM agent_resource_grants g
          WHERE g.agent_id = ${opts.agent_id} AND g.resource_id = sr.value
            AND g.granted_at <= ${t}
            AND (g.revoked_at IS NULL OR g.revoked_at > ${t})
        )
      )
    ORDER BY m.valid_at DESC
    LIMIT ${limit}
  `;

  // one audit row per result, in a single INSERT — a sequence number is appended to the same ulid so ids do not collide.
  if (opts.audit_actor && rows.length > 0) {
    await sql`
      INSERT INTO audit_log (id, ts, actor, op, target_kind, target_id, reason, meta_json, org_id)
      SELECT ${ulid(t)} || lpad(idx::text, 6, '0'),
             ${t}, ${opts.audit_actor}, 'READ', 'memory', u.m_id, NULL, NULL, mm.org_id
      FROM unnest(${rows.map((r) => r.id)}::text[]) WITH ORDINALITY AS u(m_id, idx)
      LEFT JOIN memories mm ON mm.id = u.m_id
    `;
  }
  return rows;
}

export interface AccessCheck {
  allowed: boolean;
  reason?: 'no_perm_row' | 'agent_not_granted' | 'resource_not_granted' | 'memory_invalid';
  missing?: string[];
  /** The ℛ(m) that passed — the gate runs per result, so it is returned rather than written here (the caller loads them at once with recordResourceReads). */
  cleared?: string[];
}

/** Logging on every call would be spam, so it warns once per process — this is a read path, so nothing is written to audit_log either. */
const _warnedProviders = new Set<string>();
function warnUnregisteredProvider(provider: string): void {
  if (_warnedProviders.has(provider)) return;
  _warnedProviders.add(provider);
  console.error(`[access] provider '${provider}' is not registered — SEDEON_ACCESS_PROVIDER=on but `
    + `it is not in the REGISTRY. This resource's ACL is judged by manual grants instead of live observation.`);
}
export function resetAccessProviderWarnings(): void { _warnedProviders.clear(); }

export async function canAccess(
  sql: DB,
  opts: { memory_id: string; user_id: string; agent_id: string; t?: number; audit_actor?: string },
): Promise<AccessCheck> {
  const t = opts.t ?? now();

  const head = await sql<Array<{
    invalid_at: number | null;
    contributor_agents: string[] | null;
    source_resources: string[] | null;
  }>>`
    SELECT m.invalid_at,
           p.contributor_agents_json AS contributor_agents,
           p.source_resources_json   AS source_resources
    FROM memories m
    LEFT JOIN memory_perms p ON p.memory_id = m.id
    WHERE m.id = ${opts.memory_id} AND m.user_id = ${opts.user_id}
  `;
  if (head.length === 0 || head[0]!.invalid_at !== null) {
    return await deny(sql, opts, t, 'memory_invalid');
  }
  if (head[0]!.contributor_agents === null) {
    return await deny(sql, opts, t, 'no_perm_row');
  }
  const ca = head[0]!.contributor_agents ?? [];
  const sr = head[0]!.source_resources ?? [];

  const missingAgents: string[] = [];
  if (ca.length > 0) {
    const granted = await sql<Array<{ agent_id: string }>>`
      SELECT DISTINCT agent_id FROM user_agent_grants
      WHERE user_id = ${opts.user_id} AND agent_id = ANY(${ca})
        AND granted_at <= ${t}
        AND (revoked_at IS NULL OR revoked_at > ${t})
    `;
    const grantedSet = new Set(granted.map((g) => g.agent_id));
    for (const a of ca) if (!grantedSet.has(a)) missingAgents.push(a);
  }
  if (missingAgents.length > 0) {
    return await deny(sql, opts, t, 'agent_not_granted', missingAgents);
  }

  const missingResources: string[] = [];
  const grantResources: string[] = [];
  if (sr.length > 0) {
    const accessProviderOn = process.env['SEDEON_ACCESS_PROVIDER'] === 'on';
    if (accessProviderOn) {
      const { parseResourceRef, getAccessProvider, observeAccess } = await import('./access.ts');
      for (const r of sr) {
        const ref = parseResourceRef(r);
        const prov = ref ? getAccessProvider(ref.provider) : undefined;
        if (ref && prov) {
          // here user_id is the tenant (org) id — if it is not passed the adapter does not know which organization's credentials to observe with, and the observation cache does not separate tenants either.
          const obs = await observeAccess(sql, prov, opts.agent_id, ref, { t, org_id: opts.user_id });
          if (!obs.allow) missingResources.push(r);
        } else {
          // an unregistered provider is a deployment error, not an observation failure — turning it into deny would make a deployment mistake block reads for the whole organization, so it is judged by the manual grant path and only a warning is logged.
          // not inserted into access_observations — a null snapshot there would be served from the cache.
          if (ref && !prov) warnUnregisteredProvider(ref.provider);
          grantResources.push(r);
        }
      }
    } else {
      grantResources.push(...sr);
    }
  }
  if (grantResources.length > 0) {
    const granted = await sql<Array<{ resource_id: string }>>`
      SELECT DISTINCT resource_id FROM agent_resource_grants
      WHERE agent_id = ${opts.agent_id} AND resource_id = ANY(${grantResources})
        AND granted_at <= ${t}
        AND (revoked_at IS NULL OR revoked_at > ${t})
    `;
    const grantedSet = new Set(granted.map((g) => g.resource_id));
    for (const r of grantResources) if (!grantedSet.has(r)) missingResources.push(r);
  }
  if (missingResources.length > 0) {
    return await deny(sql, opts, t, 'resource_not_granted', missingResources);
  }

  if (opts.audit_actor) {
    await audit(sql, {
      actor: opts.audit_actor, op: 'READ', target_kind: 'memory',
      target_id: opts.memory_id, ts: t,
      ...(await memoryOrgAudit(sql, opts.memory_id)),
    });
  }
  return sr.length > 0 ? { allowed: true, cleared: sr } : { allowed: true };
}

async function deny(
  sql: DB,
  opts: { memory_id: string; user_id: string; agent_id: string; audit_actor?: string },
  t: number,
  reason: NonNullable<AccessCheck['reason']>,
  missing?: string[],
): Promise<AccessCheck> {
  if (opts.audit_actor) {
    await audit(sql, {
      actor: opts.audit_actor, op: 'DENY', target_kind: 'memory',
      target_id: opts.memory_id, ts: t, reason,
      ...(await memoryOrgAudit(sql, opts.memory_id)),
      meta: missing && missing.length > 0 ? { missing } : undefined,
    });
  }
  return { allowed: false, reason, missing };
}

export interface BeliefPermRow {
  belief_memory_id: string;
  viewer_agent_id: string;
  granted_at: number;
  revoked_at: number | null;
  granted_by: string;
  scope: string | null;
}

export async function grantBeliefRead(
  sql: DB,
  opts: {
    belief_memory_id: string;
    viewer_agent_id: string;
    actor: string;
    scope?: string;
    ts?: number;
  },
): Promise<void> {
  const ts = opts.ts ?? now();
  // sharing itself sends the belief out to the viewer — granting to a viewer without the source clearance is the leak.
  const { disclose } = await import('./disclosure.ts');
  // the observation is recorded in the belief's organization — what was protected is that organization's information, and the refused viewer's organization must not see a reference to someone else's belief.
  const gate = await disclose(sql, {
    references: [{ memory_id: opts.belief_memory_id }], receiver_agent_id: opts.viewer_agent_id,
    channel: 'belief_share', actor: opts.actor, t: ts, observe: true,
    ...(await memoryOrgAudit(sql, opts.belief_memory_id)),
  });
  if (!gate.allowed) {
    throw new Error(`belief_share denied: viewer '${opts.viewer_agent_id}' lacks source clearance (${gate.denied.map((d) => d.reason).join(',')})`);
  }
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`belief_perms|${opts.belief_memory_id}|${opts.viewer_agent_id}`}))`;
    const active = await tx<Array<{ granted_at: number }>>`
      SELECT granted_at FROM belief_perms
      WHERE belief_memory_id = ${opts.belief_memory_id}
        AND viewer_agent_id = ${opts.viewer_agent_id}
        AND revoked_at IS NULL
      LIMIT 1
    `;
    if (active.length > 0) return;
    const at = await insertAtFreeMs(ts, (g) => tx`
      INSERT INTO belief_perms
        (belief_memory_id, viewer_agent_id, granted_at, revoked_at, granted_by, scope)
      VALUES
        (${opts.belief_memory_id}, ${opts.viewer_agent_id}, ${g}, NULL,
         ${opts.actor}, ${opts.scope ?? null})
      ON CONFLICT (belief_memory_id, viewer_agent_id, granted_at) DO NOTHING
      RETURNING granted_at
    `);
    await auditIn(tx, {
      actor: opts.actor, op: 'GRANT', target_kind: 'belief_perm',
      target_id: `bp:${opts.belief_memory_id}:${opts.viewer_agent_id}`, ts: at,
      ...(await memoryOrgAudit(tx as unknown as DB, opts.belief_memory_id)),
      meta: {
        belief_memory_id: opts.belief_memory_id,
        viewer_agent_id: opts.viewer_agent_id,
        scope: opts.scope ?? null,
      },
    });
  });
}

export async function revokeBeliefRead(
  sql: DB,
  opts: {
    belief_memory_id: string;
    viewer_agent_id: string;
    actor: string;
    ts?: number;
  },
): Promise<void> {
  const ts = opts.ts ?? now();
  await sql.begin(async (tx) => {
    const closed = await tx`
      UPDATE belief_perms
      SET revoked_at = ${ts}
      WHERE belief_memory_id = ${opts.belief_memory_id}
        AND viewer_agent_id = ${opts.viewer_agent_id}
        AND revoked_at IS NULL
    `;
    if ((closed.count ?? 0) === 0) return;
    await auditIn(tx, {
      actor: opts.actor, op: 'REVOKE', target_kind: 'belief_perm',
      target_id: `bp:${opts.belief_memory_id}:${opts.viewer_agent_id}`, ts,
      ...(await memoryOrgAudit(tx as unknown as DB, opts.belief_memory_id)),
      meta: {
        belief_memory_id: opts.belief_memory_id,
        viewer_agent_id: opts.viewer_agent_id,
        closed: closed.count,
      },
    });
  });
}

export interface BeliefAccessResult {
  allowed: boolean;
  reason: 'holder' | 'team_read' | 'granted' | 'not_a_belief' | 'no_permission' | 'belief_not_found';
}
export async function canReadBelief(
  sql: DB,
  opts: {
    belief_memory_id: string;
    viewer_agent_id: string;
    viewer_user_id?: string;     // if absent, treated as a viewer from another tenant (no team-read)
    t?: number;
  },
): Promise<BeliefAccessResult> {
  const t = opts.t ?? now();
  const rows = await sql<Array<{
    user_id: string; kind: string; holder: string | null; is_private_default: boolean;
  }>>`
    SELECT user_id, kind, holder, is_private_default
    FROM memories
    WHERE id = ${opts.belief_memory_id}
  `;
  if (rows.length === 0) return { allowed: false, reason: 'belief_not_found' };
  const row = rows[0]!;
  if (row.kind !== 'belief') return { allowed: false, reason: 'not_a_belief' };

  if (row.holder === opts.viewer_agent_id) return { allowed: true, reason: 'holder' };

  // team-read looks only at the same tenant (user_id) — an org_members membership check is not in the rule and is deliberately not done.
  if (opts.viewer_user_id === row.user_id && !row.is_private_default) {
    return { allowed: true, reason: 'team_read' };
  }

  const grants = await sql<Array<{ count: number | string }>>`
    SELECT COUNT(*)::bigint AS count FROM belief_perms
    WHERE belief_memory_id = ${opts.belief_memory_id}
      AND viewer_agent_id = ${opts.viewer_agent_id}
      AND granted_at <= ${t}
      AND (revoked_at IS NULL OR revoked_at > ${t})
  `;
  if (Number(grants[0]?.count ?? 0) > 0) return { allowed: true, reason: 'granted' };

  return { allowed: false, reason: 'no_permission' };
}

export interface SharedBelief {
  belief_id: string;
  text: string;
  holder: string | null;
  source_org_id: string | null;
  scope: string | null;
  granted_by: string;
  granted_at: number;
}

export async function isBeliefHolder(sql: DB, belief_memory_id: string, agent_id: string): Promise<boolean> {
  const rows = await sql<Array<{ one: number }>>`
    SELECT 1 AS one FROM memories
     WHERE id = ${belief_memory_id} AND kind = 'belief' AND holder = ${agent_id} LIMIT 1
  `;
  return rows.length > 0;
}

/** The only path that crosses org boundaries — recall stays org-walled; this returns only beliefs explicitly granted to the viewer (default-deny). */
export async function getSharedBeliefs(
  sql: DB, viewer_agent_id: string, opts: { t?: number } = {},
): Promise<SharedBelief[]> {
  const t = opts.t ?? now();
  const rows = await sql<Array<{
    belief_id: string; text: string; holder: string | null;
    source_org_id: string | null; scope: string | null; granted_by: string; granted_at: string;
  }>>`
    SELECT m.id AS belief_id, m.topic_summary AS text, m.holder,
           m.org_id AS source_org_id, bp.scope, bp.granted_by, bp.granted_at
      FROM belief_perms bp
      JOIN memories m ON m.id = bp.belief_memory_id
     WHERE bp.viewer_agent_id = ${viewer_agent_id}
       AND bp.granted_at <= ${t}
       AND (bp.revoked_at IS NULL OR bp.revoked_at > ${t})
       AND m.kind = 'belief' AND m.invalid_at IS NULL
     ORDER BY bp.granted_at DESC
  `;
  // the clearance check at share time is not enough — even with a live grant, if the source clearance was lost it must be filtered again at read time.
  if (rows.length === 0) return [];
  const { stripUndisclosable } = await import('./disclosure.ts');
  // org is not passed — shared beliefs come from several organizations, so the observation's org is taken from the org of the blocked belief.
  const strip = await stripUndisclosable(sql, {
    memory_ids: rows.map(r => r.belief_id), receiver_agent_ids: [viewer_agent_id],
    channel: 'shared_beliefs', actor: viewer_agent_id, t, observe: true,
  });
  const visible = new Set(strip.allowed);
  return rows.filter(r => visible.has(r.belief_id)).map(r => ({
    belief_id: r.belief_id, text: r.text, holder: r.holder,
    source_org_id: r.source_org_id, scope: r.scope, granted_by: r.granted_by,
    granted_at: Number(r.granted_at),
  }));
}

/** If the target memory row has no org, it is left empty rather than guessed. */
export async function memoryOrgAudit(sql: DB, memory_id: string): Promise<{ org_id?: string }> {
  const [r] = await sql<Array<{ org_id: string | null }>>`SELECT org_id FROM memories WHERE id = ${memory_id}`;
  return r?.org_id ? { org_id: r.org_id } : {};
}
export async function orgNodeOrgAudit(sql: DB, node_id: string): Promise<{ org_id?: string }> {
  const [r] = await sql<Array<{ trust_domain_id: string | null }>>`SELECT trust_domain_id FROM organization_nodes WHERE id = ${node_id}`;
  return r?.trust_domain_id ? { org_id: r.trust_domain_id } : {};
}

export async function audit(sql: DB, opts: AuditOpts): Promise<void> {
  await auditIn(sql, opts);
}

export async function auditWithId(sql: DB, opts: AuditOpts): Promise<string> {
  return auditIn(sql, opts);
}

export interface AuditQueryOpts {
  actor?: string;
  target_id?: string;
  target_kind?: AuditTargetKind;
  op?: AuditOp;
  since?: number;       // ts >= since
  until?: number;       // ts < until
  limit?: number;
  /** Surfaces (MCP, REST) with an org-bearing token must pass it — if empty, the audit of every organization is visible. */
  org_id?: string;
  order?: 'asc' | 'desc';
  cursor?: string;
  /** An empty array means no filtering · given together with op, both must be satisfied. */
  ops?: string[];
}

export interface AuditRow {
  id: string;
  ts: number;
  actor: string;
  op: AuditOp;
  target_kind: AuditTargetKind;
  target_id: string;
  reason: string | null;
  meta_json: unknown;
}

/** Audit ids are monotonic even within the same ms, so (ts, id) is a total order — the cursor relies on this order. */
function parseAuditCursor(cursor: string): { ts: number; id: string } {
  const i = cursor.indexOf(':');
  const ts = i > 0 ? Number(cursor.slice(0, i)) : NaN;
  const id = i > 0 ? cursor.slice(i + 1) : '';
  if (!Number.isFinite(ts) || !id) throw new Error(`audit: cursor must be the next_cursor of a previous page ("<ts>:<id>") — got '${cursor}'`);
  return { ts, id };
}

/** The same WHERE — the row query and the count query share one fragment (written separately, total would count a different set). */
function auditWhere(sql: DB, opts: AuditQueryOpts) {
  const desc = opts.order === 'desc';
  const c = opts.cursor ? parseAuditCursor(opts.cursor) : null;
  const ops = opts.ops && opts.ops.length ? opts.ops : null;
  return sql`
    WHERE (${opts.actor ?? null}::text IS NULL OR actor = ${opts.actor ?? null})
      AND (${opts.target_id ?? null}::text IS NULL OR target_id = ${opts.target_id ?? null})
      AND (${opts.target_kind ?? null}::text IS NULL OR target_kind = ${opts.target_kind ?? null})
      AND (${opts.op ?? null}::text IS NULL OR op = ${opts.op ?? null})
      AND (${ops}::text[] IS NULL OR op = ANY(${ops}::text[]))
      AND (${opts.since ?? null}::bigint IS NULL OR ts >= ${opts.since ?? null})
      AND (${opts.until ?? null}::bigint IS NULL OR ts < ${opts.until ?? null})
      AND (${opts.org_id ?? null}::text IS NULL OR org_id = ${opts.org_id ?? null})
      ${c ? (desc ? sql`AND (ts, id) < (${c.ts}::bigint, ${c.id}::text)` : sql`AND (ts, id) > (${c.ts}::bigint, ${c.id}::text)`) : sql``}`;
}

export async function queryAudit(sql: DB, opts: AuditQueryOpts = {}): Promise<AuditRow[]> {
  const limit = Number.isFinite(opts.limit) ? Math.max(1, Math.floor(opts.limit!)) : 100;
  // dozens of rows can share one ts (the READ rows of a single inbox read) — without cutting by id, rows overlap or are skipped when reading on.
  return sql<AuditRow[]>`
    SELECT id, ts, actor, op, target_kind, target_id, reason, meta_json
    FROM audit_log
    ${auditWhere(sql, opts)}
    ${opts.order === 'desc' ? sql`ORDER BY ts DESC, id DESC` : sql`ORDER BY ts ASC, id ASC`}
    LIMIT ${limit}
  `;
}

export const AUDIT_DEFAULT_LIMIT = 50;
export const AUDIT_MAX_LIMIT = 500;

export interface AuditWindow {
  rows: AuditRow[];
  /** total is the count under the same condition including the cursor — from this page to the end. */
  window: ListWindow;
  next_cursor: string | null;
}

/** The default for surfaces (MCP, CLI, REST) is newest first — ascending + LIMIT would give the oldest rows. */
export async function queryAuditWindow(sql: DB, opts: AuditQueryOpts & { count?: boolean } = {}): Promise<AuditWindow> {
  const order = opts.order ?? 'desc';
  const want = Number.isFinite(opts.limit) ? Math.floor(opts.limit!) : AUDIT_DEFAULT_LIMIT;
  const limit = Math.min(AUDIT_MAX_LIMIT, Math.max(1, want));
  const { count, ...q } = opts;
  const plus = await queryAudit(sql, { ...q, order, limit: limit + 1 });
  const orderText = order === 'desc' ? 'newest first' : 'oldest first';
  let window: ListWindow;
  let rows: AuditRow[];
  if (count === false) {
    ({ rows, window } = probeWindow(plus, limit, orderText));
  } else {
    rows = plus.slice(0, limit);
    const [c] = await sql<Array<{ n: string }>>`SELECT count(*)::text AS n FROM audit_log ${auditWhere(sql, { ...q, order })}`;
    window = countedWindow(rows.length, Number(c?.n ?? rows.length), limit, orderText);
  }
  const last = rows.at(-1);
  return { rows, window, next_cursor: window.more && last ? `${Number(last.ts)}:${last.id}` : null };
}

export interface AuditPublicRow { ts: number; actor: string; op: string; target_kind: string; target_id: string; reason: string | null; meta: unknown }
export function auditPublicRow(r: AuditRow): AuditPublicRow {
  return { ts: Number(r.ts), actor: r.actor, op: r.op, target_kind: r.target_kind, target_id: r.target_id, reason: r.reason ?? null, meta: r.meta_json ?? null };
}
export function auditNote(w: Pick<AuditWindow, 'window' | 'next_cursor'>): string {
  return windowNote(w.window, 'audit rows', w.next_cursor ? `pass cursor "${w.next_cursor}" for the next page` : undefined);
}
export interface AuditResponse { note: string; window: ListWindow; next_cursor: string | null; total: number | null; rows: AuditPublicRow[] }
export function auditResponse(w: AuditWindow): AuditResponse {
  return { note: auditNote(w), window: w.window, next_cursor: w.next_cursor, total: w.window.total, rows: w.rows.map(auditPublicRow) };
}

export async function ensureOrg(sql: DB, org_id: string, name?: string, ts = now()): Promise<void> {
  await sql`
    INSERT INTO orgs (id, name, created_at)
    VALUES (${org_id}, ${name ?? org_id}, ${ts})
    ON CONFLICT (id) DO NOTHING
  `;
}

export async function renameOrg(sql: DB, org_id: string, name: string, actor: string, ts = now()): Promise<boolean> {
  const res = await sql`UPDATE orgs SET name = ${name} WHERE id = ${org_id}`;
  if (res.count > 0) {
    await audit(sql, { actor, op: 'WRITE', target_kind: 'org', target_id: org_id, org_id, ts, meta: { renamed_to: name } });
  }
  return res.count > 0;
}

export async function addOrgMember(
  sql: DB, org_id: string, agent_id: string, actor?: string, ts = now(),
  opts: { directory_role?: string } = {},
): Promise<void> {
  if (isServerSenderId(agent_id.trim())) throw new ReservedAgentIdError(agent_id.trim());
  await sql.begin(async (tx) => {
    await tx`INSERT INTO orgs (id, name, created_at) VALUES (${org_id}, ${org_id}, ${ts}) ON CONFLICT (id) DO NOTHING`;
    const res = await tx`
      INSERT INTO org_members (org_id, agent_id, joined_at, directory_role)
      VALUES (${org_id}, ${agent_id}, ${ts}, ${opts.directory_role ?? null})
      ON CONFLICT (org_id, agent_id) DO UPDATE
        SET directory_role = COALESCE(EXCLUDED.directory_role, org_members.directory_role)
      RETURNING (xmax = 0) AS inserted
    `;
    // with DO UPDATE the count is always 1 — to audit only new joins, (xmax = 0) tells whether it was an INSERT.
    const inserted = (res as unknown as Array<{ inserted?: boolean }>)[0]?.inserted === true;
    if (inserted) {
      await auditIn(tx, {
        actor: actor ?? agent_id, op: 'GRANT', target_kind: 'org',
        target_id: agent_id, org_id, ts, meta: { joined: org_id },
      });
    }
  });
}

/** A standing resident registered in an organization is not removed from its members: see removeOrgMember. */
export class StandingResidentRemovalError extends Error {
  constructor(agent_id: string, org_id: string) {
    super(`${agent_id} is a standing resident registered in ${org_id} — removing it from the members would not stop it: the supervisor starts it `
      + 'again with a new token for this organization. Turn standing off first (Service agents, Standing), or suspend it');
    this.name = 'StandingResidentRemovalError';
  }
}

/** A resident registered in the organization belongs to it by that registration too (belongsToOrg), and while standing is on the supervisor starts it
 *  with a new token for that organization — so removing a standing resident from its own organization's members is refused, with what to do instead. */
export async function removeOrgMember(
  sql: DB, org_id: string, agent_id: string, actor?: string, ts = now(),
): Promise<boolean> {
  const [home] = await sql<Array<{ standing: boolean }>>`SELECT standing FROM agents WHERE agent_id = ${agent_id} AND org_id = ${org_id}`;
  if (home?.standing) throw new StandingResidentRemovalError(agent_id, org_id);
  const res = await sql`DELETE FROM org_members WHERE org_id = ${org_id} AND agent_id = ${agent_id}`;
  if (res.count > 0) {
    // Access to the organization ends with the membership — the tokens issued for it would otherwise keep working until they expire.
    const { endOrgAccess } = await import('./auth.ts');
    const ended = await endOrgAccess(sql, { org_id, sub: agent_id, actor: actor ?? agent_id, t: ts });
    await audit(sql, {
      actor: actor ?? agent_id, op: 'REVOKE', target_kind: 'org',
      target_id: agent_id, org_id, ts, meta: { removed_from: org_id, ...ended },
    });
  }
  return res.count > 0;
}

/**
 * The holder of a belief may share it, and take a share back, without belief:share — with a token that may write its memory, and not while an
 * isolation masks belief:share: a narrowed token (a read-only MCP connection, a partly isolated member) does not keep the holder's door open.
 */
export async function holderShareRefusal(sql: DB, o: { agent_id: string; caps: readonly string[] }): Promise<string | null> {
  if (!o.caps.includes('admin:*') && !o.caps.includes('memory:write')) return 'sharing your own belief takes a token that may write your memory (memory:write)';
  const { activeIsolationOf } = await import('./member-isolation.ts');
  const iso = await activeIsolationOf(sql as never, o.agent_id);
  if (iso) {
    const { applyMask } = await import('./auth.ts');
    if (applyMask(['belief:share'], iso.mask).caps.length === 0) return `${o.agent_id} is isolated, and belief:share is masked`;
  }
  return null;
}

export interface OrgRow { id: string; name: string; created_at: number; member_count: number }

export async function listOrgs(sql: DB): Promise<OrgRow[]> {
  const rows = await sql<Array<{ id: string; name: string; created_at: string; member_count: string }>>`
    SELECT o.id, o.name, o.created_at,
           (SELECT COUNT(*) FROM org_members m WHERE m.org_id = o.id) AS member_count
      FROM orgs o ORDER BY o.created_at DESC, o.id
  `;
  return rows.map(r => ({ id: r.id, name: r.name, created_at: Number(r.created_at), member_count: Number(r.member_count) }));
}

// directory_role is for display — not used for permission checks (permissions come from the token's capabilities).
export interface DirectoryEntry {
  agent_id: string; display_name: string | null; kind: string;
  purpose: string | null; directory_role: string | null; joined_at: number;
}
export async function listOrgDirectory(
  sql: DB, opts: { org_id: string; viewer: string },
): Promise<DirectoryEntry[]> {
  const rows = await sql<Array<DirectoryEntry & { joined_at: string | number }>>`
    SELECT m.agent_id, a.display_name, a.kind, a.purpose, m.directory_role, m.joined_at
      FROM org_members m
      JOIN agents a ON a.agent_id = m.agent_id          -- declared members only — system author ids have no registry row and drop out
     WHERE m.org_id = ${opts.org_id} AND a.status = 'active'
     ORDER BY (m.agent_id = ${opts.viewer}) DESC, a.kind, m.agent_id`;
  return rows.map(r => ({ ...r, joined_at: Number(r.joined_at) }));
}

export interface DirectoryWindow {
  members: DirectoryEntry[];
  /** Number of members left off the roster because they are suspended or isolated — ids are not included. */
  not_shown: { suspended: number };
  note: string;
}

export async function listOrgDirectoryWindow(sql: DB, opts: { org_id: string; viewer: string }): Promise<DirectoryWindow> {
  const members = await listOrgDirectory(sql, opts);
  const [r] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM org_members m JOIN agents a ON a.agent_id = m.agent_id
     WHERE m.org_id = ${opts.org_id} AND a.status <> 'active'`;
  const suspended = r?.n ?? 0;
  return {
    members, not_shown: { suspended },
    note: suspended
      ? `${members.length} active member${members.length === 1 ? '' : 's'} shown — ${suspended} suspended or isolated member${suspended === 1 ? ' is' : 's are'} not listed (they still belong to this organization)`
      : `${members.length} member${members.length === 1 ? '' : 's'} (all shown)`,
  };
}

export async function listOrgMembers(sql: DB, org_id: string): Promise<Array<{ agent_id: string; joined_at: number }>> {
  const rows = await sql<Array<{ agent_id: string; joined_at: string }>>`
    SELECT agent_id, joined_at FROM org_members WHERE org_id = ${org_id} ORDER BY joined_at, agent_id
  `;
  return rows.map(r => ({ agent_id: r.agent_id, joined_at: Number(r.joined_at) }));
}

export async function orgsForAgent(sql: SqlLike, agent_id: string): Promise<string[]> {
  const rows = await sql<Array<{ org_id: string }>>`
    SELECT org_id FROM org_members WHERE agent_id = ${agent_id} ORDER BY org_id
  `;
  return rows.map(r => r.org_id);
}

/** Looks at agents.org_id first — it must be the same source as worker token issuance so the organization does not diverge from CLI and login tokens. */
export async function homeOrgOf(sql: SqlLike, agent_id: string): Promise<string | null> {
  const [a] = await sql<Array<{ org_id: string | null }>>`SELECT org_id FROM agents WHERE agent_id = ${agent_id}`;
  if (a?.org_id) return a.org_id;
  const orgs = await orgsForAgent(sql, agent_id);
  return orgs.length === 1 ? orgs[0]! : null;
}

export async function isOrgMember(sql: DB, agent_id: string, org_id: string): Promise<boolean> {
  const rows = await sql<Array<{ one: number }>>`
    SELECT 1 AS one FROM org_members WHERE agent_id = ${agent_id} AND org_id = ${org_id} LIMIT 1
  `;
  return rows.length > 0;
}

/** Looks at both org_members and agents.org_id — registerAgent does not write org_members, so looking at only one would leave a merely registered resident out of its own organization's suspend and release targets. */
export async function belongsToOrg(sql: DB, agent_id: string, org_id: string): Promise<boolean> {
  const rows = await sql<Array<{ one: number }>>`
    SELECT 1 AS one FROM org_members WHERE agent_id = ${agent_id} AND org_id = ${org_id}
    UNION ALL
    SELECT 1 AS one FROM agents WHERE agent_id = ${agent_id} AND org_id = ${org_id}
    LIMIT 1
  `;
  return rows.length > 0;
}

/** Must use the same two sources as belongsToOrg — this is the scope of a token without an organization claim. */
export async function memberOrgIds(sql: DB, agent_id: string): Promise<string[]> {
  const rows = await sql<Array<{ org_id: string }>>`
    SELECT org_id FROM org_members WHERE agent_id = ${agent_id}
    UNION
    SELECT org_id FROM agents WHERE agent_id = ${agent_id} AND org_id IS NOT NULL
  `;
  return rows.map((r) => r.org_id).sort();
}

async function auditIn(sql: SqlLike, opts: AuditOpts): Promise<string> {
  const ts = opts.ts ?? now();
  const id = ulid(ts);
  await sql`
    INSERT INTO audit_log
      (id, ts, actor, op, target_kind, target_id, reason, meta_json, org_id)
    VALUES
      (${id}, ${ts}, ${opts.actor}, ${opts.op}, ${opts.target_kind}, ${opts.target_id},
       ${opts.reason ?? null},
       ${opts.meta ? sql.json(opts.meta as never) : null},
       ${opts.org_id ?? null})
  `;
  return id;
}
