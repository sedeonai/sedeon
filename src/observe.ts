import type { DB } from './db.ts';
import { ulid, contentHash, now } from './db.ts';
import { enqueueJob } from './jobs.ts';
import { recordAnomaly } from './anomaly.ts';
import { maybeTriggerClusterSweep } from './scout.ts';
import type { NoiseClassifier } from './noise.ts';
import { strongestWarrant } from './warrant.ts';
import type { MemoryType, TmtLevel } from './types.ts';

const OBSERVED_BELIEF_CONFIDENCE = 0.5;

export interface ConsolidateObsResult {
  belief_id: string | null;
  consolidated_event_ids: string[];
  source_refs: string[];
  holder: string;
  parent_id: string;
}

/** Observations are raised only as beliefs held by the observer (an observation alone is no grounds for a fact) — this is an internal job that does not pass believe()'s token gate, so that rule is kept here separately. */
export async function consolidateObservations(
  sql: DB,
  opts: { user_id: string; org_id?: string; agent_id: string; parent_id: string; ts?: number },
): Promise<ConsolidateObsResult> {
  const ts = opts.ts ?? now();
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``;

  const rows = await sql<Array<{ id: string; content: string; source_ref: string | null; observation_type: string | null }>>`
    SELECT id, content, meta_json->>'source_ref' AS source_ref,
           meta_json->>'observation_type' AS observation_type
      FROM events
     WHERE kind = 'observation'
       AND agent_id = ${opts.agent_id}
       AND meta_json->>'observe_parent' = ${opts.parent_id}
       AND meta_json->>'consolidated_into' IS NULL
       AND meta_json->>'noise' IS NULL
       ${orgFilter}
     ORDER BY ts ASC
  `;
  if (rows.length === 0) {
    return { belief_id: null, consolidated_event_ids: [], source_refs: [], holder: opts.agent_id, parent_id: opts.parent_id };
  }

  const topic = rows[0]!.content;
  const eventIds = rows.map(r => r.id);
  const source_refs = [...new Set(rows.map(r => r.source_ref).filter((s): s is string => !!s))];
  const warrant = strongestWarrant(rows.map(r => r.observation_type));
  const confidence = OBSERVED_BELIEF_CONFIDENCE;
  const newId = ulid(ts);
  const type: MemoryType = 'semantic';
  const tmt_level: TmtLevel = 'persona';
  const meta = { adopted_from: eventIds, source_refs, warrant, adopted_at: ts };

  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO memories
        (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, confidence,
         parent_id, topic_summary, compiled_truth, raw_dialogue,
         content_hash, source_event_ids, storage_tier,
         feedback_weight, importance_weight,
         created_at, valid_at, invalid_at, last_accessed,
         meta_json, superseded_by, is_private_default)
      VALUES
        (${newId}, ${opts.user_id}, ${opts.org_id ?? opts.user_id}, ${opts.agent_id}, ${type}, ${tmt_level}, 'belief',
         ${opts.agent_id}, ${confidence},
         ${opts.parent_id}, ${topic}, NULL, NULL,
         ${contentHash(topic)}, ${tx.json(eventIds as never)}, 'db_only',
         0.5, 0.5,
         ${ts}, ${ts}, NULL, ${ts},
         ${tx.json(meta as never)}, NULL, false)
    `;
    // Canon is not superseded — canon changes only through explicit verbs (supersede · revoke · annotate).
    // The new belief inherits the restriction of the belief it supersedes — otherwise content from a restricted source would be released as an unrestricted belief.
    const superseded = await tx<Array<{ id: string }>>`
      SELECT id FROM memories
       WHERE user_id = ${opts.user_id}
         AND kind = 'belief' AND holder = ${opts.agent_id}
         AND parent_id = ${opts.parent_id}
         AND invalid_at IS NULL AND id <> ${newId}
         AND NOT (COALESCE(meta_json->>'canon', '') = 'true' OR COALESCE(meta_json->>'canon_pending', '') = 'true')`;
    const { inheritPerms } = await import('./perms.ts');
    await inheritPerms(tx, { child_id: newId, parent_ids: superseded.map(r => r.id) });
    if (superseded.length > 0) {
      await tx`
        UPDATE memories
           SET invalid_at = ${ts}, superseded_by = ${newId}
         WHERE id = ANY(${superseded.map(r => r.id)})
      `;
    }
    await tx`
      UPDATE events
         SET meta_json = coalesce(meta_json, '{}'::jsonb) || ${tx.json({ consolidated_into: newId } as never)}
       WHERE id = ANY(${eventIds})
    `;
  });

  await recordAnomaly(sql, { parent_id: opts.parent_id, ...(opts.org_id ? { org_id: opts.org_id } : {}), ts });

  return { belief_id: newId, consolidated_event_ids: eventIds, source_refs, holder: opts.agent_id, parent_id: opts.parent_id };
}

export interface ObserveAdoptOpts {
  user_id: string;
  org_id?: string;
  agent_id: string;
  parent_id: string;
  content: string;
  content_hash: string;
  event_id: string;
  classifier: NoiseClassifier;
}
export interface ObserveAdoptResult {
  noise: boolean;
  reason: string;
  enqueued: boolean;
}

/** Called only for events whose kind is 'observation' and that have observe_parent — not re-checked here. */
export async function evalObservationAdoption(
  sql: DB, opts: ObserveAdoptOpts,
): Promise<ObserveAdoptResult> {
  // Duplicates are looked at only within the same observer · same parent — the same wording from a different observer is independent support, not noise.
  const orgFilter = opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``;
  const dup = await sql<Array<{ one: number }>>`
    SELECT 1 AS one FROM events
     WHERE content_hash = ${opts.content_hash}
       AND kind = 'observation' AND agent_id = ${opts.agent_id}
       AND meta_json->>'observe_parent' = ${opts.parent_id}
       AND id <> ${opts.event_id} ${orgFilter}
     LIMIT 1
  `;
  if (dup.length > 0) return await markNoise(sql, opts.event_id, 'dup');

  // Not filtered by importance — at observation time it cannot be known whether a weak signal is an early signal that matters later.
  const verdict = await opts.classifier.classify(opts.content);
  if (verdict.noise) return await markNoise(sql, opts.event_id, verdict.reason);

  // Do not put per-observation values in the payload — enqueueJob merges waiting jobs with the same (kind, payload), so even when observations pile up there is one job per (agent, parent).
  const payload = { user_id: opts.user_id, org_id: opts.org_id, agent_id: opts.agent_id, parent_id: opts.parent_id };
  const r = await enqueueJob(sql, 'consolidate_observations', payload, 'observe_adopt');
  await maybeTriggerClusterSweep(sql, opts.org_id);
  return { noise: false, reason: 'clean', enqueued: r.created };
}

async function markNoise(sql: DB, event_id: string, reason: string): Promise<ObserveAdoptResult> {
  await sql`
    UPDATE events
       SET meta_json = coalesce(meta_json, '{}'::jsonb) || ${sql.json({ noise: reason } as never)}
     WHERE id = ${event_id}
  `;
  return { noise: true, reason, enqueued: false };
}
