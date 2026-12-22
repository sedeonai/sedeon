import type { DB } from './db.ts';
import { now } from './db.ts';
import { recordSpend, type CostCategory, type ReportedBy } from './budget.ts';
import type { BudgetPolicy } from './budget-policy.ts';

export type ExecutionKind = 'task' | 'meeting' | 'action' | 'action_item';

const EXEC_TABLE: Record<ExecutionKind, string> = {
  task: 'execution_tasks', meeting: 'meetings', action: 'actions', action_item: 'action_items',
};

async function lookupExecution(sql: DB, kind: ExecutionKind, execution_id: string): Promise<{ node: string | null; objective_id: string | null; execution_purpose: string | null }> {
  const table = EXEC_TABLE[kind];
  if (!table) throw new Error(`lookupExecution: unknown kind '${kind}'`);
  const objCol = kind === 'meeting' ? 'primary_objective_id' : 'objective_id';
  const rows = await sql<Array<{ commissioning_node_id: string | null; objective_id: string | null; execution_purpose: string | null }>>`
    SELECT commissioning_node_id, ${sql(objCol)} AS objective_id, execution_purpose FROM ${sql(table)} WHERE id = ${execution_id}`;
  return { node: rows[0]?.commissioning_node_id ?? null, objective_id: rows[0]?.objective_id ?? null, execution_purpose: rows[0]?.execution_purpose ?? null };
}

export interface ResourceAmount { currency: string; amount: number; }

/** Meeting cost is charged as coordination — ROI counts only execution cost. */
export async function finishExecution(sql: DB, kind: ExecutionKind, execution_id: string, resources: ResourceAmount[],
  opts: { reported_by?: ReportedBy; contributor?: string; policy?: BudgetPolicy; ts?: number } = {}): Promise<void> {
  const { node, objective_id, execution_purpose } = await lookupExecution(sql, kind, execution_id);
  if (!node) throw new Error(`finishExecution: no commissioning_node for ${kind}:${execution_id} (set objective primary_owner)`);
  const category: CostCategory = kind === 'meeting' ? 'coordination' : 'execution';
  const reported_by = opts.reported_by ?? 'agent';
  const ts = opts.ts ?? now();
  for (const r of resources) {
    await recordSpend(sql, node, r.currency, r.amount, execution_id, {
      cost_category: category, reported_by, objective_id, contributor: opts.contributor ?? null, execution_purpose, ...(opts.policy ? { policy: opts.policy } : {}), ts,
    });
  }
}

export async function spendForExecution(sql: DB, kind: ExecutionKind, execution_id: string, currency_type: string, amount: number, ts: number = now()): Promise<void> {
  await finishExecution(sql, kind, execution_id, [{ currency: currency_type, amount }], { ts });
}
