import type { DB } from './db.ts';
import { now } from './db.ts';
import { getAccessProvider, type AclSnapshot } from './access.ts';

export interface AccessChange {
  provider: string;
  resource_id: string;
  org_id: string | null;
  prev_observed_at: number;
  observed_at: number;
  lost: string[];
  gained: string[];
}

export interface Attribution {
  subject: string;
  agent_id: string;
  op: string;
  actor: string;
  ts: number;
}

export interface AccessRegression extends AccessChange {
  affected_agents: string[];
  attributed: Attribution[];
  unattributed: string[];
  memories_affected: number;
  sample_memory_ids: string[];
  remedy: string;
}

export interface DetectResult {
  regressions: AccessRegression[];
  blind: {
    single_snapshot: number;
    unreadable: Array<{ provider: string; resource_id: string; reason: 'unregistered' | 'no_subjects' }>;
    scanned_rows: number;
    compared_pairs: number;
    /** Number of changed pairs not compared because of the cap — if non-zero, reductions among them are not in the result. */
    not_scanned: number;
    truncated: boolean;
    max_rows: number;
  };
}

interface PairRow {
  provider: string; resource_id: string; org_id: string | null;
  snapshot: AclSnapshot; observed_at: string | number;
  prev_snapshot: AclSnapshot; prev_observed_at: string | number;
}

function subjectsOf(provider: string, snapshot: AclSnapshot): string[] | null {
  const p = getAccessProvider(provider);
  if (!p || !p.subjects) return null;
  return p.subjects(snapshot);
}

/** Observations are recorded only when someone reads (lazy), so a reduction on a resource nobody reads goes undetected — blind.single_snapshot reports that count. */
export async function detectAccessRegressions(
  sql: DB,
  opts: { org_id?: string; provider?: string; since?: number; max_rows?: number } = {},
): Promise<DetectResult> {
  const since = opts.since ?? 0;
  const cap = Math.max(1, Math.floor(opts.max_rows ?? 5000));
  const org = opts.org_id ?? null, prov = opts.provider ?? null;

  const groups = await sql<Array<{ provider: string; resource_id: string; org_id: string | null; in_window: number; before: number }>>`
    SELECT provider, resource_id, org_id,
           count(*) FILTER (WHERE observed_at >= ${since})::int AS in_window,
           count(*) FILTER (WHERE observed_at <  ${since})::int AS before
      FROM access_observations
     WHERE (${org}::text IS NULL OR org_id = ${org})
       AND (${prov}::text IS NULL OR provider = ${prov})
     GROUP BY provider, resource_id, org_id
    HAVING count(*) FILTER (WHERE observed_at >= ${since}) > 0
     ORDER BY provider, resource_id, org_id`;
  const unreadable: DetectResult['blind']['unreadable'] = [];
  const readable = new Set<string>();
  let singleSnapshot = 0, scanned = 0;
  for (const g of groups) {
    scanned += g.in_window;
    if (g.in_window + g.before < 2) { singleSnapshot++; continue; }
    const p = getAccessProvider(g.provider);
    if (!p || !p.subjects) {
      unreadable.push({ provider: g.provider, resource_id: g.resource_id, reason: p ? 'no_subjects' : 'unregistered' });
      continue;
    }
    readable.add(g.provider);
  }

  // The window (since) applies only to the outer condition — the window's first snapshot must also be compared with the snapshot just before the window, so a reduction at the boundary is not missed.
  // Order is (time, id) — pairs stay stable even when observations share a timestamp.
  const obs = () => sql`
      SELECT id, provider, resource_id, org_id, snapshot, observed_at,
             LAG(snapshot)    OVER w AS prev_snapshot,
             LAG(observed_at) OVER w AS prev_observed_at
        FROM access_observations
       WHERE (${org}::text IS NULL OR org_id = ${org})
         AND (${prov}::text IS NULL OR provider = ${prov})
         AND provider = ANY(${[...readable]}::text[])
      WINDOW w AS (PARTITION BY provider, resource_id, org_id ORDER BY observed_at, id)`;
  const changed = () => sql`observed_at >= ${since} AND prev_observed_at IS NOT NULL AND prev_snapshot IS DISTINCT FROM snapshot`;
  const got = readable.size ? await sql<PairRow[]>`
    WITH obs AS (${obs()})
    SELECT provider, resource_id, org_id, snapshot, observed_at, prev_snapshot, prev_observed_at
      FROM obs WHERE ${changed()}
     ORDER BY provider, resource_id, org_id, observed_at, id
     LIMIT ${cap + 1}` : [];
  const truncated = got.length > cap;
  let notScanned = 0;
  if (truncated) {
    const [n] = await sql<Array<{ n: number }>>`WITH obs AS (${obs()}) SELECT count(*)::int AS n FROM obs WHERE ${changed()}`;
    notScanned = Math.max(0, (n?.n ?? cap) - cap);
  }
  const compared = got.slice(0, cap);

  const regressions: AccessRegression[] = [];
  for (const r of compared) {
    const a = new Set(subjectsOf(r.provider, r.prev_snapshot) ?? []);
    const b = new Set(subjectsOf(r.provider, r.snapshot) ?? []);
    const lost = [...a].filter(s => !b.has(s));
    if (lost.length === 0) continue;                       // only reductions count (an expansion is not a risk)
    const gained = [...b].filter(s => !a.has(s));
    regressions.push(await enrich(sql, {
      provider: r.provider, resource_id: r.resource_id, org_id: r.org_id,
      prev_observed_at: Number(r.prev_observed_at), observed_at: Number(r.observed_at),
      lost, gained,
    }));
  }
  return {
    regressions,
    blind: {
      single_snapshot: singleSnapshot, unreadable,
      scanned_rows: scanned, compared_pairs: compared.length, not_scanned: notScanned, truncated, max_rows: cap,
    },
  };
}

export function blindLines(b: DetectResult['blind']): string[] {
  const out = [`blind spots: ${b.single_snapshot} resource(s) with a single snapshot cannot be compared`
    + (b.unreadable.length ? ` · ${b.unreadable.length} unreadable (${[...new Set(b.unreadable.map(u => u.reason))].join(',')})` : '')];
  out.push(`scanned ${b.scanned_rows} observation row(s) · compared ${b.compared_pairs} pair(s) that changed from the previous snapshot`);
  if (b.truncated) {
    out.push(`stopped at the limit of ${b.max_rows} pair(s) — ${b.not_scanned} changed pair(s) not compared (reductions among them are not in the list above · raise --max-rows)`);
  }
  return out;
}

async function enrich(sql: DB, c: AccessChange): Promise<AccessRegression> {
  // Revoked bindings are included — the revocation itself can cause a reduction.
  const bound = await sql<Array<{ agent_id: string; subject: string }>>`
    SELECT agent_id, subject FROM identity_bindings
     WHERE provider = ${c.provider} AND subject = ANY(${c.lost})`;
  // Rebinding leaves the old row revoked, so there can be several rows for the same (agent, subject) — without collecting into a Set the same attribution is reported once per row.
  const agentsBySubject = new Map<string, Set<string>>();
  for (const b of bound) {
    const set = agentsBySubject.get(b.subject) ?? new Set<string>();
    set.add(b.agent_id);
    agentsBySubject.set(b.subject, set);
  }
  const affected_agents = [...new Set(bound.map(b => b.agent_id))];

  // No attribution means 'not explained by our records', not 'a mistake' — keep this distinction clear.
  const attributed: Attribution[] = [];
  if (affected_agents.length > 0) {
    // The resident is looked up three ways — old rows without meta_json.agent_id are resolved through the binding of target_id, and some rows have an agent as target_id itself.
    // Checking only one silently yields 0 on old data.
    const decisions = await sql<Array<{
      op: string; actor: string; ts: string | number;
      meta_agent: string | null; target_id: string; bound_agent: string | null;
    }>>`
      SELECT DISTINCT a.op, a.actor, a.ts,
             a.meta_json ->> 'agent_id' AS meta_agent,
             a.target_id,
             b.agent_id AS bound_agent
        FROM audit_log a
        LEFT JOIN identity_bindings b ON b.id = a.target_id
       WHERE a.ts > ${c.prev_observed_at} AND a.ts <= ${c.observed_at}
         AND a.op IN ('IDENTITY_REVOKED', 'CREDENTIAL_REVOKED')
       ORDER BY a.ts, a.op, a.target_id`;
    for (const d of decisions) {
      const candidates = new Set([d.meta_agent, d.bound_agent, d.target_id].filter((x): x is string => !!x));
      for (const [subject, agents] of agentsBySubject) {
        for (const agent of agents) {
          if (candidates.has(agent)) {
            attributed.push({ subject, agent_id: agent, op: d.op, actor: d.actor, ts: Number(d.ts) });
          }
        }
      }
    }
  }
  const explained = new Set(attributed.map(a => a.subject));
  const unattributed = c.lost.filter(s => !explained.has(s));

  // The count comes from COUNT — counting the rows of the example query (LIMIT) would stop at the cap.
  const [cnt] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM memory_perms p JOIN memories m ON m.id = p.memory_id
     WHERE p.source_resources_json @> ${sql.json([c.resource_id] as never)}
       AND m.invalid_at IS NULL
       AND (${c.org_id ?? null}::text IS NULL OR m.org_id = ${c.org_id ?? null})`;
  const sample = (cnt?.n ?? 0) === 0 ? [] : await sql<Array<{ id: string }>>`
    SELECT m.id FROM memory_perms p JOIN memories m ON m.id = p.memory_id
     WHERE p.source_resources_json @> ${sql.json([c.resource_id] as never)}
       AND m.invalid_at IS NULL
       AND (${c.org_id ?? null}::text IS NULL OR m.org_id = ${c.org_id ?? null})
     ORDER BY m.id
     LIMIT 5`;

  return {
    ...c, affected_agents, attributed, unattributed,
    memories_affected: cnt?.n ?? 0, sample_memory_ids: sample.map(h => h.id),
    remedy: unattributed.length === 0
      ? 'explained by an internal decision - no action needed'
      : `restore ${unattributed.join(', ')}'s access to ${c.resource_id} in ${c.provider},`
        + ' or, if the removal was intended, record it inside the organization (for example, revoke the resident binding)',
  };
}

export function summarize(r: AccessRegression): string {
  const when = new Date(r.observed_at).toISOString().slice(0, 16).replace('T', ' ');
  const who = r.unattributed.length > 0 ? r.unattributed.join(', ') : '(all explained)';
  const residents = r.affected_agents.length > 0 ? ` · residents ${r.affected_agents.join(',')}` : '';
  return `${when}  ${r.resource_id}  lost=${who}${residents} · memories ${r.memories_affected}`;
}

export async function observationStaleness(
  sql: DB, opts: { org_id?: string; ts?: number } = {},
): Promise<Array<{ provider: string; resource_id: string; age_ms: number }>> {
  const t = opts.ts ?? now();
  const rows = await sql<Array<{ provider: string; resource_id: string; latest: string | number }>>`
    SELECT provider, resource_id, MAX(observed_at) AS latest
      FROM access_observations
     WHERE (${opts.org_id ?? null}::text IS NULL OR org_id = ${opts.org_id ?? null})
     GROUP BY provider, resource_id
     ORDER BY latest ASC, provider, resource_id`;
  return rows.map(r => ({ provider: r.provider, resource_id: r.resource_id, age_ms: t - Number(r.latest) }));
}
