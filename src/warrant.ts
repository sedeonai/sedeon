export type ObservationType =
  | 'direct_observation'
  | 'external_claim'
  | 'inference'
  | 'rumor';

// Weights are used only for computation, and the type is kept for storage, display, and audit — what a human can read and argue with is the type, not the score.
export const WARRANT_WEIGHT: Record<ObservationType, number> = {
  direct_observation: 1.0,
  external_claim: 0.6,
  inference: 0.5,
  rumor: 0.2,
};

// Unspecified is conservatively external_claim — trust in direct observation is gained only by claiming it explicitly.
export const DEFAULT_OBSERVATION_TYPE: ObservationType = 'external_claim';

export function isObservationType(t: unknown): t is ObservationType {
  return typeof t === 'string' && t in WARRANT_WEIGHT;
}

export function warrantWeight(t: string | null | undefined): number {
  return isObservationType(t) ? WARRANT_WEIGHT[t] : WARRANT_WEIGHT[DEFAULT_OBSERVATION_TYPE];
}

/** If not grounded (the grounds resolve to a real observation event), lower the direct_observation label to the default — so a label alone cannot get past burden or priority.
 *  Forging the observation event itself is not prevented (it closes only with independent attribution and an external anchor). */
export function verifiedWarrant(claimed: string | null | undefined, grounded: boolean): ObservationType {
  const w = isObservationType(claimed) ? claimed : DEFAULT_OBSERVATION_TYPE;
  return (w === 'direct_observation' && !grounded) ? DEFAULT_OBSERVATION_TYPE : w;
}

/** Pick the strongest — if even one DIRECT ground exists it gets that much trust (so it is not conservatively underrated). */
export function strongestWarrant(types: Array<string | null | undefined>): ObservationType {
  let best: ObservationType | null = null;
  let bestW = -Infinity;
  for (const t of types) {
    if (isObservationType(t) && WARRANT_WEIGHT[t] > bestW) {
      best = t;
      bestW = WARRANT_WEIGHT[t];
    }
  }
  // The default applies only when no type is stated — a belief made only of rumor must not be promoted to the default.
  return best ?? DEFAULT_OBSERVATION_TYPE;
}
