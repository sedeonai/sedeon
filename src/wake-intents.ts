import type postgres from 'postgres';
import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { clipWithMarker, countedWindow, windowNote, type ListWindow } from './list-window.ts';
import { recordAgentEvents, wakeEvent } from './agent-events.ts';
import { clampListLimit, encodeListCursor, decodeListCursor } from './list-cursor.ts';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type SqlLike = postgres.ISql<{}>;

export type WakeReason = 'urgent_report' | 'urgent_invite' | 'call_overdue' | 'escalation';
export const WAKE_REASONS: readonly WakeReason[] = ['urgent_report', 'urgent_invite', 'call_overdue', 'escalation'];
export type WakeState = 'pending' | 'claimed' | 'consumed' | 'expired';

export interface WakeIntent {
  id: string; org_id: string; agent_id: string; reason: WakeReason;
  source_kind: string; source_id: string; dedupe_key: string; state: WakeState;
  created_at: number; claimed_by: string | null; claimed_at: number | null; lease_until: number | null;
  claim_count: number; consumed_at: number | null; expired_at: number | null;
  deferred_at: number | null; defer_count: number; deferred_by: string | null;
}

/** Default lease the runner takes — enough time for one session to start and leave its first action. */
export const DEFAULT_WAKE_LEASE_MS = 10 * 60 * 1000;
export const WAKE_NOTICE_SENDER = 'system:urgent';
/** Keeps the order and caps the number of claims — so one resident that leaves no trace does not spend the whole budget on the oldest slot (up to the first re-claim it is treated as a transient fault). */
export const WAKE_STALL_CLAIMS = 2;

interface Row {
  id: string; org_id: string; agent_id: string; reason: string; source_kind: string; source_id: string;
  dedupe_key: string; state: string; created_at: string | number; claimed_by: string | null;
  claimed_at: string | number | null; lease_until: string | number | null; claim_count: number;
  consumed_at: string | number | null; expired_at: string | number | null;
  deferred_at: string | number | null; defer_count: number | null; deferred_by: string | null;
}
const num = (v: string | number | null): number | null => (v == null ? null : Number(v));
function hydrate(r: Row): WakeIntent {
  return {
    id: r.id, org_id: r.org_id, agent_id: r.agent_id, reason: r.reason as WakeReason,
    source_kind: r.source_kind, source_id: r.source_id, dedupe_key: r.dedupe_key, state: r.state as WakeState,
    created_at: Number(r.created_at), claimed_by: r.claimed_by, claimed_at: num(r.claimed_at),
    lease_until: num(r.lease_until), claim_count: Number(r.claim_count),
    consumed_at: num(r.consumed_at), expired_at: num(r.expired_at),
    deferred_at: num(r.deferred_at), defer_count: Number(r.defer_count ?? 0), deferred_by: r.deferred_by ?? null,
  };
}

/** Call in the same transaction as the event that makes the intent — they remain or vanish together (so it takes SqlLike). */
export async function createWakeIntent(
  sql: SqlLike,
  opts: { org_id: string; agent_id: string; reason: WakeReason; source_kind: string; source_id: string; dedupe_key?: string; t?: number },
): Promise<{ id: string; created: boolean }> {
  if (!WAKE_REASONS.includes(opts.reason)) throw new Error(`createWakeIntent: unknown reason '${opts.reason}'`);
  const t = opts.t ?? now();
  const key = opts.dedupe_key ?? `${opts.reason}:${opts.source_kind}:${opts.source_id}`;
  const id = ulid(t);
  const ins = await sql<Array<{ id: string }>>`
    INSERT INTO wake_intents (id, org_id, agent_id, reason, source_kind, source_id, dedupe_key, state, created_at)
    VALUES (${id}, ${opts.org_id}, ${opts.agent_id}, ${opts.reason}, ${opts.source_kind}, ${opts.source_id}, ${key}, 'pending', ${t})
    ON CONFLICT (org_id, agent_id, dedupe_key) DO NOTHING
    RETURNING id`;
  if (ins.length > 0) {
    await recordAgentEvents(sql, [wakeEvent({ intent_id: ins[0]!.id, agent_id: opts.agent_id, org_id: opts.org_id, reason: opts.reason,
      source_kind: opts.source_kind, source_id: opts.source_id, t })]);
    return { id: ins[0]!.id, created: true };
  }
  const [ex] = await sql<Array<{ id: string }>>`
    SELECT id FROM wake_intents WHERE org_id = ${opts.org_id} AND agent_id = ${opts.agent_id} AND dedupe_key = ${key}`;
  return { id: ex!.id, created: false };
}

/** Consumption is judged by the record the target left after the claim, not by the runner's report — a meeting statement leaves no audit row, so sent messages are also looked at.
 *  A lazy match called before listing and claiming. */
export async function reconcileConsumed(sql: DB): Promise<number> {
  const rows = await sql<Array<{ id: string }>>`
    UPDATE wake_intents w
       SET state = 'consumed',
           consumed_at = LEAST((SELECT MIN(a.ts) FROM audit_log a WHERE a.actor = w.agent_id AND a.ts > w.claimed_at),
                               (SELECT MIN(m.ts) FROM messages m WHERE m.from_agent = w.agent_id AND m.ts > w.claimed_at))
     WHERE w.state = 'claimed'
       AND (EXISTS (SELECT 1 FROM audit_log a WHERE a.actor = w.agent_id AND a.ts > w.claimed_at)
            OR EXISTS (SELECT 1 FROM messages m WHERE m.from_agent = w.agent_id AND m.ts > w.claimed_at))
    RETURNING w.id`;
  return rows.length;
}

export interface WakeClaim { org_id: string; agent_id: string; executor: string; lease_until: number; intents: WakeIntent[] }
type ClaimFilter = { org_id?: string; agent_id?: string; agent_ids?: readonly string[] };
const agentList = (o: ClaimFilter): string[] | null => (o.agent_ids && o.agent_ids.length > 0 ? [...o.agent_ids] : null);

/** Does not say what is beyond the cap — a surface shown to humans and runners uses listWakeIntentsWindow. */
export async function listWakeIntents(
  sql: DB, opts: { org_id?: string; agent_id?: string; agent_ids?: readonly string[]; state?: WakeState; limit?: number } = {},
): Promise<WakeIntent[]> {
  await reconcileConsumed(sql);
  const rows = await sql<Row[]>`
    SELECT * FROM wake_intents
     WHERE (${opts.org_id ?? null}::text IS NULL OR org_id = ${opts.org_id ?? null})
       AND (${opts.agent_id ?? null}::text IS NULL OR agent_id = ${opts.agent_id ?? null})
       AND (${agentList(opts)}::text[] IS NULL OR agent_id = ANY(${agentList(opts)}::text[]))
       AND (${opts.state ?? null}::text IS NULL OR state = ${opts.state ?? null})
     ORDER BY created_at ASC, id ASC
     LIMIT ${opts.limit ?? 200}`;
  return rows.map(hydrate);
}

export type WakeListState = WakeState | 'open' | 'all';
export const WAKE_LIST_DEFAULT_LIMIT = 200;
export const WAKE_LIST_MAX_LIMIT = 1000;

export function wakeListOrder(state: WakeListState): string {
  if (state === 'open' || state === 'pending' || state === 'claimed') return 'oldest first (the order executors claim in)';
  if (state === 'all') return 'pending and claimed first, then newest first';
  return 'newest first';
}

export interface WakeIntentPage { rows: WakeIntent[]; window: ListWindow; next_cursor: string | null; state: WakeListState }

function wakeWhere(sql: DB, o: { org_id?: string; agent_id?: string; agent_ids?: readonly string[]; state: WakeListState }) {
  const st = o.state === 'open' ? sql`state IN ('pending', 'claimed')` : o.state === 'all' ? sql`TRUE` : sql`state = ${o.state}`;
  return sql`(${o.org_id ?? null}::text IS NULL OR org_id = ${o.org_id ?? null})
    AND (${o.agent_id ?? null}::text IS NULL OR agent_id = ${o.agent_id ?? null})
    AND (${agentList(o)}::text[] IS NULL OR agent_id = ANY(${agentList(o)}::text[]))
    AND ${st}`;
}

/** Default is open (pending, claimed), and all also puts those first — so old history that is never deleted does not push currently waiting intents off the first page. */
export async function listWakeIntentsWindow(
  sql: DB, opts: { org_id?: string; agent_id?: string; agent_ids?: readonly string[]; state?: WakeListState; limit?: number; cursor?: string } = {},
): Promise<WakeIntentPage> {
  const state = opts.state ?? 'open';
  if (!['open', 'all', 'pending', 'claimed', 'consumed', 'expired'].includes(state)) throw new Error(`unknown state '${state}' (open | all | pending | claimed | consumed | expired)`);
  const limit = clampListLimit(opts.limit, WAKE_LIST_DEFAULT_LIMIT, WAKE_LIST_MAX_LIMIT);
  await reconcileConsumed(sql);
  const asc = state === 'open' || state === 'pending' || state === 'claimed';
  const activeFlag = sql`(CASE WHEN state IN ('pending', 'claimed') THEN 1 ELSE 0 END)`;
  let after = sql``;
  if (opts.cursor) {
    const k = decodeListCursor(opts.cursor, state === 'all' ? ['number', 'number', 'string'] : ['number', 'string']);
    if (!k) throw new Error('cursor is not a cursor from this list (pass next_cursor exactly as returned)');
    after = state === 'all'
      ? sql`AND (${activeFlag}, created_at, id) < (${k[0] as number}::int, ${k[1] as number}::bigint, ${k[2] as string}::text)`
      : asc ? sql`AND (created_at, id) > (${k[0] as number}::bigint, ${k[1] as string}::text)`
        : sql`AND (created_at, id) < (${k[0] as number}::bigint, ${k[1] as string}::text)`;
  }
  const where = sql`${wakeWhere(sql, { ...opts, state })} ${after}`;
  const rows = (await sql<Row[]>`
    SELECT * FROM wake_intents WHERE ${where}
     ORDER BY ${state === 'all' ? sql`${activeFlag} DESC, created_at DESC, id DESC` : asc ? sql`created_at ASC, id ASC` : sql`created_at DESC, id DESC`}
     LIMIT ${limit}`).map(hydrate);
  const [c] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM wake_intents WHERE ${where}`;
  const window = countedWindow(rows.length, Math.max(c?.n ?? 0, rows.length), limit, `${wakeListOrder(state)}${opts.cursor ? ', continuing after the cursor' : ''}`);
  const last = rows[rows.length - 1];
  const next_cursor = window.more && last
    ? encodeListCursor(state === 'all' ? [last.state === 'pending' || last.state === 'claimed' ? 1 : 0, last.created_at, last.id] : [last.created_at, last.id])
    : null;
  return { rows, window, next_cursor, state };
}

export function wakeListNote(page: Pick<WakeIntentPage, 'window' | 'next_cursor' | 'state'>): string {
  const ways = [
    ...(page.next_cursor ? [`pass cursor="${page.next_cursor}" for the next page`] : []),
    ...(page.window.limit < WAKE_LIST_MAX_LIMIT ? [`raise limit (max ${WAKE_LIST_MAX_LIMIT})`] : []),
    ...(page.state === 'open' ? ['state=consumed|expired|all shows history'] : []),
  ];
  const noun = page.state === 'open' ? 'pending or claimed wake intents' : page.state === 'all' ? 'wake intents' : `${page.state} wake intents`;
  return windowNote(page.window, noun, ways.length ? ways.join('; ') : undefined);
}

/** Logs and badges count with this — the length of a truncated list is not the real count. */
export async function countWakeIntents(
  sql: DB, opts: { org_id?: string; agent_id?: string; agent_ids?: readonly string[]; state?: WakeListState } = {},
): Promise<number> {
  await reconcileConsumed(sql);
  const [c] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM wake_intents WHERE ${wakeWhere(sql, { ...opts, state: opts.state ?? 'open' })}`;
  return c?.n ?? 0;
}

export async function pendingWakeAgents(sql: DB, opts: { org_id: string; agent_ids?: readonly string[] }): Promise<string[]> {
  const rows = await sql<Array<{ agent_id: string }>>`
    SELECT agent_id FROM wake_intents
     WHERE org_id = ${opts.org_id} AND state = 'pending'
       AND (${agentList(opts)}::text[] IS NULL OR agent_id = ANY(${agentList(opts)}::text[]))
     GROUP BY agent_id
     ORDER BY MIN(created_at) ASC, agent_id ASC`;
  return rows.map(r => r.agent_id);
}

/** One UPDATE statement, so two runners never wake for the same intent twice (the loser gets 0 rows), and a member whose lease is alive is skipped (one session at a time).
 *  The order is fixed by the first intent time — not changed by trust or severity. Intents of members who cannot work (suspended, non-members) are not taken and are left in place. */
export async function claimWakeIntents(
  sql: DB,
  opts: { executor: string; org_id?: string; agent_id?: string; agent_ids?: readonly string[]; lease_ms?: number; t?: number },
): Promise<WakeClaim | null> {
  if (!opts.executor.trim()) throw new Error('claimWakeIntents: executor required');
  const t = opts.t ?? now();
  const lease = opts.lease_ms ?? DEFAULT_WAKE_LEASE_MS;
  await reconcileConsumed(sql);
  try { await notifyStalledWakes(sql, { ...opts, t }); } catch (e) { console.error('[wake] stalled-intent notice failed:', (e as Error).message); }
  const candidates = await sql<Array<{ org_id: string; agent_id: string; first_at: string | number }>>`
    SELECT org_id, agent_id, MIN(created_at) AS first_at FROM wake_intents w
     WHERE ${claimable(sql, t)}
       AND (${opts.org_id ?? null}::text IS NULL OR org_id = ${opts.org_id ?? null})
       AND (${opts.agent_id ?? null}::text IS NULL OR agent_id = ${opts.agent_id ?? null})
       AND (${agentList(opts)}::text[] IS NULL OR agent_id = ANY(${agentList(opts)}::text[]))
       AND NOT EXISTS (SELECT 1 FROM wake_intents b
                        WHERE b.org_id = w.org_id AND b.agent_id = w.agent_id
                          AND b.state = 'claimed' AND b.lease_until >= ${t})
       AND NOT EXISTS (SELECT 1 FROM agents a
                        WHERE a.agent_id = w.agent_id
                          AND (a.status <> 'active'
                               OR (a.org_id IS DISTINCT FROM w.org_id
                                   AND NOT EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = w.org_id AND m.agent_id = w.agent_id))))
     GROUP BY org_id, agent_id
     ORDER BY MIN(created_at) ASC, agent_id ASC
     LIMIT 20`;
  for (const c of candidates) {
    const rows = await sql<Row[]>`
      UPDATE wake_intents
         SET state = 'claimed', claimed_by = ${opts.executor}, claimed_at = ${t}, lease_until = ${t + lease},
             claim_count = claim_count + 1
       WHERE org_id = ${c.org_id} AND agent_id = ${c.agent_id}
         AND ${claimable(sql, t)}
         AND NOT EXISTS (SELECT 1 FROM wake_intents b
                          WHERE b.org_id = ${c.org_id} AND b.agent_id = ${c.agent_id}
                            AND b.state = 'claimed' AND b.lease_until >= ${t})
      RETURNING *`;
    if (rows.length > 0) {
      return {
        org_id: c.org_id, agent_id: c.agent_id, executor: opts.executor, lease_until: t + lease,
        intents: rows.map(hydrate).sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id)),
      };
    }
  }
  return null;
}

function claimable(sql: DB, t: number) {
  return sql`(state = 'pending' OR (state = 'claimed' AND lease_until < ${t} AND claim_count < ${WAKE_STALL_CLAIMS}))`;
}

/** Suspension is derived, not a status column — so expireWakeIntents (which looks only at pending and claimed) expires it as is when the source closes. */
function stalled(sql: DB, t: number) {
  return sql`(state = 'claimed' AND lease_until < ${t} AND claim_count >= ${WAKE_STALL_CLAIMS})`;
}

export interface StalledWakeNotice { org_id: string; agent_id: string; intent_ids: string[]; notified: string[] }

/** Notify only once — no separate mark; decided by whether a notification carrying that intent id already exists (if there is no human owner, look again next time). */
export async function notifyStalledWakes(
  sql: DB, opts: { org_id?: string; agent_id?: string; agent_ids?: readonly string[]; t?: number } = {},
): Promise<StalledWakeNotice[]> {
  const t = opts.t ?? now();
  const groups = await sql<Array<{ org_id: string; agent_id: string; ids: string[] }>>`
    SELECT org_id, agent_id, array_agg(id ORDER BY created_at, id) AS ids FROM wake_intents w
     WHERE ${stalled(sql, t)}
       AND (${opts.org_id ?? null}::text IS NULL OR org_id = ${opts.org_id ?? null})
       AND (${opts.agent_id ?? null}::text IS NULL OR agent_id = ${opts.agent_id ?? null})
       AND (${agentList(opts)}::text[] IS NULL OR agent_id = ANY(${agentList(opts)}::text[]))
       AND NOT EXISTS (SELECT 1 FROM messages m
                        WHERE m.from_agent = ${WAKE_NOTICE_SENDER} AND m.org_id = w.org_id
                          AND m.payload->'wake_stalled'->'intent_ids' ? w.id)
     GROUP BY org_id, agent_id
     ORDER BY MIN(created_at), agent_id`;
  if (groups.length === 0) return [];
  const { humanOwners } = await import('./urgent-reports.ts');
  const { sendMessage } = await import('./messages.ts');
  const out: StalledWakeNotice[] = [];
  for (const g of groups) {
    const intents = (await sql<Row[]>`SELECT * FROM wake_intents WHERE id = ANY(${g.ids}) ORDER BY created_at, id`).map(hydrate);
    const lines = await describeWakeIntents(sql, intents);
    const notified: string[] = [];
    for (const h of (await humanOwners(sql, g.org_id)).filter(x => x !== g.agent_id)) {
      try {
        await sendMessage(sql, {
          from_agent: WAKE_NOTICE_SENDER, to_agent: h, speech_act: 'INFORM', scope: `wake:${g.agent_id}`, org_id: g.org_id, ts: t,
          subject: `Wake stalled: ${g.agent_id}`,
          payload: {
            wake_stalled: { agent_id: g.agent_id, intent_ids: g.ids, claims: WAKE_STALL_CLAIMS },
            body: [
              `${g.agent_id} was woken ${WAKE_STALL_CLAIMS} times for ${g.ids.length} wake request(s), and each time the session left no trace (no recorded action, no message) before its lease ran out.`,
              'These requests are no longer claimed, so they do not take the urgent session budget from other members. They stay listed until their source closes.',
              'Possible causes: the member is suspended or no longer in the organization, its token is missing or revoked, its session fails, or it only read and decided nothing was needed.',
              'Requests:',
              ...lines.map(l => `- ${l}`),
            ].join('\n'),
          },
        });
        notified.push(h);
      } catch { /* a notification failure does not block the claim — looked at again at the next claim */ }
    }
    out.push({ org_id: g.org_id, agent_id: g.agent_id, intent_ids: g.ids, notified });
  }
  return out;
}

export async function expireWakeIntents(
  sql: SqlLike, opts: { org_id: string; source_kind: string; source_id: string; agent_id?: string; t?: number },
): Promise<number> {
  const t = opts.t ?? now();
  const rows = await sql<Array<{ id: string }>>`
    UPDATE wake_intents SET state = 'expired', expired_at = ${t}
     WHERE org_id = ${opts.org_id} AND source_kind = ${opts.source_kind} AND source_id = ${opts.source_id}
       AND (${opts.agent_id ?? null}::text IS NULL OR agent_id = ${opts.agent_id ?? null})
       AND state IN ('pending','claimed')
    RETURNING id`;
  return rows.length;
}

export interface WakeDeferral { deferred: number; newly_deferred: number; notified: string[] }

/** Deferring does not discard — the status stays pending, so when the budget frees it is claimed in the original order, and only the first deferred intent is notified to the human owner. */
export async function deferWakeIntents(
  sql: DB, opts: { org_id: string; agent_id: string; executor: string; note?: string; t?: number },
): Promise<WakeDeferral> {
  if (!opts.executor.trim()) throw new Error('deferWakeIntents: executor required');
  const t = opts.t ?? now();
  await reconcileConsumed(sql);
  const rows = await sql<Array<Row & { was_deferred: boolean }>>`
    WITH old AS (
      SELECT id, deferred_at IS NOT NULL AS was_deferred FROM wake_intents
       WHERE org_id = ${opts.org_id} AND agent_id = ${opts.agent_id} AND state = 'pending' FOR UPDATE)
    UPDATE wake_intents w
       SET defer_count = w.defer_count + 1, deferred_at = COALESCE(w.deferred_at, ${t}), deferred_by = ${opts.executor}
      FROM old
     WHERE w.id = old.id
    RETURNING w.*, old.was_deferred`;
  const fresh = rows.filter(r => !r.was_deferred).map(hydrate);
  const notified: string[] = [];
  if (fresh.length > 0) {
    const { humanOwners } = await import('./urgent-reports.ts');
    const { sendMessage } = await import('./messages.ts');
    const lines = await describeWakeIntents(sql, fresh);
    for (const h of (await humanOwners(sql, opts.org_id)).filter(x => x !== opts.agent_id)) {
      try {
        await sendMessage(sql, {
          from_agent: WAKE_NOTICE_SENDER, to_agent: h, speech_act: 'INFORM', scope: `wake:${opts.agent_id}`, org_id: opts.org_id, ts: t,
          subject: `Waiting to run: ${opts.agent_id}`,
          payload: {
            wake_deferred: { agent_id: opts.agent_id, executor: opts.executor, intent_ids: fresh.map(i => i.id) },
            body: [
              `${opts.agent_id} has ${fresh.length} new wake request(s) waiting. The executor ${opts.executor} is over its urgent session budget, so it did not start a session now.`,
              'The requests are not dropped: they stay pending and run in their original order when the budget frees up.',
              ...(opts.note?.trim() ? [`Executor note: ${opts.note.trim()}`] : []),
              'Waiting:',
              ...lines.map(l => `- ${l}`),
            ].join('\n'),
          },
        });
        notified.push(h);
      } catch { /* a notification failure does not roll back the deferral record — at the next deferral the intent is already marked, so it is not notified again (visible on the row) */ }
    }
  }
  return { deferred: rows.length, newly_deferred: fresh.length, notified };
}

export const WAKE_BRIEF_MAX = 160;

/** The server builds the wake reason from the source and the runner only puts it at the start of the instruction. When truncated, attach a marker and the tool to read the full text — so the truncated sentence is not read as a whole one. */
export async function describeWakeIntents(sql: DB, intents: readonly WakeIntent[]): Promise<string[]> {
  const out: string[] = [];
  const first = (s: string | null | undefined, how: string): string => {
    const text = (s ?? '').trimEnd();
    const head = Math.min(text.split('\n')[0]!.length, WAKE_BRIEF_MAX);
    return text.length > head ? clipWithMarker(text, head, how) : text;
  };
  for (const i of intents) {
    // The step is read from :step<N> at the end of the merge key the ladder makes — change this too if the key's shape changes.
    // An isolation notice's reason is always escalation, so without :step no step label is attached.
    const step = i.dedupe_key.match(/:step(\d+)$/)?.[1];
    const pre = step ? `Escalated to you (step ${step}) — ` : i.reason === 'call_overdue' ? 'Overdue call — ' : '';
    let line: string | null = null;
    if (i.source_kind === 'urgent_report') {
      const [r] = await sql<Array<{ reason: string; state: string }>>`SELECT reason, state FROM urgent_reports WHERE id = ${i.source_id}`;
      if (r) line = `urgent report ${i.source_id} (${r.state}): ${first(r.reason, `full text: urgent.list id=${i.source_id}`)}`;
    } else if (i.source_kind === 'stop_cord') {
      const [c] = await sql<Array<{ target_kind: string; target_id: string; report_id: string; state: string }>>`
        SELECT target_kind, target_id, report_id, state FROM stop_cords WHERE id = ${i.source_id}`;
      if (c) line = `stop cord ${i.source_id} on ${c.target_kind}:${c.target_id} (${c.state}, report ${c.report_id})`;
    } else if (i.source_kind === 'member_isolation') {
      const [m] = await sql<Array<{ agent_id: string; state: string; escalated_at: string | number | null }>>`
        SELECT agent_id, state, escalated_at FROM member_isolations WHERE id = ${i.source_id}`;
      // The merge key of an isolation notice is escalation:member_isolation:<id>:<reason>:<time> — change the shape together with the side that builds it.
      const why = i.dedupe_key.startsWith('escalation:member_isolation:') ? i.dedupe_key.split(':')[3] : undefined;
      if (m) line = `member isolation ${i.source_id} of ${m.agent_id} (${m.state}${m.escalated_at != null ? ', escalated' : ''}) needs a decision${why ? ` — ${why}` : ''}`;
    } else if (i.source_kind === 'meeting') {
      const [m] = await sql<Array<{ topic: string; state: string; deadline: string | number | null }>>`
        SELECT topic, state, deadline FROM meetings WHERE id = ${i.source_id}`;
      if (m) line = `meeting ${i.source_id} (${m.state}): ${first(m.topic, `full topic: meeting.get ${i.source_id}`)}${m.deadline != null ? ` — closes ${new Date(Number(m.deadline)).toISOString()}` : ''}`;
    } else if (i.source_kind === 'meeting_call') {
      const [c] = await sql<Array<{ meeting_id: string; callee: string; caller: string; reply_by: string | number | null; topic: string }>>`
        SELECT c.meeting_id, string_agg(c.callee, ', ' ORDER BY c.callee) AS callee, min(c.caller) AS caller, min(c.reply_by) AS reply_by, min(m.topic) AS topic
          FROM meeting_calls c JOIN meetings m ON m.id = c.meeting_id
         WHERE c.id = ${i.source_id} OR c.any_of = ${i.source_id}
         GROUP BY c.meeting_id`;
      // The key of a bundled call is the any_of id — list all recipients.
      if (c) line = `call ${i.source_id} in meeting ${c.meeting_id} (${first(c.topic, `full topic: meeting.get ${c.meeting_id}`)}): ${c.caller} called ${c.callee}${c.reply_by != null ? `, reply by ${new Date(Number(c.reply_by)).toISOString()}` : ''}`;
    }
    out.push(pre + (line ?? `${i.source_kind} ${i.source_id}`) + ` [${i.reason}]`);
  }
  return out;
}

export interface WakeStats {
  pending: number; claimed: number; consumed: number; expired: number;
  reclaimed: number;
  deferred: number; deferred_waiting: number;
  stalled: number;
  /** Median (ms) measured only from consumed intents — intents that were claimed but left no trace are not included. */
  p50_create_to_claim_ms: number | null;
  p50_claim_to_first_action_ms: number | null;
}

export async function wakeStats(sql: DB, opts: { org_id: string; since?: number; t?: number }): Promise<WakeStats> {
  const t = opts.t ?? now();
  await reconcileConsumed(sql);
  const rows = await sql<Row[]>`
    SELECT * FROM wake_intents WHERE org_id = ${opts.org_id} AND created_at >= ${opts.since ?? 0}`;
  const all = rows.map(hydrate);
  const count = (s: WakeState): number => all.filter(i => i.state === s).length;
  const median = (xs: number[]): number | null => {
    if (xs.length === 0) return null;
    const v = [...xs].sort((a, b) => a - b);
    return v[Math.floor((v.length - 1) / 2)]!;
  };
  const consumed = all.filter(i => i.state === 'consumed' && i.claimed_at != null && i.consumed_at != null);
  return {
    pending: count('pending'), claimed: count('claimed'), consumed: count('consumed'), expired: count('expired'),
    reclaimed: all.filter(i => i.claim_count >= 2).length,
    deferred: all.filter(i => i.defer_count > 0).length,
    deferred_waiting: all.filter(i => i.defer_count > 0 && i.state === 'pending').length,
    stalled: all.filter(i => i.state === 'claimed' && i.lease_until != null && i.lease_until < t && i.claim_count >= WAKE_STALL_CLAIMS).length,
    p50_create_to_claim_ms: median(consumed.map(i => i.claimed_at! - i.created_at)),
    p50_claim_to_first_action_ms: median(consumed.map(i => i.consumed_at! - i.claimed_at!)),
  };
}
