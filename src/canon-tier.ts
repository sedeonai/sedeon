export type CanonType = 'empirical' | 'normative';
export type Volatility = 'stable' | 'steady' | 'volatile';
export type Stakes = 'normal' | 'high' | 'critical';

export const DEFAULT_CANON_TYPE: CanonType = 'empirical';
export const DEFAULT_VOLATILITY: Volatility = 'steady';
export const DEFAULT_STAKES: Stakes = 'normal';

export function requiredResolveCap(stakes: Stakes): 'canon:ratify' | 'governance:critical' {
  return stakes === 'normal' ? 'canon:ratify' : 'governance:critical';
}

export function requiredQuorum(stakes: Stakes): number {
  return stakes === 'critical' ? 3 : stakes === 'high' ? 2 : 1;
}
export function parseStakes(s: string | null | undefined): Stakes {
  return (s === 'high' || s === 'critical') ? s : DEFAULT_STAKES;
}

/** The more a canon is expected not to change, the more independent evidence it takes to overturn — the review interval is not defined here; reviewIntervalDays in boundary.ts is the source of truth. */
export const VOLATILITY_CONFIG: Record<Volatility, { openMinIndependent: number }> = {
  stable:   { openMinIndependent: 4 },
  steady:   { openMinIndependent: 2 },
  volatile: { openMinIndependent: 1 },
};

// The review queue is ordered by stakes, so if the cost of opening a critical one is cheap, the top of the queue is bought for little — the cost of opening is raised with stakes too.
// Raising the coefficient also makes it harder to correct a wrong critical canon — before changing it, measure attack cost and correction cost together with test/epistemic/burden-tuning.test.ts.
export const STAKES_OPEN_BURDEN_MULT: Record<Stakes, number> = { normal: 1, high: 1.5, critical: 2 };

export function openBurden(volatility: string | null | undefined, stakes: string | null | undefined): number {
  return VOLATILITY_CONFIG[parseVolatility(volatility)].openMinIndependent * STAKES_OPEN_BURDEN_MULT[parseStakes(stakes)];
}

// A candidate must be cheap to open and revocable by one party (an easily reversed stage) — without authority_level, treat it as operational and guard it strongly.
export const CANDIDATE_OPEN_BURDEN = 1;

export function openBurdenFor(authority_level: string | null | undefined, volatility: string | null | undefined, stakes: string | null | undefined): number {
  return authority_level === 'candidate' ? CANDIDATE_OPEN_BURDEN : openBurden(volatility, stakes);
}

export function requiredQuorumFor(authority_level: string | null | undefined, stakes: Stakes): number {
  return authority_level === 'candidate' ? 1 : requiredQuorum(stakes);
}

export function parseCanonType(t: string | null | undefined): CanonType {
  return t === 'normative' ? 'normative' : DEFAULT_CANON_TYPE;
}
export function parseVolatility(v: string | null | undefined): Volatility {
  return (v === 'stable' || v === 'volatile') ? v : DEFAULT_VOLATILITY;
}
