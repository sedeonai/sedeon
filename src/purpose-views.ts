import type { DB } from './db.ts';
import type { CostVector } from './budget.ts';

/** Provider reports are left out — they accumulate separately from the agent's report of the same run, so adding them would double count. */
async function purposeCost(sql: DB, org_id: string, purpose: string, since: number, until: number): Promise<CostVector> {
  const rows = await sql<Array<{ currency_type: string; cost: string }>>`
    SELECT a.currency_type, SUM(le.amount) AS cost
      FROM budget_ledger_entries le
      JOIN budget_accounts a ON a.id = le.account_id
      JOIN organization_nodes n ON n.id = a.org_node_id
     WHERE n.trust_domain_id = ${org_id} AND le.entry_type = 'SPEND'
       AND le.reported_by <> 'provider' AND le.execution_purpose = ${purpose}
       AND le.created_at >= ${since} AND le.created_at < ${until}
     GROUP BY a.currency_type`;
  return Object.fromEntries(rows.map(r => [r.currency_type, Number(r.cost)]));
}

async function purposeActivity(sql: DB, org_id: string, purpose: string, since: number, until: number): Promise<{ open: number; done: number }> {
  const rows = await sql<Array<{ status: string; c: string }>>`
    SELECT status, COUNT(*)::text AS c FROM action_items
     WHERE org_id = ${org_id} AND execution_purpose = ${purpose}
       AND created_at >= ${since} AND created_at < ${until}
     GROUP BY status`;
  let open = 0, done = 0;
  for (const r of rows) {
    if (r.status === 'pending' || r.status === 'in_progress') open += Number(r.c);
    else if (r.status === 'done') done += Number(r.c);
  }
  return { open, done };
}

/** The owner can close it themselves, so the closed count is split by who closed it — the three added together make explored. */
export interface ExploredBreakdown {
  /** A self-report — not used alone for a verdict that needs independent evidence. */
  self_reported: number;
  independently_closed: number;
  /** Counted here when the audit has no actor or the actor is 'system' — what is unknown is not counted as an independent close. */
  unattributed: number;
}

export interface ExplorationCoverage {
  frontier: number;
  explored: number;               // the closed count, not a verified count — explored_by splits it by who closed it
  pending: number;
  coverage_rate: number | null;
  explored_by: ExploredBreakdown;
  verified_rate: number | null;
  exploration_cost: CostVector;
}

/** Who closed it is the provenance of an event, not a status, so action_items has no column for it and it is read from the audit (ACTION_DONE). */
async function explodeByCloser(sql: DB, org_id: string, purpose: string, since: number, until: number): Promise<ExploredBreakdown> {
  const rows = await sql<Array<{ owner: string | null; actor: string | null }>>`
    SELECT ai.owner,
           (SELECT al.actor FROM audit_log al
             WHERE al.op = 'ACTION_DONE' AND al.target_kind = 'action' AND al.target_id = ai.id
             ORDER BY al.ts DESC LIMIT 1) AS actor
      FROM action_items ai
     WHERE ai.org_id = ${org_id} AND ai.execution_purpose = ${purpose}
       AND ai.status = 'done' AND ai.created_at >= ${since} AND ai.created_at < ${until}`;
  const out: ExploredBreakdown = { self_reported: 0, independently_closed: 0, unattributed: 0 };
  for (const r of rows) {
    if (!r.actor || r.actor === 'system') out.unattributed++;
    else if (r.owner !== null && r.actor === r.owner) out.self_reported++;
    else out.independently_closed++;
  }
  return out;
}

export async function getExplorationCoverage(
  sql: DB, org_id: string, opts: { since?: number; until?: number } = {},
): Promise<ExplorationCoverage> {
  const since = opts.since ?? 0, until = opts.until ?? Number.MAX_SAFE_INTEGER;
  const { open, done } = await purposeActivity(sql, org_id, 'EXPLORATION', since, until);
  const frontier = open + done;
  const explored_by = await explodeByCloser(sql, org_id, 'EXPLORATION', since, until);
  return {
    frontier, explored: done, pending: open,
    coverage_rate: frontier > 0 ? done / frontier : null,
    explored_by,
    verified_rate: frontier > 0 ? explored_by.independently_closed / frontier : null,
    exploration_cost: await purposeCost(sql, org_id, 'EXPLORATION', since, until),
  };
}

export interface MaintenanceDebt {
  open: number;
  serviced: number;
  maintenance_cost: CostVector;
}

export async function getMaintenanceDebt(
  sql: DB, org_id: string, opts: { since?: number; until?: number } = {},
): Promise<MaintenanceDebt> {
  const since = opts.since ?? 0, until = opts.until ?? Number.MAX_SAFE_INTEGER;
  const { open, done } = await purposeActivity(sql, org_id, 'MAINTENANCE', since, until);
  return {
    open, serviced: done,
    maintenance_cost: await purposeCost(sql, org_id, 'MAINTENANCE', since, until),
  };
}
