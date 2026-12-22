import { assertUnsealed } from './seal.ts';
import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { audit, isOrgMember } from './perms.ts';
import { insertOutboxRows } from './message-outbox.ts';
import { attachmentIdsOf, markAttachmentsSent } from './attachments.ts';
import { cliCommand } from './cli-hint.ts';
import { urgentOpenFirst, URGENT_SENDER } from './urgent-reports.ts';
import { openaiWaitMs, isRetryableStatus, fallbackBackoffMs, DEFAULT_MAX_RETRIES } from './openai-retry.ts';
import { verifyToken } from './auth.ts';
import { countedWindow, probeWindow, windowNote, type ListWindow } from './list-window.ts';
import type { MessageRow, SpeechAct } from './types.ts';
import type { CryptoKey } from 'jose';
import type { PubSubPublisher } from './pubsub.ts';
import { recordAgentEvents, messageEvents, type MessageNotice } from './agent-events.ts';

export type { SpeechAct, MessageRow } from './types.ts';

export const SPEECH_ACTS: ReadonlyArray<SpeechAct> = [
  'INFORM', 'ASK', 'PROPOSE', 'REQUEST', 'COMMIT', 'DECIDE', 'REPORT', 'ESCALATE',
];
const SPEECH_ACT_SET = new Set<SpeechAct>(SPEECH_ACTS);
export const isSpeechAct = (s: unknown): s is SpeechAct => typeof s === 'string' && SPEECH_ACT_SET.has(s as SpeechAct);

export type SpeechActClassifier = (text: string) => Promise<SpeechAct>;

/** If true, auto-accepted at the deadline — if unsure, return false or throw (a throw is treated as irreversible). */
export type ReversibilityClassifier = (text: string) => Promise<boolean>;

export interface SendOpts {
  from_agent: string;
  to_agent: string;
  cc_agents?: string[];
  speech_act?: SpeechAct;
  subject?: string;
  payload?: Record<string, unknown>;
  reply_to?: string;
  default_action_at?: number;
  scope: string;
  ts?: number;
  /** If given, every recipient (to · cc) must be a member of this organization — if omitted, the organization boundary is not checked (the caller is trusted). */
  org_id?: string;
  classify?: SpeechActClassifier;
  /** If given, checks that the token principal is from_agent and holds messages:send — if omitted, from_agent is trusted (required when SEDEON_REQUIRE_TOKEN turns messages on). */
  capability_token?: string;
  verify_public_key?: CryptoKey | Uint8Array;
  publisher?: PubSubPublisher;
  /** Pass only product functions — if the send surface (REST · MCP) passed it, the sender could fabricate the pinned reason. */
  notice?: MessageNotice;
  /** redact removes only citations (belief_ids) — content carried in the body text is not filtered. */
  on_block?: 'reject' | 'redact' | 'escalate';
}

export interface InboxOpts {
  agent_id: string;
  limit?: number;
  since?: number;
  audit_actor?: string;
  scope?: string;
  order?: InboxOrder;
  /** The organization of the token that asks — see inOrg. */
  org?: string | null;
}

export type InboxOrder = 'oldest' | 'newest';

export interface AckOpts {
  message_id: string;
  actor: string;
  ts?: number;
}

export interface GetMessageOpts {
  id: string;
  audit_actor?: string;
}

/** The send surfaces (MCP · REST) block with the same predicate — it is not inside sendMessage, so system senders are not caught. */
export function isEmptyMessage(m: { subject?: string | null; body?: string | null; belief_ids?: string[] | null; attachments?: unknown[] | null }): boolean {
  return !m.subject?.trim() && !m.body?.trim() && !(m.belief_ids?.length) && !(m.attachments?.length);
}

/** Counted by re-reading the row after sending — if the disclosure gate removed citations, the count after removal is correct. */
export interface StoredSummary { subject: boolean; body_chars: number; citations: number; cc: number }
export async function storedSummary(sql: DB, id: string): Promise<StoredSummary> {
  const [r] = await sql<Array<{ subject: string | null; payload: { body?: unknown; belief_ids?: unknown } | null; cc_agents: string[] | null }>>`
    SELECT subject, payload, cc_agents FROM messages WHERE id = ${id}`;
  const body = typeof r?.payload?.body === 'string' ? r.payload.body : '';
  return { subject: !!r?.subject?.trim(), body_chars: body.length, citations: Array.isArray(r?.payload?.belief_ids) ? r!.payload!.belief_ids.length : 0, cc: r?.cc_agents?.length ?? 0 };
}
export const escalateNote = (id: string): string =>
  `note: a message wakes no one and carries no deadline or escalation. If someone must act on this now, also file urgent.report `
  + `with source_ref message:${id} — anyone may, no capability is required.`;

export function sentText(id: string, st: StoredSummary, speechAct?: string): string {
  const base = `message sent: ${id} — stored: subject ${st.subject ? 'yes' : 'no'} · body ${st.body_chars} chars · ${st.citations} cited belief(s) · cc ${st.cc}`;
  // It only notifies, without blocking or filing an urgent report on the sender's behalf (the declaration is the sender's) — chosen by speech_act alone, without judging the content (a classifier silently drops what it misses).
  return speechAct === 'ESCALATE' ? `${base}\n${escalateNote(id)}` : base;
}
export const EMPTY_MESSAGE_TEXT = 'not sent — subject, body and cited beliefs are all empty, so the message would carry nothing. Put the text in body (or subject).';

/**
 * The organization a system notice is filed under: the one it is about, when every recipient is a member — that organization's console counts it then.
 * A recipient outside it (a server-wide escalation target, a member who left) still gets the notice, filed under none.
 */
export async function noticeOrg(sql: DB, org_id: string | null | undefined, recipients: readonly string[]): Promise<{ org_id?: string }> {
  if (!org_id) return {};
  for (const r of recipients) if (!(await isOrgMember(sql, r, org_id))) return {};
  return { org_id };
}

export async function sendMessage(sql: DB, opts: SendOpts): Promise<string> {
  const autoEnabled = process.env['SEDEON_AUTO_SPEECH_ACT'] === 'on';
  let speech_act: SpeechAct;
  if (opts.speech_act) {
    if (!SPEECH_ACT_SET.has(opts.speech_act)) {
      throw new Error(`sendMessage: unknown speech_act '${opts.speech_act}'. one of: ${SPEECH_ACTS.join('/')}`);
    }
    speech_act = opts.speech_act;
  } else if (autoEnabled && opts.classify) {
    const text = opts.subject ?? (opts.payload ? JSON.stringify(opts.payload) : '');
    if (!text.trim()) {
      throw new Error('sendMessage: no speech_act given, and the input for automatic classification (subject/payload) is empty');
    }
    const detected = await opts.classify(text);
    if (!SPEECH_ACT_SET.has(detected)) {
      throw new Error(`sendMessage: classify returned an unknown speech_act '${detected}'. one of: ${SPEECH_ACTS.join('/')}`);
    }
    speech_act = detected;
  } else if (autoEnabled) {
    throw new Error('sendMessage: no speech_act given; SEDEON_AUTO_SPEECH_ACT=on but no classify function was injected');
  } else {
    throw new Error('sendMessage: speech_act required (set SEDEON_AUTO_SPEECH_ACT=on with classify, or pass speech_act explicitly)');
  }

  if (!opts.from_agent || !opts.to_agent) {
    throw new Error('sendMessage: from_agent and to_agent required');
  }
  if (!opts.scope) {
    throw new Error('sendMessage: scope required (audit/ACL key)');
  }
  if (speech_act !== 'PROPOSE' && opts.default_action_at != null) {
    throw new Error('sendMessage: default_action_at only allowed for PROPOSE');
  }
  const ts = opts.ts ?? now();
  const id = ulid(ts);

  const requireMode = process.env['SEDEON_REQUIRE_TOKEN'] ?? 'off';
  const messagesMandatory = /\b(messages|all)\b/.test(requireMode);
  if (messagesMandatory && !opts.capability_token) {
    throw new Error("sendMessage: SEDEON_REQUIRE_TOKEN enforces token. capability_token required.");
  }

  if (opts.capability_token) {
    if (!opts.verify_public_key) {
      throw new Error('sendMessage: verify_public_key is required when capability_token is given (or load it beforehand with loadKeysFromEnv() and inject it)');
    }
    const v = await verifyToken(sql, opts.capability_token, {
      publicKey: opts.verify_public_key,
      ts,
    });
    if (!v.ok) {
      throw new Error(`sendMessage: token rejected (${v.reason}${v.detail ? `: ${v.detail}` : ''})`);
    }
    if (v.claims.sub !== opts.from_agent) {
      throw new Error(`sendMessage: sender_mismatch — token.sub='${v.claims.sub}' but from_agent='${opts.from_agent}'`);
    }
    if (!v.claims.caps.includes('messages:send')) {
      throw new Error(`sendMessage: missing_capability — token.caps lacks 'messages:send' (got: ${v.claims.caps.join(',')})`);
    }
  }

  if (opts.org_id) {
    const recipients = [opts.to_agent, ...(opts.cc_agents ?? [])];
    for (const rcpt of recipients) {
      if (!(await isOrgMember(sql, rcpt, opts.org_id))) {
        await audit(sql, {
          actor: opts.from_agent, op: 'DENY', target_kind: 'message',
          target_id: id, reason: 'cross_org', ts, org_id: opts.org_id,
          meta: { to_agent: rcpt, detail: `${rcpt} ∉ ${opts.org_id}` },
        });
        throw new Error(`sendMessage: cross_org — recipient '${rcpt}' is not a member of org '${opts.org_id}'`);
      }
    }
  }

  { const { assertNotSuspended } = await import('./principals.ts'); await assertNotSuspended(sql, opts.from_agent); }
  let effectivePayload = opts.payload;
  const _pl = opts.payload as Record<string, unknown> | undefined;
  const _beliefIds = Array.isArray(_pl?.['belief_ids'])
    ? (_pl!['belief_ids'] as unknown[]).filter((x): x is string => typeof x === 'string') : [];
  if (_beliefIds.length > 0) {
    const { disclose, escalateDisclosureBlock } = await import('./disclosure.ts');
    const { computeReceiverRisk, riskToDisclosureLevel, warnReceiver } = await import('./risk.ts');
    const refs = _beliefIds.map((memory_id) => ({ memory_id }));
    const policy = opts.on_block ?? 'reject';
    const recipients = [opts.to_agent, ...(opts.cc_agents ?? [])];
    const deniedIds = new Set<string>();
    for (const rcpt of recipients) {
      const g = await disclose(sql, { references: refs, receiver_agent_id: rcpt, channel: 'message', actor: opts.from_agent, t: ts, observe: true, ...(opts.org_id ? { org_id: opts.org_id } : {}) });
      if (g.allowed) continue;
      if (policy === 'reject' || policy === 'escalate') {
        if (policy === 'escalate') {
          await escalateDisclosureBlock(sql, { denied_memory_ids: g.denied.map((d) => d.memory_id), from_agent: opts.from_agent, receiver: rcpt, channel: 'message', ...(opts.org_id ? { org_id: opts.org_id } : {}), ts });
        }
        throw new Error(`sendMessage: disclosure denied — recipient '${rcpt}' lacks clearance for cited beliefs (${g.denied.map((d) => d.memory_id).join(',')})`);
      }
      for (const d of g.denied) deniedIds.add(d.memory_id);   // the same payload goes to everyone, so a citation blocked for anyone is removed for all
    }
    // If there is even one high-risk recipient, remove all citations even if eligible (regardless of on_block) — a message carries only references and cannot be lowered to a summary.
    const riskDrop = new Set<string>();
    for (const rcpt of recipients) {
      const risk = await computeReceiverRisk(sql, { receiver_agent: rcpt, ...(opts.org_id ? { org_id: opts.org_id } : {}), t: ts });
      await warnReceiver(sql, { receiver_agent: rcpt, risk_level: risk.level, ...(opts.org_id ? { org_id: opts.org_id } : {}), t: ts });
      const dl = riskToDisclosureLevel(risk.level);
      if (dl === 'EXISTENCE_ONLY' || dl === 'REFUSE') for (const id of _beliefIds) riskDrop.add(id);
    }
    if ((policy === 'redact' && deniedIds.size > 0) || riskDrop.size > 0) {
      const kept = _beliefIds.filter((id) => !deniedIds.has(id) && !riskDrop.has(id));
      effectivePayload = { ...(_pl ?? {}), belief_ids: kept };
    }
  }

  // The send row and event rows are written in the same transaction as the message row — so whichever process (server · MCP direct · sweep) sends the message, human-channel delivery and wake-up are not missed.
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO messages
        (id, ts, from_agent, to_agent, cc_agents, speech_act, subject, payload,
         reply_to, default_action_at, acked_at, scope, org_id)
      VALUES
        (${id}, ${ts}, ${opts.from_agent}, ${opts.to_agent},
         ${opts.cc_agents ?? []},
         ${speech_act},
         ${opts.subject ?? null},
         ${effectivePayload ? sql.json(effectivePayload as never) : null},
         ${opts.reply_to ?? null},
         ${opts.default_action_at ?? null},
         NULL,
         ${opts.scope},
         ${opts.org_id ?? null})
    `;
    // The files this message carries are kept from now on — an upload that no message carries is removed after a day.
    await markAttachmentsSent(tx, attachmentIdsOf(effectivePayload), ts);
    await insertOutboxRows(tx, {
      message_id: id, org_id: opts.org_id ?? null, to_agent: opts.to_agent,
      ...(opts.cc_agents?.length ? { cc_agents: opts.cc_agents } : {}), t: ts,
    });
    // The chain limit is counted per root of the reply chain — counting from the message just above would change the unit at every reply, so a long back-and-forth would never reach the limit.
    let thread_root: string | null = null;
    if (opts.reply_to) {
      const [root] = await tx<Array<{ id: string }>>`
        WITH RECURSIVE up(id, reply_to, depth) AS (
          SELECT id, reply_to, 0 FROM messages WHERE id = ${opts.reply_to}
          UNION ALL
          SELECT m.id, m.reply_to, up.depth + 1 FROM messages m JOIN up ON m.id = up.reply_to WHERE up.depth < 100
        ) SELECT id FROM up ORDER BY depth DESC LIMIT 1`;
      thread_root = root?.id ?? opts.reply_to;
    }
    await recordAgentEvents(tx, messageEvents({
      id, from_agent: opts.from_agent, to_agent: opts.to_agent, cc_agents: opts.cc_agents ?? null, speech_act, thread_root,
      org_id: opts.org_id ?? null, t: ts,
      // URGENT_SENDER can be trusted — the send surface pins the sender to the token principal, so this identity cannot be impersonated.
      ...((opts.notice ?? (opts.from_agent === URGENT_SENDER ? 'urgent' : undefined)) ? { notice: opts.notice ?? 'urgent' } : {}),
    }));

    // used_belief_ids is a self-report that the body drew on them, so it is only recorded, not blocked — the share of an ineligible recipient stays as a review target.
    // The record and the audit commit with the message: written after it, a failure here made the caller resend a message that was already delivered.
    const _used = Array.isArray(_pl?.['used_belief_ids'])
      ? (_pl!['used_belief_ids'] as unknown[]).filter((x): x is string => typeof x === 'string') : [];
    if (_used.length > 0) {
      const { recordOpaqueEmission } = await import('./disclosure.ts');
      const _cv = typeof _pl?.['contract_version'] === 'string' ? (_pl['contract_version'] as string) : undefined;
      await recordOpaqueEmission(tx as unknown as DB, {
        actor: opts.from_agent, receiver_agent_ids: [opts.to_agent, ...(opts.cc_agents ?? [])],
        channel: 'message', used_memory_ids: _used, message_id: id, t: ts,
        ...(_cv ? { contract_version: _cv } : {}), ...(opts.org_id ? { org_id: opts.org_id } : {}),
      });
    }

    await audit(tx as unknown as DB, {
      actor: opts.from_agent,
      op: 'WRITE',
      target_kind: 'message',
      target_id: id,
      ts,
      ...(opts.org_id ? { org_id: opts.org_id } : {}),
      meta: {
        speech_act,
        to_agent: opts.to_agent,
        reply_to: opts.reply_to ?? undefined,
        scope: opts.scope,
      },
    });
  });

  // Notify with ids only, no body — the recipient re-reads through the inbox, so this must be sent after commit.
  if (opts.publisher && process.env['SEDEON_PUSH_ENABLED'] === 'on') {
    try {
      await opts.publisher.publish(opts.to_agent, {
        type: 'push',
        message_id: id,
        // The receiving connection compares it with its token's organization.
        org_id: opts.org_id ?? null,
        from_agent: opts.from_agent,
        speech_act,
        scope: opts.scope,
        ts,
      });
      await audit(sql, {
        actor: 'system',
        op: 'PUSH_SENT',
        target_kind: 'message',
        target_id: id,
        ts,
        ...(opts.org_id ? { org_id: opts.org_id } : {}),
        meta: { to_agent: opts.to_agent, speech_act },
      });
    } catch {
      // A notification failure must not block sending — the recipient gets it when they re-read the inbox.
    }
  }

  // The hook only wakes the server's sender directly and notifies the screen — actual sending is owned by the outbox row, so messages from a process without the hook are not missed.
  if (postSendNotifyHook) {
    const bodyStr = opts.payload && typeof opts.payload === 'object' && 'body' in opts.payload && typeof opts.payload.body === 'string'
      ? opts.payload.body : undefined;
    try {
      postSendNotifyHook({
        to_agent: opts.to_agent,
        ...(opts.cc_agents?.length ? { cc_agents: opts.cc_agents } : {}),
        from_agent: opts.from_agent,
        speech_act,
        ...(opts.subject ? { subject: opts.subject } : {}),
        ...(bodyStr ? { body: bodyStr } : {}),
        message_id: id,
        ...(opts.org_id ? { org_id: opts.org_id } : {}),
      });
    } catch (err) {
      console.error('[messages] postSendNotifyHook failed:', err instanceof Error ? err.message : err);
    }
  }

  return id;
}

export interface PostSendNotifyInput {
  to_agent: string;
  cc_agents?: string[];
  from_agent: string;
  speech_act: SpeechAct;
  subject?: string;
  body?: string;
  message_id: string;
  org_id?: string;
}
type PostSendNotifyHook = (input: PostSendNotifyInput) => void;
let postSendNotifyHook: PostSendNotifyHook | null = null;
export function setPostSendNotifyHook(h: PostSendNotifyHook | null): void { postSendNotifyHook = h; }
export function clearPostSendNotifyHookForTest(): void { assertUnsealed('clearPostSendNotifyHookForTest'); postSendNotifyHook = null; }

// A predicate on messages rows (read as messages, no alias) — it does not change the row or acked_at, only hides it from the queue.
// Notices outside invitations · name calls release only what the system sent (for a withdrawn call, the call row) — so a fabricated payload cannot hide someone else's queue.
export function meetingNoticeResolved(sql: DB) {
  return sql`(
    (messages.payload->'meeting_invite' IS NOT NULL AND EXISTS (
       SELECT 1 FROM meetings mt
         LEFT JOIN meeting_participants mp ON mp.meeting_id = mt.id AND mp.agent_id = messages.to_agent
        WHERE mt.id = messages.payload->'meeting_invite'->>'meeting_id'
          AND (mt.state = 'closed' OR mp.responded_at IS NOT NULL)))
    OR
    (messages.payload->'meeting_call' IS NOT NULL AND EXISTS (
       SELECT 1 FROM meetings mt
        WHERE mt.id = messages.payload->'meeting_call'->>'meeting_id'
          AND (mt.state = 'closed'
               OR EXISTS (SELECT 1 FROM meeting_calls c WHERE c.message_id = messages.id AND c.state IN ('responded','cancelled'))
               -- An old message with no call row is released if the recipient spoke after that call utterance (same rule as meetings.ts listCalls).
               OR (NOT EXISTS (SELECT 1 FROM meeting_calls c2 WHERE c2.message_id = messages.id) AND EXISTS (
                 SELECT 1 FROM messages ct JOIN messages rt ON rt.meeting_id = ct.meeting_id
                  WHERE ct.id = messages.payload->'meeting_call'->>'call_turn_id'
                    AND rt.from_agent = messages.to_agent AND rt.ts > ct.ts)))))
    OR
    ((messages.from_agent = 'system' OR messages.from_agent LIKE 'system:%') AND (
      (messages.payload->'meeting_call_answered' IS NOT NULL AND (
         EXISTS (SELECT 1 FROM meetings mt WHERE mt.id = messages.payload->'meeting_call_answered'->>'meeting_id' AND mt.state = 'closed')
         OR EXISTS (SELECT 1 FROM messages rt
                     WHERE rt.meeting_id = messages.payload->'meeting_call_answered'->>'meeting_id'
                       AND rt.from_agent = messages.to_agent AND rt.ts > messages.ts)))
      OR (messages.payload->'meeting_unresponsive' IS NOT NULL AND EXISTS (
         SELECT 1 FROM meetings mt
           LEFT JOIN meeting_participants mp ON mp.meeting_id = mt.id
                 AND mp.agent_id = messages.payload->'meeting_unresponsive'->>'agent_id'
          WHERE mt.id = messages.payload->'meeting_unresponsive'->>'meeting_id'
            AND (mt.state = 'closed' OR mp.responded_at IS NOT NULL)))
      OR (messages.payload->'meeting_call_overdue' IS NOT NULL AND (
         EXISTS (SELECT 1 FROM meetings mt WHERE mt.id = messages.payload->'meeting_call_overdue'->>'meeting_id' AND mt.state = 'closed')
         OR EXISTS (SELECT 1 FROM meeting_calls c
                     WHERE (c.id = messages.payload->'meeting_call_overdue'->>'call_key' OR c.any_of = messages.payload->'meeting_call_overdue'->>'call_key')
                       AND c.state IN ('responded','cancelled'))))
      OR (messages.payload->'meeting_call_escalation' IS NOT NULL AND (
         EXISTS (SELECT 1 FROM meetings mt WHERE mt.id = messages.payload->'meeting_call_escalation'->>'meeting_id' AND mt.state = 'closed')
         OR EXISTS (SELECT 1 FROM meeting_calls c
                     WHERE (c.id = messages.payload->'meeting_call_escalation'->>'call_key' OR c.any_of = messages.payload->'meeting_call_escalation'->>'call_key')
                       AND c.state IN ('responded','cancelled'))))
      OR (messages.payload->'meeting_deadline_notice' IS NOT NULL AND EXISTS (
         SELECT 1 FROM meetings mt WHERE mt.id = messages.payload->'meeting_deadline_notice'->>'meeting_id' AND mt.state = 'closed'))
      OR (messages.payload->'meeting_deadline_reached' IS NOT NULL AND EXISTS (
         SELECT 1 FROM meetings mt WHERE mt.id = messages.payload->'meeting_deadline_reached'->>'meeting_id' AND mt.state = 'closed'))
      OR (messages.payload->>'kind' = 'recommend_eject' AND EXISTS (
         SELECT 1 FROM meetings mt WHERE mt.id = messages.payload->>'meeting_id' AND mt.state = 'closed'))
      -- This notice arrives after the meeting is closed, so releasing on closure would hide it from birth — it is released only when the linked urgent report is closed.
      OR (messages.payload->'meeting_deadline_escalation' IS NOT NULL AND EXISTS (
         SELECT 1 FROM urgent_reports u WHERE u.id = messages.payload->'urgent_report'->>'id' AND u.closed_at IS NOT NULL))))
    OR
    -- This notice is sent by the person who withdrew, so it cannot be filtered out as a system sender — it is released only when the sender really did withdraw a call in that meeting.
    (messages.payload->'meeting_call_withdrawn' IS NOT NULL
     AND EXISTS (SELECT 1 FROM meetings mt WHERE mt.id = messages.payload->'meeting_call_withdrawn'->>'meeting_id' AND mt.state = 'closed')
     AND EXISTS (SELECT 1 FROM meeting_calls c
                  WHERE c.meeting_id = messages.payload->'meeting_call_withdrawn'->>'meeting_id'
                    AND c.state = 'cancelled' AND c.cancelled_by = messages.from_agent))
  )`;
}

/** Put first only when an attendee row · call row points at this message — so a fabricated payload cannot get itself pinned; resolved ones the WHERE has already removed. */
export function meetingNoticePinned(sql: DB) {
  return sql`(
    (messages.payload->'meeting_invite' IS NOT NULL AND EXISTS (
       SELECT 1 FROM meeting_participants mp
        WHERE mp.meeting_id = messages.payload->'meeting_invite'->>'meeting_id'
          AND mp.agent_id = messages.to_agent AND mp.invite_message_id = messages.id))
    OR
    (messages.payload->'meeting_call' IS NOT NULL AND EXISTS (
       SELECT 1 FROM meeting_calls c WHERE c.message_id = messages.id AND c.callee = messages.to_agent))
  )`;
}

export const INBOX_ORDER_TEXT: Readonly<Record<InboxOrder, string>> = {
  oldest: 'open urgent notices first, then unanswered meeting invitations and calls, then oldest first',
  newest: 'open urgent notices first, then unanswered meeting invitations and calls, then newest first',
};
export const INBOX_DEFAULT_LIMIT = 50;
export const INBOX_MCP_DEFAULT_LIMIT = 20;
export const INBOX_MAX_LIMIT = 100;

export const INBOX_GUIDE =
  `messages.inbox lists your open messages (sent to you, or cc'd to you). Order: ${INBOX_ORDER_TEXT.oldest}`
  + ` (order:'newest' puts the newest first after the pinned ones); default ${INBOX_MCP_DEFAULT_LIMIT}, max ${INBOX_MAX_LIMIT}.`
  + ' A message stays in this list until you ack it (messages.ack {id}) — ack the ones you have handled.'
  + ` When the response note says some were not shown, ack handled ones, or call again with order:'newest' or a larger limit.`;

/**
 * A token of one organization lists that organization's messages, and those that belong to none — where a read by id draws the line too.
 * A member of two organizations would otherwise read one organization's mail with a token of the other. For a query over messages, unaliased.
 */
export function inOrg(sql: DB, org: string | null | undefined) {
  return org ? sql`AND (messages.org_id = ${org} OR messages.org_id IS NULL)` : sql``;
}

/** Used by both inbox and its count (inboxWindow · inboxCount) — written separately, the count and the list would drift apart; the sender is not an ack target, so is not included. */
function inboxWhere(sql: DB, o: { agent_id: string; since?: number; scope?: string; org?: string | null }) {
  return sql`((to_agent = ${o.agent_id} AND acked_at IS NULL)
              OR (${o.agent_id} = ANY(cc_agents) AND to_agent <> ${o.agent_id}
                  AND NOT EXISTS (SELECT 1 FROM message_acks a WHERE a.message_id = messages.id AND a.agent_id = ${o.agent_id})))
         AND ts >= ${o.since ?? 0}
         ${o.scope !== undefined ? sql`AND scope = ${o.scope}` : sql``}
         ${inOrg(sql, o.org)}
         AND NOT ${meetingNoticeResolved(sql)}`;
}

/** The org for the audit record is taken from the message row, not the caller's claim — read separately so the returned MessageRow shape does not change. */
async function messageOrgs(sql: DB, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await sql<Array<{ id: string; org_id: string | null }>>`SELECT id, org_id FROM messages WHERE id = ANY(${ids})`;
  return new Map(rows.filter(r => r.org_id).map(r => [r.id, r.org_id!]));
}

export async function inbox(sql: DB, opts: InboxOpts): Promise<MessageRow[]> {
  const limit = opts.limit ?? INBOX_DEFAULT_LIMIT;
  if (opts.order !== undefined && opts.order !== 'oldest' && opts.order !== 'newest') {
    throw new Error(`inbox: unknown order '${String(opts.order)}' (oldest|newest)`);
  }
  // id is the second key — if equal ts values straddle the limit boundary, the position changes on every call.
  const newest = opts.order === 'newest';
  const rows = await sql<MessageRow[]>`
    SELECT id, ts, from_agent, to_agent, cc_agents, speech_act, subject, payload,
           reply_to, default_action_at, acked_at, scope
      FROM messages
     WHERE ${inboxWhere(sql, opts)}
     ORDER BY ${urgentOpenFirst(sql)} DESC, ${meetingNoticePinned(sql)} DESC,
              ${newest ? sql`ts DESC, id DESC` : sql`ts ASC, id ASC`}
     LIMIT ${limit}
  `;
  if (opts.audit_actor) {
    const auditTs = now();
    const orgOfMsg = await messageOrgs(sql, rows.map(r => r.id));
    for (const r of rows) {
      await audit(sql, {
        actor: opts.audit_actor,
        op: 'READ',
        target_kind: 'message',
        target_id: r.id,
        ts: auditTs,
        ...(orgOfMsg.get(r.id) ? { org_id: orgOfMsg.get(r.id)! } : {}),
        meta: { speech_act: r.speech_act, from_agent: r.from_agent },
      });
    }
  }
  return rows;
}

export interface InboxWindowResult {
  rows: MessageRow[];
  window: ListWindow;
  newest_omitted_ts: number | null;
}

export async function inboxWindow(sql: DB, opts: InboxOpts): Promise<InboxWindowResult> {
  const limit = opts.limit ?? INBOX_DEFAULT_LIMIT;
  const rows = await inbox(sql, opts);
  const shown = rows.map(r => r.id);
  const [c] = await sql<Array<{ total: number; newest_omitted_ts: string | number | null }>>`
    SELECT COUNT(*)::int AS total,
           MAX(ts) FILTER (WHERE ${shown.length ? sql`NOT (id = ANY(${shown}))` : sql`TRUE`}) AS newest_omitted_ts
      FROM messages
     WHERE ${inboxWhere(sql, opts)}
  `;
  // If something was acked between the two queries, the count can be smaller than the list — never go below the number shown.
  const total = Math.max(Number(c?.total ?? 0), rows.length);
  const window = countedWindow(rows.length, total, limit, INBOX_ORDER_TEXT[opts.order ?? 'oldest']);
  const newest = c?.newest_omitted_ts != null ? Number(c.newest_omitted_ts) : null;
  return { rows, window, newest_omitted_ts: window.more ? newest : null };
}

export async function inboxCount(sql: DB, opts: { agent_id: string; since?: number; scope?: string; org?: string | null }): Promise<number> {
  const [c] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM messages WHERE ${inboxWhere(sql, opts)}`;
  return Number(c?.n ?? 0);
}

/** The same predicate as inboxWhere is written separately for many members — if one is changed, change the other. */
export async function inboxCounts(sql: DB, agent_ids: readonly string[], org?: string | null): Promise<Map<string, number>> {
  const ids = [...new Set(agent_ids)];
  const out = new Map<string, number>(ids.map(a => [a, 0]));
  if (ids.length === 0) return out;
  const rows = await sql<Array<{ agent_id: string; n: number }>>`
    SELECT agent_id, COUNT(*)::int AS n FROM (
      SELECT messages.to_agent AS agent_id FROM messages
       WHERE messages.to_agent = ANY(${ids}) AND messages.acked_at IS NULL AND NOT ${meetingNoticeResolved(sql)} ${inOrg(sql, org)}
      UNION ALL
      SELECT c.agent AS agent_id
        FROM messages CROSS JOIN LATERAL (SELECT DISTINCT unnest(messages.cc_agents) AS agent) c
       WHERE c.agent = ANY(${ids}) AND c.agent <> messages.to_agent
         AND NOT EXISTS (SELECT 1 FROM message_acks a WHERE a.message_id = messages.id AND a.agent_id = c.agent)
         AND NOT ${meetingNoticeResolved(sql)} ${inOrg(sql, org)}
    ) t
    GROUP BY agent_id
  `;
  for (const r of rows) out.set(r.agent_id, Number(r.n));
  return out;
}

export type InboxSurface = 'mcp' | 'rest' | 'ws' | 'cli' | 'slack';
const INBOX_HOW: Readonly<Record<InboxSurface, { ack: string; flip: (to: InboxOrder) => string; limit: string }>> = {
  mcp: { ack: 'messages.ack {id}', flip: (to) => `order:'${to}'`, limit: `a larger limit (max ${INBOX_MAX_LIMIT})` },
  rest: { ack: 'POST /api/messages/:id/ack', flip: (to) => `?order=${to}`, limit: `?limit=<n> (max ${INBOX_MAX_LIMIT})` },
  ws: { ack: "{type:'ack', payload:{message_id}}", flip: (to) => `payload.order:'${to}'`, limit: `a larger payload.limit (max ${INBOX_MAX_LIMIT})` },
  cli: { get ack() { return cliCommand('ack <id>', { token: true }); }, flip: (to) => `--order ${to}`, limit: `--limit <n> (max ${INBOX_MAX_LIMIT})` },
  slack: { ack: '/sedeon ack <id>', flip: (to) => (to === 'newest' ? '/sedeon inbox new' : '/sedeon inbox'), limit: '' },
};

export function inboxNote(w: ListWindow, newest_omitted_ts: number | null, surface: InboxSurface = 'mcp'): string {
  const how = INBOX_HOW[surface];
  const flipTo: InboxOrder = w.order === INBOX_ORDER_TEXT.newest ? 'oldest' : 'newest';
  const hint = [
    ...(newest_omitted_ts != null ? [`newest not shown: ${new Date(newest_omitted_ts).toISOString()}`] : []),
    `ack handled ones (${how.ack}) — acked messages leave this list`,
    `or call again with ${how.flip(flipTo)}${how.limit ? ` or ${how.limit}` : ''}`,
  ].join('; ');
  return windowNote(w, 'open messages', hint);
}

export function inboxRole(m: Pick<MessageRow, 'to_agent'>, agent_id: string): 'to' | 'cc' {
  return m.to_agent === agent_id ? 'to' : 'cc';
}

export type MailboxBox = 'received' | 'sent' | 'all';
export interface MailboxOpts {
  agent_id: string;
  box?: MailboxBox;
  open_only?: boolean;
  before?: string;
  limit?: number;
  /** The organization of the token that asks — see inOrg. */
  org?: string | null;
}
export interface MailboxRow extends MessageRow {
  resolved: boolean;
  my_acked_at: number | null;
  role: 'to' | 'cc' | 'from';
}
export interface MailboxTotals {
  received: number;
  sent: number;
  open: number;
}
export interface MailboxWindowResult {
  rows: MailboxRow[];
  window: ListWindow;
  next_before: string | null;
  totals: MailboxTotals;
}
export const MAILBOX_DEFAULT_LIMIT = 200;
export const MAILBOX_ORDER_TEXT = 'newest first';

function mailboxWhere(sql: DB, o: { agent_id: string; box: MailboxBox; open_only: boolean; cursor: { ts: number; id: string } | null; org?: string | null }) {
  const me = o.agent_id;
  const received = () => sql`(to_agent = ${me} OR ${me} = ANY(cc_agents))`;
  const sent = () => sql`(from_agent = ${me} AND meeting_id IS NULL)`;
  const box = o.box === 'received' ? received() : o.box === 'sent' ? sent() : sql`(${received()} OR ${sent()})`;
  return sql`${box}
    ${inOrg(sql, o.org)}
    ${o.open_only ? sql`AND ${inboxWhere(sql, { agent_id: me })}` : sql``}
    ${o.cursor ? sql`AND (ts, id) < (${o.cursor.ts}::bigint, ${o.cursor.id}::text)` : sql``}`;
}

/** Only a message the viewer took part in can be a cursor — an unknown cursor is reported as an error, not an empty list. */
async function cursorOf(sql: DB, id: string, viewer: string, onlySent: boolean, org?: string | null): Promise<{ ts: number; id: string }> {
  const [c] = await sql<Array<{ ts: string | number; id: string }>>`
    SELECT ts, id FROM messages
     WHERE id = ${id}
       AND ${onlySent ? sql`from_agent = ${viewer}` : sql`(to_agent = ${viewer} OR from_agent = ${viewer} OR ${viewer} = ANY(cc_agents))`}
       ${inOrg(sql, org)}`;
  if (!c) throw new Error(`unknown before cursor '${id}' — pass the id of the last row you were shown (next_before)`);
  return { ts: Number(c.ts), id: c.id };
}

export async function mailboxTotals(sql: DB, agent_id: string, org?: string | null): Promise<MailboxTotals> {
  const [c] = await sql<Array<{ received: number; sent: number }>>`
    SELECT (COUNT(*) FILTER (WHERE to_agent = ${agent_id} OR ${agent_id} = ANY(cc_agents)))::int AS received,
           (COUNT(*) FILTER (WHERE from_agent = ${agent_id} AND meeting_id IS NULL))::int AS sent
      FROM messages
     WHERE (to_agent = ${agent_id} OR ${agent_id} = ANY(cc_agents) OR (from_agent = ${agent_id} AND meeting_id IS NULL))
       ${inOrg(sql, org)}
  `;
  return { received: Number(c?.received ?? 0), sent: Number(c?.sent ?? 0), open: await inboxCount(sql, { agent_id, org: org ?? null }) };
}

export async function mailboxWindow(sql: DB, opts: MailboxOpts): Promise<MailboxWindowResult> {
  const box: MailboxBox = opts.box ?? 'all';
  if (box !== 'received' && box !== 'sent' && box !== 'all') throw new Error(`mailboxWindow: unknown box '${String(box)}' (received|sent|all)`);
  const me = opts.agent_id;
  const limit = opts.limit ?? MAILBOX_DEFAULT_LIMIT;
  const cursor = opts.before ? await cursorOf(sql, opts.before, me, false, opts.org) : null;
  const where = () => mailboxWhere(sql, { agent_id: me, box, open_only: opts.open_only === true, cursor, org: opts.org ?? null });
  const rows = await sql<Array<MessageRow & { resolved: boolean; my_acked_at: string | number | null; role: 'to' | 'cc' | 'from' }>>`
    SELECT id, ts, from_agent, to_agent, cc_agents, speech_act, subject, payload,
           reply_to, default_action_at, acked_at, scope,
           ${meetingNoticeResolved(sql)} AS resolved,
           CASE WHEN to_agent = ${me} THEN acked_at
                WHEN ${me} = ANY(cc_agents) THEN (SELECT a.acked_at FROM message_acks a WHERE a.message_id = messages.id AND a.agent_id = ${me})
           END AS my_acked_at,
           CASE WHEN to_agent = ${me} THEN 'to' WHEN ${me} = ANY(cc_agents) THEN 'cc' ELSE 'from' END AS role
      FROM messages
     WHERE ${where()}
     ORDER BY ts DESC, id DESC
     LIMIT ${limit}
  `;
  const [c] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM messages WHERE ${where()}`;
  const total = Math.max(Number(c?.n ?? 0), rows.length);
  const window = countedWindow(rows.length, total, limit, MAILBOX_ORDER_TEXT);
  const out: MailboxRow[] = rows.map(r => ({
    ...r,
    ts: Number(r.ts),
    acked_at: r.acked_at !== null ? Number(r.acked_at) : null,
    default_action_at: r.default_action_at !== null && r.default_action_at !== undefined ? Number(r.default_action_at) : null,
    my_acked_at: r.my_acked_at !== null ? Number(r.my_acked_at) : null,
    resolved: r.resolved === true,
  }));
  return {
    rows: out, window,
    next_before: window.more && out.length > 0 ? out[out.length - 1]!.id : null,
    totals: await mailboxTotals(sql, me, opts.org),
  };
}

/** Must match the scope format used by the side that sends the notice (urgent:<id> · isolation:<id> · meeting:<id>) — if they drift, the wake-up reason cannot point at the notice. */
export async function wakeNoticeScope(sql: DB, source_kind: string, source_id: string): Promise<string | null> {
  if (source_kind === 'urgent_report') return `urgent:${source_id}`;
  if (source_kind === 'member_isolation') return `isolation:${source_id}`;
  if (source_kind === 'meeting') return `meeting:${source_id}`;
  if (source_kind === 'meeting_call') {
    const [c] = await sql<Array<{ meeting_id: string }>>`
      SELECT meeting_id FROM meeting_calls WHERE id = ${source_id} OR any_of = ${source_id} ORDER BY created_at, id LIMIT 1`;
    return c ? `meeting:${c.meeting_id}` : null;
  }
  if (source_kind === 'stop_cord') {
    const [c] = await sql<Array<{ report_id: string | null }>>`SELECT report_id FROM stop_cords WHERE id = ${source_id}`;
    return c?.report_id ? `urgent:${c.report_id}` : null;
  }
  return null;
}

export interface OpenNotice { id: string; ts: number; scope: string; from_agent: string; speech_act: SpeechAct; subject: string | null }

export async function openNoticesIn(sql: DB, o: { agent_id: string; scopes: readonly string[]; limit?: number }): Promise<OpenNotice[]> {
  const scopes = [...new Set(o.scopes)];
  if (scopes.length === 0) return [];
  const rows = await sql<Array<{ id: string; ts: string | number; scope: string; from_agent: string; speech_act: SpeechAct; subject: string | null }>>`
    SELECT id, ts, scope, from_agent, speech_act, subject
      FROM messages
     WHERE ${inboxWhere(sql, { agent_id: o.agent_id })}
       AND scope = ANY(${scopes})
     ORDER BY ts DESC, id DESC
     LIMIT ${o.limit ?? 5}
  `;
  return rows.map(r => ({ ...r, ts: Number(r.ts) }));
}

/** ack is per recipient — acked_at belongs to the primary recipient (or system) and cc is recorded in message_acks, so a cc's ack does not clear the primary recipient's queue. */
export async function ackMessage(sql: DB, opts: AckOpts): Promise<void> {
  if (!opts.message_id) throw new Error('ackMessage: message_id required');
  if (!opts.actor) throw new Error('ackMessage: actor required');
  const ts = opts.ts ?? now();

  const [m] = await sql<Array<{ to_agent: string; cc_agents: string[] | null; org_id: string | null; acked_at: number | null }>>`
    SELECT to_agent, cc_agents, org_id, acked_at FROM messages WHERE id = ${opts.message_id}`;
  if (!m) return;
  const asPrimary = opts.actor === m.to_agent || opts.actor === 'system';
  const asCc = !asPrimary && (m.cc_agents ?? []).includes(opts.actor);
  if (!asPrimary && !asCc) throw new Error(`not_a_recipient: ${opts.actor} is not the recipient or on cc of ${opts.message_id}`);

  if (asPrimary) {
    const res = await sql`UPDATE messages SET acked_at = ${ts} WHERE id = ${opts.message_id} AND acked_at IS NULL`;
    if (res.count === 0) return;
  } else {
    const res = await sql`INSERT INTO message_acks (message_id, agent_id, acked_at) VALUES (${opts.message_id}, ${opts.actor}, ${ts}) ON CONFLICT DO NOTHING`;
    if (res.count === 0) return;
  }

  await audit(sql, {
    actor: opts.actor,
    op: 'READ',
    target_kind: 'message',
    target_id: opts.message_id,
    ts,
    ...(m.org_id ? { org_id: m.org_id } : {}),
    meta: { ack: true, ...(asCc ? { as: 'cc' } : {}) },
  });
}

export async function myAckedAt(sql: DB, message_id: string, agent_id: string): Promise<number | null> {
  const [r] = await sql<Array<{ at: string | number | null }>>`
    SELECT CASE WHEN m.to_agent = ${agent_id} THEN m.acked_at
                WHEN ${agent_id} = ANY(m.cc_agents) THEN (SELECT a.acked_at FROM message_acks a WHERE a.message_id = m.id AND a.agent_id = ${agent_id})
           END AS at
      FROM messages m WHERE m.id = ${message_id}`;
  return r?.at != null ? Number(r.at) : null;
}

const CLASSIFIER_SYSTEM_PROMPT =
  `You classify a short conversational message into exactly one FIPA-ACL speech act label.
Reply with ONLY the label (uppercase, no explanation).
Choices: INFORM (factual update), ASK (question), PROPOSE (suggestion with optional default),
REQUEST (asking for action), COMMIT (promise/commit), DECIDE (final decision), REPORT (status report),
ESCALATE (delegate to higher authority).
If ambiguous, pick the closest fit.`;

export interface ClassifierOpts {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

export function makeOpenAIClassifier(opts: ClassifierOpts = {}): SpeechActClassifier {
  const apiKeyEnv = process.env['SEDEON_CLASSIFY_API_KEY_ENV'] ?? 'OPENAI_API_KEY';
  const apiKey = opts.apiKey ?? process.env[apiKeyEnv];
  if (!apiKey) throw new Error(`makeOpenAIClassifier: ${apiKeyEnv} required`);
  const model = opts.model ?? process.env['SEDEON_CLASSIFY_MODEL'] ?? 'gpt-4o-mini';
  const baseUrl = opts.baseUrl ?? process.env['SEDEON_CLASSIFY_BASE_URL'] ?? 'https://api.openai.com/v1';

  return async (text: string): Promise<SpeechAct> => {
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: CLASSIFIER_SYSTEM_PROMPT },
            { role: 'user', content: text.slice(0, 1000) },
          ],
          temperature: 0,
          max_tokens: 8,                                            // just one label
        }),
      });
      if (res.ok) break;
      if (!isRetryableStatus(res.status) || attempt >= DEFAULT_MAX_RETRIES) break;
      const headerWait = openaiWaitMs(res);
      const waitMs = headerWait > 0 ? headerWait : fallbackBackoffMs(attempt);
      await new Promise(r => setTimeout(r, waitMs));
    }
    if (!res.ok) {
      const t = await res.text();
      throw new Error(`SpeechActClassifier failed: ${res.status} ${t.slice(0, 200)}`);
    }
    const body = await res.json() as { choices: Array<{ message: { content: string } }> };
    const raw = body.choices[0]?.message?.content?.trim().toUpperCase() ?? '';
    // Guard against tokens other than the label (e.g. "INFORM.", "**INFORM**", "Label: INFORM")
    const m = /\b(INFORM|ASK|PROPOSE|REQUEST|COMMIT|DECIDE|REPORT|ESCALATE)\b/.exec(raw);
    if (!m) throw new Error(`SpeechActClassifier: unknown speech act in response '${raw}'`);
    return m[1] as SpeechAct;
  };
}

const REVERSIBILITY_SYSTEM_PROMPT =
  `You decide whether a PROPOSE message describes a REVERSIBLE or IRREVERSIBLE action.
Reversible: action can be undone with no permanent harm if auto-accepted by default.
  Examples: "schedule a meeting next week", "send a reminder email", "add to backlog",
            "update document draft", "set reminder", "subscribe to newsletter"
Irreversible: action cannot be safely undone. Default to IRREVERSIBLE if uncertain
  (safety bias — false positive on irreversible is acceptable, false negative is not).
  Examples: "delete user data", "transfer $10000", "deploy to production", "fire employee",
            "merge to main", "publish article", "send public announcement"

Reply with EXACTLY one word: REVERSIBLE or IRREVERSIBLE (uppercase, no explanation).`;

export interface ReversibilityClassifierOpts {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

export const REVERSIBILITY_INPUT_MAX_CHARS = 6000;

export function makeOpenAIReversibilityClassifier(
  opts: ReversibilityClassifierOpts = {},
): ReversibilityClassifier {
  const apiKeyEnv = process.env['SEDEON_REVERSIBILITY_API_KEY_ENV'] ?? 'OPENAI_API_KEY';
  const apiKey = opts.apiKey ?? process.env[apiKeyEnv];
  if (!apiKey) throw new Error(`makeOpenAIReversibilityClassifier: ${apiKeyEnv} required`);
  const model = opts.model ?? process.env['SEDEON_REVERSIBILITY_MODEL'] ?? 'gpt-4o-mini';
  const baseUrl = opts.baseUrl
    ?? process.env['SEDEON_REVERSIBILITY_BASE_URL']
    ?? 'https://api.openai.com/v1';

  return async (text: string): Promise<boolean> => {
    if (text.length > REVERSIBILITY_INPUT_MAX_CHARS) return false;   // do not truncate and send — irreversible detail may lie in the unseen tail, so treat as irreversible (human decision)
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: REVERSIBILITY_SYSTEM_PROMPT },
            { role: 'user', content: text },
          ],
          temperature: 0,
          max_tokens: 8,
        }),
      });
      if (res.ok) break;
      if (!isRetryableStatus(res.status) || attempt >= DEFAULT_MAX_RETRIES) break;
      const headerWait = openaiWaitMs(res);
      const waitMs = headerWait > 0 ? headerWait : fallbackBackoffMs(attempt);
      await new Promise(r => setTimeout(r, waitMs));
    }
    if (!res.ok) {
      const t = await res.text();
      throw new Error(`ReversibilityClassifier failed: ${res.status} ${t.slice(0, 200)}`);
    }
    const body = await res.json() as { choices: Array<{ message: { content: string } }> };
    const raw = body.choices[0]?.message?.content?.trim().toUpperCase() ?? '';
    if (/REVERSIBLE/.test(raw) && !/IRREVERSIBLE/.test(raw)) return true;
    if (/IRREVERSIBLE/.test(raw)) return false;
    // If it throws, the caller treats it as irreversible (human decision) — an unknown response is not read as reversible.
    throw new Error(`ReversibilityClassifier: unparseable response '${raw}'`);
  };
}

export function reversibilityInputFor(opts: {
  subject?: string | null;
  payload?: unknown;
}): string {
  const parts: string[] = [];
  if (opts.subject) parts.push(`Subject: ${opts.subject}`);
  if (opts.payload && typeof opts.payload === 'object') {
    const pl = opts.payload as Record<string, unknown>;
    if (typeof pl['body'] === 'string') parts.push(`Body: ${pl['body']}`);
  }
  return parts.join('\n') || '(no description)';
}

export async function getMessage(sql: DB, opts: GetMessageOpts): Promise<MessageRow | null> {
  if (!opts.id) throw new Error('getMessage: id required');
  const rows = await sql<MessageRow[]>`
    SELECT id, ts, from_agent, to_agent, cc_agents, speech_act, subject, payload,
           reply_to, default_action_at, acked_at, scope
    FROM messages
    WHERE id = ${opts.id}
  `;
  if (rows.length === 0) return null;
  const row = rows[0]!;
  if (opts.audit_actor) {
    const org = (await messageOrgs(sql, [row.id])).get(row.id);
    await audit(sql, {
      actor: opts.audit_actor,
      op: 'READ',
      target_kind: 'message',
      target_id: row.id,
      ...(org ? { org_id: org } : {}),
      meta: { speech_act: row.speech_act, lookup: 'get' },
    });
  }
  return row;
}

// sentMessages · sentWindow leave no READ audit — re-reading rows one wrote is not a new exposure.
export interface SentOpts {
  agent_id: string;
  limit?: number;
  since?: number;
  to_agent?: string;           // only what was sent to this counterpart (to or cc)
  before?: string;
  /** The organization of the token that asks — see inOrg. */
  org?: string | null;
}
export interface SentRow extends MessageRow {
  cc_acked: Array<{ agent_id: string; acked_at: number }>;
  replies: Array<{ id: string; ts: number; from_agent: string; speech_act: SpeechAct; subject: string | null }>;
}
export async function sentMessages(sql: DB, opts: SentOpts): Promise<SentRow[]> {
  return sentRows(sql, opts, Math.min(Math.max(opts.limit ?? 20, 1), 100));
}

export const SENT_ORDER_TEXT = 'newest first';
export async function sentWindow(sql: DB, opts: SentOpts): Promise<{ rows: SentRow[]; window: ListWindow; next_before: string | null }> {
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  const { rows, window } = probeWindow(await sentRows(sql, opts, limit + 1), limit, SENT_ORDER_TEXT);
  return { rows, window, next_before: window.more && rows.length > 0 ? rows[rows.length - 1]!.id : null };
}

export function sentNote(w: ListWindow, next_before: string | null, surface: 'mcp' | 'rest' = 'mcp'): string {
  const hint = next_before
    ? `older ones: call again with ${surface === 'rest' ? `?before=${next_before}` : `before:'${next_before}'`}`
    : undefined;
  return windowNote(w, 'sent messages', hint);
}

async function sentRows(sql: DB, opts: SentOpts, limit: number): Promise<SentRow[]> {
  const since = opts.since ?? 0;
  const cursor = opts.before ? await cursorOf(sql, opts.before, opts.agent_id, true, opts.org) : null;
  // Meeting utterances are also messages rows (to = meeting id), so they are excluded — otherwise utterances fill the window; utterances are shown by meeting.get.
  const rows = await sql<MessageRow[]>`
    SELECT id, ts, from_agent, to_agent, cc_agents, speech_act, subject, payload,
           reply_to, default_action_at, acked_at, scope
    FROM messages
    WHERE from_agent = ${opts.agent_id}
      AND meeting_id IS NULL
      AND ts >= ${since}
      ${inOrg(sql, opts.org)}
      ${opts.to_agent ? sql`AND (to_agent = ${opts.to_agent} OR ${opts.to_agent} = ANY(cc_agents))` : sql``}
      ${cursor ? sql`AND (ts, id) < (${cursor.ts}::bigint, ${cursor.id}::text)` : sql``}
    ORDER BY ts DESC, id DESC
    LIMIT ${limit}
  `;
  if (rows.length === 0) return [];
  const me = opts.agent_id;
  const replies = await sql<Array<{ id: string; ts: number; from_agent: string; speech_act: SpeechAct; subject: string | null; reply_to: string }>>`
    SELECT id, ts, from_agent, speech_act, subject, reply_to
    FROM messages
    WHERE reply_to = ANY(${rows.map(r => r.id)})
      AND (to_agent = ${me} OR from_agent = ${me} OR ${me} = ANY(cc_agents))
      ${inOrg(sql, opts.org)}
    ORDER BY ts ASC, id ASC
  `;
  const byParent = new Map<string, SentRow['replies']>();
  for (const r of replies) {
    const list = byParent.get(r.reply_to) ?? [];
    list.push({ id: r.id, ts: Number(r.ts), from_agent: r.from_agent, speech_act: r.speech_act, subject: r.subject });
    byParent.set(r.reply_to, list);
  }
  const ccAcks = await sql<Array<{ message_id: string; agent_id: string; acked_at: number }>>`
    SELECT message_id, agent_id, acked_at FROM message_acks WHERE message_id = ANY(${rows.map(r => r.id)}) ORDER BY acked_at, agent_id`;
  const ccBy = new Map<string, SentRow['cc_acked']>();
  for (const a of ccAcks) ccBy.set(a.message_id, [...(ccBy.get(a.message_id) ?? []), { agent_id: a.agent_id, acked_at: Number(a.acked_at) }]);
  return rows.map(r => ({
    ...r,
    ts: Number(r.ts),
    acked_at: r.acked_at !== null ? Number(r.acked_at) : null,
    default_action_at: r.default_action_at !== null && r.default_action_at !== undefined ? Number(r.default_action_at) : null,
    cc_acked: ccBy.get(r.id) ?? [],
    replies: byParent.get(r.id) ?? [],
  }));
}

// A non-reversible proposal stays unconfirmed even after escalation, so the scan filters out what this predicate has already raised (otherwise every tick sends the same ESCALATE again).
// The key must match what the handler uses for ESCALATE (reply_to · payload.original_message_id · sender system).
export function proposalEscalated(sql: DB) {
  return sql`EXISTS (
    SELECT 1 FROM messages e
     WHERE e.reply_to = messages.id AND e.from_agent = 'system' AND e.speech_act = 'ESCALATE'
       AND e.payload->>'original_message_id' = messages.id)`;
}
