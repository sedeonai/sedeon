import type { DB } from './db.ts';
import { connectorFreshnessMs } from './connectors.ts';

export type VerificationOutcome = 'success' | 'failure';

export interface VerificationProjection {
  org_id: string;
  entity_ref: string;
  field: string;
  last_success_at: number | null;
  last_value: string | null;
  consecutive_failures: number;
  last_failure_at: number | null;
  last_outcome: VerificationOutcome | null;
  updated_at: number;
}

export function verificationFreshnessMs(entityRef: string): number | null {
  const kind = entityRef.includes(':') ? entityRef.split(':', 1)[0]! : null;
  return connectorFreshnessMs(kind);
}

export type VerificationHealth = 'fresh' | 'stale' | 'unverified';

export function verificationHealth(
  proj: VerificationProjection | null, nowTs: number, freshnessMs: number | null,
): VerificationHealth {
  if (!proj || proj.last_success_at == null) return 'unverified';
  if (freshnessMs != null && nowTs - proj.last_success_at > freshnessMs) return 'stale';
  return 'fresh';
}

/** Verification results are written only here, not to beliefs — a failure does not touch last_success_at, so continued failure goes stale by itself. */
export async function recordVerification(
  sql: DB,
  args: { org_id: string; entity_ref: string; field: string; outcome: VerificationOutcome; value?: string | null; ts: number },
): Promise<void> {
  const { org_id, entity_ref, field, outcome, ts } = args;
  if (outcome === 'success') {
    await sql`
      INSERT INTO verification_projection
        (org_id, entity_ref, field, last_success_at, last_value, consecutive_failures, last_outcome, updated_at)
      VALUES (${org_id}, ${entity_ref}, ${field}, ${ts}, ${args.value ?? null}, 0, 'success', ${ts})
      ON CONFLICT (org_id, entity_ref, field) DO UPDATE SET
        last_success_at = ${ts}, last_value = ${args.value ?? null},
        consecutive_failures = 0, last_outcome = 'success', updated_at = ${ts}
    `;
  } else {
    await sql`
      INSERT INTO verification_projection
        (org_id, entity_ref, field, consecutive_failures, last_failure_at, last_outcome, updated_at)
      VALUES (${org_id}, ${entity_ref}, ${field}, 1, ${ts}, 'failure', ${ts})
      ON CONFLICT (org_id, entity_ref, field) DO UPDATE SET
        consecutive_failures = verification_projection.consecutive_failures + 1,
        last_failure_at = ${ts}, last_outcome = 'failure', updated_at = ${ts}
    `;
  }
}

export async function getVerificationProjection(
  sql: DB, org_id: string, entity_ref: string, field: string,
): Promise<VerificationProjection | null> {
  const rows = await sql<Array<{
    org_id: string; entity_ref: string; field: string;
    last_success_at: string | number | null; last_value: string | null;
    consecutive_failures: number; last_failure_at: string | number | null;
    last_outcome: VerificationOutcome | null; updated_at: string | number;
  }>>`
    SELECT * FROM verification_projection
     WHERE org_id = ${org_id} AND entity_ref = ${entity_ref} AND field = ${field}
  `;
  const r = rows[0];
  if (!r) return null;
  return {
    org_id: r.org_id, entity_ref: r.entity_ref, field: r.field,
    last_success_at: r.last_success_at == null ? null : Number(r.last_success_at),
    last_value: r.last_value, consecutive_failures: r.consecutive_failures,
    last_failure_at: r.last_failure_at == null ? null : Number(r.last_failure_at),
    last_outcome: r.last_outcome, updated_at: Number(r.updated_at),
  };
}

/** Nothing in the product calls this yet — it is operational state, so it is not always put in the preamble; it exists only as a query for consumers that need to pick it. */
export async function listStaleVerifications(
  sql: DB, org_id: string, nowTs: number,
): Promise<Array<{ entity_ref: string; field: string; last_success_at: number | null; consecutive_failures: number; ageMs: number | null }>> {
  const rows = await sql<Array<{
    entity_ref: string; field: string; last_success_at: string | number | null; consecutive_failures: number;
  }>>`
    SELECT entity_ref, field, last_success_at, consecutive_failures
      FROM verification_projection WHERE org_id = ${org_id}
  `;
  const out: Array<{ entity_ref: string; field: string; last_success_at: number | null; consecutive_failures: number; ageMs: number | null }> = [];
  for (const r of rows) {
    const proj: VerificationProjection = {
      org_id, entity_ref: r.entity_ref, field: r.field,
      last_success_at: r.last_success_at == null ? null : Number(r.last_success_at),
      last_value: null, consecutive_failures: r.consecutive_failures, last_failure_at: null,
      last_outcome: null, updated_at: nowTs,
    };
    const fresh = verificationFreshnessMs(r.entity_ref);
    if (verificationHealth(proj, nowTs, fresh) === 'stale') {
      out.push({
        entity_ref: r.entity_ref, field: r.field, last_success_at: proj.last_success_at,
        consecutive_failures: r.consecutive_failures,
        ageMs: proj.last_success_at == null ? null : nowTs - proj.last_success_at,
      });
    }
  }
  return out;
}
