export type OverspendMode = 'allow' | 'warn' | 'block';

export interface BudgetPolicy {
  spend: OverspendMode;
  allocate: OverspendMode;
}

// Both default to warn — SPEND is consumption that already happened, so refusing the record does not undo it and only makes the ledger false.
// A block on ALLOCATE is useful, but an allocation that expects budget about to arrive can be legitimate, so it is opt-in.
export const DEFAULT_BUDGET_POLICY: BudgetPolicy = { spend: 'warn', allocate: 'warn' };

export interface BudgetVerdict {
  status: 'ok' | 'warn' | 'block';
  remaining_before: number;
  remaining_after: number;
  deficit: number;
  mode: OverspendMode;
}

/** Only judges — on block the caller must throw. delta is the amount by which remaining shrinks (positive). */
export function evaluateBudget(remaining_before: number, delta: number, kind: 'spend' | 'allocate',
  policy: BudgetPolicy = DEFAULT_BUDGET_POLICY): BudgetVerdict {
  const remaining_after = remaining_before - delta;
  const over = remaining_after < 0;
  const mode = kind === 'spend' ? policy.spend : policy.allocate;
  const status: BudgetVerdict['status'] = !over ? 'ok' : (mode === 'block' ? 'block' : mode === 'warn' ? 'warn' : 'ok');
  return { status, remaining_before, remaining_after, deficit: over ? -remaining_after : 0, mode };
}
