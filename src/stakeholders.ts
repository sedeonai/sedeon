import type postgres from 'postgres';
import type { DB } from './db.ts';
import { now } from './db.ts';
import { ROOT_ISSUER_KINDS, type IssuerKind } from './auth.ts';
import { ROOT_CAP_WRITER_KINDS, capsOfProfile, type CapWriterKind } from './cap-source.ts';

export type DecisionKind = 'resume' | 'dismiss';
export type ForbiddenWhy = 'target' | 'suspender' | 'member_issuer' | 'source_changer';

export interface ForbiddenDecider { agent_id: string; why: ForbiddenWhy }

/** 'unverified' does not block the verdict — the fact that independence cannot be proven when the source is unknown is recorded with the verdict. */
export interface IndependenceRecord {
  independence: 'verified' | 'unverified';
  unverified_reasons: string[];
  lineage_warnings: string[];
}

export interface StakeholderCheck extends IndependenceRecord { forbidden: ForbiddenDecider[] }

export const FORBIDDEN_WHY: Record<ForbiddenWhy, string> = {
  target: 'is the target itself',
  suspender: 'carried out this suspension',
  member_issuer: 'issued a token to the target',
  source_changer: 'changed the target\'s cap source',
};

interface IssuedRow { actor: string; target_id: string; ts: string | number; meta_json: { sub?: string; exp?: number; issuer_kind?: IssuerKind } | null }

/** The suspension still in force: the latest AGENT_SUSPENDED, unless an AGENT_RESUMED came after it. A status set to
 *  suspended without an event has none — an older, already lifted suspension must not stand in for it. */
export async function suspensionInForce(
  sql: postgres.ISql<{}>, agent_id: string, org_id?: string | null,
): Promise<{ actor: string; ts: number; reason: string | null } | undefined> {
  const [ev] = await sql<Array<{ op: string; actor: string; ts: string | number; reason: string | null }>>`
    SELECT op, actor, ts, reason FROM audit_log
     WHERE op IN ('AGENT_SUSPENDED', 'AGENT_RESUMED') AND target_kind = 'agent' AND target_id = ${agent_id}
       AND (${org_id ?? null}::text IS NULL OR org_id = ${org_id ?? null} OR org_id IS NULL)
     ORDER BY ts DESC, id DESC LIMIT 1`;
  return ev?.op === 'AGENT_SUSPENDED' ? { actor: ev.actor, ts: Number(ev.ts), reason: ev.reason } : undefined;
}

export async function decisionStakeholders(
  sql: DB, opts: {
    org_id: string; target: string; decision: DecisionKind; t?: number;
    /** A partial isolation has no suspension event — when given, this suspender (who first isolated and who widened the mask) and the start time are used instead of a suspension event. */
    isolation?: { executors: readonly string[]; since: number };
  },
): Promise<StakeholderCheck> {
  const t = opts.t ?? now();
  const forbidden: ForbiddenDecider[] = [{ agent_id: opts.target, why: 'target' }];
  const unverified = new Set<string>();
  const lineage = new Set<string>();

  let suspendedAt: number | null = null;
  if (opts.decision === 'resume' && opts.isolation) {
    for (const e of new Set(opts.isolation.executors)) forbidden.push({ agent_id: e, why: 'suspender' });
    suspendedAt = opts.isolation.since;
  } else if (opts.decision === 'resume') {
    const ev = await suspensionInForce(sql, opts.target, opts.org_id);
    if (ev) {
      forbidden.push({ agent_id: ev.actor, why: 'suspender' });
      suspendedAt = ev.ts;
    }
  }

  // The cutoff is the suspension time for a release, and now for a dismissal — suspension cuts every earlier token, so measuring from now would drop the member who issued a token from the forbidden set.
  // "Alive" (not expired, not revoked, issued after the block time) must match the token-verification verdict — change them together.
  const ref = suspendedAt ?? t;
  const issued = await sql<IssuedRow[]>`
    SELECT actor, target_id, ts, meta_json FROM audit_log
     WHERE op = 'TOKEN_ISSUED' AND meta_json->>'sub' = ${opts.target}`;
  const revoked = new Set((await sql<Array<{ jti: string }>>`
    SELECT jti FROM token_revocations WHERE jti = ANY(${issued.map(r => r.target_id)}) AND revoked_at < ${ref}`).map(r => r.jti));
  const [cut] = await sql<Array<{ not_before: string | number | null }>>`
    SELECT MAX((meta_json->>'not_before')::bigint) AS not_before FROM audit_log
     WHERE op = 'TOKEN_CUTOFF' AND target_kind = 'agent' AND target_id = ${opts.target} AND ts < ${ref}`;
  const cutoff = cut?.not_before != null ? Number(cut.not_before) : null;
  for (const r of issued) {
    const exp = Number(r.meta_json?.exp ?? 0);
    const live = exp * 1000 > ref && Number(r.ts) <= ref && !revoked.has(r.target_id) && !(cutoff != null && Number(r.ts) < cutoff);
    const sinceSuspension = suspendedAt != null && Number(r.ts) >= suspendedAt;
    if (!live && !sinceSuspension) continue;
    const kind = r.meta_json?.issuer_kind;
    if (!kind) { unverified.add('a token exists whose issuance path was not recorded (unknown origin)'); continue; }
    if (ROOT_ISSUER_KINDS.includes(kind)) { lineage.add(`issued via the root path (${kind})`); continue; }
    // A token of an MCP client connection is judged by its connection below — the connection, not one short token, is what keeps issuing.
    if (kind === 'oauth') continue;
    if (kind === 'member' && r.actor !== opts.target) forbidden.push({ agent_id: r.actor, why: 'member_issuer' });
  }
  // A member who approved an MCP client connection acting as the target gives it a token whenever the client refreshes — the same as issuing them.
  // Alive at the reference time means the same as for a token: made by then, not ended by then, not expired by then (src/oauth.ts endGrant · refresh).
  const grants = await sql<Array<{ approver: string; created_at: string | number; ended_at: string | number | null; expires_at: string | number }>>`
    SELECT approver, created_at, ended_at, expires_at FROM oauth_grants WHERE subject = ${opts.target} AND approver <> ${opts.target}`;
  for (const g of grants) {
    const live = Number(g.created_at) <= ref && (g.ended_at == null || Number(g.ended_at) > ref) && Number(g.expires_at) > ref;
    const sinceSuspension = suspendedAt != null && Number(g.created_at) >= suspendedAt;
    if (live || sinceSuspension) forbidden.push({ agent_id: g.approver, why: 'member_issuer' });
  }

  // Issuance and source changes on the root path (operator key, supervisor, bootstrap) are a lineage warning, not a prohibition —
  // a prohibition would make the human owner who issued every resident token a stakeholder of every release.
  const changes = await sql<Array<{ actor: string; ts: string | number; meta_json: { source?: string; email?: string; before?: string[] | null; writer_kind?: CapWriterKind } | null }>>`
    SELECT actor, ts, meta_json FROM audit_log
     WHERE op = 'CAP_SOURCE_CHANGED' AND target_kind = 'agent' AND target_id = ${opts.target}
     ORDER BY ts ASC, id ASC`;
  for (const c of changes) {
    const k = c.meta_json?.writer_kind;
    if (!k) { unverified.add('a cap-source change exists whose author was not recorded (unknown origin)'); continue; }
    if (ROOT_CAP_WRITER_KINDS.includes(k)) { lineage.add(`cap source changed via the root path (${k})`); continue; }
    if (k === 'member' && c.actor !== opts.target && !forbidden.some(f => f.agent_id === c.actor && f.why === 'source_changer')) {
      forbidden.push({ agent_id: c.actor, why: 'source_changer' });
    }
  }
  // For each source the first record's "before" must be empty for the history to be complete — otherwise we cannot tell who used a cap that existed before recording began.
  const complete = (rows: ReadonlyArray<(typeof changes)[number]>): boolean => {
    const first = rows[0]?.meta_json;
    return !!first && (first.before == null || first.before.length === 0);
  };
  const [prof] = await sql<Array<{ execution_profile: unknown }>>`SELECT execution_profile FROM agents WHERE agent_id = ${opts.target}`;
  if (capsOfProfile(prof?.execution_profile).length > 0 && !complete(changes.filter(c => c.meta_json?.source === 'profile'))) {
    unverified.add('the resident profile\'s caps predate change records (unknown history)');
  }
  const logins = await sql<Array<{ email: string }>>`
    SELECT email FROM oidc_identities WHERE agent_id = ${opts.target} AND cardinality(caps) > 0 ORDER BY email`;
  for (const l of logins) {
    if (!complete(changes.filter(c => c.meta_json?.source === 'login' && c.meta_json.email === l.email.toLowerCase()))) {
      unverified.add('the login identity\'s caps predate change records (unknown history)');
    }
  }

  const unverified_reasons = [...unverified];
  return {
    forbidden,
    independence: unverified_reasons.length > 0 ? 'unverified' : 'verified',
    unverified_reasons,
    lineage_warnings: [...lineage],
  };
}

export function forbiddenReason(check: StakeholderCheck, actor: string): string | null {
  const hit = check.forbidden.find(f => f.agent_id === actor);
  return hit ? FORBIDDEN_WHY[hit.why] : null;
}

export function independenceOf(check: StakeholderCheck): IndependenceRecord {
  return { independence: check.independence, unverified_reasons: check.unverified_reasons, lineage_warnings: check.lineage_warnings };
}
