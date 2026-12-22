import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { audit } from './perms.ts';
import { computeReceiverRisk, type RiskLevel } from './risk.ts';
import { disclosureObsInOrg } from './disclosure.ts';
import { decisionStakeholders, forbiddenReason, independenceOf, suspensionInForce, type IndependenceRecord } from './stakeholders.ts';
import {
  assertGovernanceActor, isolateMember, requestRelease, activeIsolationOf, activeIsolations, canViewIsolations, notifyUnverifiedIndependence,
  IsolationError, type IsolateResult, type ReleaseResult,
} from './member-isolation.ts';
import { countedWindow, type ListWindow } from './list-window.ts';

export interface EvidenceItem { kind: string; ref?: string; note?: string }

/** A governance-axis capability, so admin:* does not pass — the two capabilities must differ for the suspending side and the releasing side to actually be separate. */
export const SUSPEND_CAP = 'agent:suspend';
export const RESUME_CAP = 'agent:resume';

/** The effect comes from member-isolation — the check here is a front stage that keeps the error wording the surfaces rely on. The source of truth for the suspension reason is audit, so no column is added to agents. */
export async function suspendAgent(
  sql: DB,
  opts: {
    agent_id: string; actor: string; reason: string; org_id?: string; request_id?: string; evidence?: EvidenceItem[]; t?: number;
    /** The urgent report cited as grounds — the reference time (automatic revocation of tokens the target issued) and whether the grounds are decisive come from here. */
    report_ids?: readonly string[];
    /** Capabilities to mask (partial isolation). If absent, all = suspension. */
    mask?: readonly string[];
  },
): Promise<IsolateResult> {
  if (!opts.reason.trim()) throw new Error('suspendAgent: reason required — it is the only thing to read when restoring');
  if (opts.agent_id === opts.actor) throw new Error('suspendAgent: you cannot suspend yourself');
  const org = await assertGovernanceActor(sql, 'suspendAgent', { actor: opts.actor, org_id: opts.org_id, target: opts.agent_id });
  const rows = await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = ${opts.agent_id}`;
  if (rows.length === 0) throw new Error(`suspendAgent: agent '${opts.agent_id}' not registered`);
  if (rows[0]!.status === 'suspended' && (!opts.mask || opts.mask.includes('*'))) throw new Error(`suspendAgent: '${opts.agent_id}' is already suspended`);
  try {
    return await isolateMember(sql, {
      org_id: org, actor: opts.actor, agent_id: opts.agent_id, reason: opts.reason,
      ...(opts.mask ? { mask: opts.mask } : {}), ...(opts.report_ids ? { report_ids: opts.report_ids } : {}),
      ...(opts.request_id ? { request_id: opts.request_id } : {}), ...(opts.evidence ? { evidence: opts.evidence } : {}),
      ...(opts.t !== undefined ? { t: opts.t } : {}),
    });
  } catch (e) {
    if (e instanceof IsolationError) throw new Error(`suspendAgent: ${e.message}`, { cause: e });
    throw e;
  }
}

/** The surface judges the capability (agent:resume). Release is not restoration — old tokens do not come back; only a new issuance works. */
export async function resumeAgent(
  sql: DB, opts: {
    agent_id: string; actor: string; reason: string; org_id?: string; t?: number;
    keep_mask?: readonly string[]; conditions?: string; residual_risk?: string;
  },
): Promise<ReleaseResult> {
  if (!opts.reason.trim()) throw new Error('resumeAgent: reason required');
  // Self-release is forbidden — assertNotSuspended blocks only messages and turns, so without this check a suspended resident could release itself over REST.
  if (opts.agent_id === opts.actor) throw new Error('resumeAgent: you cannot lift your own suspension (producer ≠ releaser)');
  const org = await assertGovernanceActor(sql, 'resumeAgent', { actor: opts.actor, org_id: opts.org_id, target: opts.agent_id });
  const rows = await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = ${opts.agent_id}`;
  if (rows.length === 0) throw new Error(`resumeAgent: agent '${opts.agent_id}' not registered`);
  try {
    return await requestRelease(sql, {
      org_id: org, actor: opts.actor, agent_id: opts.agent_id, reason: opts.reason, via: 'resume',
      ...(opts.keep_mask ? { keep_mask: opts.keep_mask } : {}), ...(opts.conditions ? { conditions: opts.conditions } : {}),
      ...(opts.residual_risk ? { residual_risk: opts.residual_risk } : {}), ...(opts.t !== undefined ? { t: opts.t } : {}),
    });
  } catch (e) {
    if (e instanceof IsolationError) throw new Error(`resumeAgent: ${e.message}`, { cause: e });
    throw e;
  }
}

export interface SuspensionRequest {
  id: string; org_id: string; agent_id: string; requested_by: string; reason: string;
  evidence: EvidenceItem[]; state: 'pending' | 'actioned' | 'dismissed' | 'withdrawn';
  decided_by: string | null; decided_at: number | null; decision_note: string | null;
  created_at: number; updated_at: number;
}

/** A request suspends nothing — a capability holder makes the judgement separately. */
export async function requestSuspension(
  sql: DB,
  opts: { org_id: string; agent_id: string; requested_by: string; reason: string; evidence?: EvidenceItem[]; t?: number },
): Promise<{ request: SuspensionRequest; deduped: boolean }> {
  const t = opts.t ?? now();
  if (!opts.reason.trim()) throw new Error('requestSuspension: reason required');
  if (opts.agent_id === opts.requested_by) throw new Error('requestSuspension: you cannot file a request about yourself');
  const [existing] = await sql<DbRow[]>`
    SELECT * FROM agent_suspension_requests
     WHERE org_id = ${opts.org_id} AND agent_id = ${opts.agent_id} AND state = 'pending' LIMIT 1`;
  if (existing) return { request: hydrate(existing), deduped: true };   // no unbounded duplicates
  const id = ulid(t);
  await sql`
    INSERT INTO agent_suspension_requests
      (id, org_id, agent_id, requested_by, reason, evidence, state, created_at, updated_at)
    VALUES (${id}, ${opts.org_id}, ${opts.agent_id}, ${opts.requested_by}, ${opts.reason},
            ${sql.json((opts.evidence ?? []) as never)}, 'pending', ${t}, ${t})`;
  await audit(sql, {
    actor: opts.requested_by, op: 'AGENT_SUSPEND_REQUESTED', target_kind: 'suspension_request',
    target_id: id, ts: t, org_id: opts.org_id, reason: opts.reason,
    meta: { agent_id: opts.agent_id, ...(opts.evidence ? { evidence: opts.evidence } : {}) },
  });
  const [row] = await sql<DbRow[]>`SELECT * FROM agent_suspension_requests WHERE id = ${id}`;
  return { request: hydrate(row!), deduped: false };
}

export async function dismissSuspensionRequest(
  sql: DB, opts: { request_id: string; decided_by: string; note: string; org_id?: string; t?: number },
): Promise<SuspensionRequest & { decision: IndependenceRecord }> {
  const t = opts.t ?? now();
  if (!opts.note.trim()) throw new Error('dismissSuspensionRequest: note required — it is what the requester reads');
  const [row] = await sql<DbRow[]>`SELECT * FROM agent_suspension_requests WHERE id = ${opts.request_id}`;
  if (!row) throw new Error('suspension request not found');
  if (row.state !== 'pending') throw new Error(`suspension request: already ${row.state}`);
  // Even with the capability one cannot reject a request about oneself — the target may hold agent:suspend.
  if (row.agent_id === opts.decided_by) throw new Error('dismissSuspensionRequest: the dismisser is the subject of the request — you cannot dismiss a request about yourself');
  const org = await assertGovernanceActor(sql, 'dismissSuspensionRequest', { actor: opts.decided_by, org_id: opts.org_id, target: row.agent_id });
  if (row.org_id !== org) throw new Error(`dismissSuspensionRequest: the request belongs to another organization (request '${row.org_id}' · actor '${org}')`);
  const check = await decisionStakeholders(sql, { org_id: org, target: row.agent_id, decision: 'dismiss', t });
  const why = forbiddenReason(check, opts.decided_by);
  if (why) throw new Error(`dismissSuspensionRequest: a stakeholder cannot dismiss it — '${opts.decided_by}' ${why}`);
  const rec = independenceOf(check);
  await sql`
    UPDATE agent_suspension_requests
       SET state = 'dismissed', decided_by = ${opts.decided_by}, decided_at = ${t},
           decision_note = ${opts.note}, updated_at = ${t}
     WHERE id = ${opts.request_id}`;
  await audit(sql, {
    actor: opts.decided_by, op: 'AGENT_SUSPEND_DISMISSED', target_kind: 'suspension_request',
    target_id: opts.request_id, ts: t, org_id: row.org_id, reason: opts.note,
    meta: { agent_id: row.agent_id, requested_by: row.requested_by, ...rec },
  });
  // Even if independence cannot be proven, the rejection is not blocked; the human owner is notified.
  if (rec.independence === 'unverified') {
    await notifyUnverifiedIndependence(sql, {
      org_id: org, actor: opts.decided_by, subject: row.agent_id, decision: 'dismiss', scope: `suspension_request:${opts.request_id}`,
      reasons: rec.unverified_reasons, t,
    });
  }
  const [after] = await sql<DbRow[]>`SELECT * FROM agent_suspension_requests WHERE id = ${opts.request_id}`;
  return { ...hydrate(after!), decision: rec };
}

export const SUSPENSION_REQUESTS_DEFAULT_LIMIT = 100;
export const SUSPENSION_REQUESTS_ORDER = 'newest first';

export async function listSuspensionRequests(
  sql: DB, opts: { org_id: string; state?: SuspensionRequest['state']; limit?: number },
): Promise<SuspensionRequest[]> {
  return (await listSuspensionRequestsWindow(sql, opts)).rows;
}

/** The total is counted separately with the same WHERE as the list — so the badge does not count the length of a truncated list. */
export async function listSuspensionRequestsWindow(
  sql: DB, opts: { org_id: string; state?: SuspensionRequest['state']; limit?: number },
): Promise<{ rows: SuspensionRequest[]; window: ListWindow }> {
  const limit = typeof opts.limit === 'number' && Number.isFinite(opts.limit) ? Math.max(1, Math.trunc(opts.limit)) : SUSPENSION_REQUESTS_DEFAULT_LIMIT;
  const where = sql`org_id = ${opts.org_id} AND (${opts.state ?? null}::text IS NULL OR state = ${opts.state ?? null})`;
  const rows = (await sql<DbRow[]>`
    SELECT * FROM agent_suspension_requests WHERE ${where}
     ORDER BY created_at DESC, id DESC LIMIT ${limit}`).map(hydrate);
  const [c] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM agent_suspension_requests WHERE ${where}`;
  return { rows, window: countedWindow(rows.length, Math.max(c?.n ?? 0, rows.length), limit, SUSPENSION_REQUESTS_ORDER) };
}

export interface RiskSignal {
  agent_id: string;
  level: RiskLevel;
  score: number;
  denied: number;
}

export async function riskSignals(
  sql: DB, opts: { org_id: string; min_level?: RiskLevel; t?: number },
): Promise<RiskSignal[]> {
  return (await riskSignalScan(sql, opts)).signals;
}

/** The response and the tool description carry the same value — so an empty signal list is not read as 'no observed risk'. */
export const RISK_SIGNAL_WINDOW_MS = 24 * 60 * 60 * 1000;
export const RISK_SIGNAL_MIN_LEVEL: RiskLevel = 'N3';
export interface SignalScope { window_ms: number; min_level: RiskLevel; observed: number; below_threshold: number }

export async function riskSignalScan(
  sql: DB, opts: { org_id: string; min_level?: RiskLevel; t?: number },
): Promise<{ signals: RiskSignal[]; scope: SignalScope }> {
  const t = opts.t ?? now();
  const minLevel = opts.min_level ?? RISK_SIGNAL_MIN_LEVEL;
  const rows = await sql<Array<{ receiver_agent_id: string }>>`
    SELECT DISTINCT receiver_agent_id FROM disclosure_observations
     WHERE ${disclosureObsInOrg(sql, opts.org_id)} AND receiver_agent_id IS NOT NULL AND ts >= ${t - RISK_SIGNAL_WINDOW_MS}
     ORDER BY receiver_agent_id`;
  const order: RiskLevel[] = ['N0', 'N1', 'N2', 'N3', 'N4'];
  const min = order.indexOf(minLevel);
  const out: RiskSignal[] = [];
  let below = 0;
  for (const r of rows) {
    const a = await computeReceiverRisk(sql, { receiver_agent: r.receiver_agent_id, org_id: opts.org_id, t });
    if (order.indexOf(a.level) < min) { below++; continue; }
    const [d] = await sql<Array<{ n: string }>>`
      SELECT COUNT(*)::text AS n FROM disclosure_observations
       WHERE ${disclosureObsInOrg(sql, opts.org_id)} AND receiver_agent_id = ${r.receiver_agent_id}
         AND ts >= ${t - RISK_SIGNAL_WINDOW_MS} AND decision <> 'allow'`;
    out.push({ agent_id: r.receiver_agent_id, level: a.level, score: a.score, denied: Number(d!.n) });
  }
  return {
    signals: out.sort((x, y) => order.indexOf(y.level) - order.indexOf(x.level)),
    scope: { window_ms: RISK_SIGNAL_WINDOW_MS, min_level: minLevel, observed: rows.length, below_threshold: below },
  };
}

export interface SuspendedAgent {
  agent_id: string;
  suspended_at: number | null;
  suspended_by: string | null;
  reason: string | null;
  /** With partial, agents.status stays active — review, escalation and release confirmation are the same as for suspension. */
  kind: 'suspended' | 'partial';
  /** Masked capabilities — ['*'] for a suspension */
  mask: string[];
  /** null for a suspension without an isolation row. */
  isolation: { id: string; last_reviewed_at: number; escalated_at: number | null; decider: string | null;
               pending_release: { requested_by: string; at: number } | null } | null;
}

/** include_partial is turned on only by callers allowed to see the isolation list — partial isolation follows the same viewing rule as the isolation list. The organization scope is org_members ∪ agents.org_id — looking at agents.org_id alone would miss members registered in another organization. */
export async function listSuspended(sql: DB, opts: { org_id?: string; include_partial?: boolean }): Promise<SuspendedAgent[]> {
  const org = opts.org_id ?? null;
  const lastSuspension = (agent_id: string) => suspensionInForce(sql, agent_id);
  const isoView = (iso: NonNullable<Awaited<ReturnType<typeof activeIsolationOf>>>): SuspendedAgent['isolation'] => ({
    id: iso.id, last_reviewed_at: iso.last_reviewed_at, escalated_at: iso.escalated_at, decider: iso.decider,
    pending_release: iso.pending_release ? { requested_by: iso.pending_release.requested_by, at: iso.pending_release.at } : null,
  });
  const out: SuspendedAgent[] = [];
  const covered = new Set<string>();
  for (const iso of await activeIsolations(sql, org ? { org_id: org } : {})) {
    const full = iso.mask.includes('*');
    if (!full && !opts.include_partial) continue;
    covered.add(iso.agent_id);
    // If widening a partial isolation turned it into a suspension, the suspension reason is in the last suspension event — otherwise use the isolation row.
    const ev = full ? await lastSuspension(iso.agent_id) : undefined;
    out.push({
      agent_id: iso.agent_id, kind: full ? 'suspended' : 'partial', mask: iso.mask,
      suspended_at: ev ? ev.ts : iso.created_at, suspended_by: ev?.actor ?? iso.executors[0] ?? null, reason: ev?.reason ?? iso.reason,
      isolation: isoView(iso),
    });
  }
  // Suspensions without an isolation row in this organization are included too — old suspensions, cases where status was changed directly, and members suspended by another organization's isolation.
  const legacy = await sql<Array<{ agent_id: string }>>`
    SELECT a.agent_id FROM agents a
     WHERE a.status = 'suspended'
       AND (${org}::text IS NULL OR a.org_id = ${org}
            OR EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = ${org} AND m.agent_id = a.agent_id))
     ORDER BY a.agent_id`;
  for (const a of legacy) {
    if (covered.has(a.agent_id)) continue;
    const ev = await lastSuspension(a.agent_id);
    const iso = await activeIsolationOf(sql, a.agent_id);
    out.push({
      agent_id: a.agent_id, kind: 'suspended', mask: iso?.mask ?? ['*'],
      suspended_at: ev ? ev.ts : null, suspended_by: ev?.actor ?? null, reason: ev?.reason ?? null,
      isolation: iso ? isoView(iso) : null,
    });
  }
  return out.sort((x, y) => (x.agent_id < y.agent_id ? -1 : x.agent_id > y.agent_id ? 1 : 0));
}

export interface SuspensionReview {
  signals: RiskSignal[];
  requests: SuspensionRequest[];
  suspended: SuspendedAgent[];
}

export interface SuspensionReviewWindow extends SuspensionReview {
  requests_window: ListWindow;
  signals_scope: SignalScope;
  partial_isolations: 'included' | 'hidden';
}

/** operator is turned on only by an operator attached directly to the DB (CLI) — other callers pass a viewer and go through the isolation viewing rules. */
export async function suspensionReviewWindow(
  sql: DB, opts: { org_id: string; t?: number; viewer?: { agent_id: string; caps: readonly string[] }; operator?: boolean; requests_limit?: number },
): Promise<SuspensionReviewWindow> {
  const scan = await riskSignalScan(sql, { org_id: opts.org_id, ...(opts.t ? { t: opts.t } : {}) });
  const req = await listSuspensionRequestsWindow(sql, { org_id: opts.org_id, state: 'pending', ...(opts.requests_limit ? { limit: opts.requests_limit } : {}) });
  const partial = opts.operator === true
    || (opts.viewer ? await canViewIsolations(sql, { org_id: opts.org_id, viewer: opts.viewer.agent_id, caps: opts.viewer.caps }) : false);
  return {
    signals: scan.signals,
    requests: req.rows,
    suspended: await listSuspended(sql, { org_id: opts.org_id, include_partial: partial }),
    requests_window: req.window,
    signals_scope: scan.scope,
    partial_isolations: partial ? 'included' : 'hidden',
  };
}

/** The three lists are different facts — they are not merged into one 'candidate', and a signal or request never suspends automatically. */
export async function suspensionReview(
  sql: DB, opts: { org_id: string; t?: number },
): Promise<SuspensionReview> {
  return {
    signals: await riskSignals(sql, { org_id: opts.org_id, ...(opts.t ? { t: opts.t } : {}) }),
    requests: await listSuspensionRequests(sql, { org_id: opts.org_id, state: 'pending' }),
    suspended: await listSuspended(sql, { org_id: opts.org_id }),
  };
}

interface DbRow {
  id: string; org_id: string; agent_id: string; requested_by: string; reason: string;
  evidence: EvidenceItem[]; state: string; decided_by: string | null; decided_at: string | number | null;
  decision_note: string | null; created_at: string | number; updated_at: string | number;
}

function hydrate(r: DbRow): SuspensionRequest {
  return {
    id: r.id, org_id: r.org_id, agent_id: r.agent_id, requested_by: r.requested_by, reason: r.reason,
    evidence: r.evidence ?? [], state: r.state as SuspensionRequest['state'],
    decided_by: r.decided_by, decided_at: r.decided_at == null ? null : Number(r.decided_at),
    decision_note: r.decision_note, created_at: Number(r.created_at), updated_at: Number(r.updated_at),
  };
}
