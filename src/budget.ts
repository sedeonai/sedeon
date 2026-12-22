import type { DB } from './db.ts';
import { ulid, now, inTx } from './db.ts';
import { getObjectiveDescendants } from './okr.ts';
import { normalizeCurrency, normalizeCurrencyLenient } from './currency.ts';
import { audit, orgNodeOrgAudit } from './perms.ts';
import { evaluateBudget, DEFAULT_BUDGET_POLICY, type BudgetPolicy } from './budget-policy.ts';

export type EntryType = 'ALLOCATE' | 'SPEND' | 'ADJUST';

/** DO NOTHING would not return an existing row through RETURNING, so the conflict overwrites it with the same value to get the existing id back (idempotent). */
export async function getOrCreateAccount(sql: DB, org_node_id: string, currency_type: string, ts: number = now()): Promise<string> {
  const rows = await sql<Array<{ id: string }>>`
    INSERT INTO budget_accounts (id, org_node_id, currency_type, created_at)
    VALUES (${ulid(ts)}, ${org_node_id}, ${currency_type}, ${ts})
    ON CONFLICT (org_node_id, currency_type) DO UPDATE SET org_node_id = EXCLUDED.org_node_id
    RETURNING id`;
  return rows[0]!.id;
}

export type CostCategory = 'coordination' | 'execution';
export type ReportedBy = 'agent' | 'provider' | 'system';

async function entry(sql: DB, account_id: string, entry_type: EntryType, amount: number, execution_id: string | null, ts: number,
  cost_category: CostCategory | null = null, reported_by: ReportedBy = 'system', objective_id: string | null = null,
  contributor_agent: string | null = null, execution_purpose: string | null = null, reason: string | null = null): Promise<void> {
  await sql`
    INSERT INTO budget_ledger_entries (id, account_id, execution_id, entry_type, amount, cost_category, reported_by, objective_id, contributor_agent, execution_purpose, reason, created_at)
    VALUES (${ulid(ts)}, ${account_id}, ${execution_id}, ${entry_type}, ${amount}, ${cost_category}, ${reported_by}, ${objective_id}, ${contributor_agent}, ${execution_purpose}, ${reason}, ${ts})`;
}

// The ledger is append-only, so a correction is an offsetting entry, not a deletion — amount > 0 reverses an over-recorded SPEND, amount < 0 records spending that was missed.
// A correction does not go through the budget policy (enforceBudget) — it fixes a record that is already wrong, and if the policy could block it, a ledger wrongly pushed negative could not be fixed.
export async function adjustBudget(
  sql: DB, org_node_id: string, currency_type: string, amount: number, reason: string, ts: number = now(),
): Promise<void> {
  if (!Number.isFinite(amount) || amount === 0) throw new Error('adjustBudget: amount must be a non-zero number');
  if (!reason.trim()) throw new Error('adjustBudget: reason required — a correction with only an amount cannot be read');
  const cur = normalizeCurrency(currency_type);
  const acct = await getOrCreateAccount(sql, org_node_id, cur, ts);
  await entry(sql, acct, 'ADJUST', amount, null, ts, null, 'system', null, null, null, reason.trim());
}

async function enforceBudget(sql: DB, node: string, currency: string, delta: number, kind: 'spend' | 'allocate',
  policy: BudgetPolicy, ctx: { actor?: string; ts: number }): Promise<void> {
  const { remaining } = await getBalance(sql, node, currency);
  const v = evaluateBudget(remaining, delta, kind, policy);
  if (v.status === 'ok') return;
  if (v.status === 'block') throw new Error(`budget block: ${kind} ${delta} ${currency} on ${node} exceeds remaining ${remaining} (deficit ${v.deficit})`);
  await audit(sql, { actor: ctx.actor ?? 'system', op: 'BUDGET_OVERSPEND', target_kind: 'budget', target_id: node, ts: ctx.ts, ...(await orgNodeOrgAudit(sql, node)),
    meta: { kind, currency, delta, remaining_before: remaining, remaining_after: v.remaining_after, deficit: v.deficit } });
}

/**
 * Takes the account rows in node-id order before reading the balance — getOrCreateAccount's DO UPDATE holds the row lock
 * until commit, so a concurrent spend or allocation on the same account waits and then sees this one's entries.
 */
async function lockAccounts(tx: DB, nodes: readonly string[], cur: string, ts: number): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const node of [...new Set(nodes)].sort()) ids.set(node, await getOrCreateAccount(tx, node, cur, ts));
  return ids;
}

/** New money for a node — a correction of the ledger goes through adjustBudget with a reason instead. */
export async function injectBudget(sql: DB, org_node_id: string, currency_type: string, amount: number, ts: number = now()): Promise<void> {
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('injectBudget: amount must be a positive number — use adjustBudget to correct the ledger');
  const cur = normalizeCurrency(currency_type);
  const acct = await getOrCreateAccount(sql, org_node_id, cur, ts);
  await entry(sql, acct, 'ALLOCATE', amount, null, ts);
}

/** The two entries sum to zero (from −amount, to +amount) — budget is moved, never created. The check and both entries are one transaction. */
export async function allocateBudget(sql: DB, from_node_id: string, to_node_id: string, currency_type: string, amount: number, ts: number = now(), policy: BudgetPolicy = DEFAULT_BUDGET_POLICY): Promise<void> {
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('allocateBudget: amount must be > 0');
  const cur = normalizeCurrency(currency_type);
  await inTx(sql, async (tx) => {
    const ids = await lockAccounts(tx, [from_node_id, to_node_id], cur, ts);
    await enforceBudget(tx, from_node_id, cur, amount, 'allocate', policy, { ts });
    await entry(tx, ids.get(from_node_id)!, 'ALLOCATE', -amount, null, ts);
    await entry(tx, ids.get(to_node_id)!, 'ALLOCATE', amount, null, ts);
  });
}

export async function spendBudget(sql: DB, org_node_id: string, currency_type: string, execution_id: string, amount: number, ts: number = now(), policy: BudgetPolicy = DEFAULT_BUDGET_POLICY): Promise<void> {
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('spendBudget: amount must be > 0');
  const cur = normalizeCurrency(currency_type);
  await inTx(sql, async (tx) => {
    const ids = await lockAccounts(tx, [org_node_id], cur, ts);
    await enforceBudget(tx, org_node_id, cur, amount, 'spend', policy, { ts });
    await entry(tx, ids.get(org_node_id)!, 'SPEND', amount, execution_id, ts);
  });
}

export interface Balance { allocated: number; spent: number; remaining: number; }

/** The balance is never stored, only summed from the ledger — SPEND reported by the provider is left out to avoid double counting (every aggregate in this file uses the same condition, so change them together). */
export async function getBalance(sql: DB, org_node_id: string, currency_type: string): Promise<Balance> {
  currency_type = normalizeCurrencyLenient(currency_type);   // Reads are lenient: an alias resolves to its canonical name, so the merged account is read, and an unknown name passes too.
  const rows = await sql<Array<{ allocated: string | null; spent: string | null }>>`
    SELECT
      COALESCE(SUM(amount) FILTER (WHERE entry_type IN ('ALLOCATE','ADJUST')), 0) AS allocated,
      COALESCE(SUM(amount) FILTER (WHERE entry_type = 'SPEND' AND reported_by <> 'provider'), 0) AS spent
    FROM budget_ledger_entries le
    JOIN budget_accounts a ON a.id = le.account_id
   WHERE a.org_node_id = ${org_node_id} AND a.currency_type = ${currency_type}`;
  const allocated = Number(rows[0]?.allocated ?? 0);
  const spent = Number(rows[0]?.spent ?? 0);
  return { allocated, spent, remaining: allocated - spent };
}

export interface AccountBalance { org_node_id: string; currency_type: string; allocated: number; spent: number; remaining: number; }
export async function listAccountBalances(sql: DB, trust_domain_id: string): Promise<AccountBalance[]> {
  const rows = await sql<Array<{ org_node_id: string; currency_type: string; allocated: string | null; spent: string | null }>>`
    SELECT a.org_node_id, a.currency_type,
      COALESCE(SUM(le.amount) FILTER (WHERE le.entry_type IN ('ALLOCATE','ADJUST')), 0) AS allocated,
      COALESCE(SUM(le.amount) FILTER (WHERE le.entry_type = 'SPEND' AND le.reported_by <> 'provider'), 0) AS spent
    FROM budget_accounts a
    JOIN organization_nodes n ON n.id = a.org_node_id
    LEFT JOIN budget_ledger_entries le ON le.account_id = a.id
   WHERE n.trust_domain_id = ${trust_domain_id}
   GROUP BY a.org_node_id, a.currency_type
   ORDER BY a.org_node_id, a.currency_type`;
  return rows.map(r => {
    const allocated = Number(r.allocated ?? 0);
    const spent = Number(r.spent ?? 0);
    return { org_node_id: r.org_node_id, currency_type: r.currency_type, allocated, spent, remaining: allocated - spent };
  });
}

/** An amount of zero or less is skipped silently (unlike spendBudget) — an empty spend report does no harm. */
export async function recordSpend(sql: DB, org_node_id: string, currency_type: string, amount: number, execution_id: string,
  meta: { cost_category?: CostCategory | null; reported_by?: ReportedBy; objective_id?: string | null; contributor?: string | null; execution_purpose?: string | null; policy?: BudgetPolicy; ts?: number } = {}): Promise<void> {
  if (!(amount > 0)) return;
  if (!Number.isFinite(amount)) throw new Error('recordSpend: amount must be a finite number');
  const ts = meta.ts ?? now();
  const cur = normalizeCurrency(currency_type);
  await inTx(sql, async (tx) => {
    const ids = await lockAccounts(tx, [org_node_id], cur, ts);
    await enforceBudget(tx, org_node_id, cur, amount, 'spend', meta.policy ?? DEFAULT_BUDGET_POLICY, { ...(meta.contributor ? { actor: meta.contributor } : {}), ts });
    await entry(tx, ids.get(org_node_id)!, 'SPEND', amount, execution_id, ts, meta.cost_category ?? null, meta.reported_by ?? 'system', meta.objective_id ?? null, meta.contributor ?? null, meta.execution_purpose ?? null);
  });
}

export type CostVector = Record<string, number>;

// Only executions whose purpose is OBJECTIVE go into the ROI denominator — so INCIDENT, EXPLORATION and MAINTENANCE executions, which make no progress, cannot drag an objective's ROI to zero and starve it (the balance counts them all).
// Rows with no purpose are included — only rows explicitly marked as something other than OBJECTIVE are left out.
export async function getObjectiveCost(sql: DB, objective_id: string, opts: { rollup?: boolean } = {}): Promise<CostVector> {
  const ids = opts.rollup ? [objective_id, ...await getObjectiveDescendants(sql, objective_id)] : [objective_id];
  const rows = await sql<Array<{ currency_type: string; cost: string }>>`
    SELECT a.currency_type, SUM(le.amount) AS cost
      FROM budget_ledger_entries le JOIN budget_accounts a ON a.id = le.account_id
     WHERE le.entry_type = 'SPEND' AND le.reported_by <> 'provider' AND le.cost_category = 'execution' AND le.objective_id = ANY(${ids})
       AND (le.execution_purpose = 'OBJECTIVE' OR le.execution_purpose IS NULL)
     GROUP BY a.currency_type`;
  return Object.fromEntries(rows.map(r => [r.currency_type, Number(r.cost)]));
}

export interface Contribution { agent_id: string; cost: CostVector; share: CostVector; }

/** Members get only their share of the cost — progress belongs to the objective, so there is no per-member ROI (a guard against Goodhart's law). */
export async function getObjectiveContribution(sql: DB, objective_id: string, opts: { rollup?: boolean } = {}): Promise<Contribution[]> {
  const ids = opts.rollup ? [objective_id, ...await getObjectiveDescendants(sql, objective_id)] : [objective_id];
  const rows = await sql<Array<{ agent: string; currency: string; cost: string }>>`
    SELECT le.contributor_agent AS agent, a.currency_type AS currency, SUM(le.amount) AS cost
      FROM budget_ledger_entries le JOIN budget_accounts a ON a.id = le.account_id
     WHERE le.entry_type = 'SPEND' AND le.reported_by <> 'provider' AND le.cost_category = 'execution' AND le.objective_id = ANY(${ids})
       AND le.contributor_agent IS NOT NULL
     GROUP BY le.contributor_agent, a.currency_type`;
  const byAgent = new Map<string, CostVector>();
  const totals: CostVector = {};
  for (const r of rows) {
    const c = Number(r.cost);
    const av = byAgent.get(r.agent) ?? {};
    av[r.currency] = c;
    byAgent.set(r.agent, av);
    totals[r.currency] = (totals[r.currency] ?? 0) + c;
  }
  return [...byAgent.entries()].map(([agent_id, cost]) => ({
    agent_id, cost,
    share: Object.fromEntries(Object.entries(cost).map(([cur, amt]) => [cur, (totals[cur] ?? 0) > 0 ? amt / totals[cur]! : 0])),
  }));
}

export interface NodeCostShare { node_id: string; cost: CostVector; share: CostVector; }

export async function getObjectiveCostByNode(sql: DB, objective_id: string, opts: { rollup?: boolean } = {}): Promise<NodeCostShare[]> {
  const ids = opts.rollup ? [objective_id, ...await getObjectiveDescendants(sql, objective_id)] : [objective_id];
  const rows = await sql<Array<{ node: string; currency: string; cost: string }>>`
    SELECT a.org_node_id AS node, a.currency_type AS currency, SUM(le.amount) AS cost
      FROM budget_ledger_entries le JOIN budget_accounts a ON a.id = le.account_id
     WHERE le.entry_type = 'SPEND' AND le.reported_by <> 'provider' AND le.cost_category = 'execution' AND le.objective_id = ANY(${ids})
     GROUP BY a.org_node_id, a.currency_type`;
  const byNode = new Map<string, CostVector>();
  const totals: CostVector = {};
  for (const r of rows) {
    const c = Number(r.cost);
    const nv = byNode.get(r.node) ?? {};
    nv[r.currency] = c;
    byNode.set(r.node, nv);
    totals[r.currency] = (totals[r.currency] ?? 0) + c;
  }
  return [...byNode.entries()].map(([node_id, cost]) => ({
    node_id, cost,
    share: Object.fromEntries(Object.entries(cost).map(([cur, amt]) => [cur, (totals[cur] ?? 0) > 0 ? amt / totals[cur]! : 0])),
  }));
}
