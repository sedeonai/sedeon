import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { audit } from './perms.ts';
import { assertPurpose, type ExecutionPurpose } from './execution.ts';
import { resolveCommissioningNode } from './okr.ts';
import { finishExecution, type ResourceAmount } from './resource-consumption.ts';
import { assertKnownCurrency } from './currency.ts';

export type ActionStatus = 'pending' | 'in_progress' | 'done' | 'abandoned';

export interface ActionItemRow {
  id: string; org_id: string; source_kind: string | null; source_id: string | null;
  description: string; owner: string | null; status: ActionStatus;
  created_at: number; started_at: number | null; completed_at: number | null;
  due_at: number | null; meta_json: Record<string, unknown>;
}

export const DEFAULT_ACTION_STALE_MS = 7 * 24 * 3600_000;   // 1 week of logical time

export interface CreateActionOpts {
  org_id: string; description: string; owner?: string;
  source_kind?: string; source_id?: string; due_at?: number;
  actor?: string; ts?: number; meta?: Record<string, unknown>;
  objective_id?: string;
  execution_purpose?: ExecutionPurpose;
  commissioning_node_id?: string;
}

export async function createActionItem(sql: DB, opts: CreateActionOpts): Promise<string> {
  if (!opts.org_id) throw new Error('createActionItem: org_id required');
  if (!opts.description?.trim()) throw new Error('createActionItem: description required');
  assertPurpose(opts.execution_purpose);
  const ts = opts.ts ?? now();
  const id = ulid(ts);
  const commissioning = opts.commissioning_node_id
    ?? await resolveCommissioningNode(sql, opts.objective_id, { actingAgent: opts.actor, trustDomain: opts.org_id });
  await sql`
    INSERT INTO action_items (id, org_id, source_kind, source_id, description, owner, status, created_at, due_at, meta_json,
                              objective_id, execution_purpose, commissioning_node_id)
    VALUES (${id}, ${opts.org_id}, ${opts.source_kind ?? null}, ${opts.source_id ?? null}, ${opts.description},
            ${opts.owner ?? null}, 'pending', ${ts}, ${opts.due_at ?? null}, ${sql.json((opts.meta ?? {}) as never)},
            ${opts.objective_id ?? null}, ${opts.execution_purpose ?? null}, ${commissioning})
  `;
  await audit(sql, {
    actor: opts.actor ?? 'system:meeting', op: 'ACTION_CREATED', target_kind: 'action', target_id: id,
    reason: 'action item created', org_id: opts.org_id, ts,
    meta: { owner: opts.owner ?? null, source_kind: opts.source_kind ?? null, source_id: opts.source_id ?? null },
  });
  return id;
}

async function transition(sql: DB, id: string, to: ActionStatus, op: 'ACTION_STARTED' | 'ACTION_DONE' | 'ACTION_ABANDONED',
  opts: { actor?: string; ts?: number; reason?: string } = {}): Promise<boolean> {
  const ts = opts.ts ?? now();
  const tsCol = to === 'in_progress' ? sql`started_at = ${ts},` : to === 'done' ? sql`completed_at = ${ts},` : sql``;
  const rows = await sql<Array<{ id: string; org_id: string }>>`
    UPDATE action_items SET status = ${to}, ${tsCol} meta_json = meta_json
     WHERE id = ${id} AND status NOT IN ('done','abandoned')
    RETURNING id, org_id
  `;
  if (rows.length === 0) return false;   // missing or already in a terminal state (idempotent)
  await audit(sql, {
    actor: opts.actor ?? 'system', op, target_kind: 'action', target_id: id,
    reason: opts.reason ?? `action → ${to}`, org_id: rows[0]!.org_id, ts,
  });
  return true;
}

export const startActionItem = (sql: DB, id: string, opts?: { actor?: string; ts?: number }) =>
  transition(sql, id, 'in_progress', 'ACTION_STARTED', opts);
/** The currency is checked before the state transition — once done with a wrong currency, it cannot be reported again. */
export async function completeActionItem(sql: DB, id: string,
  opts: { actor?: string; ts?: number; resources?: ResourceAmount[]; contributor?: string } = {}): Promise<boolean> {
  for (const r of opts.resources ?? []) assertKnownCurrency(r.currency);
  const ok = await transition(sql, id, 'done', 'ACTION_DONE', opts);
  if (ok && opts.resources?.length) {
    const nr = await sql<Array<{ commissioning_node_id: string | null }>>`SELECT commissioning_node_id FROM action_items WHERE id = ${id}`;
    if (nr[0]?.commissioning_node_id) {
      await finishExecution(sql, 'action_item', id, opts.resources, {
        reported_by: 'agent', ts: opts.ts ?? now(), ...(opts.contributor ? { contributor: opts.contributor } : {}),
      });
    }
  }
  return ok;
}
export const abandonActionItem = (sql: DB, id: string, opts?: { actor?: string; ts?: number; reason?: string }) =>
  transition(sql, id, 'abandoned', 'ACTION_ABANDONED', opts);

export async function getActionItem(sql: DB, id: string): Promise<ActionItemRow | null> {
  const rows = await sql<ActionItemRow[]>`SELECT * FROM action_items WHERE id = ${id}`;
  return rows[0] ?? null;
}

export async function listOpenActions(sql: DB, org_id: string): Promise<ActionItemRow[]> {
  return sql<ActionItemRow[]>`
    SELECT * FROM action_items WHERE org_id = ${org_id} AND status IN ('pending','in_progress')
    ORDER BY created_at ASC
  `;
}

export async function scanStaleActions(sql: DB, org_id: string, opts: { ts?: number; stale_ms?: number } = {}): Promise<ActionItemRow[]> {
  const ts = opts.ts ?? now();
  const staleMs = opts.stale_ms ?? DEFAULT_ACTION_STALE_MS;
  return sql<ActionItemRow[]>`
    SELECT * FROM action_items
     WHERE org_id = ${org_id} AND status IN ('pending','in_progress')
       AND ( (due_at IS NOT NULL AND due_at < ${ts})
          OR (due_at IS NULL AND created_at < ${ts - staleMs}) )
    ORDER BY created_at ASC
  `;
}
