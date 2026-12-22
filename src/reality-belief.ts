import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { believe } from './memory.ts';
import { audit } from './perms.ts';

/** One anchor per (org, entity_ref) — a belief is superseded per (parent, holder), so the anchor must be reused for a single current model to remain. */
async function ensureRealityAnchor(sql: DB, org: string, entityRef: string, ts: number): Promise<string> {
  const existing = await sql<Array<{ id: string }>>`
    SELECT id FROM memories
     WHERE org_id = ${org} AND kind = 'fact'
       AND meta_json -> 'reality' ->> 'entity_ref' = ${entityRef}
       AND invalid_at IS NULL
     ORDER BY created_at ASC LIMIT 1
  `;
  if (existing[0]) return existing[0].id;

  const id = ulid(ts);
  await sql`
    INSERT INTO memories
      (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, confidence,
       topic_summary, compiled_truth, content_hash, source_event_ids, storage_tier,
       feedback_weight, importance_weight, created_at, valid_at, invalid_at, last_accessed, meta_json)
    VALUES
      (${id}, ${org}, ${org}, ${'agent:reality'}, 'semantic', 'persona', 'fact', NULL, NULL,
       ${'Reality anchor: ' + entityRef}, NULL, ${id}, ${sql.json([] as never)}, 'db_only',
       0.5, 0.5, ${ts}, ${ts}, NULL, ${ts},
       ${sql.json({ reality: { entity_ref: entityRef } } as never)})
  `;
  return id;
}

export interface BaseObservation {
  observed_at: number;        // when it was observed in reality (epoch ms) — differs from when the belief was recorded (valid_at)
  source: string;
  confidence: number;         // observation confidence ∈ [0,1].
  observation_id?: string;    // if present, filters redelivery of the same observation — usually absent for polling, present for webhooks
}
export interface RealityObservation extends BaseObservation {
  entity_ref: string;
  field: string;
  value: string;
}

/** Diagnostic of how the observation was handled — the comparator looks only at the current belief, not at this. */
export type RevisionDecision = 'ACCEPT' | 'UNCHANGED' | 'IGNORE_DUPLICATE' | 'IGNORE_STALE';
export interface RevisionResult { decision: RevisionDecision; currentBeliefId: string | null }

/** Supersedes only when the value changes.
 *  Do not call it when nothing could be observed (unknown) — the value passed in becomes the current model as is. */
export async function reviseRealityBelief(
  sql: DB, org: string, obs: RealityObservation, opts: { ts?: number; audit?: boolean } = {},
): Promise<RevisionResult> {
  const ts = opts.ts ?? now();
  const cur = await currentRealityBelief(sql, org, obs.entity_ref);

  let result: RevisionResult;
  if (obs.observation_id && cur?.observation_id && obs.observation_id === cur.observation_id) {
    // Redelivery is told apart by observation id only — the same value is not a redelivery but the UNCHANGED case below.
    result = { decision: 'IGNORE_DUPLICATE', currentBeliefId: cur.id };
  } else if (cur && cur.observed_at != null && obs.observed_at < cur.observed_at) {
    // Drop a late-arriving older observation so it does not roll back the current model.
    result = { decision: 'IGNORE_STALE', currentBeliefId: cur.id };
  } else if (cur && cur.observed === obs.value) {
    result = { decision: 'UNCHANGED', currentBeliefId: cur.id };
  } else {
    const anchor = await ensureRealityAnchor(sql, org, obs.entity_ref, ts);
    // Pin the holder to the org — whoever observes, the same belief is superseded.
    // meta's observation_id is a temporary cache for filtering the last redelivery — do not build features that rely on this field, so the belief does not become an observation history.
    const id = await believe(sql, {
      user_id: org, org_id: org, holder: org, parent_id: anchor,
      agent_id: 'agent:reality', belief_kind: 'REALITY_STATE',
      content: obs.value, confidence: obs.confidence, observed_at: obs.observed_at,
      meta: { reality: { entity_ref: obs.entity_ref, field: obs.field, observed: obs.value, source: obs.source, observation_id: obs.observation_id ?? null } },
      ts,
    });
    result = { decision: 'ACCEPT', currentBeliefId: id };
  }

  // By default only discarded observations (IGNORE_*) go to the audit log — they are stored nowhere else, so they are the only evidence when observation breaks.
  // ACCEPT is already in the belief history, and UNCHANGED would pile up every beat as noise.
  const envAudit = process.env['SEDEON_BELIEF_AUDIT'] ?? '';
  const discarded = result.decision === 'IGNORE_DUPLICATE' || result.decision === 'IGNORE_STALE';
  const doAudit = opts.audit
    ?? (/\b(1|on|true)\b/.test(envAudit) || (discarded && !/\b(0|off|false)\b/.test(envAudit)));
  if (doAudit && org) {
    await audit(sql, {
      actor: obs.source, op: 'BELIEF_REVISION', target_kind: 'belief', target_id: obs.entity_ref, org_id: org, ts,
      reason: result.decision,
      meta: { decision: result.decision, value: obs.value, observed_at: obs.observed_at, source: obs.source, observation_id: obs.observation_id ?? null, belief_id: result.currentBeliefId },
    });
  }
  return result;
}

export async function currentRealityBelief(
  sql: DB, org: string, entityRef: string,
): Promise<{ id: string; observed: string; confidence: number; observed_at: number | null; observation_id: string | null } | null> {
  const rows = await sql<Array<{ id: string; topic_summary: string; confidence: number | null; observed_at: string | number | null; observation_id: string | null }>>`
    SELECT m.id, m.topic_summary, m.confidence, m.observed_at,
           m.meta_json -> 'reality' ->> 'observation_id' AS observation_id
      FROM memories m
      JOIN memories a ON a.id = m.parent_id
     WHERE m.org_id = ${org} AND m.kind = 'belief' AND m.belief_kind = 'REALITY_STATE'
       AND m.invalid_at IS NULL
       AND a.kind = 'fact' AND a.meta_json -> 'reality' ->> 'entity_ref' = ${entityRef}
     ORDER BY m.valid_at DESC, m.created_at DESC LIMIT 1
  `;
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id, observed: r.topic_summary, confidence: r.confidence ?? 0,
    observed_at: r.observed_at == null ? null : Number(r.observed_at), observation_id: r.observation_id,
  };
}
