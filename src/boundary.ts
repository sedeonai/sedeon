import type { DB } from './db.ts';
import { ulid, now } from './db.ts';

export interface CoverageGap {
  kind: 'canon_parent' | 'seed_dimension';
  ref: string;                          // canon parent_id or seed candidate_dimension id
  label: string;
  observation_count: number;
  challenge_vacuum_days: number | null; // canon: days since the last anomaly (null = never challenged / n/a)
  stakes: string | null;
  volatility: string | null;
  review_interval_days: number | null;
  overdue_days: number;
  deficit: number;
}

const DAY_MS = 86_400_000;

// stakes only shortens the interval (multiplier at most 1) — the more important the canon, the more often it is reviewed.
const VOLATILITY_REVIEW_DAYS: Record<string, number> = { stable: 365, steady: 30, volatile: 7 };
const STAKES_INTERVAL_MULT: Record<string, number> = { normal: 1, high: 0.75, critical: 0.5 };

export function reviewIntervalDays(volatility: string | null, stakes: string | null): number {
  const base = VOLATILITY_REVIEW_DAYS[volatility ?? 'steady'] ?? VOLATILITY_REVIEW_DAYS.steady!;
  const mult = STAKES_INTERVAL_MULT[stakes ?? 'normal'] ?? 1;
  return Math.max(1, Math.round(base * mult));
}

/** Emits only a detection signal — letting the deficit alone drive exploration opens an attack that fakes blanks to steer it (ignorance poisoning), so the downstream allocator decides whether to explore, with other grounds. */
export async function boundaryScan(
  sql: DB, opts: { org_id?: string; ts?: number; limit?: number } = {},
): Promise<CoverageGap[]> {
  const ts = opts.ts ?? now();
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``;
  const gaps: CoverageGap[] = [];

  // A confidential canon's text is not copied into the label — the label goes to the exploration plan, the stored gaps and the tasks a worker
  // claims, none of which knows the reader's grade. Its id stands in for it.
  const canons = await sql<Array<{
    canon_id: string; parent_id: string; label: string; stakes: string | null; volatility: string | null;
    valid_at: string | number; obs: string | number; last_anomaly: string | number | null;
  }>>`
    SELECT c.id AS canon_id, c.parent_id,
           CASE WHEN COALESCE(c.meta_json->>'confidential', '') = 'true' THEN '(confidential canon ' || c.id || ')' ELSE c.topic_summary END AS label,
           c.meta_json->>'stakes' AS stakes, c.meta_json->>'volatility' AS volatility,
           c.valid_at,
           (SELECT COUNT(*) FROM events e
              WHERE e.kind = 'observation'
                AND e.meta_json->>'observe_parent' = c.parent_id
                ${opts.org_id ? sql`AND e.org_id = ${opts.org_id}` : sql``}) AS obs,
           (SELECT MAX(a.updated_at) FROM anomalies a WHERE a.canon_id = c.id) AS last_anomaly
      FROM memories c
     WHERE c.kind = 'belief' AND c.invalid_at IS NULL
       AND c.meta_json->>'canon' = 'true'
       AND c.parent_id IS NOT NULL
       ${orgFilter}
  `;
  for (const r of canons) {
    const obs = Number(r.obs);
    const last = r.last_anomaly == null ? null : Number(r.last_anomaly);
    const vacuumDays = last == null ? null : Math.max(0, Math.floor((ts - last) / DAY_MS));
    const interval = reviewIntervalDays(r.volatility, r.stakes);
    const sinceReview = vacuumDays ?? Math.max(0, Math.floor((ts - Number(r.valid_at)) / DAY_MS));
    gaps.push({
      kind: 'canon_parent',
      ref: r.parent_id,
      label: r.label,
      observation_count: obs,
      challenge_vacuum_days: vacuumDays,
      stakes: r.stakes,
      volatility: r.volatility,
      review_interval_days: interval,
      overdue_days: Math.max(0, sinceReview - interval),
      deficit: 1 / (1 + obs),
    });
  }

  // Exclude only suppression in effect (suppressed) — a suppression proposal awaiting ratification (suppress_pending) has no effect and stays (same rule as the allocator).
  const seeds = await sql<Array<{ id: string; label: string | null }>>`
    SELECT id, label FROM candidate_dimensions
     WHERE source = 'seed' AND status <> 'suppressed' ${orgFilter}
  `;
  for (const s of seeds) {
    gaps.push({
      kind: 'seed_dimension',
      ref: s.id,
      label: s.label ?? '(unnamed)',
      observation_count: 0,
      challenge_vacuum_days: null,
      stakes: null,
      volatility: null,
      review_interval_days: null,
      overdue_days: 0,
      deficit: 1,
    });
  }

  // on a tie, the one least recently challenged first — canon never challenged (null) is first
  gaps.sort((a, b) =>
    b.deficit - a.deficit ||
    (b.challenge_vacuum_days ?? Infinity) - (a.challenge_vacuum_days ?? Infinity));
  return opts.limit ? gaps.slice(0, opts.limit) : gaps;
}

export interface PersistedCoverageGap extends Omit<CoverageGap, 'kind'> {
  kind: 'canon_parent' | 'dimension';
  id: string;
  first_detected_at: number;
  last_seen_at: number;
  last_serviced_at: number | null;
  times_serviced: number;
}

/** first_detected_at and the service record stay as they are on rescan (age accumulates) — update only the snapshot columns and delete rows absent from this scan. */
export async function recordCoverageGaps(
  sql: DB, opts: { org_id?: string; ts?: number; limit?: number } = {},
): Promise<number> {
  const ts = opts.ts ?? now();
  const gaps = await boundaryScan(sql, opts);
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql`AND org_id IS NULL`;
  // the table CHECK accepts only 'dimension' — write seed_dimension as that (change together with the schema)
  const tableKind = (k: CoverageGap['kind']) => (k === 'canon_parent' ? 'canon_parent' : 'dimension');

  // Update, then insert what is new: the unique index never matches a NULL org_id, so ON CONFLICT made a new row for an
  // org-less scan every time and the age and service record started over. Scans of one org run one at a time.
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`coverage_gaps|${opts.org_id ?? ''}`}))`;
    for (const g of gaps) {
      const kind = tableKind(g.kind);
      const updated = await tx`
        UPDATE coverage_gaps SET
          label = ${g.label}, observation_count = ${g.observation_count},
          deficit = ${g.deficit}, stakes = ${g.stakes}, volatility = ${g.volatility},
          challenge_vacuum_days = ${g.challenge_vacuum_days},
          review_interval_days = ${g.review_interval_days}, overdue_days = ${g.overdue_days},
          last_seen_at = ${ts}, updated_at = ${ts}
         WHERE kind = ${kind} AND ref = ${g.ref} ${orgFilter}
        RETURNING id`;
      if (updated.length > 0) continue;
      await tx`
        INSERT INTO coverage_gaps
          (id, org_id, kind, ref, label, observation_count, deficit, stakes, volatility,
           challenge_vacuum_days, review_interval_days, overdue_days,
           first_detected_at, last_seen_at, last_serviced_at, times_serviced, created_at, updated_at)
        VALUES
          (${ulid(ts)}, ${opts.org_id ?? null}, ${kind}, ${g.ref}, ${g.label},
           ${g.observation_count}, ${g.deficit}, ${g.stakes}, ${g.volatility},
           ${g.challenge_vacuum_days}, ${g.review_interval_days}, ${g.overdue_days},
           ${ts}, ${ts}, NULL, 0, ${ts}, ${ts})
      `;
    }
    await tx`DELETE FROM coverage_gaps WHERE last_seen_at < ${ts} ${orgFilter}`;
  });
  return gaps.length;
}

export async function listCoverageGaps(
  sql: DB, opts: { org_id?: string } = {},
): Promise<PersistedCoverageGap[]> {
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``;
  const rows = await sql<Array<Record<string, unknown>>>`
    SELECT id, kind, ref, label, observation_count, deficit, stakes, volatility,
           challenge_vacuum_days, review_interval_days, overdue_days,
           first_detected_at, last_seen_at, last_serviced_at, times_serviced
      FROM coverage_gaps WHERE TRUE ${orgFilter}
     ORDER BY overdue_days DESC, deficit DESC
  `;
  return rows.map(r => ({
    id: r['id'] as string,
    kind: r['kind'] as PersistedCoverageGap['kind'],
    ref: r['ref'] as string,
    label: r['label'] as string,
    observation_count: Number(r['observation_count']),
    deficit: Number(r['deficit']),
    stakes: (r['stakes'] as string | null) ?? null,
    volatility: (r['volatility'] as string | null) ?? null,
    challenge_vacuum_days: r['challenge_vacuum_days'] == null ? null : Number(r['challenge_vacuum_days']),
    review_interval_days: r['review_interval_days'] == null ? null : Number(r['review_interval_days']),
    overdue_days: Number(r['overdue_days']),
    first_detected_at: Number(r['first_detected_at']),
    last_seen_at: Number(r['last_seen_at']),
    last_serviced_at: r['last_serviced_at'] == null ? null : Number(r['last_serviced_at']),
    times_serviced: Number(r['times_serviced']),
  }));
}

export async function markGapServiced(
  sql: DB, opts: { org_id?: string; kind: 'canon_parent' | 'dimension'; ref: string; ts?: number },
): Promise<boolean> {
  const ts = opts.ts ?? now();
  const orgMatch = opts.org_id ? sql`org_id = ${opts.org_id}` : sql`org_id IS NULL`;
  const rows = await sql<Array<{ id: string }>>`
    UPDATE coverage_gaps SET last_serviced_at = ${ts}, times_serviced = times_serviced + 1, updated_at = ${ts}
     WHERE ${orgMatch} AND kind = ${opts.kind} AND ref = ${opts.ref}
    RETURNING id
  `;
  return rows.length > 0;
}
