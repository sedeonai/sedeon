import type { DB } from './db.ts';
import type { CostVector } from './budget.ts';
import type { Resolution } from './resolutions.ts';

export interface IncidentRecovery {
  raised: number;
  resolved: number;
  resolution_rate: number | null;                  // abandon also counts as resolved — the share actually fixed is seen in by_resolution's reconcile and inverse
  by_resolution: Record<Resolution, number>;
  mttr_ms: number | null;
  recovery_cost: CostVector;
}

export async function getIncidentRecovery(
  sql: DB, org_id: string, opts: { since?: number; until?: number } = {},
): Promise<IncidentRecovery> {
  const since = opts.since ?? 0;
  const until = opts.until ?? Number.MAX_SAFE_INTEGER;
  const rows = await sql<Array<{ raised_at: string; resolution: Resolution | null; resolved_at: string | null }>>`
    SELECT ai.created_at AS raised_at, rd.resolution, rd.created_at AS resolved_at
      FROM attention_items ai
      LEFT JOIN LATERAL (
        SELECT resolution, created_at FROM resolution_decisions r
         WHERE r.org_id = ai.org_id AND r.intent_id = ai.ref_id
         ORDER BY r.created_at ASC LIMIT 1
      ) rd ON TRUE
     WHERE ai.org_id = ${org_id} AND ai.type = 'REALITY_TXN'
       AND ai.created_at >= ${since} AND ai.created_at < ${until}`;

  const by_resolution: Record<Resolution, number> = { abandon: 0, reconcile: 0, inverse: 0 };
  let resolved = 0;
  let mttrSum = 0;
  for (const r of rows) {
    if (!r.resolution) continue;
    resolved++;
    by_resolution[r.resolution]++;
    if (r.resolved_at != null) mttrSum += Number(r.resolved_at) - Number(r.raised_at);
  }
  const raised = rows.length;

  // Leave out the provider report — it accumulates separately from the agent report of the same run, so adding both would double count.
  const costRows = await sql<Array<{ currency_type: string; cost: string }>>`
    SELECT a.currency_type, SUM(le.amount) AS cost
      FROM budget_ledger_entries le
      JOIN budget_accounts a ON a.id = le.account_id
      JOIN organization_nodes n ON n.id = a.org_node_id
     WHERE n.trust_domain_id = ${org_id} AND le.entry_type = 'SPEND'
       AND le.reported_by <> 'provider' AND le.execution_purpose = 'INCIDENT'
       AND le.created_at >= ${since} AND le.created_at < ${until}
     GROUP BY a.currency_type`;

  return {
    raised,
    resolved,
    resolution_rate: raised > 0 ? resolved / raised : null,
    by_resolution,
    mttr_ms: resolved > 0 ? mttrSum / resolved : null,
    recovery_cost: Object.fromEntries(costRows.map(r => [r.currency_type, Number(r.cost)])),
  };
}
