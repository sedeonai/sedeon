import type { DB } from './db.ts';

export interface ChairProfile {
  chair: string;
  domain: string | null;
  meetings: number;
  completion_rate: number;
  false_close_rate: number;
  deadlock_rate: number;
  decisions: number;
  rollback_rate: number | null;  // null if no meeting wrote down a decision and closed (not measured) — different from 0 (none overturned)
  breadth: number;
  latency_ms: number;
  starvation_rate: number;
}

const GOOD_OUTCOME = new Set(['decided', 'findings_captured', 'escalated']);

/** Returned as a vector, not merged into one score — merged, a chair who closes quickly, does not challenge and avoids hard agenda items gets a high score. */
export async function computeChairProfile(
  sql: DB, chair: string, opts?: { org_id?: string; domain?: string },
): Promise<ChairProfile> {
  const domain = opts?.domain ?? null;
  const org = opts?.org_id;
  const mrows = await sql<Array<{ id: string; outcome: string | null; created_at: number | string; closed_at: number | string | null }>>`
    SELECT id, outcome, created_at, closed_at FROM meetings
    WHERE chair = ${chair} AND state = 'closed'
      ${domain ? sql`AND kind = ${domain}` : sql``}
      ${org ? sql`AND org_id = ${org}` : sql``}`;
  const n = mrows.length;
  if (n === 0) {
    return { chair, domain, meetings: 0, completion_rate: 0, false_close_rate: 0, deadlock_rate: 0, decisions: 0, rollback_rate: null, breadth: 0, latency_ms: 0, starvation_rate: 0 };
  }
  const ids = mrows.map((m) => m.id);
  const good = mrows.filter((m) => m.outcome != null && GOOD_OUTCOME.has(m.outcome)).length;
  const dropped = mrows.filter((m) => m.outcome === 'dropped').length;
  const lats = mrows.filter((m) => m.closed_at != null).map((m) => Number(m.closed_at) - Number(m.created_at));
  const latency_ms = lats.length ? lats.reduce((a, b) => a + b, 0) / lats.length : 0;

  const dl = await sql<Array<{ c: number }>>`SELECT count(DISTINCT target_id)::int AS c FROM audit_log
    WHERE op = 'MEETING_DEADLOCK' AND target_id = ANY(${ids})`;
  const deadlock = Number(dl[0]?.c ?? 0);

  const st = await sql<Array<{ c: number }>>`SELECT count(DISTINCT target_id)::int AS c FROM audit_log
    WHERE op = 'MEETING_STARVED' AND target_id = ANY(${ids})`;
  const starvation = Number(st[0]?.c ?? 0);

  const br = await sql<Array<{ avg: number | null }>>`SELECT avg(s)::float AS avg FROM (
    SELECT meeting_id, count(DISTINCT from_agent) AS s FROM messages WHERE meeting_id = ANY(${ids}) GROUP BY meeting_id) t`;
  const breadth = Number(br[0]?.avg ?? 0);

  // A meeting does not create canon (decision ≠ adoption), so measure by the decision the meeting wrote (meeting_decisions) — replacement also fills invalid_at, so if invalid_at or uncanon_at is after the decision, it was overturned.
  const dec = await sql<Array<{ n: number; undone: number }>>`
    SELECT count(*)::int AS n,
           count(*) FILTER (WHERE EXISTS (
             SELECT 1 FROM jsonb_array_elements_text(md.decision_refs) AS r(mem_id) JOIN memories mem ON mem.id = r.mem_id
              WHERE COALESCE(mem.invalid_at, 0) > md.created_at
                 OR (COALESCE(mem.meta_json->>'uncanon_at', '') ~ '^[0-9]+$' AND (mem.meta_json->>'uncanon_at')::bigint > md.created_at)
           ))::int AS undone
      FROM meeting_decisions md
     WHERE md.meeting_id = ANY(${ids}) AND jsonb_typeof(md.decision_refs) = 'array' AND jsonb_array_length(md.decision_refs) > 0`;
  const decisions = Number(dec[0]?.n ?? 0);
  const rollback_rate = decisions > 0 ? Number(dec[0]!.undone) / decisions : null;

  return {
    chair, domain, meetings: n,
    completion_rate: good / n,
    false_close_rate: dropped / n,
    deadlock_rate: deadlock / n,
    decisions, rollback_rate, breadth, latency_ms,
    starvation_rate: starvation / n,
  };
}
