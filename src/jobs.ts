import { assertUnsealed } from './seal.ts';
import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { countedWindow, type ListWindow } from './list-window.ts';
import type {
  JobKind,
  JobRow,
  JobState,
  JobTrigger,
  RunJobsResult,
} from './types.ts';

export type JobHandler = (sql: DB, payload: unknown) => void | Promise<void>;

const HANDLERS: Map<JobKind, JobHandler> = new Map();

export function registerHandler(kind: JobKind, handler: JobHandler): void {
  HANDLERS.set(kind, handler);
}

export function getHandler(kind: JobKind): JobHandler | undefined {
  return HANDLERS.get(kind);
}

export function clearHandlersForTest(): void { assertUnsealed('clearHandlersForTest');
  HANDLERS.clear();
}

export async function enqueueJob<K extends JobKind>(
  sql: DB,
  kind: K,
  payload: object,
  triggered_by: JobTrigger,
  opts: { org_id?: string | null } = {},
): Promise<{ id: string; created: boolean }> {
  const id = ulid();
  // The (columns, WHERE) of ON CONFLICT must match the schema's partial UNIQUE index exactly — otherwise no matching constraint is found and the INSERT fails.
  const jsonPayload = sql.json(payload as never);
  // The org_id column must be filled for per-organization aggregates and alerts to count this job (the connector runtime filters by the column).
  // opts.org_id is written to the column only — putting it in the payload would change the (kind, payload) duplicate prevention.
  const orgIdRaw = opts.org_id ?? (payload as { org_id?: unknown }).org_id;
  const orgId = typeof orgIdRaw === 'string' && orgIdRaw.length > 0 ? orgIdRaw : null;
  // The job that blocked the insert can finish before it is read back — then the slot is free and the insert is tried again.
  for (let attempt = 0; attempt < 3; attempt++) {
    const inserted = await sql<Array<{ id: string }>>`
      INSERT INTO jobs (id, kind, payload, state, triggered_by, created_at, org_id)
      VALUES (${id}, ${kind}, ${jsonPayload}, 'pending', ${triggered_by}, ${now()}, ${orgId})
      ON CONFLICT (kind, payload) WHERE state IN ('pending','running')
      DO NOTHING
      RETURNING id
    `;
    if (inserted.length > 0) return { id: inserted[0]!.id, created: true };

    const existing = await sql<Array<{ id: string }>>`
      SELECT id FROM jobs
      WHERE kind = ${kind} AND payload = ${sql.json(payload as never)}
        AND state IN ('pending','running')
      LIMIT 1
    `;
    const held = existing[0];
    // If the worker running the job that holds the slot stopped holding it, that job is closed and this request runs the work again —
    // instead of returning a dead row.
    if (held && (await reclaimAbandonedJobs(sql, { id: held.id })).length === 0) return { id: held.id, created: false };
  }
  throw new Error(`enqueueJob: the ${kind} job with this payload kept finishing as it was enqueued — try again`);
}

/**
 * How long a claimed job stays held without its worker renewing the hold. The worker renews it every third of that while the handler runs, so a
 * worker that stopped — killed at the job runner's time limit, crashed, restarted — lets go of it within this, and the job is closed as abandoned.
 */
export const JOB_LEASE_MS = 120_000;
export const ABANDONED_JOB_ERROR =
  'abandoned — the worker running it stopped before it finished (killed at its time limit, crashed or restarted); the next request for it runs it again';

/** When a running job's hold ends. A row claimed before holds were kept has no lease_until — its hold ends JOB_LEASE_MS after it started. */
function holdEndSql(sql: DB) {
  return sql`COALESCE(lease_until, COALESCE(started_at, created_at) + ${JOB_LEASE_MS})`;
}

/**
 * Close running jobs whose hold has ended — as failed, not back to pending: a job that always outlives the runner's time limit would otherwise take
 * the whole run every time. Closing frees its (kind, payload) slot, so the next request for the same work creates a new job.
 */
export async function reclaimAbandonedJobs(sql: DB, opts: { id?: string; ts?: number } = {}): Promise<string[]> {
  const t = opts.ts ?? now();
  const rows = await sql<Array<{ id: string }>>`
    UPDATE jobs SET state = 'failed', finished_at = ${t}, error = ${ABANDONED_JOB_ERROR}
     WHERE state = 'running' AND ${holdEndSql(sql)} < ${t}
       ${opts.id !== undefined ? sql`AND id = ${opts.id}` : sql``}
    RETURNING id`;
  return rows.map((r) => r.id);
}

/** The share the job runner gives turns to: an organization (or the tenant), a subject within it, and a job kind. */
export interface JobTurn { org: string; agent: string; kind: JobKind }
function turnOrgSql(sql: DB) {
  return sql`COALESCE(org_id, payload->>'org_id', payload->>'user_id', '')`;
}
function turnAgentSql(sql: DB) {
  return sql`COALESCE(payload->>'agent_id', '')`;
}

/** The shares that have pending jobs — in the order of each share's oldest pending job. */
export async function pendingJobTurns(sql: DB): Promise<JobTurn[]> {
  return sql<JobTurn[]>`
    SELECT ${turnOrgSql(sql)} AS org, ${turnAgentSql(sql)} AS agent, kind
      FROM jobs
     WHERE state = 'pending'
     GROUP BY 1, 2, 3
     ORDER BY min(created_at), min(id)`;
}

/**
 * Without a turn: the oldest pending job of the whole server — enqueue order is execution order, and within the same millisecond the id decides,
 * so ulid() must be monotonic within a millisecond. With a turn: the oldest pending job of that share.
 */
export async function claimNextJob(sql: DB, opts: { turn?: JobTurn; leaseMs?: number } = {}): Promise<JobRow | null> {
  const tNow = now();
  const turn = opts.turn;
  const rows = await sql<JobRow[]>`
    UPDATE jobs SET state = 'running', started_at = ${tNow}, lease_until = ${tNow + (opts.leaseMs ?? JOB_LEASE_MS)}
    WHERE id = (
      SELECT id FROM jobs
      WHERE state = 'pending'
        ${turn ? sql`AND kind = ${turn.kind} AND ${turnOrgSql(sql)} = ${turn.org} AND ${turnAgentSql(sql)} = ${turn.agent}` : sql``}
      ORDER BY created_at ASC, id ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    AND state = 'pending'
    RETURNING *
  `;
  return rows[0] ?? null;
}

export async function finishJob(sql: DB, id: string, error?: string): Promise<void> {
  const state: JobState = error ? 'failed' : 'done';
  await sql`
    UPDATE jobs SET state = ${state}, finished_at = ${now()}, error = ${error ?? null}
    WHERE id = ${id} AND state = 'running'
  `;
}

export interface ListJobsOpts {
  state?: JobState;
  kind?: JobKind;
  limit?: number;
}
export const JOBS_LIST_LIMIT = 100;
export const JOBS_LIST_ORDER = 'newest first';

function jobsWhere(sql: DB, opts: ListJobsOpts) {
  return sql`${opts.state ? sql`state = ${opts.state}` : sql`TRUE`}
      AND ${opts.kind  ? sql`kind = ${opts.kind}`   : sql`TRUE`}`;
}

export async function listJobs(sql: DB, opts: ListJobsOpts = {}): Promise<JobRow[]> {
  const limit = opts.limit ?? JOBS_LIST_LIMIT;
  return sql<JobRow[]>`
    SELECT * FROM jobs
    WHERE ${jobsWhere(sql, opts)}
    ORDER BY created_at DESC, id DESC
    LIMIT ${limit}
  `;
}

/** Count with the same condition as listJobs (jobsWhere) — so a truncated list is not read as 'none'. */
export async function countJobs(sql: DB, opts: Omit<ListJobsOpts, 'limit'> = {}): Promise<number> {
  const [c] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM jobs WHERE ${jobsWhere(sql, opts)}`;
  return c?.n ?? 0;
}

export async function listJobsWindow(sql: DB, opts: ListJobsOpts = {}): Promise<{ rows: JobRow[]; window: ListWindow }> {
  const limit = opts.limit ?? JOBS_LIST_LIMIT;
  const rows = await listJobs(sql, { ...opts, limit });
  const total = rows.length < limit ? rows.length
    : await countJobs(sql, { ...(opts.state ? { state: opts.state } : {}), ...(opts.kind ? { kind: opts.kind } : {}) });
  return { rows, window: countedWindow(rows.length, total, limit, JOBS_LIST_ORDER) };
}

export interface RunJobsOpts {
  limit?: number;
  /** How long a claimed job stays held between renewals (default JOB_LEASE_MS). */
  leaseMs?: number;
}

type ClaimedOutcome = { ok: true } | { ok: false; error: string; reported: string };

/** Run a claimed job's handler and close the job. The hold is renewed while the handler runs — a worker that stops, stops renewing it. */
async function runClaimed(sql: DB, job: JobRow, leaseMs: number): Promise<ClaimedOutcome> {
  const handler = HANDLERS.get(job.kind);
  if (!handler) {
    const msg = `no handler registered for kind '${job.kind}'`;
    await finishJob(sql, job.id, msg);
    return { ok: false, error: msg, reported: 'no handler' };
  }
  const renew = setInterval(() => {
    sql`UPDATE jobs SET lease_until = ${now() + leaseMs} WHERE id = ${job.id} AND state = 'running'`
      .catch(() => { /* the next renewal, or the end of the hold, decides */ });
  }, Math.max(1, Math.floor(leaseMs / 3)));
  try {
    // postgres v3 parses JSONB automatically — job.payload is already an object
    await handler(sql, job.payload as unknown);
    await finishJob(sql, job.id);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await finishJob(sql, job.id, msg);
    return { ok: false, error: msg, reported: msg };
  } finally {
    clearInterval(renew);
  }
}

/**
 * Shares take turns. Each round takes the oldest pending job of every share that has one, the shares in the order of their oldest job — so one
 * organization's or subject's backlog holds back another's jobs by at most one job per share, not by the whole backlog. Within a share, the
 * oldest job goes first. Jobs whose worker stopped holding them are closed first.
 */
export async function runJobs(sql: DB, opts: RunJobsOpts = {}): Promise<RunJobsResult> {
  const limit = opts.limit ?? 100;
  const leaseMs = opts.leaseMs ?? JOB_LEASE_MS;
  const result: RunJobsResult = { claimed: 0, done: 0, failed: 0, errors: [] };
  await reclaimAbandonedJobs(sql);

  let round: JobTurn[] = [];
  let tookInRound = true;
  while (result.claimed < limit) {
    if (round.length === 0) {
      if (!tookInRound) break;   // a whole round found every share's jobs taken by another worker
      round = await pendingJobTurns(sql);
      if (round.length === 0) break;
      tookInRound = false;
    }
    const job = await claimNextJob(sql, { turn: round.shift()!, leaseMs });
    if (!job) continue;
    tookInRound = true;
    result.claimed++;
    const out = await runClaimed(sql, job, leaseMs);
    if (out.ok) result.done++;
    else {
      result.failed++;
      result.errors.push({ job_id: job.id, kind: job.kind, error: out.reported });
    }
  }

  return result;
}

// Use this to run a job just enqueued — runJobs({ limit: 1 }) runs the oldest pending job (the first turn goes to the share that holds it).
export async function runJobById(sql: DB, id: string, opts: { leaseMs?: number } = {}): Promise<{ ran: boolean; state: JobState | null; error: string | null }> {
  const leaseMs = opts.leaseMs ?? JOB_LEASE_MS;
  const t = now();
  const [job] = await sql<JobRow[]>`
    UPDATE jobs SET state = 'running', started_at = ${t}, lease_until = ${t + leaseMs}
     WHERE id = ${id} AND state = 'pending'
    RETURNING *`;
  if (!job) {
    const [cur] = await sql<Array<{ state: JobState; error: string | null }>>`SELECT state, error FROM jobs WHERE id = ${id}`;
    return { ran: false, state: cur?.state ?? null, error: cur?.error ?? null };
  }
  const out = await runClaimed(sql, job, leaseMs);
  return out.ok ? { ran: true, state: 'done', error: null } : { ran: true, state: 'failed', error: out.error };
}
