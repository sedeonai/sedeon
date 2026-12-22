import type postgres from 'postgres';
import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { audit } from './perms.ts';
import { clipWithMarker, countedWindow, type ListWindow } from './list-window.ts';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type SqlLike = postgres.ISql<{}>;

export type OutboxChannel = 'slack' | 'email';
export type OutboxState = 'pending' | 'sending' | 'sent' | 'skipped' | 'failed';
/** Change this together with the schema's message_outbox_batch_kind_check — a value added only here makes UPDATE fail the CHECK. */
export type BatchKind = 'normal' | 'urgent' | 'urgent_merged';
export const OUTBOX_CHANNELS: readonly OutboxChannel[] = ['slack', 'email'];

export interface OutboxRow {
  id: string;
  /** Source — a message or an event (recipient × sequence) · exactly one of the two */
  message_id: string | null; event_agent_id: string | null; event_seq: number | null;
  org_id: string | null; recipient: string; channel: OutboxChannel;
  role: 'to' | 'cc'; idem_key: string; state: OutboxState; attempts: number; next_try_at: number;
  lease_until: number | null; last_error: string | null; created_at: number; done_at: number | null;
  urgent: boolean; notice: { why: string; path?: string } | null; skip_reason: string | null;
  batch_id: string | null; batch_kind: BatchKind | null;
}

export const OUTBOX_MAX_ATTEMPTS = 6;
export const OUTBOX_LEASE_MS = 60_000;
export const REPEATED_FAILURE_ALERT = 3;
export function outboxBackoffMs(attempts: number): number {
  return Math.min(30 * 60_000, 5_000 * 2 ** Math.max(0, attempts - 1));
}

export function outboxPlan(msg: { to_agent: string; cc_agents?: readonly string[] }): Array<{ recipient: string; channel: OutboxChannel; role: 'to' | 'cc' }> {
  const plan: Array<{ recipient: string; channel: OutboxChannel; role: 'to' | 'cc' }> = [
    { recipient: msg.to_agent, channel: 'slack', role: 'to' },
    { recipient: msg.to_agent, channel: 'email', role: 'to' },
  ];
  for (const cc of new Set(msg.cc_agents ?? [])) {
    if (cc !== msg.to_agent) plan.push({ recipient: cc, channel: 'email', role: 'cc' });
  }
  return plan;
}

export async function insertOutboxRows(
  tx: SqlLike, opts: { message_id: string; org_id?: string | null; to_agent: string; cc_agents?: readonly string[]; t: number },
): Promise<void> {
  for (const p of outboxPlan(opts)) {
    await tx`
      INSERT INTO message_outbox (id, message_id, org_id, recipient, channel, role, idem_key, state, attempts, next_try_at, created_at)
      VALUES (${ulid(opts.t)}, ${opts.message_id}, ${opts.org_id ?? null}, ${p.recipient}, ${p.channel}, ${p.role},
              ${`${opts.message_id}:${p.recipient}:${p.channel}`}, 'pending', 0, ${opts.t}, ${opts.t})
      ON CONFLICT (idem_key) DO NOTHING`;
  }
}

/** Call inside the transaction that records the event — whether the recipient is a human is checked by the caller (not here). */
export async function insertEventOutboxRows(
  tx: SqlLike, opts: { agent_id: string; seq: number; org_id: string | null; urgent: boolean; notice: { why: string; path?: string } | null; t: number; digest_ms: number },
): Promise<void> {
  for (const channel of OUTBOX_CHANNELS) {
    await tx`
      INSERT INTO message_outbox (id, message_id, event_agent_id, event_seq, org_id, recipient, channel, role, idem_key, state, attempts, next_try_at, created_at, urgent, notice)
      VALUES (${ulid(opts.t)}, NULL, ${opts.agent_id}, ${opts.seq}, ${opts.org_id}, ${opts.agent_id}, ${channel}, 'to',
              ${`event:${opts.agent_id}:${opts.seq}:${channel}`}, 'pending', 0, ${opts.urgent ? opts.t : opts.t + opts.digest_ms}, ${opts.t},
              ${opts.urgent}, ${opts.notice ? tx.json(opts.notice as never) : null})
      ON CONFLICT (idem_key) DO NOTHING`;
  }
}

interface Row {
  id: string; message_id: string | null; event_agent_id: string | null; event_seq: string | number | null;
  org_id: string | null; recipient: string; channel: string; role: string;
  idem_key: string; state: string; attempts: number; next_try_at: string | number; lease_until: string | number | null;
  last_error: string | null; created_at: string | number; done_at: string | number | null;
  urgent: boolean | null; notice: { why: string; path?: string } | null; skip_reason: string | null; batch_id: string | null; batch_kind: string | null;
}
function hydrate(r: Row): OutboxRow {
  return {
    id: r.id, message_id: r.message_id, event_agent_id: r.event_agent_id, event_seq: r.event_seq == null ? null : Number(r.event_seq),
    org_id: r.org_id, recipient: r.recipient, channel: r.channel as OutboxChannel,
    role: r.role as 'to' | 'cc', idem_key: r.idem_key, state: r.state as OutboxState, attempts: Number(r.attempts),
    next_try_at: Number(r.next_try_at), lease_until: r.lease_until == null ? null : Number(r.lease_until),
    last_error: r.last_error, created_at: Number(r.created_at), done_at: r.done_at == null ? null : Number(r.done_at),
    urgent: r.urgent === true, notice: r.notice ?? null, skip_reason: r.skip_reason ?? null,
    batch_id: r.batch_id ?? null, batch_kind: (r.batch_kind as BatchKind | null) ?? null,
  };
}

/** Takes message rows only (event rows are taken in batches by drainEventOutbox) — SKIP LOCKED keeps two senders from sending the same row. */
export async function claimDueOutbox(sql: DB, opts: { limit?: number; lease_ms?: number; t?: number } = {}): Promise<OutboxRow[]> {
  const t = opts.t ?? now();
  const rows = await sql<Row[]>`
    UPDATE message_outbox SET state = 'sending', lease_until = ${t + (opts.lease_ms ?? OUTBOX_LEASE_MS)}, attempts = attempts + 1
     WHERE id IN (
       SELECT id FROM message_outbox
        WHERE message_id IS NOT NULL AND ((state = 'pending' AND next_try_at <= ${t}) OR (state = 'sending' AND lease_until < ${t}))
        ORDER BY next_try_at ASC, id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${opts.limit ?? 20})
    RETURNING *`;
  return rows.map(hydrate);
}

export type DeliverOutcome = 'sent' | 'skipped';
/** What a channel's sender answers: sent, skipped for having no channel, or skipped for a reason it names. */
export type OutboxDeliverResult = DeliverOutcome | { skipped: string };

/** The alarm is raised only by whoever filled alerted_at while it was empty — so it sounds once even with several senders, and is cleared on success. */
export async function noteChannelOutcome(sql: SqlLike, o: { recipient: string; channel: OutboxChannel; outcome: 'sent' | 'failed'; org_id: string | null; error?: string; t: number }): Promise<void> {
  if (o.outcome === 'sent') {
    await sql`
      INSERT INTO human_channel_state (recipient, channel, consecutive_failures, alerted_at, last_success_at, updated_at)
      VALUES (${o.recipient}, ${o.channel}, 0, NULL, ${o.t}, ${o.t})
      ON CONFLICT (recipient, channel) DO UPDATE SET consecutive_failures = 0, alerted_at = NULL, last_success_at = ${o.t}, updated_at = ${o.t}`;
    return;
  }
  const [st] = await sql<Array<{ consecutive_failures: number; alerted_at: string | number | null }>>`
    INSERT INTO human_channel_state (recipient, channel, consecutive_failures, updated_at)
    VALUES (${o.recipient}, ${o.channel}, 1, ${o.t})
    ON CONFLICT (recipient, channel) DO UPDATE SET consecutive_failures = human_channel_state.consecutive_failures + 1, updated_at = ${o.t}
    RETURNING consecutive_failures, alerted_at`;
  if (!st || Number(st.consecutive_failures) < REPEATED_FAILURE_ALERT || st.alerted_at != null) return;
  const won = await sql`UPDATE human_channel_state SET alerted_at = ${o.t} WHERE recipient = ${o.recipient} AND channel = ${o.channel} AND alerted_at IS NULL RETURNING 1`;
  if (!won.length) return;
  console.error(`[outbox] ${o.channel} to ${o.recipient} failed for good ${st.consecutive_failures} times in a row — they are not receiving notices on this channel${o.error ? ` (last error: ${o.error})` : ''}`);
  await audit(sql as unknown as DB, { actor: 'system:outbox', op: 'HUMAN_CHANNEL', target_kind: 'agent', target_id: o.recipient, ts: o.t, ...(o.org_id ? { org_id: o.org_id } : {}),
    meta: { action: 'repeated_failure', channel: o.channel, consecutive_failures: Number(st.consecutive_failures), ...(o.error ? { last_error: o.error.slice(0, 200) } : {}) } });
}

export async function finishOutbox(sql: DB, row: OutboxRow, outcome: DeliverOutcome | { error: string }, t = now(), skip_reason = 'no_channel'): Promise<OutboxState> {
  if (typeof outcome === 'string') {
    await sql`
      UPDATE message_outbox SET state = ${outcome}, done_at = ${t}, lease_until = NULL, last_error = NULL,
             skip_reason = ${outcome === 'skipped' ? skip_reason : null}
       WHERE id = ${row.id} AND state = 'sending'`;
    if (outcome === 'sent') await noteChannelOutcome(sql as unknown as SqlLike, { recipient: row.recipient, channel: row.channel, outcome: 'sent', org_id: row.org_id, t });
    return outcome;
  }
  const failed = row.attempts >= OUTBOX_MAX_ATTEMPTS;
  await sql`
    UPDATE message_outbox
       SET state = ${failed ? 'failed' : 'pending'}, lease_until = NULL, last_error = ${clipWithMarker(outcome.error, 500, 'full text in the server log when the delivery fails for good')},
           next_try_at = ${t + outboxBackoffMs(row.attempts)}, done_at = ${failed ? t : null}
     WHERE id = ${row.id} AND state = 'sending'`;
  if (failed) {
    console.error(`[outbox] delivery failed for good after ${row.attempts} attempts — ${row.channel} to ${row.recipient} (${row.message_id ? `message ${row.message_id}` : `event ${row.event_agent_id}#${row.event_seq}`}): ${outcome.error}`);
    await noteChannelOutcome(sql as unknown as SqlLike, { recipient: row.recipient, channel: row.channel, outcome: 'failed', org_id: row.org_id, error: outcome.error, t });
  }
  return failed ? 'failed' : 'pending';
}

export interface OutboxMessage {
  id: string; from_agent: string; to_agent: string; cc_agents: string[]; speech_act: string;
  subject: string | null; body: string | null; org_id: string | null;
}
export type OutboxDeliver = (row: OutboxRow, msg: OutboxMessage) => Promise<OutboxDeliverResult>;

/**
 * A message waits in the outbox, so its recipient is looked at again when it goes out: one suspended, isolated with messages:read masked, or no
 * longer in the message's organization gets nothing on e-mail or Slack — what their token would be refused, their channels are refused too. The
 * words are the ones the event notices use (eventDelivery).
 */
export async function outboxRecipientRefusal(sql: DB, recipient: string, org_id: string | null): Promise<'suspended' | 'not_member' | 'isolated' | null> {
  const [a] = await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = ${recipient}`;
  if (a?.status === 'suspended') return 'suspended';
  if (org_id) {
    const [m] = await sql<Array<{ one: number }>>`SELECT 1 AS one FROM org_members WHERE agent_id = ${recipient} AND org_id = ${org_id} LIMIT 1`;
    if (!m) return 'not_member';
  }
  const { activeIsolationOf } = await import('./member-isolation.ts');
  const iso = await activeIsolationOf(sql as unknown as SqlLike, recipient);
  if (iso) {
    const { applyMask } = await import('./auth.ts');
    if (applyMask(['messages:read'], iso.mask).caps.length === 0) return 'isolated';
  }
  return null;
}

export interface DrainResult { sent: number; skipped: number; retry: number; failed: number }

export async function drainOutbox(sql: DB, deliver: OutboxDeliver, opts: { limit?: number; t?: number } = {}): Promise<DrainResult> {
  const out: DrainResult = { sent: 0, skipped: 0, retry: 0, failed: 0 };
  const rows = await claimDueOutbox(sql, opts);
  for (const row of rows) {
    const [m] = await sql<Array<{ id: string; from_agent: string; to_agent: string; cc_agents: string[] | null; speech_act: string; subject: string | null; body: string | null; org_id: string | null }>>`
      SELECT id, from_agent, to_agent, cc_agents, speech_act, subject,
             CASE WHEN jsonb_typeof(payload->'body') = 'string' THEN payload->>'body' END AS body, org_id
        FROM messages WHERE id = ${row.message_id}`;
    let state: OutboxState;
    const refused = m ? await outboxRecipientRefusal(sql, row.recipient, m.org_id) : null;
    if (!m) {
      state = await finishOutbox(sql, row, 'skipped', now(), 'message_gone');
    } else if (refused) {
      state = await finishOutbox(sql, row, 'skipped', now(), refused);
    } else {
      try {
        const out = await deliver(row, { ...m, cc_agents: m.cc_agents ?? [] });
        state = typeof out === 'string' ? await finishOutbox(sql, row, out) : await finishOutbox(sql, row, 'skipped', now(), out.skipped);
      } catch (e) {
        state = await finishOutbox(sql, row, { error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (state === 'sent') out.sent++;
    else if (state === 'skipped') out.skipped++;
    else if (state === 'failed') out.failed++;
    else out.retry++;
  }
  return out;
}

export interface HumanChannelSettings {
  digest_minutes: number;
  hourly_cap: number;
  urgent_hourly_cap: number;
  urgent_merge_minutes: number;
}
export interface EventBatchRow extends OutboxRow {
  event: { seq: number; kind: string; org_id: string | null; line: string; urgent: boolean; group_key: string; created_at: number } | null;
}
export interface EventBatch { id: string; kind: BatchKind; recipient: string; channel: OutboxChannel; org_id: string | null; rows: EventBatchRow[] }
export interface EventDrainDeps {
  settings(org_id: string | null): Promise<HumanChannelSettings>;
  /** Re-checks eligibility to receive just before sending — eligibility may have been lost while queued; uses the same judgement as event-stream delivery (eventDelivery). */
  check(recipient: string, ev: NonNullable<EventBatchRow['event']>): Promise<{ ok: true } | { ok: false; why: string }>;
  /** Throws if sending fails (it must throw to be retried) — returns 'no_channel' if the recipient has no such channel. */
  send(batch: EventBatch): Promise<'sent' | 'no_channel'>;
}
export interface EventDrainResult { batches: number; sent: number; skipped: number; retry: number; failed: number; deferred: number; merged: number }

export async function drainEventOutbox(sql: DB, deps: EventDrainDeps, opts: { limit?: number; t?: number; lease_ms?: number } = {}): Promise<EventDrainResult> {
  const t = opts.t ?? now();
  const out: EventDrainResult = { batches: 0, sent: 0, skipped: 0, retry: 0, failed: 0, deferred: 0, merged: 0 };
  // A batch holds one organization's events — a notice mixing two organizations' lines would go out through a channel of only one of them.
  const groups = await sql<Array<{ recipient: string; channel: OutboxChannel; org_id: string | null }>>`
    SELECT recipient, channel, org_id FROM message_outbox
     WHERE event_agent_id IS NOT NULL AND ((state = 'pending' AND next_try_at <= ${t}) OR (state = 'sending' AND lease_until < ${t}))
     GROUP BY recipient, channel, org_id ORDER BY min(next_try_at), recipient, channel, org_id LIMIT ${opts.limit ?? 20}`;
  for (const g of groups) {
    const batch = await claimEventBatch(sql, g, deps, t, opts.lease_ms ?? OUTBOX_LEASE_MS, out);
    if (batch) await deliverEventBatch(sql, batch, deps, t, out);
  }
  return out;
}

/** Locks the human × channel state row and decides in one transaction — so several senders do not jointly exceed the hourly limit. */
async function claimEventBatch(sql: DB, g: { recipient: string; channel: OutboxChannel; org_id: string | null }, deps: EventDrainDeps, t: number, leaseMs: number, out: EventDrainResult): Promise<EventBatch | null> {
  const flood: { hit: { org_id: string | null; pending: number } | null } = { hit: null };
  const batch = await sql.begin(async (tx0) => {
    const tx = tx0 as unknown as SqlLike;
    await tx`INSERT INTO human_channel_state (recipient, channel, updated_at) VALUES (${g.recipient}, ${g.channel}, ${t}) ON CONFLICT (recipient, channel) DO NOTHING`;
    const [st] = await tx<Array<{ flood_alerted_at: string | number | null }>>`
      SELECT flood_alerted_at FROM human_channel_state WHERE recipient = ${g.recipient} AND channel = ${g.channel} FOR UPDATE`;
    // Rows not yet due are read too — an urgent batch also carries the ordinary rows that have piled up.
    const rows = (await tx<Row[]>`
      SELECT * FROM message_outbox
       WHERE event_agent_id IS NOT NULL AND recipient = ${g.recipient} AND channel = ${g.channel} AND org_id IS NOT DISTINCT FROM ${g.org_id}::text
         AND (state = 'pending' OR (state = 'sending' AND lease_until < ${t}))
       ORDER BY created_at, id FOR UPDATE SKIP LOCKED`).map(hydrate);
    const due = rows.filter(r => r.next_try_at <= t);
    if (due.length === 0) return null;
    const org_id = due[0]!.org_id;
    const s = await deps.settings(org_id);
    const sentBatches = async (kind: BatchKind): Promise<number> => {
      const [c] = await tx<Array<{ n: number }>>`
        SELECT count(DISTINCT batch_id)::int AS n FROM message_outbox
         WHERE recipient = ${g.recipient} AND channel = ${g.channel} AND batch_kind = ${kind} AND state = 'sent' AND done_at > ${t - 3_600_000}`;
      return Number(c?.n ?? 0);
    };
    let pick: OutboxRow[];
    let kind: BatchKind;
    if (due.some(r => r.urgent)) {
      if ((await sentBatches('urgent')) < s.urgent_hourly_cap) { pick = rows; kind = 'urgent'; }
      else {
        const urgentRows = rows.filter(r => r.urgent);
        const mergeAt = Math.min(...urgentRows.map(r => r.created_at)) + s.urgent_merge_minutes * 60_000;
        if (st?.flood_alerted_at == null || Number(st.flood_alerted_at) <= t - 3_600_000) {
          await tx`UPDATE human_channel_state SET flood_alerted_at = ${t}, updated_at = ${t} WHERE recipient = ${g.recipient} AND channel = ${g.channel}`;
          flood.hit = { org_id, pending: urgentRows.length };
        }
        if (t < mergeAt) {
          await tx`UPDATE message_outbox SET next_try_at = ${mergeAt} WHERE id = ANY(${urgentRows.map(r => r.id)}) AND state = 'pending'`;
          return null;
        }
        pick = rows; kind = 'urgent_merged';
        await tx`UPDATE human_channel_state SET merged_urgent = merged_urgent + 1, updated_at = ${t} WHERE recipient = ${g.recipient} AND channel = ${g.channel}`;
        out.merged++;
      }
    } else if ((await sentBatches('normal')) < s.hourly_cap) { pick = due; kind = 'normal'; }
    else {
      await tx`UPDATE message_outbox SET next_try_at = ${t + s.digest_minutes * 60_000} WHERE id = ANY(${due.map(r => r.id)}) AND state = 'pending'`;
      await tx`UPDATE human_channel_state SET deferred_normal = deferred_normal + 1, updated_at = ${t} WHERE recipient = ${g.recipient} AND channel = ${g.channel}`;
      out.deferred++;
      return null;
    }
    const id = ulid(t);
    const claimed = (await tx<Row[]>`
      UPDATE message_outbox SET state = 'sending', lease_until = ${t + leaseMs}, attempts = attempts + 1, batch_id = ${id}, batch_kind = ${kind}
       WHERE id = ANY(${pick.map(r => r.id)}) RETURNING *`).map(hydrate).sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
    const withEvents: EventBatchRow[] = [];
    for (const r of claimed) {
      const [e] = await tx<Array<{ seq: string | number; kind: string; org_id: string | null; line: string; urgent: boolean; group_key: string; created_at: string | number }>>`
        SELECT seq, kind, org_id, line, urgent, group_key, created_at FROM agent_events WHERE agent_id = ${r.event_agent_id} AND seq = ${r.event_seq}`;
      withEvents.push({ ...r, event: e ? { seq: Number(e.seq), kind: e.kind, org_id: e.org_id, line: e.line, urgent: e.urgent, group_key: e.group_key, created_at: Number(e.created_at) } : null });
    }
    return { id, kind, recipient: g.recipient, channel: g.channel, org_id, rows: withEvents } satisfies EventBatch;
  });
  if (flood.hit) {
    const f = flood.hit;
    console.error(`[outbox] urgent flood — ${g.channel} to ${g.recipient}: more urgent notices in an hour than the urgent limit; the rest are merged into one notice at most every few minutes (nothing is dropped)`);
    await audit(sql, { actor: 'system:outbox', op: 'HUMAN_CHANNEL', target_kind: 'agent', target_id: g.recipient, ts: t, ...(f.org_id ? { org_id: f.org_id } : {}),
      meta: { action: 'urgent_flood', channel: g.channel, pending_urgent: f.pending } });
  }
  return batch;
}

async function skipEventRow(sql: DB, row: OutboxRow, why: string, t: number): Promise<void> {
  await sql`UPDATE message_outbox SET state = 'skipped', skip_reason = ${why}, done_at = ${t}, lease_until = NULL WHERE id = ${row.id} AND state = 'sending'`;
}

async function deliverEventBatch(sql: DB, batch: EventBatch, deps: EventDrainDeps, t: number, out: EventDrainResult): Promise<void> {
  const keep: EventBatchRow[] = [];
  for (const r of batch.rows) {
    if (!r.event) { await skipEventRow(sql, r, 'event_gone', t); out.skipped++; continue; }   // the event was deleted after the retention period
    const c = await deps.check(r.recipient, r.event);
    if (!c.ok) { await skipEventRow(sql, r, c.why, t); out.skipped++; continue; }
    keep.push(r);
  }
  if (keep.length === 0) return;
  out.batches++;
  let result: 'sent' | 'no_channel' | { error: string };
  try { result = await deps.send({ ...batch, rows: keep }); } catch (e) { result = { error: e instanceof Error ? e.message : String(e) }; }
  if (result === 'no_channel') {
    for (const r of keep) await skipEventRow(sql, r, 'no_channel', t);
    out.skipped += keep.length;
    return;
  }
  if (result === 'sent') {
    await sql`UPDATE message_outbox SET state = 'sent', done_at = ${t}, lease_until = NULL, last_error = NULL WHERE id = ANY(${keep.map(r => r.id)}) AND state = 'sending'`;
    out.sent += keep.length;
    await noteChannelOutcome(sql as unknown as SqlLike, { recipient: batch.recipient, channel: batch.channel, outcome: 'sent', org_id: batch.org_id, t });
    return;
  }
  const err = clipWithMarker(result.error, 500, 'full text in the server log when the delivery fails for good');
  let failedNow = 0;
  for (const r of keep) {
    const failed = r.attempts >= OUTBOX_MAX_ATTEMPTS;
    await sql`UPDATE message_outbox SET state = ${failed ? 'failed' : 'pending'}, lease_until = NULL, last_error = ${err},
                next_try_at = ${t + outboxBackoffMs(r.attempts)}, done_at = ${failed ? t : null}
              WHERE id = ${r.id} AND state = 'sending'`;
    if (failed) { failedNow++; out.failed++; } else out.retry++;
  }
  // Even if several rows are all used up, one batch failure counts once — the consecutive failure count is per batch.
  if (failedNow > 0) {
    console.error(`[outbox] notice batch failed for good — ${batch.channel} to ${batch.recipient} (${failedNow} of ${keep.length} rows): ${result.error}`);
    await noteChannelOutcome(sql as unknown as SqlLike, { recipient: batch.recipient, channel: batch.channel, outcome: 'failed', org_id: batch.org_id, error: result.error, t });
  }
}

/** Carries only lines built by the server and screen links without tokens — text from outside is not copied into the notification. */
export const DIGEST_MAX_LINES = 10;
export function renderEventDigest(rows: ReadonlyArray<Pick<EventBatchRow, 'urgent' | 'notice' | 'event'>>, o: { appBaseUrl: string; kind: BatchKind; maxLines?: number }): { subject: string; text: string } {
  const base = o.appBaseUrl.replace(/\/$/, '');
  const max = o.maxLines ?? DIGEST_MAX_LINES;
  const ordered = [...rows].sort((a, b) => Number(b.urgent) - Number(a.urgent));
  const shown = ordered.slice(0, max);
  const urgentN = rows.filter(r => r.urgent).length;
  const lines = shown.map(r => `• ${r.urgent ? '[urgent] ' : ''}${r.event?.line ?? '(event no longer available)'}${r.notice?.why ? ` — ${r.notice.why}` : ''}${r.notice?.path ? `\n  ${base}${r.notice.path}` : ''}`);
  const more = rows.length - shown.length;
  const n = rows.length;
  const subject = urgentN > 0 ? `Urgent: ${n} update${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} you${urgentN < n ? ` (${urgentN} urgent)` : ''}` : `${n} update${n === 1 ? '' : 's'} for you`;
  const text = [
    ...(o.kind === 'urgent_merged' ? ['Several urgent updates arrived close together, so they were sent together.'] : []),
    ...lines,
    ...(more > 0 ? [`…and ${more} more — open the External page: ${base}/?view=external`] : []),
    '',
    'These are notices, not assignments — nothing changed hands. To take, release or hand off an item, use the External page (links above). The details are in the connected system itself.',
  ].join('\n');
  return { subject: `[sedeon] ${subject}`, text };
}

/** Only checks that a means is registered — it does not look at send settings or send results, so it does not mean delivery actually happens. */
export async function humanChannelsOf(sql: SqlLike, agent_id: string): Promise<{ human: boolean; slack: boolean; email: boolean }> {
  const [r] = await sql<Array<{ kind: string | null; slack: boolean; email: boolean }>>`
    SELECT (SELECT kind FROM agents WHERE agent_id = ${agent_id}) AS kind,
           (EXISTS (SELECT 1 FROM slack_users WHERE agent_id = ${agent_id}) OR EXISTS (SELECT 1 FROM slack_hooks WHERE agent_id = ${agent_id})) AS slack,
           EXISTS (SELECT 1 FROM agent_emails WHERE agent_id = ${agent_id}) AS email`;
  return { human: r?.kind === 'human', slack: r?.slack === true, email: r?.email === true };
}

export async function outboxCounts(sql: DB, opts: { org_id?: string } = {}): Promise<Record<OutboxState, number>> {
  const rows = await sql<Array<{ state: OutboxState; n: string }>>`
    SELECT state, COUNT(*)::text AS n FROM message_outbox
     WHERE (${opts.org_id ?? null}::text IS NULL OR org_id = ${opts.org_id ?? null})
     GROUP BY state`;
  const out: Record<OutboxState, number> = { pending: 0, sending: 0, sent: 0, skipped: 0, failed: 0 };
  for (const r of rows) out[r.state] = Number(r.n);
  return out;
}

/** Reading is not measured (there is no basis) — a delivery state (sent etc.) is no evidence that it was read or handled. */
export interface HumanChannelStats {
  event_rows: Record<OutboxState, number>;
  skipped_by_reason: Record<string, number>;
  batches_sent: Record<BatchKind, number>;
  deferred_normal: number;
  merged_urgent: number;
  alerted_channels: number;
  unreachable_people: number;
}
export async function humanChannelStats(sql: DB, opts: { org_id?: string | null } = {}): Promise<HumanChannelStats> {
  const org = opts.org_id ?? null;
  const rows = await sql<Array<{ state: OutboxState; n: number }>>`
    SELECT state, count(*)::int AS n FROM message_outbox WHERE event_agent_id IS NOT NULL AND (${org}::text IS NULL OR org_id = ${org}) GROUP BY state`;
  const event_rows: Record<OutboxState, number> = { pending: 0, sending: 0, sent: 0, skipped: 0, failed: 0 };
  for (const r of rows) event_rows[r.state] = Number(r.n);
  const reasons = await sql<Array<{ why: string; n: number }>>`
    SELECT skip_reason AS why, count(*)::int AS n FROM message_outbox
     WHERE state = 'skipped' AND skip_reason IS NOT NULL AND (${org}::text IS NULL OR org_id = ${org}) GROUP BY skip_reason ORDER BY skip_reason`;
  const batches = await sql<Array<{ kind: BatchKind; n: number }>>`
    SELECT batch_kind AS kind, count(DISTINCT batch_id)::int AS n FROM message_outbox
     WHERE state = 'sent' AND batch_id IS NOT NULL AND (${org}::text IS NULL OR org_id = ${org}) GROUP BY batch_kind`;
  const batches_sent: Record<BatchKind, number> = { normal: 0, urgent: 0, urgent_merged: 0 };
  for (const b of batches) batches_sent[b.kind] = Number(b.n);
  const [st] = await sql<Array<{ deferred: number; merged: number; alerted: number }>>`
    SELECT COALESCE(SUM(s.deferred_normal), 0)::int AS deferred, COALESCE(SUM(s.merged_urgent), 0)::int AS merged,
           count(*) FILTER (WHERE s.alerted_at IS NOT NULL)::int AS alerted
      FROM human_channel_state s
     WHERE ${org}::text IS NULL OR EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = ${org} AND m.agent_id = s.recipient)`;
  const [u] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM agents a
     WHERE a.kind = 'human' AND a.status = 'active'
       AND (${org}::text IS NULL OR EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = ${org} AND m.agent_id = a.agent_id))
       AND NOT EXISTS (SELECT 1 FROM slack_users WHERE agent_id = a.agent_id) AND NOT EXISTS (SELECT 1 FROM slack_hooks WHERE agent_id = a.agent_id)
       AND NOT EXISTS (SELECT 1 FROM agent_emails WHERE agent_id = a.agent_id)`;
  return {
    event_rows, skipped_by_reason: Object.fromEntries(reasons.map(r => [r.why, Number(r.n)])), batches_sent,
    deferred_normal: Number(st?.deferred ?? 0), merged_urgent: Number(st?.merged ?? 0), alerted_channels: Number(st?.alerted ?? 0),
    unreachable_people: Number(u?.n ?? 0),
  };
}

export interface OutboxListOpts {
  /** Organization token boundary — the route passes the token's org; null · omitted means all organizations, so only admins use it. */
  org_id?: string | null;
  /** Default ['failed'] */
  states?: readonly OutboxState[];
  recipient?: string;
  source?: 'message' | 'event';
  before?: string;
  limit?: number;
}
export const OUTBOX_LIST_ORDER = 'newest first';

/** Counts with the same WHERE as the listing — so rows outside the organization boundary do not leak into the count. */
export async function listOutbox(sql: DB, opts: OutboxListOpts = {}): Promise<{ rows: OutboxRow[]; window: ListWindow; next_before: string | null }> {
  const states = [...(opts.states?.length ? opts.states : ['failed' as const])];
  const limit = opts.limit ?? 50;
  let cursor: { created_at: number; id: string } | null = null;
  if (opts.before) {
    // The cursor row is looked up in the caller's organization — another one's id reads as unknown, not as a page boundary.
    const [c] = await sql<Array<{ created_at: string | number; id: string }>>`
      SELECT created_at, id FROM message_outbox WHERE id = ${opts.before} ${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``}`;
    if (!c) throw new Error(`listOutbox: unknown before cursor '${opts.before}' — pass next_before from the previous page`);
    cursor = { created_at: Number(c.created_at), id: c.id };
  }
  const where = () => sql`state = ANY(${states})
    ${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``}
    ${opts.recipient ? sql`AND recipient = ${opts.recipient}` : sql``}
    ${opts.source === 'message' ? sql`AND message_id IS NOT NULL` : opts.source === 'event' ? sql`AND event_agent_id IS NOT NULL` : sql``}
    ${cursor ? sql`AND (created_at, id) < (${cursor.created_at}::bigint, ${cursor.id}::text)` : sql``}`;
  const rows = (await sql<Row[]>`
    SELECT * FROM message_outbox WHERE ${where()} ORDER BY created_at DESC, id DESC LIMIT ${limit}`).map(hydrate);
  const [c] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM message_outbox WHERE ${where()}`;
  const window = countedWindow(rows.length, Math.max(Number(c?.n ?? 0), rows.length), limit, OUTBOX_LIST_ORDER);
  return { rows, window, next_before: window.more && rows.length > 0 ? rows[rows.length - 1]!.id : null };
}

export interface RecipientDelivery {
  channel: OutboxChannel;
  last_state: OutboxState | null;
  last_error: string | null;
  last_done_at: number | null;
  last_sent_at: number | null;
  failed_since_last_sent: number;
  in_flight: number;
  alerted_at: number | null;
}
export async function recipientDeliveryHealth(sql: DB, opts: { recipient: string; org_id?: string | null }): Promise<RecipientDelivery[]> {
  const rows = await sql<Array<{
    channel: OutboxChannel; last_state: OutboxState | null; last_error: string | null; last_done_at: string | number | null;
    last_sent_at: string | number | null; failed_since_last_sent: number; in_flight: number; alerted_at: string | number | null;
  }>>`
    WITH r AS (
      SELECT * FROM message_outbox
       WHERE recipient = ${opts.recipient} ${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``}
    ), last_done AS (
      SELECT DISTINCT ON (channel) channel, state, last_error, done_at
        FROM r WHERE state IN ('sent','skipped','failed') AND done_at IS NOT NULL
       ORDER BY channel, done_at DESC, id DESC
    ), last_sent AS (
      SELECT channel, MAX(done_at) AS at FROM r WHERE state = 'sent' GROUP BY channel
    )
    SELECT ch.channel,
           ld.state AS last_state,
           CASE WHEN ld.state = 'failed' THEN ld.last_error END AS last_error,
           ld.done_at AS last_done_at,
           ls.at AS last_sent_at,
           (SELECT COUNT(*)::int FROM r WHERE r.channel = ch.channel AND r.state = 'failed' AND r.done_at > COALESCE(ls.at, 0)) AS failed_since_last_sent,
           (SELECT COUNT(*)::int FROM r WHERE r.channel = ch.channel AND r.state IN ('pending','sending')) AS in_flight,
           (SELECT s.alerted_at FROM human_channel_state s WHERE s.recipient = ${opts.recipient} AND s.channel = ch.channel) AS alerted_at
      FROM (SELECT DISTINCT channel FROM r) ch
      LEFT JOIN last_done ld ON ld.channel = ch.channel
      LEFT JOIN last_sent ls ON ls.channel = ch.channel
     ORDER BY ch.channel`;
  return rows.map(r => ({
    channel: r.channel, last_state: r.last_state, last_error: r.last_error,
    last_done_at: r.last_done_at == null ? null : Number(r.last_done_at),
    last_sent_at: r.last_sent_at == null ? null : Number(r.last_sent_at),
    failed_since_last_sent: Number(r.failed_since_last_sent), in_flight: Number(r.in_flight),
    alerted_at: r.alerted_at == null ? null : Number(r.alerted_at),
  }));
}
