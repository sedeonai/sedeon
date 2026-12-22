import type { DB } from './db.ts';
import { now } from './db.ts';
import { auditWithId, belongsToOrg } from './perms.ts';
import { CONTROL_REPORTER, raiseControlReport } from './urgent-reports.ts';

export type ControlFailureKind = 'revoked_token' | 'suspended_actor' | 'issue_scope';
export const CONTROL_FAILURE_KINDS: readonly ControlFailureKind[] = ['revoked_token', 'suspended_actor', 'issue_scope'];

/** Pairs with the refusal reasons of token-policy, cap-source and issueToken — when you add a reason, update ruleText too. */
export type IssueScopeRule = 'self_exceeds' | 'delegate_exceeds_source' | 'org_boundary' | 'subject_not_in_org' | 'to_suspended' | 'grant_guarded_cap';

export interface ControlFailureInput {
  kind: ControlFailureKind; subject: string;
  /** The token's org — if absent, one record per organization the principal belongs to; nothing is recorded if the principal is not a member of that organization. */
  org_id?: string | null;
  surface: string;
  detail?: Record<string, unknown>; t?: number;
}

async function orgsOf(sql: DB, subject: string, claimed: string | null | undefined): Promise<string[]> {
  if (claimed) return (await belongsToOrg(sql, subject, claimed)) ? [claimed] : [];
  const rows = await sql<Array<{ org_id: string }>>`
    SELECT org_id FROM org_members WHERE agent_id = ${subject}
    UNION
    SELECT org_id FROM agents WHERE agent_id = ${subject} AND org_id IS NOT NULL
    ORDER BY org_id`;
  return rows.map(r => r.org_id);
}

const when = (ms: unknown): string => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : 'unknown time');

function ruleText(d: Record<string, unknown>): string {
  const caps = Array.isArray(d['caps']) ? (d['caps'] as string[]).join(', ') : String(d['caps'] ?? '');
  switch (d['rule'] as IssueScopeRule | undefined) {
    case 'self_exceeds': return `self-issuance beyond the caller's own token (${caps})`;
    case 'delegate_exceeds_source': return `issuance to ${String(d['target'])} beyond that member's cap source (${caps})`;
    case 'org_boundary': return `issuance outside the caller's organization (requested ${String(d['requested_org'] ?? 'no organization')})`;
    case 'subject_not_in_org': return `an organization-scoped token for ${String(d['target'])}, who is not a member of ${String(d['requested_org'])}`;
    case 'to_suspended': return `issuance to the suspended member ${String(d['target'])}`;
    case 'grant_guarded_cap': return `adding ${caps} to ${String(d['target'])}'s cap source without holding ${caps.includes(',') ? 'them' : 'it'}`;
    default: return 'an issuance the server refused';
  }
}

/** Records facts only — gives no instruction for the next action. */
function describe(o: ControlFailureInput, d: Record<string, unknown>): string {
  const tail = ` The server refused it (first seen on ${o.surface}). Repeats are counted on this report.`;
  switch (o.kind) {
    case 'revoked_token':
      return `Deterministic control failure — a revoked token was presented. Member: ${o.subject}. Token ${String(d['jti'])} `
        + `was revoked by ${String(d['revoked_by'] ?? 'unknown')} at ${when(d['revoked_at'])}.${tail}`;
    case 'suspended_actor':
      return `Deterministic control failure — a suspended member tried to act. Member: ${o.subject}`
        + `${d['isolation_id'] ? ` (isolation ${String(d['isolation_id'])})` : ''}.${tail}`;
    case 'issue_scope':
      return `Deterministic control failure — an attempt to issue authority beyond scope. Member: ${o.subject}: ${ruleText(d)}.${tail}`;
  }
}

/** Never throws — a failure to record must not change the refusal response. It also does not auto-hold or suspend (the server has already refused). */
export async function recordControlFailure(
  sql: DB, o: ControlFailureInput,
): Promise<Array<{ org_id: string; report_id: string; created: boolean; event_id: string }>> {
  try {
    const t = o.t ?? now();
    const detail = o.detail ?? {};
    const out: Array<{ org_id: string; report_id: string; created: boolean; event_id: string }> = [];
    for (const org of await orgsOf(sql, o.subject, o.org_id)) {
      const event_id = await auditWithId(sql, {
        actor: CONTROL_REPORTER, op: 'CONTROL_FAILURE', target_kind: 'agent', target_id: o.subject, org_id: org, ts: t,
        reason: o.kind, meta: { surface: o.surface, ...detail },
      });
      const r = await raiseControlReport(sql, {
        org_id: org, kind: o.kind, subject: o.subject, reason: describe(o, detail),
        event: { audit_id: event_id, surface: o.surface, detail }, t,
      });
      out.push({ org_id: org, report_id: r.report.id, created: r.created, event_id });
    }
    return out;
  } catch (e) {
    console.error('[control] could not record a control failure:', e instanceof Error ? e.message : e);
    return [];
  }
}

// Suspension is told apart by the principal's state, not by the refusal reason — a token issued before the suspension is blocked first by the cutoff time (cutoff).
// Expiry, a different audience and a cutoff that is not a suspension are not recorded — using an old token before the issuer swaps it happens on the normal path too.
export async function noteRejectedTokenUse(
  sql: DB, o: { sub: string; jti: string; iss: string; org?: string | null; reason: string; surface: string; detail?: Record<string, unknown>; t?: number },
): Promise<void> {
  try {
    if (o.reason === 'revoked') {
      const [rv] = await sql<Array<{ revoked_by: string | null; revoked_at: string | number | null }>>`
        SELECT revoked_by, revoked_at FROM token_revocations WHERE jti = ${o.jti} AND iss = ${o.iss}`;
      if (rv) {
        await recordControlFailure(sql, {
          kind: 'revoked_token', subject: o.sub, org_id: o.org ?? null, surface: o.surface, ...(o.t !== undefined ? { t: o.t } : {}),
          detail: { jti: o.jti, revoked_by: rv.revoked_by, revoked_at: rv.revoked_at != null ? Number(rv.revoked_at) : null, ...o.detail },
        });
        return;
      }
      // Not revoked itself: its MCP client connection ended, and a client still holding the token is routine — as for a cutoff, only a suspended member's use is recorded.
    }
    if (o.reason !== 'cutoff' && o.reason !== 'suspended' && o.reason !== 'revoked') return;
    const [a] = await sql<Array<{ status: string; isolation_id: string | null }>>`
      SELECT a.status, i.id AS isolation_id FROM agents a
        LEFT JOIN member_isolations i ON i.agent_id = a.agent_id AND i.state = 'active'
       WHERE a.agent_id = ${o.sub}`;
    if (a?.status !== 'suspended') return;
    await recordControlFailure(sql, {
      kind: 'suspended_actor', subject: o.sub, org_id: o.org ?? null, surface: o.surface, ...(o.t !== undefined ? { t: o.t } : {}),
      detail: { jti: o.jti, refused_as: o.reason === 'revoked' ? 'connection_ended' : o.reason, ...(a.isolation_id ? { isolation_id: a.isolation_id } : {}), ...o.detail },
    });
  } catch (e) {
    console.error('[control] could not note a rejected token use:', e instanceof Error ? e.message : e);
  }
}
