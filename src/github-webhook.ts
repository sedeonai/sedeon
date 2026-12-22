import { createHmac, timingSafeEqual } from 'node:crypto';
import type { DB } from './db.ts';
import { reviseRealityBelief, type RealityObservation, type RevisionResult } from './reality-belief.ts';

/** rawBody must be the raw text before parsing (re-serializing breaks the signature). timingSafeEqual throws on different lengths, so filter those first. */
export function verifyGithubSignature(rawBody: string, signature: string | null | undefined, secret: string): boolean {
  if (!secret || !signature?.startsWith('sha256=')) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** entity_ref must have exactly the same format as polling (realityEntityRef) — otherwise the two sources do not gather into one belief. observed_at is issue.updated_at, not the receive time — with the receive time, a late redelivery would always look newest and defeat the stale judgement. */
export function observationFromIssueEvent(
  event: string | null | undefined,
  payload: unknown,
  deliveryId: string | null | undefined,
): RealityObservation | null {
  if (event !== 'issues') return null;
  const p = payload as { repository?: { full_name?: unknown }; issue?: { number?: unknown; state?: unknown; updated_at?: unknown } };
  const full = p?.repository?.['full_name'];
  const num = p?.issue?.['number'];
  const state = p?.issue?.['state'];
  if (typeof full !== 'string' || typeof num !== 'number' || typeof state !== 'string') return null;
  const updated = p.issue?.['updated_at'];
  const observedAt = typeof updated === 'string' ? Date.parse(updated) : NaN;
  // Without the issue's own time there is no observation — the receive time would make a late redelivery look newest.
  if (!Number.isFinite(observedAt)) return null;
  return {
    entity_ref: `github:${full}#${num}`,
    field: 'state',
    value: state,
    observed_at: observedAt,
    source: 'webhook:github',
    // Keep confidence the same as polling — freshness is expressed by observed_at, and which source to trust more is not decided here.
    confidence: 0.9,
    ...(deliveryId ? { observation_id: deliveryId } : {}),
  };
}

export interface WebhookResult {
  ok: boolean;
  reason: string;
  decision?: RevisionResult['decision'];
  entity_ref?: string;
}

/** The caller verifies the signature first. This only assembles the observation and passes it on; it has no merge policy (the verdict is reviseRealityBelief's job). */
export async function handleGithubWebhook(
  sql: DB,
  args: { event: string | null | undefined; delivery: string | null | undefined; payload: unknown; org_id: string | null | undefined; ts?: number },
): Promise<WebhookResult> {
  const obs = observationFromIssueEvent(args.event, args.payload, args.delivery);
  if (!obs) return { ok: true, reason: args.event === 'issues' ? 'bad_payload' : 'ignored_event' };
  if (!args.org_id) return { ok: true, reason: 'no_org', entity_ref: obs.entity_ref };
  const r = await reviseRealityBelief(sql, args.org_id, obs, args.ts != null ? { ts: args.ts } : {});
  return { ok: true, reason: 'revised', decision: r.decision, entity_ref: obs.entity_ref };
}
