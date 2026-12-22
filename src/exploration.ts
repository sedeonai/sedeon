import type { DB } from './db.ts';
import { now } from './db.ts';
import { audit } from './perms.ts';
import { enqueueTask, completeTasksDeterministic } from './execqueue.ts';

export interface ExplorationTaskInput {
  org_id?: string; kind: string; ref: string; label?: string; lane: 'explore' | 'exploit'; mode: string;
  context?: string;
  slot?: number;
}

export async function recordExplorationTask(sql: DB, item: ExplorationTaskInput, ts: number = now()): Promise<{ id: string; created: boolean }> {
  return enqueueTask(sql, {
    ...(item.org_id ? { org_id: item.org_id } : {}),
    kind: item.kind, ref: item.ref, ...(item.label ? { label: item.label } : {}),
    lane: item.lane, mode: item.mode, producer: 'allocator',
    ...(item.context ? { context: item.context } : {}), ...(item.slot !== undefined ? { slot: item.slot } : {}),
  }, ts);
}

export async function completeDeterministic(sql: DB, sel: { org_id?: string; ref: string; mode: string }, ts: number = now()): Promise<number> {
  return completeTasksDeterministic(sql, sel, ts);
}

export interface ExplorationDebt {
  pending: number; claimed: number; submitted: number; done: number;
  debt: number;
  oldest_pending_age_ms: number;
}
// submitted is not folded into done — an observation nobody has judged would be counted as completed.
// Not put into debt either — the exploration obligation was fulfilled when the observation was recorded, and what remains is a different debt: awaiting the acceptor's verdict.
export const EXPLORATION_STALE_MS_DEFAULT = 24 * 3600_000;
export const EXPLORATION_DEBT_THRESHOLD = 3;
export async function explorationDebt(sql: DB, org_id: string, opts: { nowTs?: number; staleMs?: number } = {}): Promise<ExplorationDebt> {
  const t = opts.nowTs ?? now();
  const stale = opts.staleMs ?? EXPLORATION_STALE_MS_DEFAULT;
  const rows = await sql<Array<{ status: string; c: string; oldest: string | null }>>`
    SELECT status, COUNT(*)::text AS c, MIN(created_at)::text AS oldest FROM execution_tasks
     WHERE org_id = ${org_id} AND lane = 'explore' GROUP BY status`;
  const by: Record<string, { c: number; oldest: number | null }> = {};
  for (const r of rows) by[r.status] = { c: Number(r.c), oldest: r.oldest == null ? null : Number(r.oldest) };
  const debtRows = await sql<Array<{ c: string }>>`
    SELECT COUNT(*)::text AS c FROM execution_tasks
     WHERE org_id = ${org_id} AND lane = 'explore' AND status IN ('pending','claimed') AND created_at < ${t - stale}`;
  const pendingOldest = by['pending']?.oldest ?? null;
  return {
    pending: by['pending']?.c ?? 0, claimed: by['claimed']?.c ?? 0,
    submitted: by['submitted']?.c ?? 0, done: by['done']?.c ?? 0,
    debt: Number(debtRows[0]!.c),
    oldest_pending_age_ms: pendingOldest == null ? 0 : Math.max(0, t - pendingOldest),
  };
}

export async function surfaceExplorationDebt(sql: DB, org_id: string, opts: { nowTs?: number; staleMs?: number; threshold?: number } = {}): Promise<ExplorationDebt & { surfaced: boolean }> {
  const t = opts.nowTs ?? now();
  const d = await explorationDebt(sql, org_id, opts);
  const surfaced = d.debt >= (opts.threshold ?? EXPLORATION_DEBT_THRESHOLD);
  if (surfaced) {
    await audit(sql, { actor: 'system:allocator', op: 'EXPLORATION_DEBT_HIGH', target_kind: 'exploration', target_id: org_id, ts: t, org_id,
      meta: { debt: d.debt, pending: d.pending, oldest_pending_age_ms: d.oldest_pending_age_ms } });
  }
  return { ...d, surfaced };
}
