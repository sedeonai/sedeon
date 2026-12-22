import type { DB } from './db.ts';
import { now } from './db.ts';
import { audit } from './perms.ts';

export interface CostAnomaly {
  execution_id: string;
  currency: string;
  node_id: string;
  org_id: string | null;
  agent_amount: number;
  provider_amount: number;
  discrepancy: number;       // (provider - agent) / provider — positive means the self-report is lower than the bill
}

/** A mismatch is not corrected, only surfaced as a COST_ANOMALY audit entry — neither the self-report nor the bill is trusted unconditionally.
 *  threshold is a relative error. */
export async function reconcileCosts(
  sql: DB, opts: { org_id?: string; threshold?: number; ts?: number } = {},
): Promise<CostAnomaly[]> {
  const threshold = opts.threshold ?? 0.1;
  const ts = opts.ts ?? now();
  const rows = await sql<Array<{ execution_id: string; currency: string; node: string; org_id: string | null; agent_amt: string | null; provider_amt: string | null }>>`
    SELECT le.execution_id, a.currency_type AS currency, a.org_node_id AS node, n.trust_domain_id AS org_id,
           SUM(le.amount) FILTER (WHERE le.reported_by = 'agent')    AS agent_amt,
           SUM(le.amount) FILTER (WHERE le.reported_by = 'provider') AS provider_amt
      FROM budget_ledger_entries le
      JOIN budget_accounts a ON a.id = le.account_id
      JOIN organization_nodes n ON n.id = a.org_node_id
     WHERE le.entry_type = 'SPEND' AND le.execution_id IS NOT NULL
       ${opts.org_id ? sql`AND n.trust_domain_id = ${opts.org_id}` : sql``}
     GROUP BY le.execution_id, a.currency_type, a.org_node_id, n.trust_domain_id
    HAVING SUM(le.amount) FILTER (WHERE le.reported_by = 'provider') IS NOT NULL`;

  const anomalies: CostAnomaly[] = [];
  for (const r of rows) {
    const provider = Number(r.provider_amt);
    if (!(provider > 0)) continue;                 // provider 0 or negative: ratio cannot be judged
    const agent = Number(r.agent_amt ?? 0);
    const discrepancy = (provider - agent) / provider;
    if (Math.abs(discrepancy) <= threshold) continue;
    const anomaly: CostAnomaly = {
      execution_id: r.execution_id, currency: r.currency, node_id: r.node, org_id: r.org_id,
      agent_amount: agent, provider_amount: provider, discrepancy,
    };
    anomalies.push(anomaly);
    await audit(sql, {
      actor: 'system:reconcile', op: 'COST_ANOMALY', target_kind: 'execution', target_id: r.execution_id,
      ts, ...(r.org_id ? { org_id: r.org_id } : {}),
      // Do not assign blame, only record the direction of the mismatch — unreported counts as 0, and the bill can also be late or wrong.
      reason: discrepancy > 0 ? 'cost discrepancy: self-report < provider bill' : 'cost discrepancy: self-report > provider bill',
      meta: { currency: r.currency, agent_amount: agent, provider_amount: provider, discrepancy, node_id: r.node },
    });
  }
  return anomalies;
}
