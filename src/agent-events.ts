import type postgres from 'postgres';
import type { DB } from './db.ts';
import { insertEventOutboxRows } from './message-outbox.ts';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type SqlLike = postgres.ISql<{}>;

export type AgentEventKind = 'message' | 'wake' | 'external';
/** Each kind has exactly one route to a human — sending by two routes would deliver twice. message = a message outbox row · none = that source's message carries it · event = an event outbox row in the same transaction as the event. */
export const HUMAN_CHANNEL_PATH: Readonly<Record<AgentEventKind, 'message' | 'none' | 'event'>> = {
  message: 'message',
  wake: 'none',
  external: 'event',
};
/** Only a 'go check' signal — it carries just the recipient id, and the event is read from agent_events. */
export const AGENT_EVENTS_CHANNEL = 'sedeon_events';
/** Token revocation and suspension carry 'close the connections of this jti/principal' — every server instance must hear it for open streams to close. */
export const CONTROL_CHANNEL = 'sedeon_control';
export const AGENT_EVENT_RETENTION_MS = 7 * 86_400_000;
export const CHAIN_WINDOW_MS = 10 * 60_000;
export const CHAIN_IMMEDIATE_MAX = 6;
export const CHAIN_HOLD_MS = 10 * 60_000;

export interface AgentEventInput {
  agent_id: string; org_id: string | null; kind: AgentEventKind; source_kind: string; source_id: string;
  group_key: string; line: string; urgent?: boolean; t: number;
  /** Unit of the chain limit — pair_key sorts the two principals, so it has no direction. Counted only when both are present. */
  thread_key?: string; pair_key?: string;
  /** Carried only in the human-channel notification and not kept in the event row — it holds only server-written text, never external text or tokens. */
  notice?: { why: string; path?: string };
}
export interface AgentEventRow {
  seq: number; kind: AgentEventKind; org_id: string | null; source_kind: string; source_id: string;
  group_key: string; line: string; urgent: boolean; created_at: number;
  /** Time when an event delayed by the chain limit is released (immediately if absent) */
  release_at: number | null;
}

/** Are we inside a transaction — only a postgres.js transaction handle has savepoint. */
const inTransaction = (sql: SqlLike): boolean => typeof (sql as { savepoint?: unknown }).savepoint === 'function';

/** Bumping the counter and inserting the event must be one transaction so that sequence order = commit order — if committed separately, a resume would skip earlier numbers (called from outside, it opens one itself). Recipients are locked in id order — so different lock orders cannot deadlock. */
export async function recordAgentEvents(sql: SqlLike, events: readonly AgentEventInput[]): Promise<void> {
  if (events.length === 0) return;
  const run = async (tx: SqlLike): Promise<void> => {
    const byAgent = new Map<string, AgentEventInput[]>();
    for (const e of events) byAgent.set(e.agent_id, [...(byAgent.get(e.agent_id) ?? []), e]);
    for (const agent of [...byAgent.keys()].sort()) {
      const list = byAgent.get(agent)!;
      const [c] = await tx<Array<{ n: string | number }>>`
        INSERT INTO agent_event_counters (agent_id, n) VALUES (${agent}, ${list.length})
        ON CONFLICT (agent_id) DO UPDATE SET n = agent_event_counters.n + ${list.length}
        RETURNING n`;
      let seq = Number(c!.n) - list.length + 1;
      // Event outbox rows are made only for human recipients — AI residents are woken by the runner.
      let human = false;
      if (list.some((e) => HUMAN_CHANNEL_PATH[e.kind] === 'event')) {
        const [a] = await tx<Array<{ kind: string | null }>>`SELECT kind FROM agents WHERE agent_id = ${agent}`;
        human = a?.kind === 'human';
      }
      const digestMs = new Map<string, number>();
      for (const e of list) {
        // The chain limit does not drop the event, it only delays it until release_at.
        // Counting happens after taking the counter row, so counts for the same recipient queue up — two transactions cannot see the same number and both become immediate.
        let release_at: number | null = null;
        if (e.urgent !== true && e.thread_key && e.pair_key) {
          const [k] = await tx<Array<{ n: number }>>`
            SELECT count(*)::int AS n FROM agent_events
             WHERE agent_id = ${agent} AND pair_key = ${e.pair_key} AND thread_key = ${e.thread_key} AND urgent = FALSE
               AND created_at > ${e.t - CHAIN_WINDOW_MS} AND release_at IS NULL`;
          if (Number(k?.n ?? 0) >= CHAIN_IMMEDIATE_MAX) release_at = e.t + CHAIN_HOLD_MS;
        }
        await tx`
          INSERT INTO agent_events (agent_id, seq, org_id, kind, source_kind, source_id, group_key, line, urgent, created_at, thread_key, pair_key, release_at)
          VALUES (${agent}, ${seq}, ${e.org_id}, ${e.kind}, ${e.source_kind}, ${e.source_id}, ${e.group_key}, ${e.line}, ${e.urgent === true}, ${e.t},
                  ${e.thread_key ?? null}, ${e.pair_key ?? null}, ${release_at})`;
        if (human && HUMAN_CHANNEL_PATH[e.kind] === 'event') {
          const org = e.org_id ?? '';
          let ms = digestMs.get(org);
          if (ms === undefined) {
            const { externalSettings, DEFAULT_EXTERNAL_SETTINGS } = await import('./external-changes.ts');
            ms = (e.org_id ? (await externalSettings(tx, e.org_id)).human_digest_minutes : DEFAULT_EXTERNAL_SETTINGS.human_digest_minutes) * 60_000;
            digestMs.set(org, ms);
          }
          await insertEventOutboxRows(tx, { agent_id: agent, seq, org_id: e.org_id, urgent: e.urgent === true, notice: e.notice ?? null, t: e.t, digest_ms: ms });
        }
        seq++;
      }
      await tx`SELECT pg_notify(${AGENT_EVENTS_CHANNEL}, ${agent})`;
    }
  };
  if (inTransaction(sql)) await run(sql);
  else await (sql as unknown as DB).begin(async (tx) => { await run(tx as unknown as SqlLike); });
}

/** Only the product function that built the message passes it — if the send surface (REST, MCP) could pass it, a forged message would hijack the front of the inbox. Must equal the three front-of-inbox slots. */
export type MessageNotice = 'urgent' | 'meeting_invite' | 'meeting_call' | 'task';
const NOTICE_TEXT: Readonly<Record<MessageNotice, string>> = {
  urgent: 'urgent notice',
  meeting_invite: 'meeting invitation',
  meeting_call: 'you were called on in a meeting',
  task: 'task update',
};

/** A line carries only sender id, speech act, receiving slot, pin reason and message id — the stream goes straight into the model's context, so including title or body would open an injection channel. */
export function messageEvents(m: {
  id: string; from_agent: string; to_agent: string; cc_agents?: readonly string[] | null; speech_act: string;
  org_id: string | null; notice?: MessageNotice; t: number;
  /** Thread root (the first message id of the reply chain) — if absent, this message is the root */
  thread_root?: string | null;
}): AgentEventInput[] {
  const out: AgentEventInput[] = [];
  const seen = new Set<string>();
  const add = (agent: string, role: 'to' | 'cc'): void => {
    if (!agent || agent === m.from_agent || seen.has(agent)) return;
    seen.add(agent);
    const why = m.notice ? ` — ${NOTICE_TEXT[m.notice]}` : '';
    out.push({
      agent_id: agent, org_id: m.org_id, kind: 'message', source_kind: 'message', source_id: m.id,
      group_key: m.notice ? `notice:${m.notice}` : `message:${m.from_agent}`,
      line: `${role === 'to' ? 'message' : 'copy (cc)'} from ${m.from_agent} (${m.speech_act})${why} · message ${m.id}`,
      urgent: m.notice === 'urgent', t: m.t,
      thread_key: m.thread_root ?? m.id, pair_key: [m.from_agent, agent].sort().join('|'),
    });
  };
  add(m.to_agent, 'to');
  for (const cc of m.cc_agents ?? []) add(cc, 'cc');
  return out;
}

export function wakeEvent(w: { intent_id: string; agent_id: string; org_id: string | null; reason: string; source_kind: string; source_id: string; t: number }): AgentEventInput {
  return {
    agent_id: w.agent_id, org_id: w.org_id, kind: 'wake', source_kind: 'wake_intent', source_id: w.intent_id,
    group_key: `wake:${w.reason}`, line: `urgent wake (${w.reason}) — ${w.source_kind} ${w.source_id}`, urgent: true, t: w.t,
  };
}

export async function lastAgentEventSeq(sql: DB, agent_id: string): Promise<number> {
  const [r] = await sql<Array<{ n: string | number }>>`SELECT n FROM agent_event_counters WHERE agent_id = ${agent_id}`;
  return r ? Number(r.n) : 0;
}

export async function oldestRetainedSeq(sql: DB, agent_id: string): Promise<number | null> {
  const [r] = await sql<Array<{ s: string | number | null }>>`SELECT MIN(seq) AS s FROM agent_events WHERE agent_id = ${agent_id}`;
  return r?.s == null ? null : Number(r.s);
}

const hydrate = (r: AgentEventRow & { seq: string | number; created_at: string | number; release_at: string | number | null }): AgentEventRow => ({
  ...r, seq: Number(r.seq), created_at: Number(r.created_at), urgent: r.urgent === true, release_at: r.release_at == null ? null : Number(r.release_at),
});

export async function readAgentEvents(sql: DB, o: { agent_id: string; after: number; limit?: number }): Promise<AgentEventRow[]> {
  const rows = await sql<Array<AgentEventRow & { seq: string | number; created_at: string | number; release_at: string | number | null }>>`
    SELECT seq, kind, org_id, source_kind, source_id, group_key, line, urgent, created_at, release_at
      FROM agent_events WHERE agent_id = ${o.agent_id} AND seq > ${o.after}
     ORDER BY seq LIMIT ${Math.max(1, Math.min(o.limit ?? 200, 1000))}`;
  return rows.map(hydrate);
}

export async function resumePoint(sql: DB, agent_id: string, requested: number | null): Promise<{ after: number; resync: string | null }> {
  const last = await lastAgentEventSeq(sql, agent_id);
  if (requested === null) return { after: last, resync: null };
  if (!Number.isInteger(requested) || requested < 0 || requested > last) return { after: last, resync: 'the given event id is not one of yours' };
  const oldest = await oldestRetainedSeq(sql, agent_id);
  if (requested < last && (oldest === null || requested < oldest - 1)) return { after: last, resync: 'events after the given id are no longer kept' };
  return { after: requested, resync: null };
}

export interface EventCursor { last_delivered_seq: number; last_returned_seq: number }
export async function eventCursor(sql: DB, agent_id: string, consumer: string): Promise<EventCursor | null> {
  const [r] = await sql<Array<{ d: string | number; r: string | number }>>`
    SELECT last_delivered_seq AS d, last_returned_seq AS r FROM agent_event_cursors WHERE agent_id = ${agent_id} AND consumer = ${consumer}`;
  return r ? { last_delivered_seq: Number(r.d), last_returned_seq: Number(r.r) } : null;
}

// If a resident had two runners, two model sessions would act under the same identity, so there is exactly one stream holder — kept in the DB so it stays one even with several server instances.
// Closing a connection does not release the hold — so it cannot race with the same runner's reconnect and erase the new connection's hold (a dead runner's hold is released when its lease ends).
export const EXCLUSIVE_CONSUMERS: ReadonlySet<string> = new Set(['runner']);
export const HOLDER_RE = /^[A-Za-z0-9_-]{8,64}$/;

export async function acquireStreamLease(sql: DB, o: { agent_id: string; consumer: string; holder: string; t: number; lease_ms: number }): Promise<{ ok: true } | { ok: false; until: number }> {
  await sql`INSERT INTO agent_event_cursors (agent_id, consumer, updated_at) VALUES (${o.agent_id}, ${o.consumer}, ${o.t}) ON CONFLICT (agent_id, consumer) DO NOTHING`;
  const got = await sql<Array<{ one: number }>>`
    UPDATE agent_event_cursors SET stream_holder = ${o.holder}, stream_lease_until = ${o.t + o.lease_ms}
     WHERE agent_id = ${o.agent_id} AND consumer = ${o.consumer}
       AND (stream_holder IS NULL OR stream_holder = ${o.holder} OR COALESCE(stream_lease_until, 0) < ${o.t})
    RETURNING 1 AS one`;
  if (got.length) return { ok: true };
  const [r] = await sql<Array<{ u: string | number | null }>>`
    SELECT stream_lease_until AS u FROM agent_event_cursors WHERE agent_id = ${o.agent_id} AND consumer = ${o.consumer}`;
  return { ok: false, until: Number(r?.u ?? 0) };
}

/** false means it passed to another holder meanwhile — the caller must close that stream. */
export async function renewStreamLease(sql: DB, o: { agent_id: string; consumer: string; holder: string; t: number; lease_ms: number }): Promise<boolean> {
  const r = await sql<Array<{ one: number }>>`
    UPDATE agent_event_cursors SET stream_lease_until = ${o.t + o.lease_ms}
     WHERE agent_id = ${o.agent_id} AND consumer = ${o.consumer} AND stream_holder = ${o.holder}
    RETURNING 1 AS one`;
  return r.length > 0;
}

/** Called when the runner ends safely — so a restart that swaps the token does not wait for the lease to expire. */
export async function releaseStreamLease(sql: DB, o: { agent_id: string; consumer: string; holder: string }): Promise<boolean> {
  const r = await sql<Array<{ one: number }>>`
    UPDATE agent_event_cursors SET stream_lease_until = 0
     WHERE agent_id = ${o.agent_id} AND consumer = ${o.consumer} AND stream_holder = ${o.holder}
    RETURNING 1 AS one`;
  return r.length > 0;
}

export async function markDelivered(sql: DB, o: { agent_id: string; consumer: string; from: number; upto: number; t: number }): Promise<void> {
  if (o.upto <= o.from) return;
  await sql`UPDATE agent_events SET delivered_at = ${o.t}
             WHERE agent_id = ${o.agent_id} AND seq > ${o.from} AND seq <= ${o.upto} AND delivered_at IS NULL`;
  await sql`INSERT INTO agent_event_cursors (agent_id, consumer, last_delivered_seq, last_returned_seq, updated_at)
            VALUES (${o.agent_id}, ${o.consumer}, ${o.upto}, 0, ${o.t})
            ON CONFLICT (agent_id, consumer) DO UPDATE SET last_delivered_seq = GREATEST(agent_event_cursors.last_delivered_seq, EXCLUDED.last_delivered_seq),
                                                           updated_at = EXCLUDED.updated_at`;
}

/** Called only when the response succeeded — returned_at is an observation that the server put it in the result, not proof that the model read it. */
export async function markReturned(sql: DB, o: { agent_id: string; consumer: string; upto: number; t: number }): Promise<void> {
  if (o.upto <= 0) return;
  await sql`UPDATE agent_events SET returned_at = ${o.t}
             WHERE agent_id = ${o.agent_id} AND seq <= ${o.upto} AND returned_at IS NULL`;
  await sql`INSERT INTO agent_event_cursors (agent_id, consumer, last_delivered_seq, last_returned_seq, updated_at)
            VALUES (${o.agent_id}, ${o.consumer}, ${o.upto}, ${o.upto}, ${o.t})
            ON CONFLICT (agent_id, consumer) DO UPDATE SET last_returned_seq = GREATEST(agent_event_cursors.last_returned_seq, EXCLUDED.last_returned_seq),
                                                           last_delivered_seq = GREATEST(agent_event_cursors.last_delivered_seq, EXCLUDED.last_returned_seq),
                                                           updated_at = EXCLUDED.updated_at`;
}

export interface EventSummary {
  last_seq: number; inbox_open: number; meetings_waiting: number; wakes_open: number; reread: string[]; note: string;
}
export async function eventSummary(sql: DB, agent_id: string, org?: string | null): Promise<EventSummary> {
  // Avoids a circular import — messages.ts and meetings.ts use this module.
  const { inboxWindow } = await import('./messages.ts');
  const { meetingsWaitingOn } = await import('./meetings.ts');
  const [last, inbox, waiting, wakes] = await Promise.all([
    lastAgentEventSeq(sql, agent_id),
    inboxWindow(sql, { agent_id, limit: 1, org: org ?? null }),   // uses only the count — the COUNT of the same WHERE
    meetingsWaitingOn(sql, { org_id: org ?? null, agent_id }),
    sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM wake_intents WHERE agent_id = ${agent_id} AND state IN ('pending','claimed') ${org ? sql`AND org_id = ${org}` : sql``}`,
  ]);
  const inbox_open = Number(inbox.window.total ?? inbox.window.shown);
  const meetings_waiting = Number(waiting.total);
  const wakes_open = Number(wakes[0]?.n ?? 0);
  const reread = ['org.context', 'messages.inbox', 'meeting.list (waiting_on_you)', 'urgent.list', 'task.list {mine}'];
  const note = `now: ${inbox_open} open messages · ${meetings_waiting} meetings waiting on you · ${wakes_open} open urgent wakes — `
    + `this is the current state; read it with ${reread.join(' · ')}`;
  return { last_seq: last, inbox_open, meetings_waiting, wakes_open, reread, note };
}

/** An event of another organization than the token's is not that token's to see — a member of two organizations has one event sequence. */
export function eventOfOtherOrg(row: { org_id: string | null }, org: string | null | undefined): boolean {
  return !!org && row.org_id !== null && row.org_id !== org;
}

/** grant = an MCP client connection that ended — every server closes the connections and event streams of its tokens. */
export async function notifyControl(sql: SqlLike, o: { jti?: string; sub?: string; grant?: string; reason: string }): Promise<void> {
  await sql`SELECT pg_notify(${CONTROL_CHANNEL}, ${JSON.stringify(o)})`;
}

export async function pruneAgentEvents(sql: DB, t: number): Promise<number> {
  const rows = await sql`DELETE FROM agent_events WHERE created_at < ${t - AGENT_EVENT_RETENTION_MS} RETURNING 1`;
  return rows.length;
}
