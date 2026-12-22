import type { DB } from './db.ts';
import { now } from './db.ts';
import { disclosureObsInOrg } from './disclosure.ts';

export type RiskLevel = 'N0' | 'N1' | 'N2' | 'N3' | 'N4';

export interface RiskAssessment {
  receiver_agent: string;
  score: number;          // normalized 0..1
  level: RiskLevel;
  deny_ratio: number;
  focus: number;
  external: boolean;
  burst: number;
  attempts: number;
}

const HALF_LIFE_MS = 7 * 24 * 3600 * 1000;
const WINDOW_MS = 30 * 24 * 3600 * 1000;
const BURST_MS = 60 * 60 * 1000;
const FOCUS_SAT = 6;
const BURST_SAT = 6;
const SMOOTH_K = 3;
const MIN_EVENTS = 2;
const W = { denyRatio: 1.0, focus: 0.6, burst: 0.4 } as const;
const W_SUM = W.denyRatio + W.focus + W.burst;
// external is an amplification, not a weight — so a new external with no activity does not become N1 on that alone.
const EXTERNAL_MULT = 1.25;
// Must be in descending order — riskLevelOf picks the first threshold exceeded.
const LEVEL_THRESHOLDS: ReadonlyArray<readonly [number, RiskLevel]> = [
  [0.75, 'N4'], [0.55, 'N3'], [0.35, 'N2'], [0.18, 'N1'],
];

export function riskLevelOf(scoreNorm: number): RiskLevel {
  for (const [thr, lv] of LEVEL_THRESHOLDS) if (scoreNorm >= thr) return lv;
  return 'N0';
}

// Risk only lowers the disclosure level of content that passed clearance — it does not replace clearance but adds on top of it.
export type DisclosureLevel = 'FULL_DISCLOSE' | 'SAFE_SUMMARY' | 'EXISTENCE_ONLY' | 'REFUSE';
export function riskToDisclosureLevel(level: RiskLevel): DisclosureLevel {
  switch (level) {
    case 'N4': return 'REFUSE';
    case 'N3': return 'EXISTENCE_ONLY';
    case 'N2': return 'SAFE_SUMMARY';
    default: return 'FULL_DISCLOSE';   // N0, N1(warning only)
  }
}

interface ObsRow { ts: number | string; decision: string; denied_json: unknown }

/** Counts with time decay, ratios and vectors rather than raw counts — to withstand tuning such as stopping just below the threshold and trying again.
 *  Only yields the score; enforcement is up to the consumer. */
export async function computeReceiverRisk(
  sql: DB,
  opts: { receiver_agent: string; org_id?: string; conversation_id?: string; t?: number },
): Promise<RiskAssessment> {
  const t = opts.t ?? now();
  const since = t - WINDOW_MS;
  const rows = await sql<ObsRow[]>`
    SELECT ts, decision, denied_json FROM disclosure_observations
    WHERE receiver_agent_id = ${opts.receiver_agent} AND ts >= ${since}
      ${opts.org_id ? sql`AND ${disclosureObsInOrg(sql, opts.org_id)}` : sql``}
      ${opts.conversation_id ? sql`AND conversation_id = ${opts.conversation_id}` : sql``}`;

  const decay = (age: number) => Math.pow(0.5, age / HALF_LIFE_MS);
  let wAttempts = 0, wDeny = 0, burst = 0, denyCount = 0;
  const focusMap = new Map<string, number>();
  for (const r of rows) {
    const age = t - Number(r.ts);
    const w = decay(age);
    wAttempts += w;
    // Count by denied_json, not by decision — a meeting utterance has decision='allow' while quoting a belief it cannot see, leaving denied_json.
    const denied = Array.isArray(r.denied_json) ? r.denied_json : [];
    if (denied.length === 0) continue;
    wDeny += w;
    denyCount += 1;
    if (age <= BURST_MS) burst += 1;
    for (const d of denied) {
      const mid = (d as { memory_id?: unknown })?.memory_id;
      if (typeof mid === 'string') focusMap.set(mid, (focusMap.get(mid) ?? 0) + w);
    }
  }
  // Laplace smoothing: prevents a small sample (1/1=1.0) from instantly maxing out → a single occurrence stays low, repetition raises it.
  const deny_ratio = wAttempts > 0 ? wDeny / (wAttempts + SMOOTH_K) : 0;
  const focus = focusMap.size ? Math.max(...focusMap.values()) : 0;

  const ext = await sql<Array<{ kind: string }>>`SELECT kind FROM agents WHERE agent_id = ${opts.receiver_agent}`;
  const external = ext[0]?.kind === 'external';

  // focus and burst are repetition signals — one occurrence stays 0, accumulation starts from the second and reaches full marks at SAT.
  const focusN = Math.min(1, Math.max(0, focus - 1) / (FOCUS_SAT - 1));
  const burstN = Math.min(1, Math.max(0, burst - 1) / (BURST_SAT - 1));
  const behavior = (W.denyRatio * deny_ratio + W.focus * focusN + W.burst * burstN) / W_SUM;
  // A single attempt may have been made by mistake, so below MIN_EVENTS it stays 0.
  const score = denyCount < MIN_EVENTS ? 0 : Math.min(1, behavior * (external ? EXTERNAL_MULT : 1));

  return {
    receiver_agent: opts.receiver_agent,
    score, level: riskLevelOf(score),
    deny_ratio, focus, external, burst, attempts: wAttempts,
  };
}

const WARN_DEDUP_MS = 6 * 3600 * 1000;
export async function warnReceiver(
  sql: DB, opts: { receiver_agent: string; risk_level?: RiskLevel; org_id?: string; conversation_id?: string; t?: number },
): Promise<boolean> {
  const t = opts.t ?? now();
  const level = opts.risk_level
    ?? (await computeReceiverRisk(sql, { receiver_agent: opts.receiver_agent, org_id: opts.org_id, conversation_id: opts.conversation_id, t })).level;
  if (level === 'N0') return false;
  const since = t - WARN_DEDUP_MS;
  const existing = await sql`SELECT id FROM messages WHERE to_agent = ${opts.receiver_agent}
    AND from_agent = 'system:risk' AND (payload->>'kind') = 'risk_warning' AND ts >= ${since} LIMIT 1`;
  if (existing.length) return false;
  // The warning is advisory — a delivery failure (cross_org etc.) must not break the enforcement path (best-effort).
  try {
    const { sendMessage } = await import('./messages.ts');
    await sendMessage(sql, {
      from_agent: 'system:risk', to_agent: opts.receiver_agent, speech_act: 'ESCALATE', scope: 'risk',
      subject: `access-pattern warning (risk ${level})`,
      // Do not blame the recipient — the score comes from observations on the sender side, and there is no observation that the recipient attempted anything.
      payload: { kind: 'risk_warning', level, reason: 'this channel repeatedly carried messages with undisclosable content stripped (channel risk, not an accusation)' },
      ...(opts.org_id ? { org_id: opts.org_id } : {}), ts: t,
    });
    return true;
  } catch { return false; }
}
