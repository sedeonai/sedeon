import type { DB } from './db.ts';
import { getObjectiveCost, type CostVector } from './budget.ts';
import { getObjectiveReality } from './okr.ts';

export interface ObjectiveROI {
  reality: number | null;   // 0~1 (average over KRs that have a metric) · null means it cannot be measured
  kr_count: number;
  /** If kr_count is 0 but this value is positive, it is not that there are no KRs, but that values have not come in yet. */
  metric_backed_kr_count: number;
  cost: CostVector;
  roi: CostVector;          // kept per currency — merging into one number makes people chase that number. Currencies with zero cost are omitted
}

/** With rollup, also adds the sub-objectives in the align tree. */
export async function getObjectiveROI(sql: DB, objective_id: string, opts: { rollup?: boolean } = {}): Promise<ObjectiveROI> {
  const [reality, cost] = await Promise.all([
    getObjectiveReality(sql, objective_id, opts),
    getObjectiveCost(sql, objective_id, opts),
  ]);
  const roi: CostVector = {};
  if (reality.progress != null) {
    for (const [currency, amount] of Object.entries(cost)) {
      if (amount > 0) roi[currency] = reality.progress / amount;
    }
  }
  return { reality: reality.progress, kr_count: reality.kr_count, metric_backed_kr_count: reality.metric_backed_kr_count, cost, roi };
}
