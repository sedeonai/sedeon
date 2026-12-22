import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { audit } from './perms.ts';
import { abandonTransaction, reconcileTransaction, inverseTransaction, getAction, observeEntityState, criterionTarget, type SuccessCriterion } from './transactions.ts';
import { switchOn } from './switches.ts';

export type Resolution = 'abandon' | 'reconcile' | 'inverse';
// Change together with the schema's resolution_decisions_status_check — a value added only here fails the CHECK on UPDATE.
export type ResolutionStatus = 'pending' | 'approved' | 'executed' | 'invalidated' | 'cancelled';

export interface ResolutionDecisionRow {
  id: string; org_id: string; meeting_id: string | null; intent_id: string;
  target_action_id: string | null; resolution: Resolution; status: ResolutionStatus;
  decided_by: string | null; created_at: number; executed_at: number | null;
  approved_by: string | null; approved_at: number | null; self_ratified: boolean;
  meta_json: Record<string, unknown>;
}

/** Off by default — when off, even approved reconcile and inverse are not executed, so nothing external changes (abandon is independent of the gate). */
function resolutionExecuteOn(): boolean {
  return switchOn('SEDEON_RESOLUTION_EXECUTE_GATE');
}

/** The caller performs the reality:mutate capability check.
 *  A decider approving their own decision is not blocked but recorded as self_ratified — blocking would stall an organization with a single approver. */
export async function ratifyResolution(sql: DB, id: string, opts: { actor: string; org_id?: string; ts?: number }): Promise<boolean> {
  const ts = opts.ts ?? now();
  const rows = await sql<ResolutionDecisionRow[]>`
    SELECT id, org_id, intent_id, decided_by, resolution, status FROM resolution_decisions
     WHERE id = ${id} ${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``}
  `;
  const rd = rows[0];
  if (!rd || rd.status !== 'pending' || rd.resolution === 'abandon') return false;
  const selfRatified = rd.decided_by != null && rd.decided_by === opts.actor;
  await sql`
    UPDATE resolution_decisions
       SET status = 'approved', approved_by = ${opts.actor}, approved_at = ${ts}, self_ratified = ${selfRatified}
     WHERE id = ${id}
  `;
  await audit(sql, {
    actor: opts.actor, op: 'RESOLUTION_RATIFIED', target_kind: 'intent', target_id: rd.intent_id, org_id: rd.org_id, ts,
    reason: rd.resolution, meta: { resolution_id: id, self_ratified: selfRatified },
  });
  return true;
}

/** The caller performs the reality:mutate capability check. */
export async function rejectResolution(sql: DB, id: string, opts: { actor: string; reason?: string; org_id?: string; ts?: number }): Promise<boolean> {
  const ts = opts.ts ?? now();
  const rows = await sql<ResolutionDecisionRow[]>`
    SELECT id, org_id, intent_id, status FROM resolution_decisions
     WHERE id = ${id} ${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``}
  `;
  const rd = rows[0];
  if (!rd || (rd.status !== 'pending' && rd.status !== 'approved')) return false;
  await sql`UPDATE resolution_decisions SET status = 'cancelled' WHERE id = ${id}`;
  await audit(sql, {
    actor: opts.actor, op: 'RESOLUTION_REJECTED', target_kind: 'intent', target_id: rd.intent_id, org_id: rd.org_id, ts,
    reason: opts.reason ?? 'rejected', meta: { resolution_id: id },
  });
  return true;
}

export interface CreateResolutionOpts {
  org_id: string;
  intent_id: string;
  resolution: Resolution;
  meeting_id?: string;
  target_action_id?: string;
  decided_by?: string;
  meta?: Record<string, unknown>;
  ts?: number;
}

/** reconcile and inverse are approved on creation when the approval_policy strategy is auto (approver policy:approval) — automation is switched on by policy, not by code. */
export async function createResolutionDecision(sql: DB, opts: CreateResolutionOpts): Promise<string> {
  const ts = opts.ts ?? now();
  const id = ulid(ts);

  // attention.ts and this file import each other, so a dynamic import avoids the cycle.
  let status: ResolutionStatus = 'pending';
  let autoApproved = false;
  if (opts.resolution !== 'abandon') {
    const { loadApprovalPolicy, approvalKindOf } = await import('./attention.ts');
    const policy = await loadApprovalPolicy(sql, opts.org_id);
    if (policy.strategy[approvalKindOf(opts.resolution)] === 'auto') {
      status = 'approved'; autoApproved = true;
    }
  }

  await sql`
    INSERT INTO resolution_decisions
      (id, org_id, meeting_id, intent_id, target_action_id, resolution, status, decided_by, created_at,
       approved_by, approved_at, meta_json)
    VALUES
      (${id}, ${opts.org_id}, ${opts.meeting_id ?? null}, ${opts.intent_id}, ${opts.target_action_id ?? null},
       ${opts.resolution}, ${status}, ${opts.decided_by ?? null}, ${ts},
       ${autoApproved ? 'policy:approval' : null}, ${autoApproved ? ts : null}, ${sql.json((opts.meta ?? {}) as never)})
  `;
  await audit(sql, {
    actor: opts.decided_by ?? 'system:resolution', op: 'RESOLUTION_DECIDED',
    target_kind: 'intent', target_id: opts.intent_id, org_id: opts.org_id, ts,
    reason: opts.resolution, meta: { resolution_id: id, meeting_id: opts.meeting_id, resolution: opts.resolution },
  });
  if (autoApproved) {
    await audit(sql, {
      actor: 'policy:approval', op: 'RESOLUTION_RATIFIED', target_kind: 'intent', target_id: opts.intent_id,
      org_id: opts.org_id, ts, reason: opts.resolution, meta: { resolution_id: id, auto: true },
    });
  }
  return id;
}

/** triage does not send these intents to a meeting again — so a meeting does not open every beat while execution is pending and pile up the same decision.
 *  Also includes approved and abandon (which closes on the next beat) — if a meeting were convened again in between, even for one beat, the decisions would overlap. */
export async function pendingResolutionIntents(sql: DB, org_id: string): Promise<Set<string>> {
  const rows = await sql<Array<{ intent_id: string }>>`
    SELECT DISTINCT intent_id FROM resolution_decisions
     WHERE org_id = ${org_id} AND status IN ('pending','approved')
  `;
  return new Set(rows.map(r => r.intent_id));
}

export interface ApprovalView {
  id: string; intent_id: string; target_action_id: string | null;
  resolution: Resolution; status: ResolutionStatus; decided_by: string | null;
  approved_by: string | null; approved_at: number | null; self_ratified: boolean;
  created_at: number; age_ms: number; stranded: boolean;
}

export async function listPendingApprovals(sql: DB, org_id: string, opts: { ts?: number } = {}): Promise<ApprovalView[]> {
  const ts = opts.ts ?? now();
  const rows = await sql<Array<Record<string, unknown>>>`
    SELECT rd.id, rd.intent_id, rd.target_action_id, rd.resolution, rd.status, rd.decided_by,
           rd.approved_by, rd.approved_at, rd.self_ratified, rd.created_at,
           EXISTS (SELECT 1 FROM attention_items ai
                    WHERE ai.org_id = rd.org_id AND ai.ref_id = rd.intent_id
                      AND ai.type = 'REALITY_TXN' AND ai.consumer = 'processing' AND ai.state = 'consumed') AS stranded
      FROM resolution_decisions rd
     WHERE rd.org_id = ${org_id} AND rd.status IN ('pending','approved') AND rd.resolution IN ('reconcile','inverse')
     ORDER BY rd.created_at ASC`;
  return rows.map(r => ({
    id: r['id'] as string, intent_id: r['intent_id'] as string,
    target_action_id: (r['target_action_id'] as string | null) ?? null,
    resolution: r['resolution'] as Resolution, status: r['status'] as ResolutionStatus,
    decided_by: (r['decided_by'] as string | null) ?? null,
    approved_by: (r['approved_by'] as string | null) ?? null,
    approved_at: r['approved_at'] == null ? null : Number(r['approved_at']),
    self_ratified: !!r['self_ratified'], created_at: Number(r['created_at']),
    age_ms: ts - Number(r['created_at']), stranded: !!r['stranded'],
  }));
}

export interface ApprovalHealth { pending: number; approved: number; stranded: number; sla_violated: number; oldest_age_ms: number }

export async function approvalHealthSummary(sql: DB, org_id: string, opts: { ts?: number } = {}): Promise<ApprovalHealth> {
  const views = await listPendingApprovals(sql, org_id, opts);
  const { loadApprovalPolicy } = await import('./attention.ts');
  const timeout = (await loadApprovalPolicy(sql, org_id)).approval_timeout_ms;
  return {
    pending: views.filter(v => v.status === 'pending').length,
    approved: views.filter(v => v.status === 'approved').length,
    stranded: views.filter(v => v.stranded).length,
    // Count only pending — auto is created as approved, so pending means waiting for human approval.
    sla_violated: views.filter(v => v.status === 'pending' && timeout > 0 && v.age_ms > timeout).length,
    oldest_age_ms: views.reduce((m, v) => Math.max(m, v.age_ms), 0),
  };
}

export interface GovernanceHealth {
  ratified_total: number;
  self_ratified_rate: number;
  top_ratifier: string | null;
  top_ratifier_share: number;
  ratifier_diversity: number;
  median_approval_latency_ms: number;
}

/** policy:approval (auto) also counts as one approver — the share of automatic approvals is part of the concentration too. */
export async function governanceHealth(sql: DB, org_id: string): Promise<GovernanceHealth> {
  const rows = await sql<Array<{ approved_by: string; self_ratified: boolean; latency: string }>>`
    SELECT approved_by, self_ratified, (approved_at - created_at) AS latency
      FROM resolution_decisions
     WHERE org_id = ${org_id} AND approved_by IS NOT NULL AND resolution IN ('reconcile','inverse')
  `;
  const total = rows.length;
  if (total === 0) {
    return { ratified_total: 0, self_ratified_rate: 0, top_ratifier: null, top_ratifier_share: 0, ratifier_diversity: 0, median_approval_latency_ms: 0 };
  }
  const byActor = new Map<string, number>();
  let selfCount = 0;
  const latencies: number[] = [];
  for (const r of rows) {
    byActor.set(r.approved_by, (byActor.get(r.approved_by) ?? 0) + 1);
    if (r.self_ratified) selfCount++;
    if (r.latency != null) latencies.push(Number(r.latency));
  }
  let top: string | null = null, topN = 0;
  for (const [actor, n] of byActor) if (n > topN) { topN = n; top = actor; }
  latencies.sort((a, b) => a - b);
  const median = latencies.length ? latencies[Math.floor((latencies.length - 1) / 2)]! : 0;
  return {
    ratified_total: total,
    self_ratified_rate: selfCount / total,
    top_ratifier: top,
    top_ratifier_share: topN / total,
    ratifier_diversity: byActor.size,
    median_approval_latency_ms: median,
  };
}

function desiredEndState(resolution: Resolution, target: { expected: SuccessCriterion }): string | null {
  if (resolution === 'reconcile') return criterionTarget(target.expected);
  if (resolution === 'inverse') return 'closed';   // inverse only undoes issue creation — other kinds are rejected by inverseTransaction
  return null;
}

/** Executes only, without creating an approval. abandon changes internal state only, so it runs right away;
 *  reconcile and inverse, which change the outside, run only when approved by a capability holder and the gate is on. */
export async function executeResolutions(sql: DB, org_id: string, opts: { ts?: number } = {}): Promise<{ executed: number; deferred: number; invalidated: number }> {
  const ts = opts.ts ?? now();
  let executed = 0, invalidated = 0;

  const pending = await sql<ResolutionDecisionRow[]>`
    SELECT id, org_id, meeting_id, intent_id, target_action_id, resolution, status, decided_by, created_at, executed_at, meta_json
      FROM resolution_decisions
     WHERE org_id = ${org_id} AND status = 'pending' AND resolution = 'abandon'
  `;
  for (const rd of pending) {
    const acts = await sql<Array<{ id: string }>>`
      SELECT id FROM actions
       WHERE org_id = ${org_id} AND intent_id = ${rd.intent_id} AND status IN ('failed','unknown')
    `;
    for (const a of acts) {
      await abandonTransaction(sql, a.id, { reason: 'resolution: abandon', actor: rd.decided_by ?? 'meeting', ts });
    }
    await sql`UPDATE resolution_decisions SET status = 'executed', executed_at = ${ts} WHERE id = ${rd.id}`;
    await audit(sql, {
      actor: rd.decided_by ?? 'system:resolution', op: 'RESOLUTION_EXECUTED',
      target_kind: 'intent', target_id: rd.intent_id, org_id, ts,
      reason: 'abandon', meta: { resolution_id: rd.id, meeting_id: rd.meeting_id, abandoned_attempts: acts.length },
    });
    executed++;
  }

  if (resolutionExecuteOn()) {
    const approved = await sql<ResolutionDecisionRow[]>`
      SELECT id, org_id, meeting_id, intent_id, target_action_id, resolution, status, decided_by, created_at,
             executed_at, approved_by, approved_at, self_ratified, meta_json
        FROM resolution_decisions
       WHERE org_id = ${org_id} AND status = 'approved' AND resolution IN ('reconcile','inverse')
    `;
    for (const rd of approved) {
      const actor = rd.approved_by ?? rd.decided_by ?? 'meeting';
      const target = await resolveTarget(sql, org_id, rd);
      if (!target) {
        await markInvalidated(sql, rd, ts, 'no target attempt for intent');
        invalidated++; continue;
      }
      // Observe before changing — if it is already in the target state, someone else fixed it first, so the decision is voided.
      const desired = desiredEndState(rd.resolution, target);
      const observed = await observeEntityState(target);
      if (observed !== null && desired !== null && observed === desired) {
        await markInvalidated(sql, rd, ts, `reality already at desired (${desired})`);
        invalidated++; continue;
      }
      try {
        if (rd.resolution === 'reconcile') await reconcileTransaction(sql, target.id, { created_by: actor, ts });
        else                               await inverseTransaction(sql, target.id, { created_by: actor, ts });
      } catch (e) {
        // If a guard caught it, reality changed in between — do not retry; void it so it does not repeat every beat.
        await markInvalidated(sql, rd, ts, `execute guard: ${(e as Error).message}`);
        invalidated++; continue;
      }
      // executed means the call succeeded, not that it was verified — if verification fails, it comes back up as a new incident.
      await sql`UPDATE resolution_decisions SET status = 'executed', executed_at = ${ts} WHERE id = ${rd.id}`;
      await audit(sql, {
        actor, op: 'RESOLUTION_EXECUTED', target_kind: 'intent', target_id: rd.intent_id, org_id, ts,
        reason: rd.resolution, meta: { resolution_id: rd.id, meeting_id: rd.meeting_id, target_action_id: target.id },
      });
      executed++;
    }
  }

  const deferredRows = await sql<Array<{ c: number }>>`
    SELECT count(*)::int AS c FROM resolution_decisions
     WHERE org_id = ${org_id} AND status IN ('pending','approved') AND resolution IN ('reconcile','inverse')
  `;
  return { executed, deferred: deferredRows[0]?.c ?? 0, invalidated };
}

/** A meeting decides per intent and usually does not know the action id — with no target given, pick the latest attempt of the intent. */
async function resolveTarget(sql: DB, org_id: string, rd: ResolutionDecisionRow): Promise<Awaited<ReturnType<typeof getAction>> | null> {
  if (rd.target_action_id) return await getAction(sql, rd.target_action_id);
  const wantStatus = rd.resolution === 'inverse' ? 'verified' : 'failed';
  const rows = await sql<Array<{ id: string }>>`
    SELECT id FROM actions
     WHERE org_id = ${org_id} AND intent_id = ${rd.intent_id} AND status = ${wantStatus}
     ORDER BY created_at DESC LIMIT 1`;
  return rows[0] ? await getAction(sql, rows[0].id) : null;
}

async function markInvalidated(sql: DB, rd: ResolutionDecisionRow, ts: number, reason: string): Promise<void> {
  await sql`UPDATE resolution_decisions SET status = 'invalidated', executed_at = ${ts} WHERE id = ${rd.id}`;
  await audit(sql, {
    actor: rd.approved_by ?? rd.decided_by ?? 'system:resolution', op: 'RESOLUTION_INVALIDATED',
    target_kind: 'intent', target_id: rd.intent_id, org_id: rd.org_id, ts,
    reason, meta: { resolution_id: rd.id, resolution: rd.resolution },
  });
}
