import type { DB } from './db.ts';
import { makeNoiseClassifier, type NoiseClassifier } from './noise.ts';
import { now } from './db.ts';
import { enqueueJob } from './jobs.ts';
import { sessionMayHaveUnconsumed, unconsumedEvent } from './event-cursor.ts';
import { proposalEscalated } from './messages.ts';
import { countedWindow, type ListWindow } from './list-window.ts';
import type { Scorer } from './scorer.ts';

export interface TurnModuloOpts {
  user_id: string;
  agent_id: string;
  session_id: string;
  threshold: number;
}
export async function evalTurnModulo(
  sql: DB, opts: TurnModuloOpts,
): Promise<{ enqueued: boolean }> {
  if (opts.threshold <= 0) return { enqueued: false };
  const rows = await sql<Array<{ n: number | string }>>`
    SELECT COUNT(*)::bigint AS n FROM events
    WHERE user_id = ${opts.user_id}
      AND agent_id = ${opts.agent_id}
      AND session_id = ${opts.session_id}
      AND kind = 'utterance'
  `;
  const n = Number(rows[0]?.n ?? 0);
  if (n === 0 || n % opts.threshold !== 0) return { enqueued: false };
  const r = await enqueueJob(sql, 'consolidate_session', {
    user_id: opts.user_id,
    agent_id: opts.agent_id,
    session_id: opts.session_id,
  }, 'turn_modulo');
  return { enqueued: r.created };
}

export interface SessionEndOpts {
  user_id: string;
  agent_id: string;
  session_id: string;
}
export async function evalSessionEnd(
  sql: DB, opts: SessionEndOpts,
): Promise<{ enqueued: boolean }> {
  const r = await enqueueJob(sql, 'consolidate_session', {
    user_id: opts.user_id,
    agent_id: opts.agent_id,
    session_id: opts.session_id,
  }, 'session_end');
  return { enqueued: r.created };
}

export interface IdleOpts {
  idle_minutes: number;
  asOf?: number;
}
interface IdleSession { user_id: string; agent_id: string; session_id: string; last_ts: number | string; }

export async function findIdleSessions(sql: DB, opts: IdleOpts): Promise<IdleSession[]> {
  const tNow = opts.asOf ?? now();
  const cutoff = tNow - opts.idle_minutes * 60_000;
  // A session compressed once comes back when it holds an event the compressor has not consumed — the compressor's own test
  // (the agent's passages at every level, by id near the cursor), checked cheaply per session first and then exactly.
  return sql<IdleSession[]>`
    WITH idle AS (
      SELECT e.user_id, e.agent_id, e.session_id, MAX(e.ts) AS last_ts
      FROM events e
      WHERE e.session_id IS NOT NULL
      GROUP BY e.user_id, e.agent_id, e.session_id
      HAVING MAX(e.ts) < ${cutoff} AND ${sessionMayHaveUnconsumed(sql)}
    )
    SELECT g.user_id, g.agent_id, g.session_id, g.last_ts
    FROM idle g
    WHERE EXISTS (SELECT 1 FROM events e
                   WHERE e.user_id = g.user_id AND e.agent_id = g.agent_id AND e.session_id = g.session_id
                     AND ${unconsumedEvent(sql)})
    ORDER BY g.last_ts, g.user_id, g.agent_id, g.session_id
  `;
}

export async function evalIdle(sql: DB, opts: IdleOpts): Promise<{ enqueued: number }> {
  const sessions = await findIdleSessions(sql, opts);
  let enqueued = 0;
  for (const s of sessions) {
    const r = await enqueueJob(sql, 'consolidate_session', {
      user_id: s.user_id,
      agent_id: s.agent_id,
      session_id: s.session_id,
    }, 'idle');
    if (r.created) enqueued++;
  }
  return { enqueued };
}

export interface ScanPendingProposalsOpts {
  now?: number;
  reversibleFor?: (message_id: string) => boolean;
  limit?: number;
  scope?: string;
}
export interface PendingProposalRow {
  id: string;
  default_action_at: number;
  payload: unknown;
  org_id: string | null;
}

export async function scanPendingProposals(
  sql: DB, opts: ScanPendingProposalsOpts = {},
): Promise<number> {
  return (await scanPendingProposalsWindow(sql, opts)).enqueued;
}

// Leave out proposals already raised to a human — an irreversible proposal stays unacknowledged after being raised, is picked up again every tick, and blocks the oldest-first window.
// If reversible is unknown, treat it as false (irreversible) — when unsure, raising it to a human is safer.
export async function scanPendingProposalsWindow(
  sql: DB, opts: ScanPendingProposalsOpts = {},
): Promise<{ enqueued: number; window: ListWindow }> {
  const tNow = opts.now ?? now();
  const limit = opts.limit ?? 100;
  // acked_at IS NULL and speech_act = 'PROPOSE' must match the condition of the partial index idx_msg_pending_propose for the index to be used.
  const where = () => sql`acked_at IS NULL
          AND speech_act = 'PROPOSE'
          AND default_action_at IS NOT NULL
          AND default_action_at <= ${tNow}
          ${opts.scope !== undefined ? sql`AND scope = ${opts.scope}` : sql``}
          AND NOT ${proposalEscalated(sql)}`;
  const rows = await sql<PendingProposalRow[]>`
        SELECT id, default_action_at, payload, org_id
        FROM messages
        WHERE ${where()}
        ORDER BY default_action_at ASC, id ASC
        LIMIT ${limit}
      `;
  const [c] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM messages WHERE ${where()}`;
  const window = countedWindow(rows.length, Math.max(Number(c?.n ?? 0), rows.length), limit, 'oldest due first');
  let enqueued = 0;
  for (const r of rows) {
    const payloadReversible = (r.payload && typeof r.payload === 'object'
      && 'reversible' in r.payload)
      ? Boolean((r.payload as Record<string, unknown>)['reversible'])
      : undefined;
    const reversible = opts.reversibleFor
      ? opts.reversibleFor(r.id)
      : payloadReversible ?? false;
    const res = await enqueueJob(sql, 'process_proposal', {
      message_id: r.id,
      reversible,
    }, 'cron', { org_id: r.org_id });
    if (res.created) enqueued++;
  }
  return { enqueued, window };
}

export interface TickOpts {
  idle_minutes?: number;
  asOf?: number;
  scan_proposals?: boolean;
  scan_exploration?: boolean;
  reclaim_probes?: boolean;
  sweep_meetings?: boolean;
}
export interface TickResult {
  enqueued_idle: number;
  enqueued_proposals: number;
  proposals_due_left: number;
  enqueued_exploration: number;
  reclaimed_probes: number;
  swept_meetings: number;
  meeting_invites_repaired: number;
  meeting_unresponsive: number;      // Number of times the convener was told of non-response after the response window passed
  removed_unsent_files: number;      // Uploaded files that no message carried within a day
}

export async function runTick(sql: DB, opts: TickOpts = {}): Promise<TickResult> {
  const result: TickResult = { enqueued_idle: 0, enqueued_proposals: 0, proposals_due_left: 0, enqueued_exploration: 0, reclaimed_probes: 0, swept_meetings: 0, meeting_invites_repaired: 0, meeting_unresponsive: 0, removed_unsent_files: 0 };
  // 0 is also an enabled value — include all without waiting for uncompressed sessions. To turn it off, give no value.
  if (opts.idle_minutes !== undefined && opts.idle_minutes >= 0) {
    result.enqueued_idle = (await evalIdle(sql, {
      idle_minutes: opts.idle_minutes,
      asOf: opts.asOf,
    })).enqueued;
  }
  if (opts.scan_proposals) {
    const scan = await scanPendingProposalsWindow(sql, { now: opts.asOf });
    result.enqueued_proposals = scan.enqueued;
    result.proposals_due_left = scan.window.omitted ?? 0;
  }
  // Time signals such as silence and aging cannot create events themselves, so the tick wakes the allocator.
  if (opts.scan_exploration) {
    result.enqueued_exploration = await scanExplorationAllocator(sql);
  }
  if (opts.reclaim_probes) {
    const { reclaimStaleTasks } = await import('./execqueue.ts');
    result.reclaimed_probes = await reclaimStaleTasks(sql, opts.asOf !== undefined ? { ts: opts.asOf } : {});
  }
  // Close by the real time, not asOf — the handler that stamps the meeting deadline uses real time, so it must be the same clock.
  if (opts.sweep_meetings) {
    const { sweepDueMeetings, sweepMeetingNotices } = await import('./meetings.ts');
    result.swept_meetings = await sweepDueMeetings(sql, {});
    // Close the meetings to be closed first — so that invitations are not filled into, and non-response is not reported for, a closed meeting.
    const notices = await sweepMeetingNotices(sql, {});
    result.meeting_invites_repaired = notices.invites_repaired;
    result.meeting_unresponsive = notices.escalated;
  }
  // Always on: storage that nothing refers to has no setting that would keep it.
  const { removeUnsentAttachments } = await import('./attachments.ts');
  result.removed_unsent_files = await removeUnsentAttachments(sql, {});
  return result;
}

export async function scanExplorationAllocator(sql: DB): Promise<number> {
  const orgs = await sql<Array<{ org_id: string | null }>>`
    SELECT DISTINCT org_id FROM (
      SELECT org_id FROM candidate_dimensions WHERE status = 'active'
      UNION
      SELECT org_id FROM memories
       WHERE kind = 'belief' AND invalid_at IS NULL
         AND meta_json->>'canon' = 'true' AND parent_id IS NOT NULL
    ) t
  `;
  let enqueued = 0;
  for (const row of orgs) {
    const r = await enqueueJob(sql, 'allocate_exploration', { org_id: row.org_id ?? undefined }, 'cron');
    if (r.created) enqueued++;
  }
  return enqueued;
}

export function tickOptsFromEnv(env: NodeJS.ProcessEnv = process.env): TickOpts {
  const idleStr = env['SEDEON_TRIGGER_IDLE_MINUTES'];
  const idle = idleStr !== undefined ? Number(idleStr) : undefined;
  return {
    idle_minutes: Number.isFinite(idle) && idle! >= 0 ? idle : undefined,
    scan_exploration: env['SEDEON_TRIGGER_EXPLORATION'] === 'on',
    reclaim_probes: env['SEDEON_PROBE_QUEUE'] !== 'off',
    // The proposal timer is off by default — the process_proposal handler is registered only when escalate_target is set.
    scan_proposals: env['SEDEON_TRIGGER_PROPOSAL_TIMER'] === 'on',
    sweep_meetings: env['SEDEON_MEETING_SWEEP'] !== 'off',
  };
}

/** The noise gate of remember() runs only when the caller passes trigger.observe — each entry point fills it with this value. */
export function observeTriggerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): { classifier: NoiseClassifier } | undefined {
  if (env['SEDEON_OBSERVE_GATE'] !== 'on') return undefined;
  return { classifier: makeNoiseClassifier() };
}

/** Default 1 — if larger, records that cannot fill N at the end of a session are not compressed (the idle and session_end triggers are off by default). A pending job of the same session absorbs later records, so jobs do not grow per record. */
export function turnModuloThresholdFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const s = env['SEDEON_TRIGGER_TURN_MODULO'];
  if (s === undefined || s === '') return 1;
  if (s === 'off') return undefined;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export interface ImportanceOpts {
  user_id: string;
  agent_id: string;
  session_id: string;
  content: string;
  content_hash: string;
  event_id: string;
  threshold: number;
  scorer: Scorer;
  llm_consolidate?: boolean;
}
export interface ImportanceResult {
  scored: boolean;
  score: number;
  accumulated: number;
  enqueued: boolean;
}

/** Call only for an utterance with a session_id — this function does not check that. */
export async function evalImportance(
  sql: DB, opts: ImportanceOpts,
): Promise<ImportanceResult> {
  const cached = await sql<Array<{ importance: number }>>`
    SELECT importance FROM events
    WHERE content_hash = ${opts.content_hash}
      AND importance IS NOT NULL
      AND id <> ${opts.event_id}
    LIMIT 1
  `;

  let score: number;
  let scored = false;
  if (cached.length > 0) {
    score = Number(cached[0]!.importance);
  } else {
    const result = await opts.scorer.score(opts.content);
    score = result.score;
    scored = true;
  }

  await sql`
    UPDATE events SET importance = ${score}
    WHERE id = ${opts.event_id}
  `;

  const accRow = await sql<Array<{ acc: number | string | null }>>`
    SELECT COALESCE(SUM(e.importance), 0)::bigint AS acc
    FROM events e
    WHERE e.user_id = ${opts.user_id}
      AND e.agent_id = ${opts.agent_id}
      AND e.session_id = ${opts.session_id}
      AND e.importance IS NOT NULL
      AND ${unconsumedEvent(sql)}
  `;
  const accumulated = Number(accRow[0]?.acc ?? 0);

  let enqueued = false;
  if (accumulated >= opts.threshold) {
    const payload: { user_id: string; agent_id: string; session_id: string; llm?: boolean } = {
      user_id: opts.user_id,
      agent_id: opts.agent_id,
      session_id: opts.session_id,
    };
    if (opts.llm_consolidate) payload.llm = true;
    const r = await enqueueJob(sql, 'consolidate_session', payload, 'importance');
    enqueued = r.created;
  }

  return { scored, score, accumulated, enqueued };
}

export interface ImportanceEnvCfg {
  threshold: number;
  llm_consolidate: boolean;
}
export function importanceCfgFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ImportanceEnvCfg | undefined {
  const s = env['SEDEON_TRIGGER_IMPORTANCE_THRESHOLD'];
  if (!s) return undefined;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return {
    threshold: n,
    llm_consolidate: env['SEDEON_TRIGGER_IMPORTANCE_LLM'] === '1' ||
                     env['SEDEON_TRIGGER_IMPORTANCE_LLM'] === 'true',
  };
}
