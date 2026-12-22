import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { createIssue, closeIssue, reopenIssue, observeIssue, resolveGithubToken } from './adapters/github.ts';
import { reviseRealityBelief, currentRealityBelief, type RealityObservation } from './reality-belief.ts';
import { recordVerification, getVerificationProjection, verificationHealth, verificationFreshnessMs } from './verification.ts';
import { assertPurpose, type ExecutionPurpose } from './execution.ts';
import { resolveCommissioningNode } from './okr.ts';
import { finishExecution, type ResourceAmount } from './resource-consumption.ts';

// unknown is what was not observed (not known whether it took effect); failed is observed and differs from the expectation. Change together with actions_status_check in the schema.
export type ActionStatus = 'pending' | 'verifying' | 'verified' | 'failed' | 'unknown' | 'compensated' | 'abandoned';

export interface StateCriterion { kind?: 'state'; field: string; equals: string }
export type SuccessCriterion = StateCriterion;
/** @deprecated Use SuccessCriterion. */
export type ExpectedObservation = SuccessCriterion;

export function evaluateCriterion(c: SuccessCriterion, observed: string): boolean {
  switch (c.kind ?? 'state') {
    case 'state': return observed === c.equals;
    default: return false;   // unknown criterion = conservatively unmet
  }
}
export function criterionTarget(c: SuccessCriterion): string { return c.equals; }

export interface ActionRow {
  id: string; org_id: string | null; adapter: string; action_kind: string;
  params: Record<string, unknown>; expected: ExpectedObservation; status: ActionStatus;
  receipt: Record<string, unknown> | null; correlation_id: string | null; attempts: number;
  intent_id: string | null; inverts: string | null; created_at: number; invoked_at: number | null; verified_at: number | null; last_error: string | null;
}

const str = (o: Record<string, unknown>, k: string): string => (typeof o[k] === 'string' ? o[k] as string : '');

async function loadAction(sql: DB, id: string): Promise<ActionRow | null> {
  const rows = await sql<Array<Record<string, unknown>>>`SELECT * FROM actions WHERE id = ${id}`;
  const r = rows[0];
  if (!r) return null;
  return {
    id: r['id'] as string, org_id: (r['org_id'] as string | null) ?? null,
    adapter: r['adapter'] as string, action_kind: r['action_kind'] as string,
    params: (r['params'] as Record<string, unknown>) ?? {}, expected: (r['expected'] as ExpectedObservation),
    status: r['status'] as ActionStatus, receipt: (r['receipt'] as Record<string, unknown> | null) ?? null,
    correlation_id: (r['correlation_id'] as string | null) ?? null, attempts: Number(r['attempts'] ?? 0),
    intent_id: (r['intent_id'] as string | null) ?? null, inverts: (r['inverts'] as string | null) ?? null,
    created_at: Number(r['created_at']), invoked_at: r['invoked_at'] == null ? null : Number(r['invoked_at']),
    verified_at: r['verified_at'] == null ? null : Number(r['verified_at']), last_error: (r['last_error'] as string | null) ?? null,
  };
}

export interface CreateTxnOpts {
  org_id?: string; adapter: string; action_kind: string;
  params: Record<string, unknown>; expected: ExpectedObservation; created_by?: string; ts?: number;
  inverts?: string;
  intent_id?: string;   // For a retry of the same intent pass the original intent_id — what closes is the intent, not an individual attempt
  objective_id?: string;
  execution_purpose?: ExecutionPurpose;
  commissioning_node_id?: string;
}

export async function createTransaction(sql: DB, opts: CreateTxnOpts): Promise<string> {
  assertPurpose(opts.execution_purpose);
  const ts = opts.ts ?? now();
  const id = ulid(ts);
  const intentId = opts.intent_id ?? id;
  const commissioning = opts.commissioning_node_id
    ?? await resolveCommissioningNode(sql, opts.objective_id, { actingAgent: opts.created_by, trustDomain: opts.org_id });
  await sql`
    INSERT INTO actions (id, org_id, adapter, action_kind, params, expected, status, inverts, intent_id, created_by, created_at,
                         objective_id, execution_purpose, commissioning_node_id)
    VALUES (${id}, ${opts.org_id ?? null}, ${opts.adapter}, ${opts.action_kind},
            ${sql.json(opts.params as never)}, ${sql.json(opts.expected as never)}, 'pending', ${opts.inverts ?? null}, ${intentId}, ${opts.created_by ?? null}, ${ts},
            ${opts.objective_id ?? null}, ${opts.execution_purpose ?? null}, ${commissioning})
  `;
  return id;
}

async function fail(sql: DB, id: string, err: string): Promise<ActionRow> {
  await sql`UPDATE actions SET status = 'failed', last_error = ${err} WHERE id = ${id}`;
  return (await loadAction(sql, id))!;
}

/** Send to the outside only once — a write is not retried (sending again would create two issues). */
export async function invokeTransaction(
  sql: DB, id: string, opts: { ts?: number; resources?: ResourceAmount[]; contributor?: string } = {},
): Promise<ActionRow> {
  const a = await loadAction(sql, id);
  if (!a) throw new Error(`invokeTransaction: ${id} not found`);
  if (a.status !== 'pending') return a;
  const ts = opts.ts ?? now();
  if (a.adapter === 'github' && (a.action_kind === 'create_issue' || a.action_kind === 'close_issue' || a.action_kind === 'reopen_issue')) {
    const token = await resolveGithubToken(a.org_id ?? '');
    const repo = { owner: str(a.params, 'owner'), repo: str(a.params, 'repo') };
    const receipt = a.action_kind === 'create_issue'
      ? await createIssue(repo, { title: str(a.params, 'title'), body: str(a.params, 'body') }, { token })
      : a.action_kind === 'close_issue'
        ? await closeIssue({ ...repo, number: Number(a.params['number']) }, { token })
        : await reopenIssue({ ...repo, number: Number(a.params['number']) }, { token });
    if (!receipt) return fail(sql, id, `invoke: ${a.action_kind} returned null (auth/repo/rate-limit)`);
    await sql`
      UPDATE actions SET status = 'verifying', receipt = ${sql.json(receipt as never)},
             correlation_id = ${receipt.node_id}, invoked_at = ${ts} WHERE id = ${id}
    `;
    if (opts.resources?.length) {
      const nr = await sql<Array<{ commissioning_node_id: string | null }>>`SELECT commissioning_node_id FROM actions WHERE id = ${id}`;
      if (nr[0]?.commissioning_node_id) {
        await finishExecution(sql, 'action', id, opts.resources, {
          reported_by: 'agent', ts, ...(opts.contributor ? { contributor: opts.contributor } : {}),
        });
      }
    }
    return (await loadAction(sql, id))!;
  }
  return fail(sql, id, `invoke: unknown adapter/action ${a.adapter}/${a.action_kind}`);
}

/** entity_ref is stored as the key of reality beliefs and verification records — changing its format breaks the link to existing records. */
export function realityEntityRef(
  a: Pick<ActionRow, 'adapter' | 'action_kind' | 'params' | 'receipt'>,
): { entity_ref: string; field: string } | null {
  if (a.adapter === 'github' && (a.action_kind === 'create_issue' || a.action_kind === 'close_issue' || a.action_kind === 'reopen_issue')) {
    const number = Number(a.receipt?.['number'] ?? a.params['number']);
    if (!Number.isFinite(number)) return null;
    return { entity_ref: `github:${str(a.params, 'owner')}/${str(a.params, 'repo')}#${number}`, field: 'state' };
  }
  return null;
}

export function realityObservationOf(a: ActionRow, value: string, observedAt: number): RealityObservation | null {
  const ref = realityEntityRef(a);
  if (!ref) return null;
  return { entity_ref: ref.entity_ref, field: ref.field, value, observed_at: observedAt, source: `action:${a.adapter}`, confidence: 0.9 };
}

// Observation finds the entity again by observe_key — attaching an adapter whose key can change as it is silently observes a different entity.
// The immutable id (correlation_id) is only stored and not checked during observation — an adapter whose stable is false needs that check first.
export interface AdapterIdentityContract {
  observe_key: string;
  stable: boolean;
  immutable_id: string | null;
  /** The grounds for the stable verdict and the conditions that break it — always answer when registering a new adapter. */
  basis: string;
}

export const ADAPTER_IDENTITY: Record<string, AdapterIdentityContract> = {
  github: {
    observe_key: 'issues.number',
    stable: true,
    immutable_id: 'node_id',
    basis: 'within a repo, issue numbers are never reused or reassigned (a deleted number does not pass to the next issue). '
      + 'It breaks on issue transfer: after a move to another repo, a GET on the original number is redirected and can return the state '
      + 'of a different entity. Only a node_id check (layer 2) filters that out.',
  },
};

export async function observeEntityState(a: ActionRow): Promise<string | null> {
  // An adapter without a contract is not observed — we do not look an entity up again without knowing what identifies it.
  if (!ADAPTER_IDENTITY[a.adapter]) return null;
  if (a.adapter === 'github' && (a.action_kind === 'create_issue' || a.action_kind === 'close_issue' || a.action_kind === 'reopen_issue')) {
    const token = await resolveGithubToken(a.org_id ?? '');
    const number = Number(a.receipt?.['number'] ?? a.params['number']);
    const ob = await observeIssue({ owner: str(a.params, 'owner'), repo: str(a.params, 'repo'), number }, { token });
    return ob?.state ?? null;
  }
  return null;
}

/** One call makes one observation — a retry means the caller calls again. */
export async function verifyTransaction(
  sql: DB, id: string, opts: { ts?: number; maxAttempts?: number; timeoutMs?: number } = {},
): Promise<ActionRow> {
  const a = await loadAction(sql, id);
  if (!a) throw new Error(`verifyTransaction: ${id} not found`);
  if (a.status !== 'verifying' && a.status !== 'unknown') return a;
  const ts = opts.ts ?? now();
  const observed = await observeEntityState(a);
  const attempts = a.attempts + 1;

  // Success here means "observed", not "matched the expectation" — if it could be read even though it differs from the expectation, the observation is fresh.
  const vref = realityEntityRef(a);
  if (a.org_id && vref) {
    await recordVerification(sql, {
      org_id: a.org_id, entity_ref: vref.entity_ref, field: vref.field,
      outcome: observed !== null ? 'success' : 'failure', value: observed, ts,
    });
  }

  // What is compared with the expectation is the current reality belief, not this observation — when several sources merge the two can differ.
  // But whether it was observed (unknown or not) is judged by this observation, not the belief.
  let believedState: string | null = observed;
  if (observed !== null && a.org_id) {
    const obs = realityObservationOf(a, observed, ts);
    if (obs) {
      // The result of revise is not used — what is compared against is the belief as re-read now, not that decision.
      await reviseRealityBelief(sql, a.org_id, obs, { ts });
      const cur = await currentRealityBelief(sql, a.org_id, obs.entity_ref);
      believedState = cur?.observed ?? observed;
    }
  }

  if (observed !== null && believedState !== null && evaluateCriterion(a.expected, believedState)) {
    await sql`UPDATE actions SET status = 'verified', attempts = ${attempts}, verified_at = ${ts}, last_error = NULL WHERE id = ${id}`;
    return (await loadAction(sql, id))!;
  }

  if (a.status === 'unknown') {
    // unknown only reads and does not give up — it stays unknown until the observation returns or it is abandoned.
    if (observed !== null) {
      await sql`UPDATE actions SET status = 'failed', attempts = ${attempts}, last_error = ${`recovered to known: state mismatch (${believedState} != ${criterionTarget(a.expected)})`} WHERE id = ${id}`;
      return (await loadAction(sql, id))!;
    }
    await sql`UPDATE actions SET attempts = ${attempts}, last_error = ${'still unknown (recovering)'} WHERE id = ${id}`;
    return (await loadAction(sql, id))!;
  }

  const maxAttempts = opts.maxAttempts ?? 5;
  const timeoutMs = opts.timeoutMs ?? 600_000;
  const invokedAt = a.invoked_at ?? a.created_at;
  if (attempts >= maxAttempts || ts - invokedAt > timeoutMs) {
    // Even if it could not be observed, do not end as unknown while the belief is still fresh — if failures continue the last success stops and soon goes stale, so this does not loop forever.
    if (observed === null && vref && a.org_id) {
      const proj = await getVerificationProjection(sql, a.org_id, vref.entity_ref, vref.field);
      if (verificationHealth(proj, ts, verificationFreshnessMs(vref.entity_ref)) === 'fresh') {
        await sql`UPDATE actions SET attempts = ${attempts}, last_error = ${'verify: not observed but belief still fresh (degraded, not unknown)'} WHERE id = ${id}`;
        return (await loadAction(sql, id))!;
      }
    }
    const terminal = observed === null ? 'unknown' : 'failed';
    const reason = observed === null ? 'not observed (ambiguous commit)' : `state mismatch (${believedState} != ${criterionTarget(a.expected)})`;
    await sql`UPDATE actions SET status = ${terminal}, attempts = ${attempts}, last_error = ${`verify: ${reason} (gave up)`} WHERE id = ${id}`;
    return (await loadAction(sql, id))!;
  }
  const reason = observed === null ? 'not observed yet' : `state mismatch (${believedState} != ${criterionTarget(a.expected)})`;
  await sql`UPDATE actions SET attempts = ${attempts}, last_error = ${`verify: ${reason} (retry)`} WHERE id = ${id}`;
  return (await loadAction(sql, id))!;
}

export async function inverseTransaction(sql: DB, originalId: string, opts: { ts?: number; created_by?: string } = {}): Promise<ActionRow> {
  const orig = await loadAction(sql, originalId);
  if (!orig) throw new Error(`inverseTransaction: ${originalId} not found`);
  if (orig.status === 'unknown') throw new Error('inverseTransaction: reality unknown — recover observation first (never mutate an unknown)');
  if (orig.status !== 'verified') throw new Error(`inverseTransaction: only verified actions are invertible (got ${orig.status})`);
  if (!(orig.adapter === 'github' && orig.action_kind === 'create_issue')) {
    throw new Error(`inverseTransaction: no inverse for ${orig.adapter}/${orig.action_kind} (some, like Email, have no inverse — adapter-specific)`);
  }
  const ts = opts.ts ?? now();
  const number = Number(orig.receipt?.['number']);
  const params = { owner: str(orig.params, 'owner'), repo: str(orig.params, 'repo'), number };

  // Observe before changing — if already closed, do not write; produce verified from the observation alone.
  const cur = await observeEntityState(orig);
  if (cur === null) throw new Error('inverseTransaction: cannot observe current state (unknown) — recover observation first');

  const invId = await createTransaction(sql, {
    org_id: orig.org_id ?? undefined, adapter: 'github', action_kind: 'close_issue',
    params, expected: { field: 'state', equals: 'closed' }, inverts: originalId, created_by: opts.created_by, ts,
  });

  if (cur === 'closed') {
    await sql`UPDATE actions SET status = 'verifying', invoked_at = ${ts} WHERE id = ${invId}`;
    await verifyTransaction(sql, invId, { ts });
  } else {
    await invokeTransaction(sql, invId, { ts });
    await verifyTransaction(sql, invId, { ts });
  }
  const inv = (await loadAction(sql, invId))!;
  if (inv.status === 'verified') {
    await sql`UPDATE actions SET status = 'compensated' WHERE id = ${originalId}`;
  }
  return inv;
}

/** A new attempt of the same intent that restores the original entity to the expected state without creating a new issue — once verified, that intent's incident closes and the original attempt stays failed. */
export async function reconcileTransaction(sql: DB, failedId: string, opts: { ts?: number; created_by?: string } = {}): Promise<ActionRow> {
  const orig = await loadAction(sql, failedId);
  if (!orig) throw new Error(`reconcileTransaction: ${failedId} not found`);
  if (orig.status !== 'failed') throw new Error(`reconcileTransaction: only failed incidents are reconcilable (got ${orig.status}; never mutate an unknown — recover observation first)`);
  if (!(orig.adapter === 'github' && orig.action_kind === 'create_issue')) {
    throw new Error(`reconcileTransaction: no reconcile op for ${orig.adapter}/${orig.action_kind} (not in the taxonomy yet)`);
  }
  const ts = opts.ts ?? now();
  const recId = await createTransaction(sql, {
    org_id: orig.org_id ?? undefined, adapter: 'github', action_kind: 'reopen_issue',
    params: { owner: str(orig.params, 'owner'), repo: str(orig.params, 'repo'), number: Number(orig.receipt?.['number']) },
    expected: orig.expected,
    intent_id: orig.intent_id ?? failedId,
    created_by: opts.created_by, ts,
  });
  await invokeTransaction(sql, recId, { ts });
  await verifyTransaction(sql, recId, { ts });
  return (await loadAction(sql, recId))!;
}

export async function abandonTransaction(sql: DB, id: string, opts: { reason?: string; actor?: string; ts?: number } = {}): Promise<ActionRow> {
  const a = await loadAction(sql, id);
  if (!a) throw new Error(`abandonTransaction: ${id} not found`);
  if (a.status !== 'failed' && a.status !== 'unknown') {
    throw new Error(`abandonTransaction: only failed/unknown incidents are abandonable (got ${a.status})`);
  }
  await sql`UPDATE actions SET status = 'abandoned', last_error = ${`abandoned by ${opts.actor ?? 'decision'}: ${opts.reason ?? 'acknowledged'}`} WHERE id = ${id}`;
  return (await loadAction(sql, id))!;
}

export { loadAction as getAction };
