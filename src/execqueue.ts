import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { audit } from './perms.ts';
import { remember } from './memory.ts';
import { markGapServiced } from './boundary.ts';
import { assertPurpose, type ExecutionPurpose } from './execution.ts';
import { resolveCommissioningNode } from './okr.ts';
import { getAgentRelevantObjectives } from './routing.ts';
import { finishExecution, type ResourceAmount } from './resource-consumption.ts';
import { assertKnownCurrency } from './currency.ts';
import { taskHeldSql, findHold, holdMessage } from './stop-cords.ts';
import { countedWindow, windowNote, type ListWindow } from './list-window.ts';

// Change the execution_tasks status CHECK in the schema together with OPEN_TASK_STATUSES · CLOSED_TASK_STATUSES below — a status added to only one side is described as another status or refused by input validation.
export type ExecutionTaskStatus = 'pending' | 'claimed' | 'submitted' | 'done' | 'expired' | 'cancelled';

export interface TaskRequirements {
  domain?: string | null;         // specialty tag — if given, shown only to residents of that field during SPECIALIST_RESERVE_MS
  required_caps?: string[];
  required_tools?: string[];
  required_acl?: string[];
}

export interface EnqueueTaskInput extends TaskRequirements {
  org_id?: string;
  kind: string;
  ref: string;
  label?: string;
  context?: string;
  producer?: string;
  lane?: 'explore' | 'exploit';
  mode?: string;
  slot?: number;                  // fan-out independent replica
  objective_id?: string;
  execution_purpose?: ExecutionPurpose;
  commissioning_node_id?: string;
}

export interface ExecutionTaskRow {
  id: string; org_id: string | null; kind: string; ref: string; label: string | null;
  context: string | null; producer: string | null; domain: string | null;
  required_caps: string[]; required_tools: string[]; required_acl: string[];
  lane: string | null; mode: string | null; slot: number;
  status: ExecutionTaskStatus; claimed_by: string | null; claimed_at: number | null;
  submitted_by: string | null; submitted_at: number | null;
  reject_reason: string | null; reject_count: number;
  objective_id: string | null; execution_purpose: string | null;
  commissioning_node_id: string | null;
  created_at?: number;
}

export interface WorkerGrants {
  agent_id?: string;
  org_id?: string;
  caps?: string[];
  tools?: string[];
  acl?: string[];
  domains?: string[];
}

export const SPECIALIST_RESERVE_MS = 15 * 60 * 1000;
export const CLAIM_TIMEOUT_MS = 60 * 60 * 1000;

export interface PriorTask { id: string; status: ExecutionTaskStatus; claimed_by: string | null; created_at: number }
export interface PriorClosedCounts { done: number; expired: number; cancelled: number }

export async function enqueueTask(sql: DB, item: EnqueueTaskInput, ts: number = now(), created_audit?: Record<string, unknown>): Promise<{ id: string; created: boolean; prior_closed?: PriorTask; prior_closed_counts?: PriorClosedCounts; prior_done?: PriorTask }> {
  assertPurpose(item.execution_purpose);
  const slot = item.slot ?? 0;
  // If a live (pending · claimed · submitted) task of the same kind exists, do not create a new one — re-inserting every cycle leaves just one.
  // Finished tasks do not block, since some work recurs — instead report it with prior_closed; whether to redo it is decided by the creator.
  const existing = await sql<Array<{ id: string }>>`
    SELECT id FROM execution_tasks
     WHERE ${item.org_id ?? null}::text IS NOT DISTINCT FROM org_id
       AND ref = ${item.ref} AND COALESCE(mode, '') = ${item.mode ?? ''} AND slot = ${slot}
       AND status IN ('pending','claimed','submitted') LIMIT 1`;
  if (existing.length > 0) return { id: existing[0]!.id, created: false };
  // Giving only the latest one hides the done before it — give the count per status together with the latest done (finished tasks of the same ref are few, so no cap).
  const priors = await sql<Array<PriorTask & { created_at: string | number }>>`
    SELECT id, status, claimed_by, created_at FROM execution_tasks
     WHERE ${item.org_id ?? null}::text IS NOT DISTINCT FROM org_id
       AND ref = ${item.ref} AND COALESCE(mode, '') = ${item.mode ?? ''} AND slot = ${slot}
       AND status IN ('done','expired','cancelled') ORDER BY created_at DESC, id DESC`;
  const prior = priors[0];
  const priorDone = priors.find(p => p.status === 'done');
  const priorCounts: PriorClosedCounts = { done: 0, expired: 0, cancelled: 0 };
  for (const p of priors) if (p.status === 'done' || p.status === 'expired' || p.status === 'cancelled') priorCounts[p.status]++;
  const asPrior = (p: PriorTask & { created_at: string | number }): PriorTask => ({ id: p.id, status: p.status, claimed_by: p.claimed_by, created_at: Number(p.created_at) });
  const id = ulid(ts);
  const commissioning = item.commissioning_node_id ?? await resolveCommissioningNode(sql, item.objective_id);
  await sql`
    INSERT INTO execution_tasks
      (id, org_id, kind, ref, label, context, producer, domain,
       required_caps, required_tools, required_acl, lane, mode, slot,
       objective_id, execution_purpose, commissioning_node_id,
       status, created_at, updated_at)
    VALUES
      (${id}, ${item.org_id ?? null}, ${item.kind}, ${item.ref}, ${item.label ?? null}, ${item.context ?? null},
       ${item.producer ?? null}, ${item.domain ?? null},
       ${item.required_caps ?? []}, ${item.required_tools ?? []}, ${item.required_acl ?? []},
       ${item.lane ?? null}, ${item.mode ?? null}, ${slot},
       ${item.objective_id ?? null}, ${item.execution_purpose ?? null}, ${commissioning},
       'pending', ${ts}, ${ts})`;
  await audit(sql, { actor: item.producer ?? 'system:queue', op: 'TASK_CREATED', target_kind: 'execution_task', target_id: id, ts,
    ...(item.org_id ? { org_id: item.org_id } : {}),
    meta: { ref: item.ref, kind: item.kind, ...(item.mode ? { mode: item.mode } : {}), producer: item.producer ?? null,
      ...(prior ? { prior_closed: prior.id, prior_closed_counts: priorCounts } : {}), ...(created_audit ?? {}) } });
  { const { safeTaskNotice, notifyTaskCreated } = await import('./task-notify.ts'); await safeTaskNotice(sql, 'created', () => notifyTaskCreated(sql, id, ts)); }
  return { id, created: true, ...(prior ? {
    prior_closed: asPrior(prior), prior_closed_counts: priorCounts,
    ...(priorDone && priorDone.id !== prior.id ? { prior_done: asPrior(priorDone) } : {}),
  } : {}) };
}

// claim · detail · mine · the acceptance queue share this one predicate — a task that was claimed must be readable everywhere.
// With an organization given, global (org NULL) tasks are excluded too; without it, no filtering. qualified=false is for FROM execution_tasks with no alias.
function taskOrgScope(sql: DB, org_id: string | null | undefined, qualified = true) {
  if (!org_id) return sql`TRUE`;
  return qualified ? sql`t.org_id = ${org_id}` : sql`org_id = ${org_id}`;
}

// list and claim share this one predicate — what is seen = what can be claimed.
// An 'incapable' report is filtered by reading task_incapable_reports, not the status column — it is hidden only from the resident that reported and stays visible to other residents.
function visibleWhere(sql: DB, w: WorkerGrants, reserveCutoff: number) {
  const caps = w.caps ?? [], tools = w.tools ?? [], acl = w.acl ?? [], domains = w.domains ?? [];
  const orgClause = taskOrgScope(sql, w.org_id, false);
  return sql`
    ${orgClause}
    AND (domain IS NULL OR created_at <= ${reserveCutoff} OR domain = ANY(${domains}))
    AND required_caps  <@ ${caps}::text[]
    AND required_tools <@ ${tools}::text[]
    AND required_acl   <@ ${acl}::text[]
    ${w.agent_id ? sql`AND NOT EXISTS (
      SELECT 1 FROM task_incapable_reports r
       WHERE r.task_id = execution_tasks.id AND r.agent_id = ${w.agent_id})` : sql``}`;
}

export const AVAILABLE_TASKS_LIMIT = 200;
export const AVAILABLE_ORDER_PLAIN = 'oldest first';
export const AVAILABLE_ORDER_RANKED = 'tasks of your objectives first, then your specialty domains, then oldest first';

export interface AvailableCursor { rank_key: number; created_at: number; id: string }

interface AvailablePage { rows: ExecutionTaskRow[]; total: number; from_cursor: number; more: boolean; cursor: AvailableCursor | null; limit: number; ranked: boolean }

// Rank in SQL before LIMIT, with weights the same as rankTasks in routing.ts — ranking after cutting would keep relevant tasks beyond the cap out of both the list and claim-next.
// The inner window function is the total count, the outer one is the count after the cursor — window functions are computed after WHERE and before LIMIT.
async function availablePage(
  sql: DB, worker: WorkerGrants,
  opts: { ts?: number; limit?: number; rank_for_agent?: string; relevant?: readonly string[]; after?: AvailableCursor },
): Promise<AvailablePage> {
  const ts = opts.ts ?? now();
  const reserveCutoff = ts - SPECIALIST_RESERVE_MS;
  const limit = opts.limit ?? AVAILABLE_TASKS_LIMIT;
  const ranked = !!opts.rank_for_agent;
  const rel: string[] = ranked ? [...(opts.relevant ?? await getAgentRelevantObjectives(sql, opts.rank_for_agent!))] : [];
  const doms: string[] = ranked ? [...(worker.domains ?? [])] : [];
  const after = opts.after;
  const rows = await sql<Array<ExecutionTaskRow & { created_at: string | number; rank_key: number; total_n: string | number; from_cursor_n: string | number }>>`
    SELECT c.*, count(*) OVER () AS from_cursor_n FROM (
      SELECT id, org_id, kind, ref, label, context, producer, domain,
             required_caps, required_tools, required_acl, lane, mode, slot,
             status, claimed_by, claimed_at, submitted_by, submitted_at, reject_reason, reject_count,
             objective_id, execution_purpose, commissioning_node_id, created_at,
             (CASE WHEN objective_id = ANY(${rel}::text[]) THEN 0 ELSE 2 END
              + CASE WHEN domain = ANY(${doms}::text[]) THEN 0 ELSE 1 END) AS rank_key,
             count(*) OVER () AS total_n
        FROM execution_tasks
       WHERE status = 'pending' AND ${visibleWhere(sql, worker, reserveCutoff)}
         AND NOT ${taskHeldSql(sql, ts)}
    ) c
     WHERE ${after ? sql`(c.rank_key, c.created_at, c.id) > (${after.rank_key}, ${after.created_at}, ${after.id})` : sql`TRUE`}
     ORDER BY c.rank_key ASC, c.created_at ASC, c.id ASC
     LIMIT ${limit + 1}`;
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  // If nothing is left after the cursor, the window function cannot give the total — count separately with the same conditions.
  const total = rows.length ? Number(rows[0]!.total_n)
    : after ? ((await sql<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM execution_tasks
         WHERE status = 'pending' AND ${visibleWhere(sql, worker, reserveCutoff)} AND NOT ${taskHeldSql(sql, ts)}`)[0]?.n ?? 0)
    : 0;
  return {
    rows: page.map(({ rank_key: _r, total_n: _n, from_cursor_n: _f, ...r }) => ({ ...r, created_at: Number(r.created_at) })),
    total, from_cursor: rows.length ? Number(rows[0]!.from_cursor_n) : 0, more,
    cursor: last ? { rank_key: Number(last.rank_key), created_at: Number(last.created_at), id: last.id } : null,
    limit, ranked,
  };
}

export function encodeAvailableCursor(c: AvailableCursor): string { return `${c.rank_key}.${c.created_at}.${c.id}`; }
export function decodeAvailableCursor(s: string): AvailableCursor {
  const [r, c, ...rest] = s.split('.');
  const id = rest.join('.');
  if (!/^[0-3]$/.test(r ?? '') || !/^\d+$/.test(c ?? '') || !id) throw new Error(`invalid cursor "${s}" — pass the next_cursor value from the previous page`);
  return { rank_key: Number(r), created_at: Number(c), id };
}

export async function listAvailableTasks(
  sql: DB, worker: WorkerGrants = {}, opts: { ts?: number; limit?: number; rank_for_agent?: string } = {},
): Promise<ExecutionTaskRow[]> {
  return (await availablePage(sql, worker, opts)).rows;
}

// after is the next_cursor of the previous page — the order must match, so pass rank_for_agent · domains the same.
// The window counts from this page to the end — using the total on a cursor page would count what earlier pages showed, making 'all shown' on the last page false.
export async function listAvailableTasksWindow(
  sql: DB, worker: WorkerGrants = {}, opts: { ts?: number; limit?: number; rank_for_agent?: string; after?: string } = {},
): Promise<{ rows: ExecutionTaskRow[]; window: ListWindow; next_cursor: string | null; total_all: number; note: string }> {
  const { after, ...rest } = opts;
  const p = await availablePage(sql, worker, { ...rest, ...(after ? { after: decodeAvailableCursor(after) } : {}) });
  const order = p.ranked ? AVAILABLE_ORDER_RANKED : AVAILABLE_ORDER_PLAIN;
  const window = countedWindow(p.rows.length, after ? p.from_cursor : p.total, p.limit, order);
  const next_cursor = p.more && p.cursor ? encodeAvailableCursor(p.cursor) : null;
  const note = windowNote(window, after ? `claimable tasks after the cursor, of ${p.total} in all` : 'claimable tasks',
    next_cursor ? `pass after:"${next_cursor}" for the next ${p.limit}` : undefined);
  return { rows: p.rows, window, next_cursor, total_all: p.total, note };
}

/** The source of truth for the claim-eligibility capabilities — if any one is held the claim path opens, and copying it by hand makes 'who can claim' diverge per call site. */
export const CLAIM_CAPS = ['exploration:respond', 'probe:respond', 'task:claim'] as const;

/** The audit copy of a delivered output is cut at this length; the truncation note in taskStateDetail reads the same value. */
const AUDIT_OUTPUT_CAP = 500;

// Keep created_before in the same query — filtering at the call site could split eligibility and age onto different time bases.
// With ids given, no cap — if the set to judge were cut, a cut task would silently drop out as 'no resident to claim it'.
export async function claimableTaskIds(
  sql: DB, worker: WorkerGrants = {},
  opts: { ts?: number; created_before?: number; limit?: number; ids?: readonly string[] } = {},
): Promise<string[]> {
  const ts = opts.ts ?? now();
  const reserveCutoff = ts - SPECIALIST_RESERVE_MS;
  const before = opts.created_before ?? ts;
  const rows = await sql<Array<{ id: string }>>`
    SELECT id FROM execution_tasks
     WHERE status = 'pending' AND created_at <= ${before}
       ${opts.ids ? sql`AND id = ANY(${[...opts.ids]}::text[])` : sql``}
       AND ${visibleWhere(sql, worker, reserveCutoff)}
       AND NOT ${taskHeldSql(sql, ts)}
     ORDER BY created_at ASC, id ASC ${opts.ids ? sql`` : sql`LIMIT ${opts.limit ?? 500}`}`;
  return rows.map((r) => r.id);
}

/** Put the pending guard and the canSee predicate in one UPDATE — eligibility and status are seen together at the moment of claiming, so the loser of a race gets null. */
export async function claimTask(
  sql: DB, opts: { id: string; worker_id: string; grants?: WorkerGrants; ts?: number },
): Promise<ExecutionTaskRow | null> {
  const ts = opts.ts ?? now();
  const reserveCutoff = ts - SPECIALIST_RESERVE_MS;
  const rows = await sql<ExecutionTaskRow[]>`
    UPDATE execution_tasks
       SET status = 'claimed', claimed_by = ${opts.worker_id}, claimed_at = ${ts}, updated_at = ${ts}
     WHERE id = ${opts.id} AND status = 'pending'
       AND ${visibleWhere(sql, opts.grants ?? {}, reserveCutoff)}
       AND NOT ${taskHeldSql(sql, ts)}
    RETURNING id, org_id, kind, ref, label, context, producer, domain,
              required_caps, required_tools, required_acl, lane, mode, slot,
              status, claimed_by, claimed_at, submitted_by, submitted_at, reject_reason, reject_count,
              objective_id, execution_purpose, commissioning_node_id`;
  const task = rows[0];
  if (!task) return null;
  // Set only when empty — an explicit or already-set value does not follow when the owner changes.
  if (task.commissioning_node_id == null) {
    const node = await resolveCommissioningNode(sql, task.objective_id, { actingAgent: opts.worker_id, trustDomain: task.org_id });
    if (node) {
      await sql`UPDATE execution_tasks SET commissioning_node_id = ${node}, updated_at = ${ts} WHERE id = ${task.id}`;
      task.commissioning_node_id = node;
    }
  }
  return task;
}

// Do not lump failures into one — mixing 'already finished · I am holding it' with 'not eligible' makes the reader misdiagnose finished work as a permission problem.
export type ClaimFailure = 'not_found' | 'already_done' | 'already_submitted' | 'already_cancelled' | 'already_yours' | 'lost_race' | 'not_visible' | 'held';

// State only the current state and do not tell what to do next — prescriptions go stale and recommend the wrong answer, and a negative sentence does not prevent the next misunderstanding.
// REST · MCP use the sentences in this one place.
export const CLAIM_REASON_DETAIL: Record<ClaimFailure, string> = {
  not_found: 'no task with this id exists in this org.',
  already_done: 'this task\'s lifecycle is over (status=done or expired); claim succeeds only on a pending task. Its result is recorded on the task.',
  already_submitted: 'this task has been submitted and is awaiting an acceptance decision (status=submitted); claim succeeds only on a pending task. It returns to claimed, held by the agent who submitted it, if the acceptance decision is rework.',
  already_cancelled: 'this task was withdrawn (status=cancelled); claim succeeds only on a pending task, and a withdrawn task does not return to pending.',
  already_yours: 'you already hold this task (status=claimed, claimed_by=you); claim succeeds only on a pending task.',
  lost_race: 'another agent holds this task (status=claimed by that agent); claim succeeds only on a pending task. It returns to pending if that agent rejects it or the claim goes stale.',
  not_visible: 'this task is pending, but your caps / tools / domain do not satisfy its requirements.',
  held: 'this task is pending, but a stop cord tied to an urgent report holds it; claim does not succeed while the hold is active. The hold ends when the cord is released or expires.',
};

export interface ClaimAttempt {
  task: ExecutionTaskRow | null; reason?: ClaimFailure; claimed_by?: string | null; detail?: string;
  cancelled_by?: string | null; cancel_reason?: string | null; cancelled_at?: number | null;
}

const iso = (t: number): string => new Date(t).toISOString();

export async function claimTaskDetailed(
  sql: DB, opts: { id: string; worker_id: string; grants?: WorkerGrants; ts?: number },
): Promise<ClaimAttempt> {
  const task = await claimTask(sql, opts);
  if (task) return { task };
  const fail = (reason: ClaimFailure, extra: Partial<ClaimAttempt> = {}): ClaimAttempt => ({ task: null, reason, detail: CLAIM_REASON_DETAIL[reason], ...extra });
  // The lookup that separates the reason uses the same organization scope as claim — so another organization's task existence · status · holder · withdrawal reason does not leak through the reason (indistinguishable from a missing row).
  const [row] = await sql<Array<{ status: ExecutionTaskStatus; claimed_by: string | null; cancelled_by: string | null; cancel_reason: string | null; cancelled_at: string | number | null }>>`
    SELECT status, claimed_by, cancelled_by, cancel_reason, cancelled_at FROM execution_tasks
     WHERE id = ${opts.id} AND ${taskOrgScope(sql, opts.grants?.org_id, false)}`;
  if (!row) return fail('not_found');
  if (row.status === 'done' || row.status === 'expired') return fail('already_done', { claimed_by: row.claimed_by });
  if (row.status === 'submitted') return fail('already_submitted', { claimed_by: row.claimed_by });
  if (row.status === 'claimed') return fail(row.claimed_by === opts.worker_id ? 'already_yours' : 'lost_race', { claimed_by: row.claimed_by });
  if (row.status === 'cancelled') {
    const at = row.cancelled_at == null ? null : Number(row.cancelled_at);
    return fail('already_cancelled', {
      detail: `${CLAIM_REASON_DETAIL.already_cancelled} Withdrawn by ${row.cancelled_by ?? 'unknown'}${at != null ? ` at ${iso(at)}` : ''}${row.cancel_reason ? ` — reason: ${row.cancel_reason}` : ''}.`,
      cancelled_by: row.cancelled_by, cancel_reason: row.cancel_reason, cancelled_at: at,
    });
  }
  if (await findHold(sql, { kind: 'task', id: opts.id, ...(opts.ts != null ? { t: opts.ts } : {}) })) return fail('held');
  return fail('not_visible');
}

export interface MyTaskRow {
  id: string; org_id: string; kind: string; ref: string; label: string | null;
  domain: string | null; lane: string | null; mode: string | null;
  status: ExecutionTaskStatus; claimed_by: string | null; producer: string | null;
  submitted_by: string | null; submitted_at: number | null;
  acceptance_decision: 'accepted' | 'rework' | null;
  acceptance_note: string | null; acceptance_quotes?: string[] | null; acceptance_keep?: string | null; acceptance_by: string | null; acceptance_at: number | null;
  acceptance_self: boolean | null;
  context: string | null;
  submitted_output: string | null;
  objective_id: string | null; reject_reason: string | null; reject_count: number; created_at: number;
  reclaimed_from_you?: { at: number; timeout_ms: number | null };
}

export const OPEN_TASK_STATUSES = ['pending', 'claimed', 'submitted'] as const;
export const CLOSED_TASK_STATUSES = ['done', 'expired', 'cancelled'] as const;
export const TASK_STATUSES: readonly ExecutionTaskStatus[] = [...OPEN_TASK_STATUSES, ...CLOSED_TASK_STATUSES];
export const isTaskStatus = (s: string): s is ExecutionTaskStatus => (TASK_STATUSES as readonly string[]).includes(s);
export function assertTaskStatus(s: string): asserts s is ExecutionTaskStatus {
  if (!isTaskStatus(s)) throw new Error(`unknown task status "${s}" — valid statuses: ${TASK_STATUSES.join(', ')}`);
}
export const MY_OPEN_ORDER = 'newest created first; when capped, the oldest open tasks are the ones kept';
export const MY_CLOSED_ORDER = 'newest created first';
export const MY_TASKS_OPEN_LIMIT = 500;

/** A reclaim overwrites claimed_by with NULL so the previous holder remains only in the audit — so read from the audit (alias rc). */
function latestReclaimSql(sql: DB) {
  return sql`LEFT JOIN LATERAL (
    SELECT ts AS reclaimed_at, meta_json->>'prev_claimed_by' AS reclaimed_prev, meta_json->>'timeout_ms' AS reclaim_timeout_ms
      FROM audit_log
     WHERE target_kind = 'execution_task' AND target_id = t.id AND op = 'TASK_RECLAIMED'
     ORDER BY ts DESC, id DESC LIMIT 1) rc ON TRUE`;
}

// The first parenthesis is a pre-filter narrowing the reclaim audit to the actor ('system:reclaim' — the same string as in reclaimStaleTasks) index, and the second is the judgement 'previous holder of the most recent reclaim = me'.
// Use only inside queries that use aliases t · rc.
function myTaskWhere(sql: DB, actor: string) {
  return sql`(t.claimed_by = ${actor} OR t.producer = ${actor} OR t.submitted_by = ${actor}
      OR t.id IN (SELECT target_id FROM audit_log WHERE actor = 'system:reclaim' AND op = 'TASK_RECLAIMED'
                     AND target_kind = 'execution_task' AND meta_json->>'prev_claimed_by' = ${actor}))
    AND (t.claimed_by = ${actor} OR t.producer = ${actor} OR t.submitted_by = ${actor} OR rc.reclaimed_prev = ${actor})`;
}

type MyTaskSql = MyTaskRow & { created_at: string | number; reject_count: string | number; submitted_at: string | number | null; acceptance_at: string | number | null;
  reclaimed_at: string | number | null; reclaimed_prev: string | null; reclaim_timeout_ms: string | null };

/** keep is the side kept when the cap is hit and the returned order is always newest created first — so ORDER BY appears twice, inside and outside. */
async function queryMyTasks(
  sql: DB, opts: { actor: string; org_id?: string; status?: string; statuses?: readonly string[]; limit: number; keep: 'newest' | 'oldest' },
): Promise<MyTaskRow[]> {
  const statusFilter = opts.status ? sql`AND t.status = ${opts.status}`
    : opts.statuses ? sql`AND t.status = ANY(${opts.statuses as string[]})` : sql``;
  const rows = await sql<MyTaskSql[]>`
    SELECT * FROM (
      SELECT t.id, t.org_id, t.kind, t.ref, t.label, t.domain, t.lane, t.mode, t.status, t.claimed_by, t.producer,
             t.submitted_by, t.submitted_at, t.context, t.submitted_output,
             a.decision AS acceptance_decision, a.note AS acceptance_note, a.quotes AS acceptance_quotes, a.keep AS acceptance_keep,
             a.actor AS acceptance_by, a.created_at AS acceptance_at, a.self_accepted AS acceptance_self,
             t.objective_id, t.reject_reason, t.reject_count, t.created_at,
             rc.reclaimed_at, rc.reclaimed_prev, rc.reclaim_timeout_ms
        FROM execution_tasks t
        LEFT JOIN LATERAL (
          SELECT decision, note, quotes, keep, actor, created_at, self_accepted FROM task_acceptances
           WHERE task_id = t.id ORDER BY created_at DESC, id DESC LIMIT 1
        ) a ON TRUE
        ${latestReclaimSql(sql)}
       WHERE ${myTaskWhere(sql, opts.actor)} AND ${taskOrgScope(sql, opts.org_id)} ${statusFilter}
       ORDER BY ${opts.keep === 'oldest' ? sql`t.created_at ASC, t.id ASC` : sql`t.created_at DESC, t.id DESC`}
       LIMIT ${opts.limit}
    ) x
     ORDER BY x.created_at DESC, x.id DESC`;
  return rows.map(({ reclaimed_at, reclaimed_prev, reclaim_timeout_ms, ...r }) => ({
    ...r, created_at: Number(r.created_at), reject_count: Number(r.reject_count),
    submitted_at: r.submitted_at == null ? null : Number(r.submitted_at),
    acceptance_at: r.acceptance_at == null ? null : Number(r.acceptance_at),
    ...(reclaimed_prev === opts.actor && r.claimed_by !== opts.actor && reclaimed_at != null
      ? { reclaimed_from_you: { at: Number(reclaimed_at), timeout_ms: reclaim_timeout_ms == null ? null : Number(reclaim_timeout_ms) } } : {}),
  }));
}

async function countMyTasks(sql: DB, opts: { actor: string; org_id?: string; statuses: readonly string[] }): Promise<number> {
  const [c] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM execution_tasks t ${latestReclaimSql(sql)}
     WHERE ${myTaskWhere(sql, opts.actor)} AND ${taskOrgScope(sql, opts.org_id)} AND t.status = ANY(${opts.statuses as string[]})`;
  return c?.n ?? 0;
}

export async function listMyTasks(
  sql: DB, opts: { actor: string; org_id?: string; status?: ExecutionTaskStatus; statuses?: readonly string[]; limit?: number },
): Promise<MyTaskRow[]> {
  return queryMyTasks(sql, { ...opts, limit: opts.limit ?? 100, keep: 'newest' });
}

export async function listMyTasksWindow(
  sql: DB, opts: { actor: string; org_id?: string; status?: ExecutionTaskStatus; limit?: number },
): Promise<{ rows: MyTaskRow[]; window: ListWindow }> {
  if (opts.status !== undefined) assertTaskStatus(opts.status);
  const limit = opts.limit ?? 100;
  const rows = await queryMyTasks(sql, { ...opts, limit, keep: 'newest' });
  const total = rows.length < limit ? rows.length
    : await countMyTasks(sql, { actor: opts.actor, ...(opts.org_id ? { org_id: opts.org_id } : {}), statuses: opts.status ? [opts.status] : TASK_STATUSES });
  return { rows, window: countedWindow(rows.length, total, limit, MY_CLOSED_ORDER) };
}

export const TASKS_RAW_LIMIT = 500;
export async function listTasksWindow(
  sql: DB, opts: { org_id?: string; status?: string; limit?: number; offset?: number } = {},
): Promise<{ rows: Array<Record<string, unknown>>; window: ListWindow; offset: number; total_all: number; note: string }> {
  if (opts.status !== undefined) assertTaskStatus(opts.status);
  const limit = Math.max(0, opts.limit ?? TASKS_RAW_LIMIT);
  const offset = Math.max(0, opts.offset ?? 0);
  const statusFilter = opts.status ? sql`AND t.status = ${opts.status}` : sql``;
  const rows = await sql<Array<Record<string, unknown>>>`
    SELECT t.id, t.org_id, t.kind, t.ref, t.label, t.domain, t.lane, t.mode, t.status, t.claimed_by, t.producer, t.submitted_by, t.submitted_at,
           t.objective_id, t.reject_reason, t.reject_count, t.created_at
      FROM execution_tasks t
     WHERE ${taskOrgScope(sql, opts.org_id)} ${statusFilter}
     ORDER BY t.created_at DESC, t.id DESC LIMIT ${limit} OFFSET ${offset}`;
  const [c] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM execution_tasks t WHERE ${taskOrgScope(sql, opts.org_id)} ${statusFilter}`;
  const total = c?.n ?? 0;
  // The window counts from offset — using the total would count earlier pages too, making 'all shown' on the last page false.
  const window = countedWindow(rows.length, Math.max(0, total - offset), limit, MY_CLOSED_ORDER);
  const note = windowNote(window, offset ? `tasks after the first ${offset}, of ${total} in all` : 'tasks',
    window.more ? `pass offset=${offset + rows.length} for the next page` : undefined);
  return { rows, window, offset, total_all: total, note };
}

export interface TaskDetail {
  id: string; org_id: string | null; kind: string; ref: string; label: string | null; context: string | null;
  domain: string | null; lane: string | null; mode: string | null; status: string;
  producer: string | null; claimed_by: string | null; claimed_at: number | null;
  submitted_by: string | null; submitted_at: number | null; submitted_output: string | null;
  objective_id: string | null; objective_ref: string | null; objective_title: string | null;
  reject_reason: string | null; reject_count: number; created_at: number;
  cancelled_at: number | null; cancelled_by: string | null; cancel_reason: string | null;
  acceptances: Array<{ decision: string; actor: string; note: string | null; self_accepted: boolean | null; created_at: number }>;
  incapable_reports: Array<{ agent_id: string; reason: string; reported_capability: string | null; created_at: number }>;
  observations: TaskObservationEntry[];
  observations_latest_submission: number;
}

export interface TaskObservationEntry {
  id: string; content: string; ts: number; round: number | null; latest_submission: boolean;
  source_ref: string | null; observation_type: string | null;
}

// Use only inside queries that use aliases e(events) · t(execution_tasks) — the acceptance queue · detail · quote check use this one predicate to tell which round to judge now.
// For a row with no submission_ts mark, the one recorded after the last rework verdict is the latest round.
function latestRoundObs(sql: DB) {
  return sql`e.kind = 'observation' AND e.meta_json->>'execution_task_id' = t.id
    AND CASE WHEN e.meta_json->>'submission_ts' IS NOT NULL
             THEN (e.meta_json->>'submission_ts')::bigint = t.submitted_at
             ELSE e.ts > COALESCE((SELECT max(ra.created_at) FROM task_acceptances ra WHERE ra.task_id = t.id AND ra.decision = 'rework'), -1)
        END`;
}

export async function getTaskDetail(sql: DB, opts: { id: string; org_id?: string }): Promise<TaskDetail | null> {
  const [t] = await sql<Array<Record<string, unknown>>>`
    SELECT t.id, t.org_id, t.kind, t.ref, t.label, t.context, t.domain, t.lane, t.mode, t.status, t.producer, t.claimed_by, t.claimed_at,
           t.submitted_by, t.submitted_at, t.submitted_output, t.objective_id, o.objective_ref, o.title AS objective_title,
           t.reject_reason, t.reject_count, t.created_at, t.cancelled_at, t.cancelled_by, t.cancel_reason
      FROM execution_tasks t LEFT JOIN objectives o ON o.id = t.objective_id
     WHERE t.id = ${opts.id} AND ${taskOrgScope(sql, opts.org_id)}`;
  if (!t) return null;
  const acc = await sql<Array<{ decision: string; actor: string; note: string | null; self_accepted: boolean | null; created_at: string; quotes: string[] | null; keep: string | null }>>`
    SELECT decision, actor, note, self_accepted, created_at, quotes, keep FROM task_acceptances WHERE task_id = ${opts.id} ORDER BY created_at, id`;
  const inc = await sql<Array<{ agent_id: string; reason: string; reported_capability: string | null; created_at: string }>>`
    SELECT agent_id, reason, reported_capability, created_at FROM task_incapable_reports WHERE task_id = ${opts.id} ORDER BY created_at, id`;
  const obs = await sql<Array<{ id: string; content: string; ts: string | number; round: string | null; latest: boolean; source_ref: string | null; observation_type: string | null }>>`
    SELECT e.id, e.content, e.ts, e.meta_json->>'submission_round' AS round, COALESCE((${latestRoundObs(sql)}), false) AS latest,
           e.meta_json->>'source_ref' AS source_ref, e.meta_json->>'observation_type' AS observation_type
      FROM execution_tasks t
      JOIN events e ON e.kind = 'observation' AND e.meta_json->>'execution_task_id' = t.id
     WHERE t.id = ${opts.id}
     ORDER BY e.ts ASC, e.id ASC`;
  const n = (v: unknown): number | null => (v == null ? null : Number(v));
  const observations: TaskObservationEntry[] = obs.map(o => ({ id: o.id, content: o.content, ts: Number(o.ts), round: o.round == null ? null : Number(o.round),
    latest_submission: o.latest === true, source_ref: o.source_ref, observation_type: o.observation_type }));
  return {
    ...(t as unknown as TaskDetail),
    claimed_at: n(t['claimed_at']), submitted_at: n(t['submitted_at']), created_at: Number(t['created_at']),
    cancelled_at: n(t['cancelled_at']), reject_count: Number(t['reject_count'] ?? 0),
    acceptances: acc.map(({ quotes, keep, ...a }) => ({ ...a, created_at: Number(a.created_at), ...(quotes?.length ? { quotes } : {}), ...(keep ? { keep } : {}) })),
    incapable_reports: inc.map(r => ({ ...r, created_at: Number(r.created_at) })),
    observations,
    observations_latest_submission: observations.filter(o => o.latest_submission).length,
  };
}

/** The list carries only the length, not the body (the full text is task.get) — if an open task came back by rework, only the start of that note is carried for 'why did it come back'. */
export function taskSummary(r: Record<string, unknown>, opts: { contextPreview?: number } = {}): Record<string, unknown> {
  const len = (v: unknown): number => (typeof v === 'string' ? v.length : 0);
  const clip = (v: unknown, n: number): string | undefined => {
    if (typeof v !== 'string' || !v) return undefined;
    return v.length > n ? `${v.slice(0, n)}…[${v.length - n} more chars — task.get]` : v;
  };
  const open = (OPEN_TASK_STATUSES as readonly string[]).includes(String(r['status']));
  const out: Record<string, unknown> = {
    id: r['id'], kind: r['kind'], ref: r['ref'] ?? null, label: r['label'], status: r['status'], objective_id: r['objective_id'] ?? null,
    producer: r['producer'], claimed_by: r['claimed_by'], submitted_by: r['submitted_by'] ?? null,
    created_at: r['created_at'], submitted_at: r['submitted_at'] ?? null,
  };
  if (r['acceptance_decision'] !== undefined) {
    Object.assign(out, { acceptance_decision: r['acceptance_decision'], acceptance_by: r['acceptance_by'], acceptance_at: r['acceptance_at'], acceptance_self: r['acceptance_self'] });
  }
  if (open && r['acceptance_decision'] === 'rework') {
    out['rework_note'] = clip(r['acceptance_note'], 300);
    // Quoted passages (quotes), unlike the note, are not truncated — the passage itself points to what to fix.
    if (Array.isArray(r['acceptance_quotes']) && (r['acceptance_quotes'] as unknown[]).length) out['rework_quotes'] = r['acceptance_quotes'];
    if (typeof r['acceptance_keep'] === 'string' && r['acceptance_keep']) out['rework_keep'] = r['acceptance_keep'];
  }
  if (r['reclaimed_from_you']) out['reclaimed_from_you'] = r['reclaimed_from_you'];
  if (opts.contextPreview) out['context_preview'] = clip(r['context'], opts.contextPreview);
  out['context_chars'] = len(r['context']);
  if (r['submitted_output'] !== undefined) out['output_chars'] = len(r['submitted_output']);
  return out;
}

// Do not put a work-target field on the task — a self-reported field is empty or wrong and becomes a new false absence. Instead search all the organization's tasks (closed ones too, with no cap).
// Compare by substring with case · whitespace folded (no LIKE wildcards) — always give ABOUT_NOTE too, so 0 results are not read as absence.
export const ABOUT_FIELDS = ['ref', 'label', 'context', 'submitted_output', 'acceptance_notes'] as const;
export const ABOUT_LIMIT = 20;
export const ABOUT_NOTE = 'Matching ignores case and spacing. 0 matches means this string does not appear in those fields of any task in this organization — a task that wrote the same work target differently is not found.';
export interface AboutMatch { id: string; status: string; ref: string; label: string | null; created_at: number; matched_in: string[] }
export interface AboutResult { about: string; matches: AboutMatch[]; omitted: number; searched: { tasks: number; fields: readonly string[] }; note: string }
export async function findTasksAbout(sql: DB, opts: { org_id?: string | null; about: string; limit?: number }): Promise<AboutResult> {
  const q = fold(opts.about);
  if (!q) throw new Error('about must contain some text — the work-target string to look for');
  const rows = await sql<Array<{ id: string; status: string; ref: string; label: string | null; context: string | null; submitted_output: string | null; created_at: string | number; notes: string | null }>>`
    SELECT t.id, t.status, t.ref, t.label, t.context, t.submitted_output, t.created_at,
           (SELECT string_agg(a.note, E'\n') FROM task_acceptances a WHERE a.task_id = t.id) AS notes
      FROM execution_tasks t
     WHERE ${opts.org_id ?? null}::text IS NOT DISTINCT FROM t.org_id
     ORDER BY t.created_at DESC, t.id DESC`;
  const hits: AboutMatch[] = [];
  for (const r of rows) {
    const fields: Record<(typeof ABOUT_FIELDS)[number], string | null> = { ref: r.ref, label: r.label, context: r.context, submitted_output: r.submitted_output, acceptance_notes: r.notes };
    const matched_in = ABOUT_FIELDS.filter(f => fields[f] && fold(fields[f]!).includes(q));
    if (matched_in.length) {
      const label = r.label && r.label.length > 80 ? `${r.label.slice(0, 80)}…` : r.label;
      hits.push({ id: r.id, status: r.status, ref: r.ref, label, created_at: Number(r.created_at), matched_in });
    }
  }
  const limit = opts.limit ?? ABOUT_LIMIT;
  return { about: opts.about, matches: hits.slice(0, limit), omitted: Math.max(0, hits.length - limit), searched: { tasks: rows.length, fields: ABOUT_FIELDS }, note: ABOUT_NOTE };
}

/** about is not stored, only kept in the audit — the audit tells null (not decided) from an empty array (decided: no target). */
export async function aboutForCreate(sql: DB, opts: { org_id?: string | null; about?: readonly string[] | null }): Promise<{ audit: Record<string, unknown>; response: Record<string, unknown> }> {
  if (opts.about == null) return { audit: { about: null }, response: {} };
  const targets = opts.about.map(a => a.trim()).filter(Boolean);
  if (!targets.length) return { audit: { about: [] }, response: {} };
  const found = [] as Array<{ about: string; matches: AboutMatch[]; omitted: number }>;
  for (const a of targets) { const r = await findTasksAbout(sql, { org_id: opts.org_id ?? null, about: a }); found.push({ about: a, matches: r.matches, omitted: r.omitted }); }
  return { audit: { about: targets, about_matches: [...new Set(found.flatMap(f => f.matches.map(m => m.id)))] },
           response: { about_matches: found, about_note: ABOUT_NOTE } };
}

export const isTaskIdShape = (s: string): boolean => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(s);

// The principle is not to truncate open tasks — when the safety cap is hit, keep the one that has waited longest (keeping the new ones would make stalled work vanish first).
export async function listMyTasksBounded(
  sql: DB, opts: { actor: string; org_id?: string; status?: string; closed_limit: number; open_limit?: number },
): Promise<{ rows: MyTaskRow[]; omitted_closed: number; omitted_open: number; open_total: number; closed_total: number; open_window: ListWindow; closed_window: ListWindow }> {
  if (opts.status !== undefined) assertTaskStatus(opts.status);
  const base = { actor: opts.actor, ...(opts.org_id ? { org_id: opts.org_id } : {}) };
  const closedLimit = Math.max(0, opts.closed_limit);
  const openLimit = Math.max(0, opts.open_limit ?? MY_TASKS_OPEN_LIMIT);
  const isOpen = (s: string): boolean => (OPEN_TASK_STATUSES as readonly string[]).includes(s);
  const openStatuses: readonly string[] = opts.status ? (isOpen(opts.status) ? [opts.status] : []) : OPEN_TASK_STATUSES;
  const closedStatuses: readonly string[] = opts.status ? (isOpen(opts.status) ? [] : [opts.status]) : CLOSED_TASK_STATUSES;
  const open = openStatuses.length && openLimit > 0 ? await queryMyTasks(sql, { ...base, statuses: openStatuses, limit: openLimit, keep: 'oldest' }) : [];
  const closed = closedStatuses.length && closedLimit > 0 ? await queryMyTasks(sql, { ...base, statuses: closedStatuses, limit: closedLimit, keep: 'newest' }) : [];
  // If fewer than the cap came, that is all — when counting, count with the same predicate (myTaskWhere).
  const openTotal = !openStatuses.length ? 0 : open.length < openLimit ? open.length : await countMyTasks(sql, { ...base, statuses: openStatuses });
  const closedTotal = !closedStatuses.length ? 0 : closed.length < closedLimit ? closed.length : await countMyTasks(sql, { ...base, statuses: closedStatuses });
  return {
    rows: [...open, ...closed],
    omitted_closed: Math.max(0, closedTotal - closed.length),
    omitted_open: Math.max(0, openTotal - open.length),
    open_total: openTotal, closed_total: closedTotal,
    open_window: countedWindow(open.length, openTotal, openLimit, MY_OPEN_ORDER),
    closed_window: countedWindow(closed.length, closedTotal, closedLimit, MY_CLOSED_ORDER),
  };
}

export async function claimNextForAgent(
  sql: DB, agent_id: string, grants: WorkerGrants = {}, opts: { ts?: number; limit?: number } = {},
): Promise<ExecutionTaskRow | null> {
  const relevant = [...await getAgentRelevantObjectives(sql, agent_id)];
  let after: AvailableCursor | undefined;
  for (;;) {
    const page = await availablePage(sql, grants, { ...opts, rank_for_agent: agent_id, relevant, ...(after ? { after } : {}) });
    for (const t of page.rows) {
      const claimed = await claimTask(sql, { id: t.id, worker_id: agent_id, grants, ...(opts.ts != null ? { ts: opts.ts } : {}) });
      if (claimed) return claimed;
    }
    if (!page.more || !page.cursor) return null;
    after = page.cursor;
  }
}

export interface TaskObservation { content: string; source_ref?: string; observation_type?: 'external_claim' | 'rumor' }

// The server confines the warrant — a worker's submission cannot claim direct_observation (only external_claim · rumor).
function stampWarrant(suggested: string | undefined): string {
  return suggested === 'rumor' ? 'rumor' : 'external_claim';
}

/** Observation records and gap servicing happen at submission, not acceptance — what a coverage gap asks is whether an observation exists, not whether it was accepted. */
export async function submitTask(
  sql: DB, opts: { id: string; agent_id: string; observations: TaskObservation[]; resources?: ResourceAmount[]; ts?: number },
): Promise<number | false> {
  const ts = opts.ts ?? now();
  const rows = await sql<ExecutionTaskRow[]>`SELECT * FROM execution_tasks WHERE id = ${opts.id}`;
  const task = rows[0];
  if (!task || task.status === 'done' || task.status === 'expired') return false;
  // A submission is the result of work I claimed, so holding the claim is a precondition — without the guard one could submit a result to a task one is not eligible to see.
  // Throw rather than return false — false becomes a 404 (missing or finished) at the caller and the cause is lost.
  if (task.status === 'submitted') {
    throw new Error(`task ${opts.id} is already submitted by ${task.submitted_by} and is awaiting an acceptance decision`
      + '; to submit again, the acceptor has to send it back with rework');
  }
  if (task.status !== 'claimed') {
    throw new Error(`task ${opts.id} is not claimed — claim it first (task.claim); you cannot deliver on a task you have not claimed`);
  }
  if (task.claimed_by !== opts.agent_id) {
    throw new Error(`task ${opts.id} is claimed by ${task.claimed_by} — you cannot deliver on a task someone else claimed`
      + '. If that agent gives it back (task.reject), you can claim it');
  }
  const hold = await findHold(sql, { kind: 'task', id: opts.id, t: ts });
  if (hold) throw new Error(holdMessage(hold));
  // Check currency before changing the state — throwing at charge time would leave the task already moved on, unable to be fixed and resubmitted.
  for (const r of opts.resources ?? []) assertKnownCurrency(r.currency);
  // The observation's submission_ts must equal this submission's submitted_at — latestRoundObs compares the two to tell which round to judge now.
  const [rw] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM task_acceptances WHERE task_id = ${opts.id} AND decision = 'rework'`;
  const round = (rw?.n ?? 0) + 1;
  for (const o of opts.observations) {
    await remember(sql, o.content, {
      user_id: task.org_id ?? 'root',
      ...(task.org_id ? { org_id: task.org_id } : {}),
      agent_id: opts.agent_id,
      kind: 'observation',
      meta: {
        ...(task.kind === 'canon_parent' ? { observe_parent: task.ref } : { dimension_ref: task.ref }),
        ...(o.source_ref ? { source_ref: o.source_ref } : {}),
        observation_type: stampWarrant(o.observation_type),
        execution_task_id: task.id,
        submission_ts: ts,
        submission_round: round,
      },
    });
  }
  await markGapServiced(sql, { ...(task.org_id ? { org_id: task.org_id } : {}), kind: task.kind === 'canon_parent' ? 'canon_parent' : 'dimension', ref: task.ref });
  await sql`UPDATE execution_tasks SET status = 'submitted', submitted_at = ${ts}, submitted_by = ${opts.agent_id}, updated_at = ${ts} WHERE id = ${opts.id}`;
  await audit(sql, { actor: opts.agent_id, op: 'TASK_SUBMITTED', target_kind: 'execution_task', target_id: opts.id, ts,
    ...(task.org_id ? { org_id: task.org_id } : {}),
    meta: {
      // Always the same value, but leave it in the same shape as deliverTask — if self_submitted is missing, the reader reads null as 'submitted without a claim'.
      was_claimed: true,
      claimed_by: task.claimed_by,
      self_submitted: true,
      observations: opts.observations.length,
      submission_round: round,
    },
  });
  // Without a cost-attribution node there is no budget to charge — silently skipping does no harm.
  if (opts.resources?.length && task.commissioning_node_id) {
    await finishExecution(sql, 'task', task.id, opts.resources, { reported_by: 'agent', contributor: opts.agent_id, ts });
  }
  { const { safeTaskNotice, notifyTaskSubmitted } = await import('./task-notify.ts'); await safeTaskNotice(sql, 'submitted', () => notifyTaskSubmitted(sql, opts.id, ts)); }
  return opts.observations.length;
}

export async function rejectTask(
  sql: DB, opts: { id: string; worker_id: string; reason: string; ts?: number },
): Promise<boolean> {
  const ts = opts.ts ?? now();
  const rows = await sql<Array<{ id: string; org_id: string | null }>>`
    UPDATE execution_tasks
       SET status = 'pending', claimed_by = NULL, claimed_at = NULL,
           reject_reason = ${opts.reason}, reject_count = reject_count + 1, updated_at = ${ts}
     WHERE id = ${opts.id} AND status = 'claimed' AND claimed_by = ${opts.worker_id}
    RETURNING id, org_id`;
  const r = rows[0];
  if (!r) return false;
  await audit(sql, { actor: opts.worker_id, op: 'TASK_REJECTED', target_kind: 'execution_task', target_id: opts.id, ts,
    ...(r.org_id ? { org_id: r.org_id } : {}), meta: { reason: opts.reason } });
  return true;
}

// Only pending is withdrawn, so the creator can clear their own task without a capability — nobody has claimed it yet, so no one else's labor is being thrown away (claimed is withdrawn after the claimer returns it with task.reject).
// Do not delete the row; keep cancelled and the reason — if 'why did it go away' vanishes, the same task gets created again.
export type CancelTaskFailure = 'not_found' | 'not_pending' | 'not_owner';
export async function cancelTask(
  sql: DB, opts: { id: string; actor: string; reason: string; canCancelAny?: boolean; org_id?: string | null; ts?: number },
): Promise<{ ok: boolean; reason?: CancelTaskFailure; producer?: string | null; status?: string }> {
  const ts = opts.ts ?? now();
  const [cur] = await sql<Array<{ status: string; producer: string | null; org_id: string | null }>>`
    SELECT status, producer, org_id FROM execution_tasks
     WHERE id = ${opts.id} AND (${opts.org_id ?? null}::text IS NULL OR org_id = ${opts.org_id ?? null})`;
  if (!cur) return { ok: false, reason: 'not_found' };
  if (cur.status !== 'pending') return { ok: false, reason: 'not_pending', status: cur.status, producer: cur.producer };
  if (!opts.canCancelAny && cur.producer !== opts.actor) {
    return { ok: false, reason: 'not_owner', producer: cur.producer };
  }
  const rows = await sql<Array<{ id: string }>>`
    UPDATE execution_tasks
       SET status = 'cancelled', cancelled_at = ${ts}, cancelled_by = ${opts.actor},
           cancel_reason = ${opts.reason}, updated_at = ${ts}
     WHERE id = ${opts.id} AND status = 'pending'
    RETURNING id`;
  if (!rows[0]) return { ok: false, reason: 'not_pending', producer: cur.producer };
  await audit(sql, { actor: opts.actor, op: 'TASK_CANCELLED', target_kind: 'execution_task', target_id: opts.id, ts,
    ...(cur.org_id ? { org_id: cur.org_id } : {}), meta: { reason: opts.reason, producer: cur.producer } });
  return { ok: true, producer: cur.producer };
}

// A different verb from reject (can't do it now · a runtime health signal) — it is a structural inability, so reject_count is not raised (raising it would miscount as a runtime problem).
// reported_capability is unverifiable free text, so it is neither promoted to required_tools nor used in the claim-eligibility computation.
export async function reportIncapable(
  sql: DB,
  opts: { id: string; worker_id: string; reason: string; reported_capability?: string; ts?: number },
): Promise<boolean> {
  const ts = opts.ts ?? now();
  const rows = await sql<Array<{ id: string; org_id: string | null; ref: string; label: string | null }>>`
    UPDATE execution_tasks
       SET status = 'pending', claimed_by = NULL, claimed_at = NULL, updated_at = ${ts}
     WHERE id = ${opts.id} AND status = 'claimed' AND claimed_by = ${opts.worker_id}
    RETURNING id, org_id, ref, label`;
  const r = rows[0];
  if (!r) return false;

  await sql`
    INSERT INTO task_incapable_reports (id, org_id, task_id, agent_id, reason, reported_capability, created_at)
    VALUES (${ulid()}, ${r.org_id}, ${opts.id}, ${opts.worker_id}, ${opts.reason},
            ${opts.reported_capability ?? null}, ${ts})`;

  await audit(sql, {
    actor: opts.worker_id, op: 'TASK_INCAPABLE', target_kind: 'execution_task', target_id: opts.id, ts,
    ...(r.org_id ? { org_id: r.org_id } : {}),
    meta: { reason: opts.reason, ...(opts.reported_capability ? { reported_capability: opts.reported_capability } : {}) },
  });

  // severity · confidence 0.5 are neutral values before measurement — they carry no meaning; grouping · thresholds are decided by Authority.
  if (r.org_id) {
    try {
      const { upsertAttentionItem } = await import('./attention.ts');
      await upsertAttentionItem(sql, r.org_id, {
        type: 'CAPABILITY_GAP', ref_kind: 'execution_task', ref_id: opts.id,
        severity: 0.5, confidence: 0.5,
        meta: { agent_id: opts.worker_id, reason: opts.reason, task_ref: r.ref, task_label: r.label,
                ...(opts.reported_capability ? { reported_capability: opts.reported_capability } : {}) },
      }, ts);
    } catch (e) {
      // The report is already recorded, so do not undo it — but the consumption path is broken, so do not pass over it silently.
      console.error(`[incapable] failed to add to attention (the report was recorded) task=${opts.id}: ${(e as Error).message}`);
    }
  }
  return true;
}

/** Whoever calls it, it goes only as far as submitted — so the resulting state of the same verb does not vary by caller. */
export async function deliverTask(
  sql: DB, opts: { id: string; worker_id: string; output?: string; resources?: ResourceAmount[]; ts?: number },
): Promise<boolean> {
  const ts = opts.ts ?? now();
  // Check currency before changing the state, and charge resources at submission, not acceptance, since they were actually used even if rejected.
  for (const r of opts.resources ?? []) assertKnownCurrency(r.currency);
  const hold = await findHold(sql, { kind: 'task', id: opts.id, t: ts });
  if (hold) throw new Error(holdMessage(hold));
  // pending is accepted too (submitted without a claim) — rather than narrowing it, leave was_claimed · self_submitted so the two can be told apart.
  // Take the previous state explicitly with a CTE — a same-table subquery inside RETURNING gives the old value only thanks to the statement snapshot, so reading it requires knowing MVCC.
  const rows = await sql<Array<{ id: string; org_id: string | null; claimed_by: string | null; prev_status: string; commissioning_node_id: string | null }>>`
    WITH prev AS (SELECT id, status, claimed_by FROM execution_tasks WHERE id = ${opts.id})
    UPDATE execution_tasks t SET status = 'submitted', submitted_at = ${ts}, submitted_by = ${opts.worker_id},
           submitted_output = ${opts.output ?? null}, updated_at = ${ts}
      FROM prev
     WHERE t.id = prev.id AND t.status IN ('pending','claimed')
    RETURNING t.id, t.org_id, prev.claimed_by AS claimed_by, prev.status AS prev_status, t.commissioning_node_id`;
  const r = rows[0];
  if (!r) return false;
  await audit(sql, { actor: opts.worker_id, op: 'TASK_SUBMITTED', target_kind: 'execution_task', target_id: opts.id, ts,
    ...(r.org_id ? { org_id: r.org_id } : {}),
    meta: {
      was_claimed: r.prev_status === 'claimed',
      claimed_by: r.claimed_by,
      // null = submitted without a claim (no record of labor).
      self_submitted: r.prev_status === 'claimed' ? r.claimed_by === opts.worker_id : null,
      ...(opts.output ? { output: opts.output.slice(0, AUDIT_OUTPUT_CAP) } : {}),
      ...(opts.resources?.length ? { resources: opts.resources.length } : {}),
    },
  });
  if (opts.resources?.length && r.commissioning_node_id) {
    await finishExecution(sql, 'task', r.id, opts.resources, { reported_by: 'agent', contributor: opts.worker_id, ts });
  }
  return true;
}

export type AcceptanceDecision = 'accepted' | 'rework';
export type AcceptFailure = 'not_found' | 'not_submitted' | 'quote_not_found';

function foldWithMap(text: string): { folded: string; map: number[] } {
  let folded = ''; const map: number[] = [];
  let inSpace = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (/\s/.test(ch)) { if (!inSpace && folded.length) { folded += ' '; map.push(i); } inSpace = true; continue; }
    inSpace = false;
    const low = ch.toLowerCase();
    for (const c of low) { folded += c; map.push(i); }
  }
  if (folded.endsWith(' ')) { folded = folded.slice(0, -1); map.pop(); }
  return { folded, map };
}
export const fold = (t: string): string => foldWithMap(t).folded;

export function nearestPassage(original: string, quote: string): string {
  const { folded, map } = foldWithMap(original);
  const q = fold(quote);
  if (!folded || !q) return '';
  const n = Math.min(q.length, folded.length);
  const grams = (s: string): Map<string, number> => { const m = new Map<string, number>(); for (let i = 0; i + 3 <= s.length; i++) { const g = s.slice(i, i + 3); m.set(g, (m.get(g) ?? 0) + 1); } return m; };
  const qg = grams(q);
  let best = 0, bestScore = -1;
  for (let start = 0; start + n <= folded.length; start++) {
    if (start > 0 && folded[start - 1] !== ' ' && start % 4 !== 0) continue;   // prefer word boundaries · bundle the cost on long raw text
    const w = grams(folded.slice(start, start + n));
    let score = 0;
    for (const [g, c] of w) score += Math.min(c, qg.get(g) ?? 0);
    if (score > bestScore) { bestScore = score; best = start; }
  }
  const from = map[best]!, to = map[Math.min(best + n, map.length) - 1]! + 1;
  return original.slice(from, to);
}

export function checkQuotes(original: string, quotes: readonly string[]): { quote: string; nearest: string } | null {
  const hay = fold(original);
  for (const qt of quotes) {
    if (!hay.includes(fold(qt))) return { quote: qt, nearest: nearestPassage(original, qt) };
  }
  return null;
}

/** Must be the same as the material the acceptance queue showed — otherwise a passage from text the acceptor never received (e.g. a rejected round) also passes the check. */
async function decisionMaterial(sql: DB, id: string, submitted_output: string | null): Promise<string> {
  if (submitted_output) return submitted_output;
  const [s] = await sql<Array<{ output: string | null }>>`
    SELECT meta_json->>'output' AS output FROM audit_log
     WHERE target_kind = 'execution_task' AND target_id = ${id} AND op = 'TASK_SUBMITTED'
     ORDER BY ts DESC, id DESC LIMIT 1`;
  if (s?.output) return s.output;
  const obs = await sql<Array<{ content: string }>>`
    SELECT e.content FROM execution_tasks t JOIN events e ON ${latestRoundObs(sql)}
     WHERE t.id = ${id} ORDER BY e.ts ASC, e.id ASC`;
  return obs.map(o => o.content).join('\n');
}

export function quoteNotFoundText(quote: string, nearest: string): string {
  return `not decided — this quote is not in the deliverable (matching ignores case and spacing): "${quote}". `
    + (nearest ? `The closest passage in the deliverable is: "${nearest}". ` : '')
    + 'Nothing was changed. Quote the deliverable\'s own words.';
}

// Only this function makes a task done — authority is decided by the surface's capability (task:complete), and self-acceptance of own output (self_accepted) is recorded, not blocked (blocking it would stop a one-person organization).
// rework returns it to claimed, held by the submitter, with no separate state, and stamps claimed_at again — if not, an old claim would be reclaimed as stale right away.
export async function acceptTask(
  sql: DB, opts: { id: string; actor: string; decision: AcceptanceDecision; note?: string; quotes?: string[]; keep?: string; ts?: number },
): Promise<{ ok: true; self_accepted: boolean; submitted_by: string | null } | { ok: false; reason: AcceptFailure; status?: ExecutionTaskStatus; quote?: string; nearest?: string }> {
  const ts = opts.ts ?? now();
  if (opts.decision === 'rework' && !opts.note?.trim()) {
    throw new Error('rework requires a note — sent back without saying what to fix, the submitter delivers the same thing again');
  }
  const quotes = (opts.quotes ?? []).map(q => q.trim()).filter(Boolean);
  const keep = opts.keep?.trim() || null;
  if (opts.decision !== 'rework' && (quotes.length || keep)) throw new Error('quotes and keep are for a rework decision — an accepted decision closes the task and has nothing to fix');
  const [before] = await sql<Array<{ status: ExecutionTaskStatus; org_id: string | null; submitted_by: string | null; submitted_output: string | null }>>`
    SELECT status, org_id, submitted_by, submitted_output FROM execution_tasks WHERE id = ${opts.id}`;
  if (!before) return { ok: false, reason: 'not_found' };
  if (before.status !== 'submitted') return { ok: false, reason: 'not_submitted', status: before.status };
  if (quotes.length) {
    const original = await decisionMaterial(sql, opts.id, before.submitted_output);
    const miss = checkQuotes(original, quotes);
    if (miss) return { ok: false, reason: 'quote_not_found', quote: miss.quote, nearest: miss.nearest };
  }
  const accepted = opts.decision === 'accepted';
  // CAS — if two acceptors judge at once only one passes (the race loser is re-read as not_submitted).
  const rows = accepted
    ? await sql<Array<{ id: string }>>`
        UPDATE execution_tasks SET status = 'done', done_at = ${ts}, updated_at = ${ts}
         WHERE id = ${opts.id} AND status = 'submitted' RETURNING id`
    // If there is no submitter it cannot return to claimed — a claimed with no holder can be neither claimed nor submitted by anyone, so send it back to the queue.
    : before.submitted_by
      ? await sql<Array<{ id: string }>>`
          UPDATE execution_tasks SET status = 'claimed', claimed_by = ${before.submitted_by},
                 claimed_at = ${ts}, updated_at = ${ts}
           WHERE id = ${opts.id} AND status = 'submitted' RETURNING id`
      : await sql<Array<{ id: string }>>`
          UPDATE execution_tasks SET status = 'pending', claimed_by = NULL, claimed_at = NULL, updated_at = ${ts}
           WHERE id = ${opts.id} AND status = 'submitted' RETURNING id`;
  if (!rows[0]) return { ok: false, reason: 'not_submitted', status: before.status };
  const self_accepted = before.submitted_by === opts.actor;
  await sql`
    INSERT INTO task_acceptances (id, org_id, task_id, decision, actor, submitted_by, self_accepted, note, quotes, keep, created_at)
    VALUES (${ulid(ts)}, ${before.org_id}, ${opts.id}, ${opts.decision}, ${opts.actor},
            ${before.submitted_by}, ${self_accepted}, ${opts.note ?? null}, ${quotes.length ? sql.json(quotes) : null}, ${keep}, ${ts})`;
  await audit(sql, { actor: opts.actor, op: accepted ? 'TASK_COMPLETED' : 'TASK_REWORK_REQUESTED',
    target_kind: 'execution_task', target_id: opts.id, ts,
    ...(before.org_id ? { org_id: before.org_id } : {}),
    // Leave self_completed only at acceptance — 'is the completer the same as the submitter' is decided only then, and the same name on the submit path would split the meaning.
    meta: { submitted_by: before.submitted_by, self_completed: self_accepted, decision: opts.decision,
      ...(opts.note ? { note: opts.note.slice(0, 500) } : {}),
      ...(quotes.length ? { quotes: quotes.length } : {}), ...(keep ? { keep: true } : {}) },
  });
  { const { safeTaskNotice, notifyTaskDecided } = await import('./task-notify.ts');
    await safeTaskNotice(sql, opts.decision, () => notifyTaskDecided(sql, opts.id, { decision: opts.decision, actor: opts.actor, note: opts.note ?? null, ts })); }
  return { ok: true, self_accepted, submitted_by: before.submitted_by };
}

export interface AwaitingAcceptanceRow {
  id: string; org_id: string | null; kind: string; ref: string; label: string | null; context: string | null;
  domain: string | null; lane: string | null; mode: string | null;
  producer: string | null; claimed_by: string | null; submitted_by: string | null;
  submitted_at: number | null; created_at: number;
  objective_id: string | null; objective_ref: string | null; objective_title: string | null;
  output: string | null;
  output_source: 'deliverable' | 'audit_copy' | null;
  output_truncated: boolean;
  observations: number;
  observation_excerpts: string[];
  observations_total: number;
  observation_excerpts_shown: number;
  observation_excerpts_omitted: number;
  observation_note: string | null;
  self_submitted: boolean | null;
  reject_count: number;
  prior: Array<{ decision: string; actor: string; note: string | null; created_at: number; quotes?: string[]; keep?: string }>;
}

// If OBSERVATION_EXCERPTS changes, change [1:3] in the listAwaitingAcceptance query too.
export const AWAITING_ACCEPTANCE_LIMIT = 100;
export const AWAITING_ACCEPTANCE_ORDER = 'oldest submission first';
export const OBSERVATION_EXCERPTS = 3;

export async function listAwaitingAcceptance(
  sql: DB, opts: { org_id?: string; limit?: number } = {},
): Promise<AwaitingAcceptanceRow[]> {
  const rows = await sql<Array<Omit<AwaitingAcceptanceRow, 'output' | 'output_source' | 'output_truncated' | 'observation_excerpts_shown' | 'observation_excerpts_omitted' | 'observation_note'> & {
    submitted_output: string | null; audit_output: string | null;
    submitted_at: string | number | null; created_at: string | number; observations: string | number; observations_total: string | number; reject_count: string | number; prior: unknown }>>`
    SELECT t.id, t.org_id, t.kind, t.ref, t.label, t.context, t.domain, t.lane, t.mode,
           t.producer, t.claimed_by, t.submitted_by, t.submitted_at, t.created_at, t.reject_count,
           t.objective_id, o.objective_ref, o.title AS objective_title,
           -- Read the full text from the task row; use the 500-character audit copy only for rows where that column is empty — given truncated material, the acceptor would accept what they did not see.
           t.submitted_output, s.meta_json->>'output' AS audit_output,
           COALESCE((s.meta_json->>'observations')::int, 0) AS observations,
           (s.meta_json->>'self_submitted')::boolean AS self_submitted,
           COALESCE(ex.rows, ARRAY[]::text[]) AS observation_excerpts,
           COALESCE(ex.n, 0) AS observations_total,
           COALESCE(pr.rows, '[]'::json) AS prior
      FROM execution_tasks t
      LEFT JOIN objectives o ON o.id = t.objective_id
      LEFT JOIN LATERAL (
        SELECT meta_json FROM audit_log
         WHERE target_kind = 'execution_task' AND target_id = t.id AND op = 'TASK_SUBMITTED'
         ORDER BY ts DESC, id DESC LIMIT 1
      ) s ON TRUE
      LEFT JOIN LATERAL (
        SELECT count(*)::int AS n, (array_agg(e.content ORDER BY e.ts ASC, e.id ASC))[1:3] AS rows
          FROM events e WHERE ${latestRoundObs(sql)}
      ) ex ON TRUE
      LEFT JOIN LATERAL (
        SELECT json_agg(json_build_object('decision', decision, 'actor', actor, 'note', note,
                                          'self_accepted', self_accepted, 'created_at', created_at,
                                          'quotes', quotes, 'keep', keep)
                        ORDER BY created_at, id) AS rows
          FROM task_acceptances WHERE task_id = t.id
      ) pr ON TRUE
     WHERE t.status = 'submitted' AND ${taskOrgScope(sql, opts.org_id)}
     ORDER BY t.submitted_at ASC NULLS LAST, t.id ASC
     LIMIT ${opts.limit ?? AWAITING_ACCEPTANCE_LIMIT}`;
  return rows.map(({ submitted_output, audit_output, ...r }) => {
    const truncated = submitted_output == null && audit_output != null && audit_output.length >= AUDIT_OUTPUT_CAP;
    const output = submitted_output ?? (audit_output == null ? null
      : truncated ? `${audit_output}… [audit copy cut at ${AUDIT_OUTPUT_CAP} chars when it was submitted — the full text was not stored]` : audit_output);
    const excerpts = r.observation_excerpts ?? [];
    const total = Number(r.observations_total);
    const note = total > 0
      ? windowNote(countedWindow(excerpts.length, total, OBSERVATION_EXCERPTS, 'oldest first'), 'observations in the latest submission', `task.get ${r.id} returns them all`)
      : null;
    return {
      ...r,
      output, output_truncated: truncated,
      output_source: submitted_output != null ? 'deliverable' as const : audit_output != null ? 'audit_copy' as const : null,
      submitted_at: r.submitted_at == null ? null : Number(r.submitted_at),
      created_at: Number(r.created_at),
      observations: Number(r.observations),
      observation_excerpts: excerpts,
      observations_total: total,
      observation_excerpts_shown: excerpts.length,
      observation_excerpts_omitted: Math.max(0, total - excerpts.length),
      observation_note: note,
      reject_count: Number(r.reject_count),
      prior: ((r.prior as Array<{ decision: string; actor: string; note: string | null; created_at: number | string; quotes?: string[] | null; keep?: string | null }>) ?? [])
        .map(({ quotes, keep, ...p }) => ({ ...p, created_at: Number(p.created_at), ...(quotes?.length ? { quotes } : {}), ...(keep ? { keep } : {}) })),
    };
  });
}

/** Count with the same conditions as the queue — badges · headers use this count, not the length of the cut array. */
export async function countAwaitingAcceptance(sql: DB, opts: { org_id?: string } = {}): Promise<number> {
  const [c] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM execution_tasks t WHERE t.status = 'submitted' AND ${taskOrgScope(sql, opts.org_id)}`;
  return c?.n ?? 0;
}

export async function listAwaitingAcceptanceWindow(
  sql: DB, opts: { org_id?: string; limit?: number } = {},
): Promise<{ rows: AwaitingAcceptanceRow[]; window: ListWindow; note: string }> {
  const limit = opts.limit ?? AWAITING_ACCEPTANCE_LIMIT;
  const rows = await listAwaitingAcceptance(sql, { ...opts, limit });
  const total = rows.length < limit ? rows.length : await countAwaitingAcceptance(sql, opts.org_id ? { org_id: opts.org_id } : {});
  const window = countedWindow(rows.length, total, limit, AWAITING_ACCEPTANCE_ORDER);
  const note = windowNote(window, 'submitted tasks awaiting acceptance',
    window.more ? 'the newest submissions are the ones not shown; they come up as the ones shown are decided' : undefined);
  return { rows, window, note };
}

/** State only the state and do not tell what to do next — REST · MCP use the sentences of this one place as they are. */
/** With org_id, a task of another organization reads as missing — the detail names holders, submitters and reasons. */
export async function taskStateDetail(sql: DB, id: string, opts: { actor?: string; org_id?: string | null } = {}): Promise<string> {
  const [row] = await sql<Array<{ status: ExecutionTaskStatus; claimed_by: string | null; submitted_by: string | null; cancelled_by: string | null; cancel_reason: string | null; cancelled_at: string | number | null }>>`
    SELECT status, claimed_by, submitted_by, cancelled_by, cancel_reason, cancelled_at FROM execution_tasks
     WHERE id = ${id} AND (${opts.org_id ?? null}::text IS NULL OR org_id = ${opts.org_id ?? null})`;
  if (!row) return `no task with id ${id} exists.`;
  switch (row.status) {
    case 'submitted': return `task ${id} is already submitted by ${row.submitted_by} and is awaiting an acceptance decision (status=submitted).`;
    case 'done':      return `task ${id} has been accepted and closed (status=done).`;
    case 'expired':   return `task ${id} is expired (status=expired) — its objective was retired or cancelled.`;
    case 'claimed':   return `task ${id} is held by ${row.claimed_by} (status=claimed).`;
    case 'cancelled': {
      const at = row.cancelled_at == null ? null : Number(row.cancelled_at);
      return `task ${id} was withdrawn (status=cancelled) by ${row.cancelled_by ?? 'unknown'}${at != null ? ` at ${iso(at)}` : ''}${row.cancel_reason ? ` — reason: ${row.cancel_reason}` : ''}.`;
    }
    case 'pending': {
      // Also look for returns · incapable reports — if the most recent event was done by that resident itself, do not speak of a reclaim.
      const [ev] = await sql<Array<{ op: string; ts: string | number; prev: string | null; timeout_ms: string | null }>>`
        SELECT op, ts, meta_json->>'prev_claimed_by' AS prev, meta_json->>'timeout_ms' AS timeout_ms FROM audit_log
         WHERE target_kind = 'execution_task' AND target_id = ${id} AND op IN ('TASK_RECLAIMED', 'TASK_REJECTED', 'TASK_INCAPABLE')
         ORDER BY ts DESC, id DESC LIMIT 1`;
      if (ev?.op === 'TASK_RECLAIMED') {
        const who = opts.actor && ev.prev === opts.actor ? 'your claim' : `${ev.prev ?? 'the previous holder'}'s claim`;
        const by = ev.timeout_ms != null ? `the claim timeout (${Math.round(Number(ev.timeout_ms) / 60000)} min)` : 'a reclaim';
        return `task ${id} is unclaimed (status=pending) — ${who} was returned to the queue by ${by} at ${iso(Number(ev.ts))}.`;
      }
      return `task ${id} is unclaimed (status=pending).`;
    }
    default:          return `task ${id} is in status ${String(row.status)}.`;
  }
}

// Take the previous holder · claim time before the UPDATE with a CTE — RETURNING gives the values after they were overwritten with NULL.
// after_rework relies on acceptTask stamping claimed_at and the verdict's created_at with the same time at rework.
export async function reclaimStaleTasks(
  sql: DB, opts: { timeout_ms?: number; ts?: number } = {},
): Promise<number> {
  const ts = opts.ts ?? now();
  const timeout_ms = opts.timeout_ms ?? CLAIM_TIMEOUT_MS;
  const cutoff = ts - timeout_ms;
  const rows = await sql<Array<{ id: string; org_id: string | null; prev_claimed_by: string | null; prev_claimed_at: string | number | null; after_rework: boolean }>>`
    WITH stale AS (
      SELECT id, claimed_by, claimed_at FROM execution_tasks
       WHERE status = 'claimed' AND claimed_at < ${cutoff}
       FOR UPDATE SKIP LOCKED)
    UPDATE execution_tasks t SET status = 'pending', claimed_by = NULL, claimed_at = NULL, updated_at = ${ts}
      FROM stale s
     WHERE t.id = s.id AND t.status = 'claimed' AND t.claimed_at < ${cutoff}
    RETURNING t.id, t.org_id, s.claimed_by AS prev_claimed_by, s.claimed_at AS prev_claimed_at,
      EXISTS (SELECT 1 FROM task_acceptances a WHERE a.task_id = t.id AND a.decision = 'rework' AND a.created_at = s.claimed_at) AS after_rework`;
  for (const r of rows) {
    await audit(sql, { actor: 'system:reclaim', op: 'TASK_RECLAIMED', target_kind: 'execution_task', target_id: r.id, ts,
      ...(r.org_id ? { org_id: r.org_id } : {}),
      meta: { prev_claimed_by: r.prev_claimed_by, prev_claimed_at: r.prev_claimed_at == null ? null : Number(r.prev_claimed_at), after_rework: r.after_rework, timeout_ms } });
  }
  return rows.length;
}

// Does not pass through submitted — a path where the system closes its own obligation with no producer; passing through would pile up acceptance waits nobody waits on and pollute that count.
// A submitted task is not swept closed — someone produced output, so closing without a verdict is not allowed.
export async function completeTasksDeterministic(
  sql: DB, sel: { org_id?: string; ref: string; mode: string }, ts: number = now(),
): Promise<number> {
  const rows = await sql<Array<{ id: string; org_id: string | null; prev_status: ExecutionTaskStatus; prev_claimed_by: string | null }>>`
    WITH open AS (
      SELECT id, status, claimed_by FROM execution_tasks
       WHERE ${sel.org_id ?? null}::text IS NOT DISTINCT FROM org_id
         AND ref = ${sel.ref} AND COALESCE(mode, '') = ${sel.mode} AND status IN ('pending','claimed')
       FOR UPDATE SKIP LOCKED)
    UPDATE execution_tasks t SET status = 'done', done_at = ${ts}, updated_at = ${ts}
      FROM open o
     WHERE t.id = o.id AND t.status IN ('pending','claimed')
    RETURNING t.id, t.org_id, o.status AS prev_status, o.claimed_by AS prev_claimed_by`;
  for (const r of rows) {
    await audit(sql, { actor: 'system:auto-complete', op: 'TASK_AUTO_COMPLETED', target_kind: 'execution_task', target_id: r.id, ts,
      ...(r.org_id ? { org_id: r.org_id } : {}),
      meta: { ref: sel.ref, mode: sel.mode, prev_status: r.prev_status, prev_claimed_by: r.prev_claimed_by } });
  }
  return rows.length;
}
