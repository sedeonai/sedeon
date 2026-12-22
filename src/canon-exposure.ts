import type { DB } from './db.ts';
import { ulid, now } from './db.ts';

export type CanonExposureEventType =
  | 'USED_BY_DECISION'
  | 'REALITY_CONFIRMED'
  | 'CHALLENGE_OPENED'
  | 'CHALLENGE_UPHELD';

export interface CanonExposureEvent { event: CanonExposureEventType; source: string | null; ts: number }

/** Accumulates only facts (events) and stores no credit or score — if the promotion policy changes, just reread the same ledger. The same fact can repeat, so it is not idempotent. */
export async function recordCanonExposure(
  sql: DB,
  opts: { org_id?: string; canon_id: string; event: CanonExposureEventType; source?: string; ts?: number },
): Promise<void> {
  const ts = opts.ts ?? now();
  await sql`
    INSERT INTO canon_exposure_events (id, org_id, canon_id, event, source, ts)
    VALUES (${ulid(ts)}, ${opts.org_id ?? null}, ${opts.canon_id}, ${opts.event}, ${opts.source ?? null}, ${ts})
  `;
}

export async function listCanonExposure(
  sql: DB, opts: { canon_id: string; org_id?: string },
): Promise<CanonExposureEvent[]> {
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``;
  const rows = await sql<Array<{ event: CanonExposureEventType; source: string | null; ts: string | number }>>`
    SELECT event, source, ts FROM canon_exposure_events
     WHERE canon_id = ${opts.canon_id} ${orgFilter} ORDER BY ts
  `;
  return rows.map(r => ({ event: r.event, source: r.source, ts: Number(r.ts) }));
}

export async function summarizeCanonExposure(
  sql: DB, opts: { canon_id: string; org_id?: string },
): Promise<Record<CanonExposureEventType, number>> {
  const events = await listCanonExposure(sql, opts);
  const out: Record<CanonExposureEventType, number> = {
    USED_BY_DECISION: 0, REALITY_CONFIRMED: 0, CHALLENGE_OPENED: 0, CHALLENGE_UPHELD: 0,
  };
  for (const e of events) out[e.event]++;
  return out;
}

export interface CanonReadiness {
  counts: Record<CanonExposureEventType, number>;
  has_passive_exposure: boolean;
  has_been_tested: boolean;
  survived_testing: boolean;
  suggested_ready: boolean;
  guidance: string;
}

/** A reference for promotion judgement, not a gate — a human makes the final call, and to avoid becoming a target of gaming it gives only structural criteria (was it used, did it survive refutation attempts) with no numeric threshold. */
export async function canonReadiness(
  sql: DB, opts: { canon_id: string; org_id?: string },
): Promise<CanonReadiness> {
  const counts = await summarizeCanonExposure(sql, opts);
  const has_passive_exposure = counts.USED_BY_DECISION + counts.REALITY_CONFIRMED > 0;
  const has_been_tested = counts.CHALLENGE_OPENED > 0;
  const survived_testing = counts.CHALLENGE_UPHELD > 0;
  const suggested_ready = has_passive_exposure && survived_testing;
  const guidance = suggested_ready
    ? 'both used (passive) and survived a challenge (active) — it can be considered for promotion to operational (a person makes the final call).'
    : !has_passive_exposure
      ? 'no evidence of actual use (passive 0) — not enough grounds for promotion (canon nobody has used cannot be verified).'
      : !has_been_tested
        ? 'used, but never challenged = "unverified", not "right" — holding off promotion is recommended (needs active review).'
        : 'challenged, but no upheld survival recorded yet — review in progress.';
  return { counts, has_passive_exposure, has_been_tested, survived_testing, suggested_ready, guidance };
}
