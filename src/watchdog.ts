import type { DB } from './db.ts';
import { now } from './db.ts';
import type { EscalationPolicy } from './attention.ts';

/** Repeating alerts every tick even for old failures is noise → look only at failures within the recent window. */
export const DEFAULT_FAILED_WINDOW_MS = 3_600_000;
/** If running stays longer than this, suspect a dead worker or infinite loop (a normal job ends quickly). */
export const DEFAULT_STUCK_MS = 600_000;

export function escalationLevel(age_ms: number, policy: EscalationPolicy): number {
  if (age_ms < policy.remind_after_ms) return 0;
  if (policy.repeat_every_ms <= 0) return Math.min(policy.max_level, 1);
  const extra = Math.floor((age_ms - policy.remind_after_ms) / policy.repeat_every_ms);
  return Math.min(policy.max_level, 1 + extra);
}

export function slaViolated(age_ms: number, approval_timeout_ms: number): boolean {
  return approval_timeout_ms > 0 && age_ms > approval_timeout_ms;
}

export interface FailedJob { id: string; kind: string; error: string | null; finished_at: number | null; }
export interface StuckJob { id: string; kind: string; started_at: number | null; }
export interface WatchdogFinding { failed: FailedJob[]; stuck: StuckJob[]; }

export interface ScanOpts { window_ms?: number; stuck_ms?: number; ts?: number; }

/** A job's organization comes from several places — the org_id column, the org_id and user_id in the payload (user_id is the tenant id), and for a payload without a tenant, the meeting or message it points to.
 *  If any one is missing, that job's failure shows up in no organization's alert. */
function jobTenantSql(sql: DB, org_id: string) {
  return sql`(j.org_id = ${org_id}
    OR j.payload->>'org_id' = ${org_id}
    OR j.payload->>'user_id' = ${org_id}
    OR (j.org_id IS NULL AND j.payload->>'meeting_id' IS NOT NULL
        AND EXISTS (SELECT 1 FROM meetings m WHERE m.id = j.payload->>'meeting_id' AND m.org_id = ${org_id}))
    OR (j.org_id IS NULL AND j.payload->>'message_id' IS NOT NULL
        AND EXISTS (SELECT 1 FROM messages ms WHERE ms.id = j.payload->>'message_id' AND ms.org_id = ${org_id})))`;
}

/** Rows where jobTenantSql cannot be true for any organization — change the two together. */
function jobUnattributedSql(sql: DB) {
  return sql`(j.org_id IS NULL
    AND COALESCE(j.payload->>'org_id', '') = '' AND COALESCE(j.payload->>'user_id', '') = ''
    AND NOT EXISTS (SELECT 1 FROM meetings m WHERE m.id = j.payload->>'meeting_id')
    AND NOT EXISTS (SELECT 1 FROM messages ms WHERE ms.id = j.payload->>'message_id' AND ms.org_id IS NOT NULL))`;
}

const rowsToFailed = (rows: Array<{ id: string; kind: string; error: string | null; finished_at: string | number | null }>): FailedJob[] =>
  rows.map(r => ({ id: r.id, kind: r.kind, error: r.error, finished_at: r.finished_at == null ? null : Number(r.finished_at) }));
const rowsToStuck = (rows: Array<{ id: string; kind: string; started_at: string | number | null }>): StuckJob[] =>
  rows.map(r => ({ id: r.id, kind: r.kind, started_at: r.started_at == null ? null : Number(r.started_at) }));

async function scanStuck(sql: DB, where: ReturnType<typeof jobTenantSql>, ts: number, stuckMs: number): Promise<StuckJob[]> {
  return rowsToStuck(await sql<Array<{ id: string; kind: string; started_at: string | number | null }>>`
    SELECT j.id, j.kind, j.started_at
      FROM jobs j
     WHERE j.state = 'running' AND ${where} AND j.started_at < ${ts - stuckMs}
     ORDER BY j.started_at ASC, j.id ASC`);
}

/** For alerts, so only failures inside the recent window are seen — a caller asking for "failures not yet resolved" uses scanUnresolvedFailures, which has no window. */
export async function scanForFailures(sql: DB, org_id: string, opts: ScanOpts = {}): Promise<WatchdogFinding> {
  const ts = opts.ts ?? now();
  const windowMs = opts.window_ms ?? DEFAULT_FAILED_WINDOW_MS;
  const stuckMs = opts.stuck_ms ?? DEFAULT_STUCK_MS;
  const failed = rowsToFailed(await sql<Array<{ id: string; kind: string; error: string | null; finished_at: string | number | null }>>`
    SELECT j.id, j.kind, j.error, j.finished_at
      FROM jobs j
     WHERE j.state = 'failed' AND ${jobTenantSql(sql, org_id)}
       AND j.finished_at >= ${ts - windowMs}
     ORDER BY j.finished_at DESC, j.id DESC`);
  const stuck = await scanStuck(sql, jobTenantSql(sql, org_id), ts, stuckMs);
  return { failed, stuck };
}

function supersededSql(sql: DB) {
  return sql`EXISTS (SELECT 1 FROM jobs d
     WHERE d.kind = j.kind AND d.payload = j.payload AND d.state = 'done'
       AND (d.created_at > j.created_at OR (d.created_at = j.created_at AND d.id > j.id)))`;
}

/** Looks without a window — it is the grounds for the attention WATCHDOG item to stay open, and with a window an unresolved failure would close as "resolved" once the window passed. */
export async function scanUnresolvedFailures(sql: DB, org_id: string, opts: { stuck_ms?: number; ts?: number } = {}): Promise<WatchdogFinding> {
  const ts = opts.ts ?? now();
  const stuckMs = opts.stuck_ms ?? DEFAULT_STUCK_MS;
  const failed = rowsToFailed(await sql<Array<{ id: string; kind: string; error: string | null; finished_at: string | number | null }>>`
    SELECT j.id, j.kind, j.error, j.finished_at
      FROM jobs j
     WHERE j.state = 'failed' AND ${jobTenantSql(sql, org_id)} AND NOT ${supersededSql(sql)}
     ORDER BY j.finished_at DESC NULLS LAST, j.id DESC`);
  const stuck = await scanStuck(sql, jobTenantSql(sql, org_id), ts, stuckMs);
  return { failed, stuck };
}

/** Jobs that show up in no organization's alert, so an operator surface shows them separately. window_ms omitted is the default window, null means all without a window. */
export async function scanUnattributedFailures(
  sql: DB, opts: { window_ms?: number | null; stuck_ms?: number; ts?: number } = {},
): Promise<WatchdogFinding> {
  const ts = opts.ts ?? now();
  const windowMs = opts.window_ms === undefined ? DEFAULT_FAILED_WINDOW_MS : opts.window_ms;
  const stuckMs = opts.stuck_ms ?? DEFAULT_STUCK_MS;
  const failed = rowsToFailed(await sql<Array<{ id: string; kind: string; error: string | null; finished_at: string | number | null }>>`
    SELECT j.id, j.kind, j.error, j.finished_at
      FROM jobs j
     WHERE j.state = 'failed' AND ${jobUnattributedSql(sql)}
       ${windowMs === null ? sql`` : sql`AND j.finished_at >= ${ts - windowMs}`}
     ORDER BY j.finished_at DESC NULLS LAST, j.id DESC`);
  const stuck = await scanStuck(sql, jobUnattributedSql(sql), ts, stuckMs);
  return { failed, stuck };
}

export interface DeadlockedMeeting { id: string; topic: string; deadline: number | null; }

export async function scanForMeetingDeadlocks(sql: DB, org_id: string, opts: { ts?: number; grace_ms?: number } = {}): Promise<DeadlockedMeeting[]> {
  const ts = opts.ts ?? now();
  const grace = opts.grace_ms ?? 0;
  return sql<DeadlockedMeeting[]>`
    SELECT id, topic, deadline
    FROM meetings
    WHERE org_id = ${org_id} AND state = 'in_session'
      AND deadline IS NOT NULL AND deadline < ${ts - grace}
    ORDER BY deadline ASC
  `;
}

export interface StrandedApproval {
  incident_id: string; intent_id: string; resolution_id: string;
  resolution: string; first_seen: number; age_ms: number;
}

/** An incident being processed as consumed is in neither the open queue nor the closed one — it would be quietly stranded if approval never comes, so find it separately and only show it (approval is not forced). */
export async function scanStrandedApprovals(sql: DB, org_id: string, opts: { ts?: number } = {}): Promise<StrandedApproval[]> {
  const ts = opts.ts ?? now();
  const rows = await sql<Array<{ incident_id: string; intent_id: string; resolution_id: string; resolution: string; first_seen: string }>>`
    SELECT ai.id AS incident_id, ai.ref_id AS intent_id, ai.first_seen,
           rd.id AS resolution_id, rd.resolution
      FROM attention_items ai
      JOIN resolution_decisions rd
        ON rd.intent_id = ai.ref_id AND rd.org_id = ai.org_id
     WHERE ai.org_id = ${org_id}
       AND ai.type = 'REALITY_TXN' AND ai.consumer = 'processing' AND ai.state = 'consumed'
       AND rd.status = 'pending' AND rd.resolution IN ('reconcile','inverse')
     ORDER BY ai.first_seen ASC
  `;
  return rows.map(r => ({
    incident_id: r.incident_id, intent_id: r.intent_id, resolution_id: r.resolution_id,
    resolution: r.resolution, first_seen: Number(r.first_seen), age_ms: ts - Number(r.first_seen),
  }));
}
