import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { FTS_CONFIG, queryPieces } from './memory.ts';
import { audit } from './perms.ts';
import { isOrgMember, belongsToOrg, memberOrgIds } from './perms.ts';
import { sendMessage, noticeOrg } from './messages.ts';
import { enqueueJob } from './jobs.ts';
import { assertPurpose, type ExecutionPurpose } from './execution.ts';
import { resolveCommissioningNode } from './okr.ts';
import { finishExecution, type ResourceAmount } from './resource-consumption.ts';
import { assertKnownCurrency } from './currency.ts';
import { createWakeIntent, expireWakeIntents, reconcileConsumed } from './wake-intents.ts';
import { capHolders, humanOwners, LADDER_HUMAN_NOTICES, URGENT_SENDER, OPEN_URGENT_STATES } from './urgent-reports.ts';
import { countedWindow, windowNote, clipWithMarker, type ListWindow } from './list-window.ts';
import { switchOn } from './switches.ts';
import { attachmentsForSend, attachmentIdsOf, markAttachmentsSent } from './attachments.ts';

export const MEETING_SUGGEST_SCOPE = 'meeting:suggest';

export const MEETING_KINDS = ['decision', 'ideation', 'investigation', 'discussion', 'sync'] as const;
export type MeetingKind = typeof MEETING_KINDS[number];
const KIND_SET = new Set<string>(MEETING_KINDS);

export const MEETING_OUTCOMES = ['decided', 'findings_captured', 'escalated', 'dropped'] as const;
export type MeetingOutcome = typeof MEETING_OUTCOMES[number];
const OUTCOME_SET = new Set<string>(MEETING_OUTCOMES);

export const MEETING_RESPONSE_WINDOW_DEFAULT_MS = 30 * 60 * 1000;
export const URGENT_MEETING_RESPONSE_WINDOW_MS = 10 * 60 * 1000;
export const DEADLINE_NOTICE_LEAD_MS = 10 * 60 * 1000;

export type MeetingState = 'scheduled' | 'in_session' | 'awaiting' | 'adjourned' | 'closed';
export type Criticality = 'required' | 'optional';
export type ParticipantRole = 'chair' | 'participant';

export interface MeetingRow {
  id: string;
  org_id: string;
  topic: string;
  kind: MeetingKind;
  convener: string;
  chair: string;
  state: MeetingState;
  outcome: MeetingOutcome | null;
  deadline: number | null;
  max_wait: number | null;
  max_turns: number | null;
  turn_count: number;
  spawned_from: string | null;
  awaiting_since: number | null;
  escalated_at: number | null;
  revealed: boolean;
  created_at: number;
  closed_at: number | null;
  primary_objective_id?: string | null;
  commissioning_node_id?: string | null;
  execution_purpose?: ExecutionPurpose | null;
  urgent_reason?: string | null;
  urgent_ref?: string | null;
  urgent_report_id?: string | null;
  deadline_notice_at?: number | null;
  close_summary?: string | null;
}

export interface ParticipantRow {
  agent_id: string;
  role: ParticipantRole;
  criticality: Criticality;
  invited_at?: number | null;
  invite_message_id?: string | null;
  responded_at?: number | null;
  escalated_at?: number | null;
}

export interface CreateMeetingOpts {
  org_id: string;
  topic: string;
  kind: MeetingKind;
  convener: string;                 // the surface that calls checks the meeting:convene capability
  chair?: string;
  participants?: Array<{ agent_id: string; criticality?: Criticality }>;
  deadline?: number;
  max_wait?: number;
  max_turns?: number;
  spawned_from?: string;
  primary_objective_id?: string;
  execution_purpose?: ExecutionPurpose;
  commissioning_node_id?: string;
  /** The grounds (ref) are not verified here — the calling surface checks them first with verifyUrgentMeetingRef. */
  urgent?: { reason: string; ref: string; report_id?: string | null };
  /**
   * An urgent report whose suspects this meeting is hidden from, without being urgent itself — a meeting spawned from one that is hidden
   * stays hidden from the same suspects (they cannot attend, list, read or find it, and its minutes are kept to the participants).
   */
  hidden_from_suspects_of?: string | null;
  ts?: number;
}

export async function createMeeting(sql: DB, opts: CreateMeetingOpts): Promise<string> {
  if (!KIND_SET.has(opts.kind)) {
    throw new Error(`createMeeting: unknown kind '${opts.kind}'. one of: ${MEETING_KINDS.join('/')}`);
  }
  if (!opts.org_id) throw new Error('createMeeting: org_id required');
  if (!opts.topic?.trim()) throw new Error('createMeeting: topic required');
  assertPurpose(opts.execution_purpose);
  if (opts.max_wait != null && !(Number.isFinite(opts.max_wait) && opts.max_wait > 0)) {
    throw new Error(`createMeeting: max_wait must be a positive number of milliseconds (got ${opts.max_wait})`);
  }
  const urgent = opts.urgent ?? null;
  if (urgent && !urgent.reason?.trim()) throw new Error('createMeeting: an urgent meeting needs a reason');
  if (urgent && opts.deadline == null) throw new Error('createMeeting: an urgent meeting needs a timebox (deadline) — it does not wait open-ended');
  const maxWait = opts.max_wait ?? (urgent ? URGENT_MEETING_RESPONSE_WINDOW_MS : MEETING_RESPONSE_WINDOW_DEFAULT_MS);
  const ts = opts.ts ?? now();
  if (urgent && !(Number.isFinite(opts.deadline) && opts.deadline! > ts)) {
    throw new Error(`createMeeting: an urgent meeting's deadline must be a future time (got ${opts.deadline})`);
  }
  const chair = opts.chair ?? opts.convener;
  const id = ulid(ts);

  const extra = opts.participants ?? [];
  const members = new Map<string, ParticipantRow>();
  members.set(chair, { agent_id: chair, role: 'chair', criticality: 'required' });
  for (const p of extra) {
    if (members.has(p.agent_id)) continue;
    members.set(p.agent_id, { agent_id: p.agent_id, role: 'participant', criticality: p.criticality ?? 'optional' });
  }

  // If the grounds of an urgent meeting are a report, its suspect cannot be an attendee — otherwise the person removed from the report would read the reason and discussion in the meeting.
  const hiddenFor = urgent?.report_id ?? opts.hidden_from_suspects_of ?? null;
  if (hiddenFor) {
    const [rep] = await sql<Array<{ suspects: string[] }>>`SELECT suspects FROM urgent_reports WHERE id = ${hiddenFor}`;
    const named = [...members.keys(), opts.convener].filter(a => (rep?.suspects ?? []).includes(a));
    if (named.length) throw new Error(`createMeeting: ${named.join(', ')} ${named.length > 1 ? 'are suspects' : 'is a suspect'} of urgent report ${hiddenFor} and cannot take part in a meeting about it`);
  }
  for (const agent_id of members.keys()) {
    if (!(await isOrgMember(sql, agent_id, opts.org_id))) {
      await audit(sql, {
        actor: opts.convener, op: 'DENY', target_kind: 'meeting', target_id: id,
        reason: 'cross_org', ts, org_id: opts.org_id,
        meta: { agent_id, detail: `${agent_id} ∉ ${opts.org_id}` },
      });
      throw new Error(`createMeeting: cross_org — '${agent_id}' is not a member of org '${opts.org_id}'`);
    }
  }

  const commissioning = opts.commissioning_node_id
    ?? await resolveCommissioningNode(sql, opts.primary_objective_id, { actingAgent: chair, trustDomain: opts.org_id });
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO meetings
        (id, org_id, topic, kind, convener, chair, state, deadline, max_wait, max_turns, turn_count, spawned_from,
         primary_objective_id, execution_purpose, commissioning_node_id, created_at,
         urgent_reason, urgent_ref, urgent_report_id)
      VALUES
        (${id}, ${opts.org_id}, ${opts.topic}, ${opts.kind}, ${opts.convener}, ${chair},
         'in_session', ${opts.deadline ?? null}, ${maxWait}, ${opts.max_turns ?? null},
         0, ${opts.spawned_from ?? null},
         ${opts.primary_objective_id ?? null}, ${opts.execution_purpose ?? null}, ${commissioning}, ${ts},
         ${urgent?.reason.trim() ?? null}, ${urgent?.ref ?? null}, ${hiddenFor})
    `;
    for (const p of members.values()) {
      await tx`
        INSERT INTO meeting_participants (meeting_id, agent_id, role, criticality)
        VALUES (${id}, ${p.agent_id}, ${p.role}, ${p.criticality})
      `;
    }
  });

  await audit(sql, {
    actor: opts.convener, op: 'MEETING_OPENED', target_kind: 'meeting', target_id: id,
    ts, org_id: opts.org_id,
    meta: { kind: opts.kind, chair, topic: opts.topic, participants: [...members.keys()], ...(opts.spawned_from ? { spawned_from: opts.spawned_from } : {}),
            ...(urgent ? { urgent: { reason: urgent.reason.trim(), ref: urgent.ref }, deadline: opts.deadline, max_wait: maxWait } : {}) },
  });
  // Create invitations after the meeting transaction commits — so the post-send hook (Slack, e-mail) does not fire for a rolled-back meeting.
  await inviteParticipants(sql, id, opts.ts);
  if (urgent) {
    for (const p of members.values()) {
      if (p.criticality !== 'required' || p.agent_id === opts.convener) continue;
      await createWakeIntent(sql, { org_id: opts.org_id, agent_id: p.agent_id, reason: 'urgent_invite', source_kind: 'meeting', source_id: id, t: ts });
    }
    if (urgent.report_id) {
      const { noteUrgentMeeting } = await import('./urgent-reports.ts');
      await noteUrgentMeeting(sql, { org_id: opts.org_id, report_id: urgent.report_id, meeting_id: id, actor: opts.convener, t: ts });
    }
  }
  return id;
}

export async function scanForMeetingSuggestions(
  sql: DB, opts: { threshold?: number; ts?: number } = {},
): Promise<number> {
  const threshold = opts.threshold ?? 2;
  const ts = opts.ts ?? now();
  // Counted per organization — a meeting is convened inside one, so escalations from two do not add up to a suggestion in either.
  const rows = await sql<Array<{ org_id: string | null; to_agent: string; n: string }>>`
    SELECT org_id, to_agent, count(*) AS n FROM messages
     WHERE speech_act = 'ESCALATE' AND acked_at IS NULL AND scope <> ${MEETING_SUGGEST_SCOPE}
     GROUP BY org_id, to_agent HAVING count(*) >= ${threshold}
  `;
  let sent = 0;
  for (const r of rows) {
    const org = await noticeOrg(sql, r.org_id, [r.to_agent]);
    const existing = await sql<Array<{ one: number }>>`
      SELECT 1 AS one FROM messages
       WHERE to_agent = ${r.to_agent} AND scope = ${MEETING_SUGGEST_SCOPE} AND acked_at IS NULL
         AND org_id IS NOT DISTINCT FROM ${org.org_id ?? null} LIMIT 1
    `;
    if (existing.length > 0) continue;
    await sendMessage(sql, {
      from_agent: 'system', to_agent: r.to_agent, speech_act: 'ESCALATE', ...org,
      scope: MEETING_SUGGEST_SCOPE,
      subject: `Consider convening a meeting (${r.n} open escalations)`,
      payload: { reason: 'escalation_pileup', count: Number(r.n), suggested_remedy: 'meeting' },
      ts,
    });
    sent++;
  }
  return sent;
}

export interface SpawnDecisionOpts {
  source_meeting_id: string;
  actor: string;
  topic?: string;
  participants?: Array<{ agent_id: string; criticality?: Criticality }>;
  ts?: number;
}

export async function spawnDecisionMeeting(sql: DB, opts: SpawnDecisionOpts): Promise<string> {
  const src = await getMeeting(sql, opts.source_meeting_id);
  if (!src) throw new Error(`spawnDecisionMeeting: source '${opts.source_meeting_id}' not found`);
  await assertMeetingObjectiveLive(sql, src);
  const participants = opts.participants
    ?? (await listParticipants(sql, src.id))
         .filter(p => p.agent_id !== opts.actor)
         .map(p => ({ agent_id: p.agent_id, criticality: p.criticality }));
  return createMeeting(sql, {
    org_id: src.org_id,
    topic: opts.topic?.trim() || `Decision: ${src.topic}`,
    kind: 'decision',
    convener: opts.actor,
    participants,
    spawned_from: src.id,
    // The retrospective counts meetings only by primary_objective_id — if it is not passed on, this meeting is caught by no retrospective.
    ...(src.primary_objective_id ? { primary_objective_id: src.primary_objective_id } : {}),
    // A decision about a meeting hidden from an urgent report's suspects is hidden from them too — not urgent itself (no reason, no timebox).
    ...(src.urgent_report_id ? { hidden_from_suspects_of: src.urgent_report_id } : {}),
    ...(opts.ts != null ? { ts: opts.ts } : {}),
  });
}

export async function getMeeting(sql: DB, id: string): Promise<MeetingRow | null> {
  const rows = await sql<Array<MeetingRow & { turn_count: string; created_at: string }>>`
    SELECT * FROM meetings WHERE id = ${id} LIMIT 1
  `;
  const r = rows[0] as (MeetingRow & Record<string, unknown>) | undefined;
  if (!r) return null;
  const num = (v: unknown): number | null => (v == null ? null : Number(v));
  return {
    ...r,
    turn_count: Number(r.turn_count),
    created_at: Number(r.created_at),
    deadline: num(r.deadline), max_wait: num(r.max_wait),
    awaiting_since: num(r.awaiting_since), escalated_at: num(r.escalated_at),
    closed_at: num(r.closed_at), deadline_notice_at: num(r.deadline_notice_at),
  } as MeetingRow;
}

export interface MeetingListRow {
  id: string; topic: string; kind: string; convener: string; chair: string | null;
  state: string; outcome: string | null; turn_count: number; created_at: number;
  deadline: number | null; urgent_reason: string | null; urgent_report_id: string | null;
  closed_at: number | null;
}

export const MEETING_LIST_STATES = ['open', 'in_session', 'awaiting', 'adjourned', 'scheduled', 'closed'] as const;
export type MeetingListState = typeof MEETING_LIST_STATES[number];
export const MEETING_LIST_CLOSED_MAX = 100;

// null means all organizations — only internal calls use it.
// Surfaces (REST, MCP) set the scope only through meetingScopeOf and meetingInScope — if each path set it separately, the same token would see different meetings on different paths.
export type MeetingScope = string | readonly string[] | null;

export async function meetingScopeOf(sql: DB, o: { tokenOrg?: string | null | undefined; agent_id: string }): Promise<string | string[]> {
  return o.tokenOrg ? o.tokenOrg : memberOrgIds(sql, o.agent_id);
}

export async function meetingInScope(sql: DB, o: { tokenOrg?: string | null | undefined; agent_id: string; org_id: string }): Promise<boolean> {
  return o.tokenOrg ? o.org_id === o.tokenOrg : belongsToOrg(sql, o.agent_id, o.org_id);
}

function inMeetingScope(sql: DB, scope: MeetingScope) {
  if (scope === null) return sql``;
  if (typeof scope === 'string') return sql`AND m.org_id = ${scope}`;
  return scope.length ? sql`AND m.org_id = ANY(${[...scope]})` : sql`AND FALSE`;
}

export interface MeetingListOpts {
  org_id: MeetingScope;
  closed_limit: number;
  state?: MeetingListState;
  before?: string;
  /** Surfaces always pass it — without it, meetings hidden from a suspect are included in the rows and the count. */
  viewer?: string;
}

export interface MeetingListPage {
  rows: MeetingListRow[];
  omitted_closed: number;
  window: ListWindow;
  open_count: number;
  closed_total: number;
  next_before: string | null;
  state: MeetingListState | null;
  before: string | null;
  note: string;
}

// Makes the same judgement as meetingHiddenFrom in SQL — filtering after truncating returns fewer than the limit, and the excluded count would include hidden meetings.
// The alias of meetings must be m.
function visibleTo(sql: DB, viewer: string) {
  return sql`AND NOT (m.urgent_report_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM urgent_reports u WHERE u.id = m.urgent_report_id AND ${viewer} = ANY(u.suspects)))`;
}

export function meetingListNote(p: Pick<MeetingListPage, 'window' | 'next_before' | 'state'>): string {
  const noun = p.state === null ? 'meetings' : p.state === 'open' ? 'meetings not closed' : `${p.state} meetings`;
  const older = p.next_before ? `for older ones pass before="${p.next_before}"` : 'pass a limit above 0 to see them';
  const hint = !p.window.more ? undefined : p.state === 'closed' ? older : `only closed meetings are cut — ${older}`;
  return windowNote(p.window, noun, hint);
}

// Include every meeting that is not closed regardless of age and truncate only closed ones — this list exists to see open meetings.
// Closed meetings go by closed time — ordering by open time would push a meeting that was open long and just closed out of the window (old rows with no closed time count by open time).
export async function listMeetings(sql: DB, opts: MeetingListOpts): Promise<MeetingListPage> {
  const state = opts.state ?? null;
  if (state !== null && !(MEETING_LIST_STATES as readonly string[]).includes(state)) {
    throw new Error(`listMeetings: unknown state '${state}' — one of: ${MEETING_LIST_STATES.join(', ')} ('open' = every meeting that is not closed)`);
  }
  const before = opts.before ?? null;
  if (before !== null && state !== null && state !== 'closed') {
    throw new Error(`listMeetings: before pages through closed meetings — use it with state 'closed' or with no state (got '${state}')`);
  }
  const limit = Math.min(Math.max(0, Math.floor(Number(opts.closed_limit) || 0)), MEETING_LIST_CLOSED_MAX);
  const inOrg = inMeetingScope(sql, opts.org_id);
  const visible = opts.viewer ? visibleTo(sql, opts.viewer) : sql``;
  let cursor = sql``;
  if (before !== null) {
    const [c] = await sql<Array<{ k: string; id: string }>>`
      SELECT COALESCE(m.closed_at, m.created_at) AS k, m.id FROM meetings m
       WHERE m.id = ${before} AND m.state = 'closed' ${inOrg} ${visible}`;
    if (!c) throw new Error(`listMeetings: before='${before}' is not a closed meeting in this org — pass next_before from the previous page`);
    cursor = sql`AND (COALESCE(m.closed_at, m.created_at), m.id) < (${Number(c.k)}::bigint, ${c.id}::text)`;
  }
  const wantOpen = before === null && state !== 'closed';
  const wantClosed = state === null || state === 'closed';
  const only = state !== null && state !== 'open' && state !== 'closed' ? sql`AND m.state = ${state}` : sql``;
  type Raw = Omit<MeetingListRow, 'turn_count' | 'created_at' | 'deadline' | 'closed_at'> & { turn_count: unknown; created_at: unknown; deadline: unknown; closed_at: unknown };
  const open = wantOpen ? await sql<Raw[]>`
    SELECT m.id, m.topic, m.kind, m.convener, m.chair, m.state, m.outcome, m.turn_count, m.created_at, m.deadline, m.urgent_reason, m.urgent_report_id, m.closed_at
      FROM meetings m
     WHERE m.state <> 'closed' ${only} ${inOrg} ${visible}
     ORDER BY m.created_at DESC, m.id DESC` : [];
  const closed = wantClosed && limit > 0 ? await sql<Raw[]>`
    SELECT m.id, m.topic, m.kind, m.convener, m.chair, m.state, m.outcome, m.turn_count, m.created_at, m.deadline, m.urgent_reason, m.urgent_report_id, m.closed_at
      FROM meetings m
     WHERE m.state = 'closed' ${inOrg} ${visible} ${cursor}
     ORDER BY COALESCE(m.closed_at, m.created_at) DESC, m.id DESC
     LIMIT ${limit}` : [];
  const [count] = wantClosed
    ? await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM meetings m WHERE m.state = 'closed' ${inOrg} ${visible} ${cursor}`
    : [{ n: 0 }];
  const num = (v: unknown): number | null => (v == null ? null : Number(v));
  const rows: MeetingListRow[] = [...open, ...closed].map(r => ({
    ...r, turn_count: Number(r.turn_count), created_at: Number(r.created_at), deadline: num(r.deadline), closed_at: num(r.closed_at),
  }));
  const closedTotal = count?.n ?? 0;
  const omitted_closed = Math.max(0, closedTotal - closed.length);
  const order = !wantClosed ? 'newest first'
    : !wantOpen ? `most recently closed first${before !== null ? `, closed before ${before}` : ''}`
    : 'not closed first, newest first; then closed, most recently closed first';
  const window = countedWindow(rows.length, open.length + closedTotal, limit, order);
  const next_before = omitted_closed > 0 && closed.length > 0 ? closed[closed.length - 1]!.id : null;
  const page: MeetingListPage = { rows, omitted_closed, window, open_count: open.length, closed_total: closedTotal, next_before, state, before, note: '' };
  page.note = meetingListNote(page);
  return page;
}

export interface WaitingInvite {
  meeting_id: string; topic: string; kind: string; meeting_state: string; convener: string; chair: string; role: string;
  invited_at: number | null; invite_message_id: string | null;
  respond_by: number | null;
  deadline: number | null; urgent_reason: string | null;
}
export interface WaitingCall {
  call_id: string; meeting_id: string; topic: string; meeting_state: string; caller: string;
  state: 'open' | 'expired';
  any_of: string | null; others: string[];
  called_at: number; reply_by: number | null; message_id: string | null;
  deadline: number | null; urgent_reason: string | null;
}
export interface WaitingOnYou {
  agent_id: string;
  total: number;
  invites: WaitingInvite[]; invites_window: ListWindow;
  calls: WaitingCall[]; calls_window: ListWindow;
  overdue_calls: number;
  note: string;
}
export const WAITING_ON_YOU_LIMIT = 50;
const WAITING_ON_YOU_MAX = 200;

export function waitingOnYouNote(w: Pick<WaitingOnYou, 'invites_window' | 'calls_window' | 'overdue_calls'>): string {
  const ni = w.invites_window.total ?? w.invites_window.shown;
  const nc = w.calls_window.total ?? w.calls_window.shown;
  if (ni + nc === 0) return 'Nothing in a meeting is waiting on you: no unanswered required invitation and no open call.';
  const parts: string[] = [];
  if (ni > 0) parts.push(w.invites_window.more ? windowNote(w.invites_window, 'unanswered required invitations') : `${ni} unanswered required invitation${ni > 1 ? 's' : ''}`);
  if (nc > 0) {
    const overdue = w.overdue_calls > 0 ? ` (${w.overdue_calls} past the reply-by time)` : '';
    parts.push(w.calls_window.more ? `${windowNote(w.calls_window, 'open calls')}${overdue}` : `${nc} open call${nc > 1 ? 's' : ''} to you${overdue}`);
  }
  return `Waiting on you: ${parts.join('; ')}. Read the meeting with meeting.get and answer by speaking in it with meeting.turn.`;
}

/** Looks at the same condition as the inbox resolution predicate (meetingNoticeResolved in messages.ts) — fix only one and a notice resolved in the inbox stays here, or the reverse. */
export async function meetingsWaitingOn(sql: DB, opts: { org_id: MeetingScope; agent_id: string; limit?: number }): Promise<WaitingOnYou> {
  const limit = Math.min(Math.max(1, Math.floor(Number(opts.limit ?? WAITING_ON_YOU_LIMIT) || WAITING_ON_YOU_LIMIT)), WAITING_ON_YOU_MAX);
  const inOrg = inMeetingScope(sql, opts.org_id);
  const visible = visibleTo(sql, opts.agent_id);
  // Even if the invitation message does not exist yet (the sweep fills it in), the wait is a fact, so message presence is not checked · the convener is not an invitation target.
  const inviteWhere = sql`p.agent_id = ${opts.agent_id} AND p.criticality = 'required' AND p.responded_at IS NULL
       AND m.state <> 'closed' AND m.convener <> ${opts.agent_id} ${inOrg} ${visible}`;
  const inv = await sql<Array<{ meeting_id: string; topic: string; kind: string; meeting_state: string; convener: string; chair: string; role: string;
    invited_at: string | null; invite_message_id: string | null; max_wait: string | null; deadline: string | null; urgent_reason: string | null }>>`
    SELECT m.id AS meeting_id, m.topic, m.kind, m.state AS meeting_state, m.convener, m.chair, p.role,
           p.invited_at, p.invite_message_id, m.max_wait, m.deadline, m.urgent_reason
      FROM meeting_participants p JOIN meetings m ON m.id = p.meeting_id
     WHERE ${inviteWhere}
     ORDER BY (m.urgent_reason IS NOT NULL) DESC, COALESCE(p.invited_at, m.created_at) ASC, m.id ASC
     LIMIT ${limit}`;
  const [ic] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM meeting_participants p JOIN meetings m ON m.id = p.meeting_id WHERE ${inviteWhere}`;
  const callWhere = sql`c.callee = ${opts.agent_id} AND c.state IN ('open','expired') AND m.state <> 'closed' ${inOrg} ${visible}`;
  const calls = await sql<Array<{ call_id: string; meeting_id: string; topic: string; meeting_state: string; caller: string; state: 'open' | 'expired';
    any_of: string | null; others: string[]; called_at: string; reply_by: string | null; message_id: string | null; deadline: string | null; urgent_reason: string | null }>>`
    SELECT c.id AS call_id, c.meeting_id, m.topic, m.state AS meeting_state, c.caller, c.state, c.any_of,
           COALESCE((SELECT array_agg(g.callee ORDER BY g.callee) FROM meeting_calls g
                      WHERE c.any_of IS NOT NULL AND g.any_of = c.any_of AND g.id <> c.id), '{}') AS others,
           c.created_at AS called_at, c.reply_by, c.message_id, m.deadline, m.urgent_reason
      FROM meeting_calls c JOIN meetings m ON m.id = c.meeting_id
     WHERE ${callWhere}
     ORDER BY (m.urgent_reason IS NOT NULL) DESC, (c.state = 'expired') DESC, c.reply_by ASC NULLS LAST, c.created_at ASC, c.id ASC
     LIMIT ${limit}`;
  const [cc] = await sql<Array<{ n: number; overdue: number }>>`
    SELECT count(*)::int AS n, (count(*) FILTER (WHERE c.state = 'expired'))::int AS overdue
      FROM meeting_calls c JOIN meetings m ON m.id = c.meeting_id WHERE ${callWhere}`;
  const num = (v: unknown): number | null => (v == null ? null : Number(v));
  const invites: WaitingInvite[] = inv.map(r => ({
    meeting_id: r.meeting_id, topic: r.topic, kind: r.kind, meeting_state: r.meeting_state, convener: r.convener, chair: r.chair, role: r.role,
    invited_at: num(r.invited_at), invite_message_id: r.invite_message_id,
    respond_by: r.invited_at != null && r.max_wait != null ? Number(r.invited_at) + Number(r.max_wait) : null,
    deadline: num(r.deadline), urgent_reason: r.urgent_reason,
  }));
  const callRows: WaitingCall[] = calls.map(r => ({
    call_id: r.call_id, meeting_id: r.meeting_id, topic: r.topic, meeting_state: r.meeting_state, caller: r.caller, state: r.state,
    any_of: r.any_of, others: r.others ?? [], called_at: Number(r.called_at), reply_by: num(r.reply_by), message_id: r.message_id,
    deadline: num(r.deadline), urgent_reason: r.urgent_reason,
  }));
  const invites_window = countedWindow(invites.length, ic?.n ?? 0, limit, 'urgent first, then oldest invitation first');
  const calls_window = countedWindow(callRows.length, cc?.n ?? 0, limit, 'urgent first, then past the reply-by time, then soonest reply-by');
  const overdue_calls = cc?.overdue ?? 0;
  return {
    agent_id: opts.agent_id, total: (ic?.n ?? 0) + (cc?.n ?? 0),
    invites, invites_window, calls: callRows, calls_window, overdue_calls,
    note: waitingOnYouNote({ invites_window, calls_window, overdue_calls }),
  };
}

export async function listParticipants(sql: DB, meeting_id: string): Promise<ParticipantRow[]> {
  const rows = await sql<Array<ParticipantRow & { invited_at: unknown; responded_at: unknown; escalated_at: unknown }>>`
    SELECT agent_id, role, criticality, invited_at, invite_message_id, responded_at, escalated_at FROM meeting_participants
     WHERE meeting_id = ${meeting_id} ORDER BY role DESC, agent_id
  `;
  const num = (v: unknown): number | null => (v == null ? null : Number(v));
  return rows.map(r => ({ ...r, invited_at: num(r.invited_at), responded_at: num(r.responded_at), escalated_at: num(r.escalated_at) }));
}

export async function isParticipant(sql: DB, meeting_id: string, agent_id: string): Promise<boolean> {
  const rows = await sql<Array<{ one: number }>>`
    SELECT 1 AS one FROM meeting_participants WHERE meeting_id = ${meeting_id} AND agent_id = ${agent_id} LIMIT 1
  `;
  return rows.length > 0;
}

/** Keeps the same attendance rules as createMeeting (same organization, suspects excluded) — fix only one and adding mid-meeting would bypass the rules. */
export async function addParticipant(
  sql: DB, meeting_id: string, agent_id: string,
  opts: { role?: ParticipantRole; criticality?: Criticality; actor?: string; ts?: number } = {},
): Promise<void> {
  const m = await getMeeting(sql, meeting_id);
  if (!m) throw new Error(`addParticipant: meeting '${meeting_id}' not found`);
  if (!(await isOrgMember(sql, agent_id, m.org_id))) {
    await audit(sql, {
      actor: opts.actor ?? m.convener, op: 'DENY', target_kind: 'meeting', target_id: meeting_id,
      reason: 'cross_org', ts: opts.ts ?? now(), org_id: m.org_id,
      meta: { agent_id, detail: `${agent_id} ∉ ${m.org_id}` },
    });
    throw new Error(`addParticipant: cross_org — '${agent_id}' is not a member of org '${m.org_id}'`);
  }
  if (await meetingHiddenFrom(sql, m, agent_id)) {
    throw new Error(`addParticipant: '${agent_id}' is a suspect of urgent report ${m.urgent_report_id} and cannot take part in a meeting about it`);
  }
  await sql`
    INSERT INTO meeting_participants (meeting_id, agent_id, role, criticality)
    VALUES (${meeting_id}, ${agent_id}, ${opts.role ?? 'participant'}, ${opts.criticality ?? 'optional'})
    ON CONFLICT (meeting_id, agent_id) DO UPDATE SET role = EXCLUDED.role, criticality = EXCLUDED.criticality
  `;
  await inviteParticipants(sql, meeting_id, opts.ts, agent_id);
  if (m.urgent_reason && (opts.criticality ?? 'optional') === 'required' && agent_id !== m.convener && m.state !== 'closed') {
    await createWakeIntent(sql, { org_id: m.org_id, agent_id, reason: 'urgent_invite', source_kind: 'meeting', source_id: m.id, t: opts.ts ?? now() });
  }
}

// Hide the meeting from the suspect of the grounds report — meeting viewing is organization-wide, so unless blocked the person removed from the report would read the reason and discussion.
export async function meetingHiddenFrom(sql: DB, m: Pick<MeetingRow, 'urgent_report_id'>, viewer: string): Promise<boolean> {
  if (!m.urgent_report_id) return false;
  const [r] = await sql<Array<{ suspects: string[] }>>`SELECT suspects FROM urgent_reports WHERE id = ${m.urgent_report_id}`;
  return (r?.suspects ?? []).includes(viewer);
}

// postTurn puts into messages directly without going through sendMessage — the recipient is a meeting (a room), so it cannot take the recipient-organization check.
// The attendee, in_session and budget checks stand in for it.
export interface TurnAttachment { id: string; filename: string; size_bytes: number }
export interface PostTurnOpts {
  meeting_id: string;
  from_agent: string;
  text: string;
  speech_act?: 'INFORM' | 'REPORT' | 'PROPOSE' | 'ASK';
  attachments?: TurnAttachment[];
  used_belief_ids?: string[];
  contract_version?: string;
  to?: string[];
  any_of?: string[];
  reply_within?: number;
  ts?: number;
}
export interface TurnResult {
  id: string; turn_count: number; budget_exhausted: boolean;
  calls?: Array<{ to: string; message_id: string | null; error?: string; call_id?: string; any_of?: string | null }>;
}

const PARTICIP_RATE_WINDOW_MS = 10 * 60 * 1000;
const PARTICIP_RATE_LIMIT = 3;

async function recommendEject(sql: DB, o: { meeting_id: string; chair: string; agent: string; org_id?: string | null; ts: number }): Promise<void> {
  const scope = `meeting:${o.meeting_id}`;
  const existing = await sql`SELECT id FROM messages WHERE to_agent = ${o.chair} AND scope = ${scope}
    AND (payload->>'kind') = 'recommend_eject' AND (payload->>'agent') = ${o.agent} LIMIT 1`;
  if (existing.length) return;
  const { sendMessage } = await import('./messages.ts');
  await sendMessage(sql, {
    from_agent: 'system:risk', to_agent: o.chair, speech_act: 'ESCALATE', scope,
    subject: `eject candidate: ${o.agent} (disclosure-risk N4)`,
    payload: { kind: 'recommend_eject', meeting_id: o.meeting_id, agent: o.agent, reason: 'disclosure-risk N4' },
    ...(o.org_id ? { org_id: o.org_id } : {}), ts: o.ts,
  });
}

/** When the objective is closed, block new turns and derived meetings even before the chair closes the meeting — so no new work arises from a dead objective. */
async function assertMeetingObjectiveLive(sql: DB, m: { primary_objective_id?: string | null }): Promise<void> {
  if (!m.primary_objective_id) return;
  const [o] = await sql<Array<{ status: string }>>`SELECT status FROM objectives WHERE id = ${m.primary_objective_id}`;
  if (o && o.status === 'closed') {
    throw new Error('meeting_objective_closed: this meeting\'s objective is closed, so nothing new can be created from it — whether it ended normally or was superseded is in the objective\'s records. Close the meeting with meeting.close.');
  }
}

export async function postTurn(sql: DB, opts: PostTurnOpts): Promise<TurnResult> {
  const m = await getMeeting(sql, opts.meeting_id);
  if (!m) throw new Error(`postTurn: meeting '${opts.meeting_id}' not found`);
  if (m.state !== 'in_session') {
    throw new Error(`postTurn: meeting is '${m.state}', not in_session`);
  }
  await assertMeetingObjectiveLive(sql, m);
  if (!(await isParticipant(sql, opts.meeting_id, opts.from_agent))) {
    throw new Error(`postTurn: '${opts.from_agent}' is not a participant of '${opts.meeting_id}'`);
  }
  // Validate the addressing before leaving the turn — so a wrong addressing does not remain half done.
  const callees = [...new Set(opts.to ?? [])];
  const group = [...new Set(opts.any_of ?? [])];
  if (opts.any_of !== undefined && group.length < 2) throw new Error('postTurn: any_of needs at least two participants — to call one member, use `to`');
  if (opts.reply_within !== undefined && !(Number.isFinite(opts.reply_within) && opts.reply_within > 0)) {
    throw new Error(`postTurn: reply_within must be a positive number of milliseconds (got ${opts.reply_within})`);
  }
  if (callees.length || group.length) {
    if (callees.includes(opts.from_agent) || group.includes(opts.from_agent)) throw new Error('postTurn: cannot call on yourself — `to` / `any_of` list the participants whose answer you are asking for');
    const both = callees.filter(a => group.includes(a));
    if (both.length) throw new Error(`postTurn: ${both.join(', ')} is both in \`to\` and in \`any_of\` — call a member one way`);
    const members = new Set((await listParticipants(sql, opts.meeting_id)).map(p => p.agent_id));
    const outsiders = [...callees, ...group].filter(a => !members.has(a));
    if (outsiders.length) throw new Error(`postTurn: not a participant of '${opts.meeting_id}': ${outsiders.join(', ')} — only participants can be called on`);
  }
  { const { assertNotSuspended } = await import('./principals.ts'); await assertNotSuspended(sql, opts.from_agent); }
  if (m.max_turns != null && m.turn_count >= m.max_turns) {
    throw new Error(`postTurn: budget exhausted (${m.turn_count}/${m.max_turns}) — a meeting's speaking budget is set when it opens and cannot be extended. If there is a conclusion, close it with meeting.close; if more is needed, open a new meeting.`);
  }
  // In a meeting everyone receives the same turn and the content cannot be reduced per recipient — so the speaker's risk grade reduces the right to speak.
  {
    const tRisk = opts.ts ?? now();
    const { computeReceiverRisk, warnReceiver } = await import('./risk.ts');
    const risk = await computeReceiverRisk(sql, { receiver_agent: opts.from_agent, ...(m.org_id ? { org_id: m.org_id } : {}), conversation_id: opts.meeting_id, t: tRisk });
    await warnReceiver(sql, { receiver_agent: opts.from_agent, risk_level: risk.level, ...(m.org_id ? { org_id: m.org_id } : {}), conversation_id: opts.meeting_id, t: tRisk });
    if (risk.level === 'N2') {
      const winStart = tRisk - PARTICIP_RATE_WINDOW_MS;
      const recent = await sql<Array<{ c: number }>>`SELECT count(*)::int AS c FROM messages
        WHERE meeting_id = ${opts.meeting_id} AND from_agent = ${opts.from_agent} AND ts >= ${winStart}`;
      if (Number(recent[0]?.c ?? 0) >= PARTICIP_RATE_LIMIT) {
        throw new Error(`postTurn: rate-limited — '${opts.from_agent}' has elevated disclosure-risk (N2)`);
      }
    } else if (risk.level === 'N3' || risk.level === 'N4') {
      if (risk.level === 'N4') await recommendEject(sql, { meeting_id: opts.meeting_id, chair: m.chair, agent: opts.from_agent, org_id: m.org_id, ts: tRisk });
      throw new Error(`postTurn: '${opts.from_agent}' is observe-only due to disclosure-risk (${risk.level})`);
    }
  }
  if (switchOn('SEDEON_MEETING_CONTRACT_GATE')) {
    await verifyContractDelivery(sql, m, opts.from_agent, opts.contract_version);
  }
  const ts = opts.ts ?? now();
  const id = ulid(ts);
  const speech_act = opts.speech_act ?? 'INFORM';
  const payload: Record<string, unknown> = { body: opts.text };
  if (opts.attachments !== undefined) {
    const files = await attachmentsForSend(sql, { sender: opts.from_agent, org: m.org_id, given: opts.attachments });
    if (!files.ok) throw new Error(`postTurn: ${files.error}`);
    if (files.list.length) payload['attachments'] = files.list;
  }
  if (callees.length) payload['to'] = callees;
  if (group.length) payload['any_of'] = group;
  await sql`
    INSERT INTO messages
      (id, ts, from_agent, to_agent, cc_agents, speech_act, subject, payload,
       reply_to, default_action_at, acked_at, scope, org_id, meeting_id)
    VALUES
      (${id}, ${ts}, ${opts.from_agent}, ${opts.meeting_id}, ${[]}, ${speech_act},
       NULL, ${sql.json(payload as never)}, NULL, NULL, NULL,
       ${`meeting:${opts.meeting_id}`}, ${m.org_id}, ${opts.meeting_id})
  `;
  await markAttachmentsSent(sql, attachmentIdsOf(payload), ts);
  const turn_count = m.turn_count + 1;
  await sql`UPDATE meetings SET turn_count = ${turn_count} WHERE id = ${opts.meeting_id}`;
  await sql`UPDATE meeting_participants SET responded_at = ${ts}
             WHERE meeting_id = ${opts.meeting_id} AND agent_id = ${opts.from_agent} AND responded_at IS NULL`;
  // settleCallsOnTurn first sets the wake intent to 'consumed' — in the other order, the intent of a turn made after being woken would remain 'expired'.
  await settleCallsOnTurn(sql, m, { speaker: opts.from_agent, turn_id: id, ts });
  await expireWakeIntents(sql, { org_id: m.org_id, source_kind: 'meeting', source_id: m.id, agent_id: opts.from_agent, t: ts });
  const calls = callees.length || group.length
    ? await createCalls(sql, m, {
        turn_id: id, caller: opts.from_agent, text: opts.text, callees, any_of: group, ts,
        ...(opts.reply_within !== undefined ? { reply_within: opts.reply_within } : {}),
      })
    : undefined;

  if (opts.used_belief_ids?.length) {
    const parts = await listParticipants(sql, opts.meeting_id);
    const receivers = parts.map((p) => p.agent_id).filter((a) => a !== opts.from_agent);
    if (receivers.length) {
      const { recordOpaqueEmission } = await import('./disclosure.ts');
      await recordOpaqueEmission(sql, {
        actor: opts.from_agent, receiver_agent_ids: receivers, channel: 'meeting',
        used_memory_ids: opts.used_belief_ids, message_id: id, t: ts,
        conversation_id: opts.meeting_id,
        ...(opts.contract_version ? { contract_version: opts.contract_version } : {}),
        ...(m.org_id ? { org_id: m.org_id } : {}),
      });
    }
  }
  return { id, turn_count, budget_exhausted: m.max_turns != null && turn_count >= m.max_turns, ...(calls ? { calls } : {}) };
}

export interface TurnRow { id: string; from_agent: string; speech_act: string; body: string | null; attachments: TurnAttachment[]; ts: number; hidden?: boolean; to?: string[] }

// Break ties between turns in the same ms by id — ULIDs made by different processes do not guarantee order within the same ms.
// Without it the order changes every run and a resumed read (from after the previous id) skips turns.
export async function getTurns(sql: DB, meeting_id: string): Promise<TurnRow[]> {
  const rows = await sql<Array<{ id: string; from_agent: string; speech_act: string; payload: { body?: string; attachments?: TurnAttachment[]; to?: string[] } | null; ts: string }>>`
    SELECT id, from_agent, speech_act, payload, ts FROM messages
     WHERE meeting_id = ${meeting_id} ORDER BY ts ASC, id ASC
  `;
  return rows.map(r => ({
    id: r.id, from_agent: r.from_agent, speech_act: r.speech_act,
    body: r.payload?.body ?? null,
    attachments: Array.isArray(r.payload?.attachments) ? r.payload!.attachments!.filter((a) => a !== null && typeof a === 'object' && typeof a.id === 'string') : [],
    ts: Number(r.ts),
    ...(Array.isArray(r.payload?.to) && r.payload!.to!.length ? { to: r.payload!.to! } : {}),
  }));
}

export async function revealMeeting(sql: DB, meeting_id: string): Promise<boolean> {
  const rows = await sql<Array<{ id: string }>>`
    UPDATE meetings SET revealed = TRUE
     WHERE id = ${meeting_id} AND kind = 'ideation' AND state <> 'closed' AND revealed = FALSE
     RETURNING id
  `;
  return rows.length > 0;
}

export async function getVisibleTurns(sql: DB, meeting_id: string, viewer: string): Promise<TurnRow[]> {
  const m = await getMeeting(sql, meeting_id);
  const turns = await getTurns(sql, meeting_id);
  const blind = m != null && m.kind === 'ideation' && !m.revealed;
  if (!blind) return turns;
  return turns.map(t => t.from_agent === viewer
    ? t
    : { id: t.id, from_agent: t.from_agent, speech_act: t.speech_act, body: null, attachments: [], ts: t.ts, hidden: true });
}

export async function adjournMeeting(
  sql: DB, meeting_id: string, opts: { resources?: ResourceAmount[]; contributor?: string; ts?: number } = {},
): Promise<boolean> {
  // Check the currency before changing state — if refused after changing, the meeting is already adjourned and cannot be fixed and resubmitted.
  for (const r of opts.resources ?? []) assertKnownCurrency(r.currency);
  const rows = await sql<Array<{ id: string; commissioning_node_id: string | null }>>`
    UPDATE meetings SET state = 'adjourned'
     WHERE id = ${meeting_id} AND state = 'in_session' RETURNING id, commissioning_node_id
  `;
  const m = rows[0];
  if (!m) return false;
  if (opts.resources?.length && m.commissioning_node_id) {
    await finishExecution(sql, 'meeting', m.id, opts.resources, {
      reported_by: 'agent', ts: opts.ts ?? now(), ...(opts.contributor ? { contributor: opts.contributor } : {}),
    });
  }
  return true;
}

export async function reconveneMeeting(sql: DB, meeting_id: string): Promise<boolean> {
  const rows = await sql<Array<{ id: string }>>`
    UPDATE meetings SET state = 'in_session'
     WHERE id = ${meeting_id} AND state IN ('adjourned', 'awaiting') RETURNING id
  `;
  return rows.length > 0;
}

export type OnlinePredicate = (agent_id: string) => boolean;

export async function missingRequired(
  sql: DB, meeting_id: string, isOnline: OnlinePredicate,
): Promise<string[]> {
  const rows = await sql<Array<{ agent_id: string }>>`
    SELECT agent_id FROM meeting_participants
     WHERE meeting_id = ${meeting_id} AND criticality = 'required'
  `;
  return rows.map(r => r.agent_id).filter(a => !isOnline(a));
}

export async function awaitingMeetingsForAgent(sql: DB, agent_id: string): Promise<string[]> {
  const rows = await sql<Array<{ id: string }>>`
    SELECT m.id FROM meetings m
      JOIN meeting_participants p ON p.meeting_id = m.id
     WHERE m.state = 'awaiting' AND p.agent_id = ${agent_id} AND p.criticality = 'required'
  `;
  return rows.map(r => r.id);
}

export async function parkForQuorum(sql: DB, meeting_id: string, ts: number = now()): Promise<boolean> {
  const rows = await sql<Array<{ id: string }>>`
    UPDATE meetings SET state = 'awaiting', awaiting_since = ${ts}
     WHERE id = ${meeting_id} AND state = 'in_session' RETURNING id
  `;
  return rows.length > 0;
}

export async function resumeIfReady(
  sql: DB, meeting_id: string, isOnline: OnlinePredicate, ts: number = now(),
): Promise<boolean> {
  const m = await getMeeting(sql, meeting_id);
  if (!m || m.state !== 'awaiting') return false;
  if ((await missingRequired(sql, meeting_id, isOnline)).length > 0) return false;
  await sql`UPDATE meetings SET state = 'in_session', awaiting_since = NULL WHERE id = ${meeting_id} AND state = 'awaiting'`;
  void ts;
  return true;
}

export async function escalateStaleAwaiting(
  sql: DB,
  sendEscalate: (m: { meeting_id: string; convener: string; org_id: string; topic: string }) => Promise<void>,
  ts: number = now(),
): Promise<number> {
  const rows = await sql<Array<{ id: string; convener: string; org_id: string; topic: string }>>`
    SELECT id, convener, org_id, topic FROM meetings
     WHERE state = 'awaiting' AND escalated_at IS NULL
       AND awaiting_since IS NOT NULL AND max_wait IS NOT NULL
       AND awaiting_since + max_wait <= ${ts}
  `;
  for (const r of rows) {
    await sendEscalate({ meeting_id: r.id, convener: r.convener, org_id: r.org_id, topic: r.topic });
    await sql`UPDATE meetings SET escalated_at = ${ts} WHERE id = ${r.id}`;
  }
  return rows.length;
}

export interface CloseMeetingOpts {
  meeting_id: string;
  outcome: MeetingOutcome;
  actor: string;
  summary?: string;
  resources?: ResourceAmount[];
  contributor?: string;
  ts?: number;
}

export const CLOSE_SUMMARY_MAX = 4000;

/** The surfaces (MCP, REST, web) judge here whether the decision text is required — closeMeeting does not enforce it, so a new surface must also go through this function. */
export function requireCloseSummary(outcome: string, summary: unknown): string | undefined {
  if (summary !== undefined && summary !== null && typeof summary !== 'string') throw new Error('summary must be text');
  const s = typeof summary === 'string' ? summary.trim() : '';
  if (s.length > CLOSE_SUMMARY_MAX) throw new Error(`summary is longer than ${CLOSE_SUMMARY_MAX} characters — the full discussion is already in the minutes`);
  if (outcome === 'decided' && !s) {
    throw new Error('summary required when the outcome is decided — write what was decided and why in a few sentences; it goes at the top of the minutes');
  }
  return s || undefined;
}

export async function closeMeeting(sql: DB, opts: CloseMeetingOpts): Promise<boolean> {
  if (!OUTCOME_SET.has(opts.outcome)) {
    throw new Error(`closeMeeting: unknown outcome '${opts.outcome}'. one of: ${MEETING_OUTCOMES.join('/')}`);
  }
  // Check the currency before changing state — if refused after closing, it cannot be fixed and resubmitted.
  for (const r of opts.resources ?? []) assertKnownCurrency(r.currency);
  const ts = opts.ts ?? now();
  const m = await getMeeting(sql, opts.meeting_id);
  if (!m) throw new Error(`closeMeeting: meeting '${opts.meeting_id}' not found`);
  if (m.state === 'closed') return false;
  const summary = opts.summary?.trim() || null;
  const closedRows = await sql`
    UPDATE meetings SET state = 'closed', outcome = ${opts.outcome}, closed_at = ${ts}, close_summary = ${summary}
     WHERE id = ${opts.meeting_id} AND state <> 'closed' RETURNING id
  `;
  if (closedRows.length === 0) return false;   // another run (chair, sweep) just closed it — do not leave the closing record twice
  // Instead of blocking the close, leave the required attendees who did not respond in the closing record.
  await audit(sql, {
    actor: opts.actor, op: 'MEETING_CLOSED', target_kind: 'meeting', target_id: opts.meeting_id,
    ts, org_id: m.org_id, meta: { outcome: opts.outcome, kind: m.kind, turn_count: m.turn_count,
      unresponsive_required: await unresponsiveRequired(sql, m), ...await closeRecord(sql, m, opts.actor),
      ...(summary ? { summary } : {}) },
  });
  await settleMeetingWakes(sql, m, ts);
  if (opts.resources?.length && m.commissioning_node_id) {
    await finishExecution(sql, 'meeting', m.id, opts.resources, {
      reported_by: 'agent', ts, ...(opts.contributor ? { contributor: opts.contributor } : {}),
    });
  }
  return true;
}

/** This is an abort, so unlike closeMeeting it does not charge a cost. */
export async function cancelMeeting(sql: DB, opts: { meeting_id: string; actor: string; reason?: string; ts?: number }): Promise<boolean> {
  const ts = opts.ts ?? now();
  const before = await getMeeting(sql, opts.meeting_id);
  const res = await sql<Array<{ org_id: string | null; convener: string }>>`
    UPDATE meetings SET state = 'closed', outcome = 'dropped', closed_at = ${ts}
     WHERE id = ${opts.meeting_id} AND state <> 'closed' RETURNING org_id, convener`;
  if (res.count === 0) return false;
  await audit(sql, {
    actor: opts.actor, op: 'MEETING_CLOSED', target_kind: 'meeting', target_id: opts.meeting_id, ts,
    ...(res[0]?.org_id ? { org_id: res[0].org_id } : {}),
    reason: opts.reason ?? 'meeting cancelled', meta: { cancelled: true, outcome: 'dropped', reason: opts.reason ?? null,
      unresponsive_required: await unresponsiveRequired(sql, { id: opts.meeting_id, convener: res[0]!.convener }),
      ...(before ? await closeRecord(sql, before, opts.actor) : {}) },
  });
  if (before) await settleMeetingWakes(sql, before, ts);
  return true;
}

// A meeting with no turns is closed as escalated, not dropped — dropped reads as a discarded decision.
export async function sweepDueMeetings(
  sql: DB, opts: { nowTs?: number; limit?: number } = {},
): Promise<number> {
  const tNow = opts.nowTs ?? now();
  const limit = opts.limit ?? 100;
  const rows = await sql<Array<{ id: string; turn_count: number | string; chair: string; org_id: string | null }>>`
    SELECT id, turn_count, chair, org_id FROM meetings
     WHERE state IN ('in_session', 'awaiting') AND urgent_reason IS NULL
       AND (
         (deadline IS NOT NULL AND deadline <= ${tNow})
         OR (max_turns IS NOT NULL AND turn_count >= max_turns)
       )
     ORDER BY created_at ASC, id ASC LIMIT ${limit}
  `;
  let closed = 0;
  for (const r of rows) {
    const outcome: MeetingOutcome = Number(r.turn_count) > 0 ? 'findings_captured' : 'escalated';
    const ok = await closeMeeting(sql, { meeting_id: r.id, outcome, actor: 'system:meeting-sweep', ts: tNow });
    if (!ok) continue;
    // A record that the sweep closed it in place of the chair — chair-profile counts chair neglect from this row.
    await audit(sql, { actor: 'system:meeting-sweep', op: 'MEETING_STARVED', target_kind: 'meeting', target_id: r.id, ts: tNow, ...(r.org_id ? { org_id: r.org_id } : {}), meta: { chair: r.chair, outcome } });
    await enqueueJob(sql, 'generate_minutes', { meeting_id: r.id }, 'cron', { org_id: r.org_id ?? null });   // attach the org so a failure shows in that organization's alert
    closed++;
  }
  return closed;
}

// The shared context is only turns that already came out of the room — if organization beliefs were put in here, stripUndisclosable would have to run for every attendee.
// contract.text goes only where it is rebuilt every turn — if left in the conversation record, speakers would speak under a stale contract.
export interface MeetingContext {
  agent_id: string;
  meeting: MeetingRow;
  participants: ParticipantRow[];
  turns: TurnRow[];
  private_beliefs: Array<{ memory_id: string; topic: string; confidence: number | null }>;
  contract: { version: string; dial: string; text: string; undisclosable: Array<{ memory_id: string; topic: string }> };
}

/** buildMeetingContext and the contract delivery gate use the same computation — if they diverge, version validation is meaningless. */
async function assembleContractParts(
  sql: DB, m: MeetingRow, agent_id: string,
  opts: { dial?: 'strict' | 'balanced' | 'aggressive'; belief_limit?: number } = {},
): Promise<Pick<MeetingContext, 'participants' | 'private_beliefs' | 'contract'>> {
  const participants = await listParticipants(sql, m.id);
  // Only own beliefs (holder = self) are chosen, so no separate read check is made.
  // The topic is a phrase, so websearch's default (AND of all words) is too narrow — switch to OR of words so partial matches also enter the ranking.
  const limit = Math.min(opts.belief_limit ?? 12, 100);
  const topicQuery = m.topic.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2).join(' OR ');
  // A topic with Hangul, kana or Han is matched by its two-character pieces, a belief ranking by how many of them it holds — the english configuration keeps a particle attached to its word
  // and does not split kana or Han into words, so such a topic matched almost nothing (see recallWindow in memory.ts).
  // The count reads each belief holding any piece, about 26 µs a belief (1.3 s when 50,000 generated rows all hold one; the largest current belief set of one holder in the longest live organization we ran was 67).
  const topicPieces = await queryPieces(sql, m.topic);
  type Belief = { id: string; topic_summary: string; confidence: number | null };
  // The same rows for both rankings and the fill — a condition missing from one of them would bring in a belief the others leave out.
  const own = sql`mem.kind = 'belief' AND mem.holder = ${agent_id} AND mem.invalid_at IS NULL AND mem.superseded_by IS NULL
       AND (mem.org_id = ${m.org_id} OR mem.org_id IS NULL)`;
  const ranked: Belief[] = topicPieces
    ? await sql<Belief[]>`
    SELECT mem.id, mem.topic_summary, mem.confidence FROM memories mem
     WHERE ${own} AND mem.search_bigrams && ${topicPieces}::text[]
     ORDER BY cardinality(ARRAY(SELECT unnest(mem.search_bigrams) INTERSECT SELECT unnest(${topicPieces}::text[]))) DESC, mem.created_at DESC, mem.id DESC
     LIMIT ${limit}`
    : topicQuery
    ? await sql<Belief[]>`
    SELECT mem.id, mem.topic_summary, mem.confidence FROM memories mem
     WHERE ${own}
       AND mem.search_tsv @@ websearch_to_tsquery(${FTS_CONFIG}::regconfig, ${topicQuery})   -- must be the same config that built search_tsv so the stems match
     ORDER BY ts_rank(mem.search_tsv, websearch_to_tsquery(${FTS_CONFIG}::regconfig, ${topicQuery})) DESC, mem.created_at DESC, mem.id DESC
     LIMIT ${limit}`
    : [];
  let beliefs = ranked;
  if (ranked.length < limit) {
    const have = ranked.map((b) => b.id);
    const fill = await sql<Belief[]>`
      SELECT mem.id, mem.topic_summary, mem.confidence FROM memories mem
       WHERE ${own} AND mem.id <> ALL(${have})
       ORDER BY mem.created_at DESC, mem.id DESC LIMIT ${limit - ranked.length}`;
    beliefs = [...ranked, ...fill];
  }
  const private_beliefs = beliefs.map((b) => ({
    memory_id: b.id, topic: b.topic_summary, confidence: b.confidence != null ? Number(b.confidence) : null,
  }));
  let dial = opts.dial;
  if (!dial) {
    const { getAgent } = await import('./principals.ts');
    const a = await getAgent(sql, agent_id);
    const rm = a?.execution_profile?.['reasoning_mode'];
    if (rm === 'strict' || rm === 'balanced' || rm === 'aggressive') dial = rm;
  }
  const receivers = participants.map((p) => p.agent_id).filter((a) => a !== agent_id);
  const { buildDisclosureContract } = await import('./disclosure.ts');
  const contract = receivers.length
    ? await buildDisclosureContract(sql, {
        speaker_agent_id: agent_id, receiver_agent_ids: receivers,
        memory_ids: private_beliefs.map((b) => b.memory_id), channel: 'meeting',
        ...(dial ? { dial } : {}),
      })
    : { version: 'solo', dial: dial ?? 'balanced', undisclosable: [], text: '' };
  return { participants, private_beliefs, contract };
}

export async function buildMeetingContext(
  sql: DB,
  opts: { meeting_id: string; agent_id: string; dial?: 'strict' | 'balanced' | 'aggressive'; belief_limit?: number },
): Promise<MeetingContext> {
  const m = await getMeeting(sql, opts.meeting_id);
  if (!m) throw new Error(`meetingContext: meeting '${opts.meeting_id}' not found`);
  if (!(await isParticipant(sql, opts.meeting_id, opts.agent_id))) {
    throw new Error(`meetingContext: '${opts.agent_id}' is not a participant of '${opts.meeting_id}'`);
  }
  const turns = await getVisibleTurns(sql, m.id, opts.agent_id);
  const parts = await assembleContractParts(sql, m, opts.agent_id, { ...(opts.dial ? { dial: opts.dial } : {}), ...(opts.belief_limit !== undefined ? { belief_limit: opts.belief_limit } : {}) });
  return { agent_id: opts.agent_id, meeting: m, turns, ...parts };
}

// version is a hash of the dial, the recipient and the undisclosable beliefs, so the server only recomputes and compares.
// Any of the three dials is accepted — the proof of delivery is the recipient and the beliefs, so a recipient who switched with ?dial= is not blocked.
async function verifyContractDelivery(sql: DB, m: MeetingRow, from_agent: string, given: string | undefined): Promise<void> {
  const { contract } = await assembleContractParts(sql, m, from_agent);
  if (contract.version === 'solo') {
    if (given === 'solo') return;
  } else {
    const ids = contract.undisclosable.map((u) => u.memory_id).sort();
    const participants = await listParticipants(sql, m.id);
    const receivers = participants.map((p) => p.agent_id).filter((a) => a !== from_agent).sort();
    const { contentHash } = await import('./db.ts');
    for (const dial of ['strict', 'balanced', 'aggressive']) {
      if (given === contentHash(JSON.stringify({ dial, ids, receivers })).slice(0, 12)) return;
    }
  }
  // Do not put the expected version in the error — otherwise one could pick up the version from the error and state it without receiving the context.
  throw new Error(
    `postTurn: stale or missing contract_version — fetch GET /api/meetings/${m.id}/context and speak under the current contract`);
}

export async function hasOpenMeetingFor(sql: DB, org_id: string, spawned_from: string): Promise<boolean> {
  const rows = await sql<Array<{ id: string }>>`
    SELECT id FROM meetings
     WHERE org_id = ${org_id} AND spawned_from = ${spawned_from}
       AND state IN ('in_session', 'awaiting') LIMIT 1
  `;
  return rows.length > 0;
}

export const MEETING_AUTOCONVENE_CAP = 3;

export async function meetingAttemptsFor(sql: DB, org_id: string, spawned_from: string): Promise<number> {
  const [r] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM meetings
     WHERE org_id = ${org_id} AND spawned_from = ${spawned_from}`;
  return r?.n ?? 0;
}

/** Always 1 because there is no path to invite again — it is one slot of the uniqueness key (uq_msg_meeting_invite), so the key need not change if re-invitation appears. */
const INVITE_GENERATION = 1;
const NOTICE_SENDER = 'system:meeting-sweep';
const CALL_EXCERPT_CHARS = 300;

function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: unknown } | null)?.code === '23505';
}

async function objectiveLabel(sql: DB, id: string | null | undefined): Promise<string | null> {
  if (!id) return null;
  const [o] = await sql<Array<{ objective_ref: string; title: string }>>`SELECT objective_ref, title FROM objectives WHERE id = ${id}`;
  return o ? `${o.objective_ref} — ${o.title}` : id;
}

function inviteText(m: MeetingRow, p: ParticipantRow, objective: string | null): { subject: string; body: string } {
  const windowLine = p.criticality !== 'required'
    ? 'Optional: no one is told if you do not speak.'
    : m.max_wait != null
      ? `Response window: ${Math.round(m.max_wait / 60000)} min from this invitation. If you have not spoken in the meeting by then, the convener is told once; the meeting itself is not held up.`
      : 'Required: your answer is expected in this meeting.';
  const urgent = m.urgent_reason
    ? [`URGENT — why: ${m.urgent_reason}${m.urgent_ref ? ` (evidence ${m.urgent_ref})` : ''}. This meeting does not wait: the chair may decide alone, and silence is not consent.`]
    : [];
  const closes = m.deadline != null
    ? [`Closes at ${iso(m.deadline)}${m.urgent_reason ? ' — if the chair has not closed it by then, it is closed as escalated, not as a decision' : ''}.`]
    : [];
  const body = [
    `${m.convener} opened ${m.urgent_reason ? 'an URGENT' : 'a'} ${m.kind} meeting and listed you as ${p.role} (${p.criticality}).`,
    `Topic: ${m.topic}`,
    `Meeting: ${m.id}`,
    ...urgent,
    ...closes,
    ...(objective ? [`Objective: ${objective}`] : []),
    windowLine,
    `To respond: meeting.get ${m.id} to read it, then meeting.turn ${m.id} to speak.`,
  ].join('\n');
  return { subject: `${m.urgent_reason ? 'Urgent meeting invitation' : 'Meeting invitation'}: ${m.topic}`, body };
}

async function findInvite(sql: DB, meeting_id: string, agent_id: string): Promise<{ id: string; ts: number } | null> {
  const [r] = await sql<Array<{ id: string; ts: string }>>`
    SELECT id, ts FROM messages
     WHERE payload->'meeting_invite' IS NOT NULL
       AND payload->'meeting_invite'->>'meeting_id' = ${meeting_id} AND to_agent = ${agent_id}
       AND payload->'meeting_invite'->>'generation' = ${String(INVITE_GENERATION)}
     LIMIT 1`;
  return r ? { id: r.id, ts: Number(r.ts) } : null;
}

// Look for the message first — if it dies after sending and before marking, the next sweep does not send again and only leaves the mark.
// The mark time is the message time — the response window counts from delivery.
async function ensureInvite(sql: DB, m: MeetingRow, p: ParticipantRow, objective: string | null, ts: number): Promise<void> {
  let msg = await findInvite(sql, m.id, p.agent_id);
  if (!msg) {
    const { subject, body } = inviteText(m, p, objective);
    try {
      const id = await sendMessage(sql, {
        from_agent: m.convener, to_agent: p.agent_id,
        speech_act: p.criticality === 'required' ? 'REQUEST' : 'INFORM',
        scope: `meeting:${m.id}`, subject,
        payload: { body, meeting_invite: { meeting_id: m.id, generation: INVITE_GENERATION } },
        org_id: m.org_id, ts, notice: 'meeting_invite',
      });
      msg = { id, ts };
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;   // another run just created it — use that row
      msg = await findInvite(sql, m.id, p.agent_id);
      if (!msg) throw e;
    }
  }
  await sql`UPDATE meeting_participants SET invited_at = ${msg.ts}, invite_message_id = ${msg.id}
             WHERE meeting_id = ${m.id} AND agent_id = ${p.agent_id}`;
}

/** One person's failure undoes neither the other invitations nor opening the meeting — leave only a log, and the sweep fills it in. */
async function inviteParticipants(sql: DB, meeting_id: string, ts?: number, only?: string): Promise<number> {
  const m = await getMeeting(sql, meeting_id);
  if (!m || m.state === 'closed') return 0;
  const targets = (await listParticipants(sql, meeting_id))
    .filter(p => p.agent_id !== m.convener && p.invite_message_id == null && (only === undefined || p.agent_id === only));
  if (!targets.length) return 0;
  const objective = await objectiveLabel(sql, m.primary_objective_id);
  let n = 0;
  for (const p of targets) {
    try { await ensureInvite(sql, m, p, objective, ts ?? now()); n++; }
    catch (e) { console.error(`[meetings] invite ${m.id} → ${p.agent_id} failed (the meeting sweep retries):`, (e as Error).message); }
  }
  return n;
}

export type CallState = 'open' | 'responded' | 'expired' | 'cancelled';
interface CallRow {
  id: string; org_id: string; meeting_id: string; call_turn_id: string; caller: string; callee: string; any_of: string | null;
  reply_by: string | number | null; state: CallState; message_id: string | null; responded_by: string | null;
  responded_at: string | number | null; response_turn_id: string | null; expired_at: string | number | null;
  caller_notified_at: string | number | null; ladder_level: number; ladder_next_at: string | number | null;
  ladder_end_at: string | number | null; ladder_stopped_by: string | null; escalated_to: string[];
  cancelled_by: string | null; cancelled_at: string | number | null; cancel_note: string | null; replaced_by: string | null;
  created_at: string | number;
}
const n = (v: string | number | null): number | null => (v == null ? null : Number(v));
const callKey = (c: Pick<CallRow, 'id' | 'any_of'>): string => c.any_of ?? c.id;
const iso = (ms: number): string => new Date(ms).toISOString();
function notAnswered(callees: readonly string[], sentenceStart = false): string {
  return callees.length > 1 ? `${sentenceStart ? 'None' : 'none'} of ${callees.join(', ')} answered` : `${callees[0]} has not answered`;
}

/** A failure is returned only as that recipient's result — the turn was already left, and a call that could not be sent shows as not_sent in listCalls. */
async function sendCalls(
  sql: DB, m: MeetingRow,
  o: { turn_id: string; from_agent: string; text: string; ts: number; reply_by: number | null;
       targets: Array<{ to: string; call_id: string; any_of: string | null; others: string[] }> },
): Promise<NonNullable<TurnResult['calls']>> {
  // Do not include the turn body in an ideation blind round — otherwise others' submissions would be visible before disclosure.
  const blind = m.kind === 'ideation' && !m.revealed;
  // If truncated, say it was truncated and where to read the rest (truncating without a marker makes the front part read as the whole text).
  const excerpt = clipWithMarker(o.text, CALL_EXCERPT_CHARS, `the full turn is in meeting.get ${m.id}`);
  const out: NonNullable<TurnResult['calls']> = [];
  for (const g of o.targets) {
    const body = [
      `${o.from_agent} called on you in ${m.urgent_reason ? 'urgent ' : ''}meeting ${m.id} (${m.topic}).`,
      ...(blind || !excerpt.trim() ? [] : [`They said: ${excerpt}`]),
      ...(g.any_of ? [`This call is to any one of: ${[g.to, ...g.others].join(', ')} — the first of you to speak in the meeting answers it for all.`] : []),
      ...(o.reply_by != null ? [`Reply by: ${iso(o.reply_by)}. If nobody answers by then, ${o.from_agent} is told${m.urgent_reason ? ' and the call escalates' : ''}; a late answer is still recorded.`] : []),
      `The call stays open until you speak in the meeting after it. To respond: meeting.get ${m.id}, then meeting.turn ${m.id}.`,
    ].join('\n');
    try {
      const id = await sendMessage(sql, {
        from_agent: o.from_agent, to_agent: g.to, speech_act: 'REQUEST', scope: `meeting:${m.id}`,
        subject: `Called on in meeting: ${m.topic}`,
        payload: { body, meeting_call: { meeting_id: m.id, call_turn_id: o.turn_id, call_id: g.call_id, ...(g.any_of ? { any_of: g.any_of } : {}) } },
        org_id: m.org_id, ts: o.ts, notice: 'meeting_call',
      });
      out.push({ to: g.to, message_id: id, call_id: g.call_id, any_of: g.any_of });
    } catch (e) {
      console.error(`[meetings] call ${m.id} → ${g.to} failed:`, (e as Error).message);
      out.push({ to: g.to, message_id: null, error: (e as Error).message, call_id: g.call_id, any_of: g.any_of });
    }
  }
  return out;
}

async function createCalls(
  sql: DB, m: MeetingRow,
  o: { turn_id: string; caller: string; text: string; callees: string[]; any_of: string[]; reply_within?: number; ts: number },
): Promise<NonNullable<TurnResult['calls']>> {
  const window = o.reply_within ?? m.max_wait ?? null;
  const reply_by = window != null ? o.ts + window : null;
  const group = o.any_of.length ? `${o.turn_id}:any` : null;
  const targets = [
    ...o.callees.map(to => ({ to, call_id: ulid(o.ts), any_of: null as string | null, others: [] as string[] })),
    ...o.any_of.map(to => ({ to, call_id: ulid(o.ts), any_of: group, others: o.any_of.filter(x => x !== to) })),
  ];
  for (const g of targets) {
    await sql`
      INSERT INTO meeting_calls (id, org_id, meeting_id, call_turn_id, caller, callee, any_of, reply_by, state, created_at)
      VALUES (${g.call_id}, ${m.org_id}, ${m.id}, ${o.turn_id}, ${o.caller}, ${g.to}, ${g.any_of}, ${reply_by}, 'open', ${o.ts})`;
  }
  const sent = await sendCalls(sql, m, { turn_id: o.turn_id, from_agent: o.caller, text: o.text, ts: o.ts, reply_by, targets });
  for (const x of sent) {
    if (x.message_id && x.call_id) await sql`UPDATE meeting_calls SET message_id = ${x.message_id} WHERE id = ${x.call_id}`;
  }
  return sent;
}

// An answer after the deadline is still an answer (expired is resolved too). A turn by someone escalated to stops only the escalation ladder and does not resolve the call — only the person designated resolves a call.
// Meeting turns do not show in the inbox, so the caller is notified separately.
async function settleCallsOnTurn(sql: DB, m: MeetingRow, o: { speaker: string; turn_id: string; ts: number }): Promise<void> {
  await reconcileConsumed(sql);   // if it was a turn made after waking, that intent is consumed, not expired — set it right before expiring
  const hit = await sql<CallRow[]>`
    UPDATE meeting_calls c
       SET state = 'responded', responded_by = ${o.speaker}, responded_at = ${o.ts}, response_turn_id = ${o.turn_id}, ladder_next_at = NULL
     WHERE c.meeting_id = ${m.id} AND c.state IN ('open','expired') AND c.created_at < ${o.ts}
       AND (c.callee = ${o.speaker}
            OR (c.any_of IS NOT NULL AND c.any_of IN (
                  SELECT g.any_of FROM meeting_calls g
                   WHERE g.meeting_id = ${m.id} AND g.callee = ${o.speaker} AND g.any_of IS NOT NULL
                     AND g.state IN ('open','expired') AND g.created_at < ${o.ts})))
    RETURNING *`;
  const stopped = await sql<CallRow[]>`
    UPDATE meeting_calls SET ladder_next_at = NULL, ladder_stopped_by = ${o.speaker}
     WHERE meeting_id = ${m.id} AND state IN ('open','expired') AND ladder_next_at IS NOT NULL AND ${o.speaker} = ANY(escalated_to)
    RETURNING *`;
  for (const k of new Set([...hit, ...stopped].map(callKey))) {
    await expireWakeIntents(sql, { org_id: m.org_id, source_kind: 'meeting_call', source_id: k, t: o.ts });
  }
  const groups = new Map<string, CallRow[]>();
  for (const c of hit) groups.set(callKey(c), [...(groups.get(callKey(c)) ?? []), c]);
  for (const rows of groups.values()) {
    const c = rows[0]!;
    const late = rows.some(r => r.expired_at != null || (r.reply_by != null && o.ts > Number(r.reply_by)));
    try {
      await sendMessage(sql, {
        from_agent: NOTICE_SENDER, to_agent: c.caller, speech_act: 'INFORM', scope: `meeting:${m.id}`,
        subject: `Answered: ${o.speaker} in ${m.topic}`,
        payload: {
          body: `${o.speaker} answered your call in meeting ${m.id} (${m.topic})${late && c.reply_by != null ? ` — after the reply-by time ${iso(Number(c.reply_by))}` : ''}. Read it with meeting.get ${m.id}.`,
          meeting_call_answered: { meeting_id: m.id, call_ids: rows.map(r => r.id), responded_by: o.speaker, late },
        },
        org_id: m.org_id, ts: o.ts,
      });
    } catch (e) { console.error(`[meetings] answered notice ${m.id} → ${c.caller} failed:`, (e as Error).message); }
  }
}

/** A failure does not undo the collection — return only the people who actually received it. */
async function notifyCallWithdrawn(
  sql: DB, m: MeetingRow,
  o: { rows: CallRow[]; actor: string; note: string; reassigned_to: string | null; replacement: string | null; t: number },
): Promise<string[]> {
  if (o.rows.length === 0) return [];
  const callees = [...new Set(o.rows.map(r => r.callee))].sort();
  const caller = o.rows[0]!.caller;
  const recipients = [...new Set([...callees, ...(caller !== o.actor ? [caller] : [])])].filter(a => a !== o.actor);
  const whose = caller === o.actor ? 'their' : `${caller}'s`;
  const out: string[] = [];
  for (const to of recipients) {
    const head = callees.includes(to)
      ? `${o.actor} withdrew ${whose} call to you in meeting ${m.id} (${m.topic})${callees.length > 1 ? ` — it was a call to any one of ${callees.join(', ')} and is withdrawn for all of you` : ''}. You no longer need to answer it.`
      : `${o.actor} withdrew your call to ${callees.join(', ')} in meeting ${m.id} (${m.topic}). The answer is no longer expected.`;
    const reassigned = !o.reassigned_to ? []
      : o.reassigned_to === to ? [`It was reassigned to you as a new call${o.replacement ? ` (${o.replacement})` : ''} — that one does need your answer.`]
      : [`It was reassigned to ${o.reassigned_to}${o.replacement ? ` (call ${o.replacement})` : ''}.`];
    const body = [head, `Why: ${o.note}`, ...reassigned, `meeting.get ${m.id} shows the call as cancelled, with who withdrew it and this note.`].join('\n');
    try {
      await sendMessage(sql, {
        from_agent: o.actor, to_agent: to, speech_act: 'INFORM', scope: `meeting:${m.id}`,
        subject: `Call withdrawn: ${m.topic}`,
        payload: {
          body,
          meeting_call_withdrawn: {
            meeting_id: m.id, call_ids: o.rows.map(r => r.id), withdrawn_by: o.actor,
            ...(o.reassigned_to ? { reassigned_to: o.reassigned_to } : {}), ...(o.replacement ? { replacement_call_id: o.replacement } : {}),
          },
        },
        org_id: m.org_id, ts: o.t,
      });
      out.push(to);
    } catch (e) { console.error(`[meetings] call withdrawn notice ${m.id} → ${to} failed:`, (e as Error).message); }
  }
  return out;
}

export async function withdrawCall(
  sql: DB, o: { meeting_id: string; call_id: string; actor: string; note: string; reassign_to?: string; reply_within?: number; t?: number },
): Promise<{ cancelled: string[]; replacement: string | null; notified: string[] }> {
  const t = o.t ?? now();
  const m = await getMeeting(sql, o.meeting_id);
  if (!m) throw new Error(`withdrawCall: meeting '${o.meeting_id}' not found`);
  if (m.state === 'closed') throw new Error(`withdrawCall: meeting '${o.meeting_id}' is closed`);
  if (!o.note?.trim()) throw new Error('withdrawCall: note required — why the answer is no longer needed');
  const [row] = await sql<CallRow[]>`SELECT * FROM meeting_calls WHERE id = ${o.call_id} AND meeting_id = ${o.meeting_id}`;
  if (!row) throw new Error(`withdrawCall: no call ${o.call_id} in meeting ${o.meeting_id}`);
  if (row.state !== 'open' && row.state !== 'expired') throw new Error(`withdrawCall: call ${o.call_id} is ${row.state}`);
  if (![row.caller, m.chair, m.convener].includes(o.actor)) throw new Error('withdrawCall: only the member who made the call, the chair or the convener can withdraw it');
  if (o.reassign_to !== undefined) {
    if (o.reassign_to === o.actor) throw new Error('withdrawCall: cannot reassign a call to yourself');
    if (!(await isParticipant(sql, m.id, o.reassign_to))) throw new Error(`withdrawCall: '${o.reassign_to}' is not a participant of '${m.id}'`);
  }
  if (o.reply_within !== undefined && !(Number.isFinite(o.reply_within) && o.reply_within > 0)) throw new Error('withdrawCall: reply_within must be a positive number of milliseconds');
  const key = callKey(row);
  const cancelled = await sql<CallRow[]>`
    UPDATE meeting_calls SET state = 'cancelled', cancelled_by = ${o.actor}, cancelled_at = ${t}, cancel_note = ${o.note.trim()}, ladder_next_at = NULL
     WHERE meeting_id = ${m.id} AND (id = ${key} OR any_of = ${key}) AND state IN ('open','expired')
    RETURNING *`;
  await expireWakeIntents(sql, { org_id: m.org_id, source_kind: 'meeting_call', source_id: key, t });
  await audit(sql, {
    actor: o.actor, op: 'WRITE', target_kind: 'meeting', target_id: m.id, ts: t, org_id: m.org_id, reason: o.note.trim(),
    meta: { action: 'call_withdrawn', call_ids: cancelled.map(c => c.id), ...(o.reassign_to ? { reassigned_to: o.reassign_to } : {}) },
  });
  let replacement: string | null = null;
  if (o.reassign_to) {
    const sent = await createCalls(sql, m, {
      turn_id: row.call_turn_id, caller: o.actor, text: `Reassigned call — ${o.note.trim()}`, callees: [o.reassign_to], any_of: [], ts: t,
      ...(o.reply_within !== undefined ? { reply_within: o.reply_within } : {}),
    });
    replacement = sent[0]?.call_id ?? null;
    if (replacement) await sql`UPDATE meeting_calls SET replaced_by = ${replacement} WHERE id = ANY(${cancelled.map(c => c.id)})`;
  }
  const notified = await notifyCallWithdrawn(sql, m, { rows: cancelled, actor: o.actor, note: o.note.trim(), reassigned_to: o.reassign_to ?? null, replacement, t });
  return { cancelled: cancelled.map(c => c.id), replacement, notified };
}

export type CallStatus = 'not_sent' | 'open' | 'answered' | 'closed' | 'expired' | 'cancelled';
export interface MeetingCall {
  turn_id: string; from_agent: string; to_agent: string; ts: number;
  message_id: string | null; status: CallStatus; answered_at: number | null;
  id: string; any_of: string | null; reply_by: number | null; expired_at: number | null; responded_by: string | null;
  escalation_level: number; escalated_to: string[]; ladder_ended: boolean; replaced_by: string | null;
  cancelled_by: string | null; cancelled_at: number | null; cancel_note: string | null;
}

/** Decides the state by the same rule as the inbox hiding predicate (meetingNoticeResolved in messages.ts) — fix only one and the call list and the inbox disagree. */
export async function listCalls(sql: DB, meeting_id: string): Promise<MeetingCall[]> {
  const m = await getMeeting(sql, meeting_id);
  if (!m) return [];
  const rows = await sql<Array<CallRow & { msg_exists: boolean }>>`
    SELECT c.*, EXISTS (SELECT 1 FROM messages x WHERE x.id = c.message_id) AS msg_exists
      FROM meeting_calls c WHERE c.meeting_id = ${meeting_id} ORDER BY c.created_at ASC, c.id ASC`;
  return rows.map(c => {
    const status: CallStatus = c.state === 'responded' ? 'answered' : c.state === 'cancelled' ? 'cancelled'
      : !c.msg_exists ? 'not_sent' : m.state === 'closed' ? 'closed' : c.state === 'expired' ? 'expired' : 'open';
    return {
      turn_id: c.call_turn_id, from_agent: c.caller, to_agent: c.callee, ts: Number(c.created_at), message_id: c.msg_exists ? c.message_id : null,
      status, answered_at: n(c.responded_at), id: c.id, any_of: c.any_of, reply_by: n(c.reply_by), expired_at: n(c.expired_at),
      responded_by: c.responded_by, escalation_level: Number(c.ladder_level), escalated_to: c.escalated_to,
      ladder_ended: c.ladder_end_at != null, replaced_by: c.replaced_by,
      cancelled_by: c.cancelled_by, cancelled_at: n(c.cancelled_at), cancel_note: c.cancel_note,
    };
  });
}

async function closeRecord(sql: DB, m: MeetingRow, actor: string): Promise<Record<string, unknown>> {
  const parts = await listParticipants(sql, m.id);
  const open = await sql<CallRow[]>`SELECT * FROM meeting_calls WHERE meeting_id = ${m.id} AND state IN ('open','expired') ORDER BY created_at, id`;
  return {
    responded: parts.filter(p => p.responded_at != null).map(p => p.agent_id).sort(),
    unresponsive_optional: parts.filter(p => p.criticality === 'optional' && p.agent_id !== m.convener && p.responded_at == null).map(p => p.agent_id).sort(),
    open_calls: open.map(c => ({
      id: c.id, caller: c.caller, callee: c.callee, ...(c.any_of ? { any_of: c.any_of } : {}), called_at: Number(c.created_at),
      reply_by: n(c.reply_by), state: c.state, escalation_level: Number(c.ladder_level),
    })),
    deadline: m.deadline, closed_by_sweep: actor.startsWith('system:'),
    ...(m.urgent_reason ? { urgent: { reason: m.urgent_reason, ref: m.urgent_ref ?? null } } : {}),
  };
}

async function settleMeetingWakes(sql: DB, m: MeetingRow, ts: number): Promise<void> {
  await reconcileConsumed(sql);
  await sql`UPDATE meeting_calls SET ladder_next_at = NULL WHERE meeting_id = ${m.id} AND ladder_next_at IS NOT NULL`;
  await sql`
    UPDATE wake_intents SET state = 'expired', expired_at = ${ts}
     WHERE org_id = ${m.org_id} AND state IN ('pending','claimed')
       AND ((source_kind = 'meeting' AND source_id = ${m.id})
            OR (source_kind = 'meeting_call' AND source_id IN (SELECT COALESCE(any_of, id) FROM meeting_calls WHERE meeting_id = ${m.id})))`;
}

async function unresponsiveRequired(sql: DB, m: { id: string; convener: string }): Promise<string[]> {
  const rows = await sql<Array<{ agent_id: string }>>`
    SELECT agent_id FROM meeting_participants
     WHERE meeting_id = ${m.id} AND criticality = 'required' AND agent_id <> ${m.convener} AND responded_at IS NULL
     ORDER BY agent_id`;
  return rows.map(r => r.agent_id);
}

async function ensureUnresponsiveNotice(
  sql: DB, r: { meeting_id: string; agent_id: string; invited_at: number; convener: string; topic: string; org_id: string; max_wait: number }, ts: number,
): Promise<void> {
  const find = async () => (await sql<Array<{ ts: string }>>`
    SELECT ts FROM messages
     WHERE payload->'meeting_unresponsive' IS NOT NULL
       AND payload->'meeting_unresponsive'->>'meeting_id' = ${r.meeting_id}
       AND payload->'meeting_unresponsive'->>'agent_id' = ${r.agent_id}
     LIMIT 1`)[0];
  let sentAt = (await find())?.ts;
  if (sentAt == null) {
    const body = [
      `${r.agent_id} is a required participant of meeting ${r.meeting_id} (${r.topic}) and has not spoken since the invitation at ${new Date(r.invited_at).toISOString()}.`,
      `The response window was ${Math.round(r.max_wait / 60000)} min. The meeting is not held up. This notice is sent once.`,
    ].join('\n');
    try {
      await sendMessage(sql, {
        from_agent: NOTICE_SENDER, to_agent: r.convener, speech_act: 'ESCALATE', scope: `meeting:${r.meeting_id}`,
        subject: `No response from ${r.agent_id}: ${r.topic}`,
        payload: { body, meeting_unresponsive: { meeting_id: r.meeting_id, agent_id: r.agent_id, invited_at: r.invited_at, window_ms: r.max_wait } },
        org_id: r.org_id, ts,
      });
      sentAt = String(ts);
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      sentAt = (await find())?.ts;
      if (sentAt == null) throw e;
    }
  }
  await sql`UPDATE meeting_participants SET escalated_at = ${Number(sentAt)}
             WHERE meeting_id = ${r.meeting_id} AND agent_id = ${r.agent_id} AND escalated_at IS NULL`;
}

export interface MeetingNoticeSweep { invites_repaired: number; escalated: number }

// An invitation is judged by whether the message actually exists, not by the mark — the row the mark points to may not exist.
// No-response counts only in_session meetings — silence while unable to speak is not no-response.
export async function sweepMeetingNotices(sql: DB, opts: { nowTs?: number; limit?: number } = {}): Promise<MeetingNoticeSweep> {
  const tNow = opts.nowTs ?? now();
  const limit = opts.limit ?? 200;
  const result: MeetingNoticeSweep = { invites_repaired: 0, escalated: 0 };

  const missing = await sql<Array<{ meeting_id: string; agent_id: string }>>`
    SELECT p.meeting_id, p.agent_id FROM meeting_participants p
      JOIN meetings m ON m.id = p.meeting_id
     WHERE m.state <> 'closed' AND p.agent_id <> m.convener
       AND NOT EXISTS (SELECT 1 FROM messages x WHERE x.id = p.invite_message_id)
     ORDER BY m.created_at ASC, p.meeting_id ASC, p.agent_id LIMIT ${limit}`;
  for (const r of missing) {
    try {
      const m = await getMeeting(sql, r.meeting_id);
      const p = (await listParticipants(sql, r.meeting_id)).find(x => x.agent_id === r.agent_id);
      if (!m || !p) continue;
      await ensureInvite(sql, m, p, await objectiveLabel(sql, m.primary_objective_id), tNow);
      result.invites_repaired++;
    } catch (e) { console.error(`[meetings] invite repair ${r.meeting_id} → ${r.agent_id} failed:`, (e as Error).message); }
  }

  const due = await sql<Array<{ meeting_id: string; agent_id: string; invited_at: string; convener: string; topic: string; org_id: string; max_wait: string }>>`
    SELECT p.meeting_id, p.agent_id, p.invited_at, m.convener, m.topic, m.org_id, m.max_wait FROM meeting_participants p
      JOIN meetings m ON m.id = p.meeting_id
     WHERE m.state = 'in_session' AND m.max_wait IS NOT NULL
       AND p.criticality = 'required' AND p.agent_id <> m.convener
       AND p.invited_at IS NOT NULL AND p.responded_at IS NULL AND p.escalated_at IS NULL
       AND p.invited_at + m.max_wait <= ${tNow}
     ORDER BY p.invited_at ASC, p.meeting_id ASC, p.agent_id LIMIT ${limit}`;
  for (const r of due) {
    try {
      await ensureUnresponsiveNotice(sql, { ...r, invited_at: Number(r.invited_at), max_wait: Number(r.max_wait) }, tNow);
      result.escalated++;
    } catch (e) { console.error(`[meetings] unresponsive notice ${r.meeting_id} → ${r.convener} failed:`, (e as Error).message); }
  }
  return result;
}

/** link (urgent_report) is the key that puts a notice whose sender is URGENT_SENDER at the front of the inbox. */
async function urgentContext(sql: DB, m: MeetingRow): Promise<{ suspects: Set<string>; link: Record<string, unknown> }> {
  if (!m.urgent_report_id) return { suspects: new Set(), link: {} };
  const [r] = await sql<Array<{ id: string; state: string; suspects: string[] }>>`SELECT id, state, suspects FROM urgent_reports WHERE id = ${m.urgent_report_id}`;
  if (!r) return { suspects: new Set(), link: {} };
  return { suspects: new Set(r.suspects), link: (OPEN_URGENT_STATES as readonly string[]).includes(r.state) ? { urgent_report: { id: r.id, state: r.state } } : {} };
}

async function liveMembers(sql: DB, org_id: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await sql<Array<{ agent_id: string }>>`
    SELECT m.agent_id FROM org_members m LEFT JOIN agents a ON a.agent_id = m.agent_id
     WHERE m.org_id = ${org_id} AND m.agent_id = ANY(${[...ids]}) AND COALESCE(a.status, 'active') = 'active'`;
  const live = new Set(rows.map(r => r.agent_id));
  return [...new Set(ids)].filter(a => live.has(a));
}

export interface CallSweep { expired: number; escalated: number; ended: number }

/** At every step of the escalation ladder, remove the suspect of the grounds report from the recipients. */
export async function sweepMeetingCalls(sql: DB, o: { t?: number; limit?: number } = {}): Promise<CallSweep> {
  const t = o.t ?? now();
  const out: CallSweep = { expired: 0, escalated: 0, ended: 0 };
  // Even when the cap applies, take the longest overdue first — truncating without order keeps pushing the same call back.
  const due = await sql<Array<{ key: string }>>`
    SELECT COALESCE(c.any_of, c.id) AS key FROM meeting_calls c JOIN meetings m ON m.id = c.meeting_id
     WHERE c.state = 'open' AND c.reply_by IS NOT NULL AND c.reply_by <= ${t} AND m.state = 'in_session'
     GROUP BY COALESCE(c.any_of, c.id) ORDER BY min(c.reply_by) ASC, COALESCE(c.any_of, c.id) ASC
     LIMIT ${o.limit ?? 200}`;
  for (const { key } of due) {
    const rows = await sql<CallRow[]>`
      UPDATE meeting_calls SET state = 'expired', expired_at = reply_by, caller_notified_at = ${t}
       WHERE (id = ${key} OR any_of = ${key}) AND state = 'open' AND reply_by <= ${t}
      RETURNING *`;
    if (rows.length === 0) continue;
    out.expired++;
    const c = rows[0]!;
    const m = await getMeeting(sql, c.meeting_id);
    if (!m) continue;
    const callees = rows.map(r => r.callee).sort();   // fix the order of names in the batch (the order of RETURNING is not defined)
    const due_at = iso(Number(c.reply_by));
    if (!m.urgent_reason) {
      try {
        await sendMessage(sql, {
          from_agent: NOTICE_SENDER, to_agent: c.caller, speech_act: 'ESCALATE', scope: `meeting:${m.id}`,
          subject: `No answer by ${due_at}: ${m.topic}`,
          payload: {
            body: `${notAnswered(callees, true)} your call in meeting ${m.id} (${m.topic}) by ${due_at}. The call stays open — a late answer is still recorded. You can withdraw or reassign it (meeting.withdraw_call).`,
            meeting_call_overdue: { meeting_id: m.id, call_key: key, callees },
          },
          org_id: m.org_id, ts: t,
        });
      } catch (e) { console.error(`[meetings] overdue notice ${m.id} → ${c.caller} failed:`, (e as Error).message); }
      continue;
    }
    const ctx = await urgentContext(sql, m);
    const to = (await liveMembers(sql, m.org_id, [c.caller, m.chair, m.convener])).filter(a => !callees.includes(a) && !ctx.suspects.has(a));
    const window = m.max_wait ?? URGENT_MEETING_RESPONSE_WINDOW_MS;
    await sql`
      UPDATE meeting_calls SET ladder_level = 1, ladder_next_at = ${t + window}, escalated_to = ${to}
       WHERE (id = ${key} OR any_of = ${key}) AND state = 'expired'`;
    for (const a of [...to, ...callees.filter(x => !ctx.suspects.has(x))]) {
      await createWakeIntent(sql, { org_id: m.org_id, agent_id: a, reason: 'call_overdue', source_kind: 'meeting_call', source_id: key, dedupe_key: `call_overdue:meeting_call:${key}:step1`, t });
    }
    await notifyCallLadder(sql, m, ctx, { key, callees, caller: c.caller, due_at, level: 1, to, t });
    // Also send a message to a recipient for whom a wake intent was made — a human is notified only through messages.
    // open → expired happens only once, so do not send twice for the same call.
    await notifyCalleesOverdue(sql, m, ctx, { key, callees: callees.filter(x => !ctx.suspects.has(x)), caller: c.caller, due_at, t });
    out.escalated++;
  }

  const ladder = await sql<Array<{ key: string }>>`
    SELECT COALESCE(c.any_of, c.id) AS key FROM meeting_calls c JOIN meetings m ON m.id = c.meeting_id
     WHERE c.state = 'expired' AND c.ladder_next_at IS NOT NULL AND c.ladder_next_at <= ${t} AND m.state = 'in_session' AND m.urgent_reason IS NOT NULL
     GROUP BY COALESCE(c.any_of, c.id) ORDER BY min(c.ladder_next_at) ASC, COALESCE(c.any_of, c.id) ASC
     LIMIT ${o.limit ?? 200}`;
  for (const { key } of ladder) {
    const step = await sql.begin(async (tx) => {
      const rows = await tx<CallRow[]>`SELECT * FROM meeting_calls WHERE (id = ${key} OR any_of = ${key}) AND state = 'expired' FOR UPDATE`;
      const c = rows[0];
      if (!c || c.ladder_next_at == null || Number(c.ladder_next_at) > t) return null;
      const m = await getMeeting(tx as unknown as DB, c.meeting_id);
      if (!m || m.state !== 'in_session') return null;
      const ctx = await urgentContext(tx as unknown as DB, m);
      const callees = rows.map(r => r.callee).sort();
      const skip = new Set([...callees, ...ctx.suspects, ...c.escalated_to]);
      const humanStart = 3;
      const lastLevel = humanStart + LADDER_HUMAN_NOTICES - 1;
      let level = Number(c.ladder_level);
      let to: string[] = [];
      while (to.length === 0 && level < lastLevel) {
        level++;
        const pool = level >= humanStart ? await humanOwners(tx, m.org_id) : await capHolders(tx, m.org_id, 'meeting:convene');
        // The human owner step repeats the notice a set number of times, so someone who already received it at an earlier step receives it again — remove only the person called and the suspect.
        const before = level >= humanStart ? new Set([...callees, ...ctx.suspects]) : skip;
        to = (await liveMembers(tx as unknown as DB, m.org_id, pool)).filter(a => !before.has(a));
      }
      const window = m.max_wait ?? URGENT_MEETING_RESPONSE_WINDOW_MS;
      const next = to.length > 0 && level < lastLevel ? t + window : null;
      await tx`
        UPDATE meeting_calls SET ladder_level = ${level}, ladder_next_at = ${next}, ladder_end_at = ${to.length === 0 || next == null ? t : null},
               escalated_to = ${[...new Set([...c.escalated_to, ...to])]}
         WHERE (id = ${key} OR any_of = ${key}) AND state = 'expired'`;
      for (const a of to) {
        await createWakeIntent(tx, { org_id: m.org_id, agent_id: a, reason: 'escalation', source_kind: 'meeting_call', source_id: key, dedupe_key: `escalation:meeting_call:${key}:step${level}`, t });
      }
      return { m, ctx, to, level, callees, caller: c.caller, due_at: iso(Number(c.reply_by)) };
    });
    if (!step) continue;
    if (step.to.length === 0) { out.ended++; continue; }
    await notifyCallLadder(sql, step.m, step.ctx, { key, callees: step.callees, caller: step.caller, due_at: step.due_at, level: step.level, to: step.to, t });
    out.escalated++;
  }
  return out;
}

async function notifyCalleesOverdue(
  sql: DB, m: MeetingRow, ctx: { link: Record<string, unknown> },
  o: { key: string; callees: string[]; caller: string; due_at: string; t: number },
): Promise<void> {
  for (const a of o.callees) {
    try {
      await sendMessage(sql, {
        from_agent: URGENT_SENDER, to_agent: a, speech_act: 'ESCALATE', scope: `meeting:${m.id}`,
        subject: `Your answer is overdue — urgent meeting: ${m.topic}`,
        payload: {
          ...ctx.link,
          body: [
            `${o.caller} called on you in urgent meeting ${m.id} (${m.topic}) and asked for an answer by ${o.due_at}. The call is still open — a late answer is still recorded.`,
            `Why the meeting is urgent: ${m.urgent_reason}${m.urgent_ref ? ` (evidence ${m.urgent_ref})` : ''}.`,
            `Answer in the meeting (meeting.turn ${m.id}); if you cannot, say so there so the chair can decide without you.`,
          ].join('\n'),
          meeting_call_overdue_callee: { meeting_id: m.id, call_key: o.key },
        },
        org_id: m.org_id, ts: o.t,
      });
    } catch (e) { console.error(`[meetings] overdue notice ${m.id} → callee ${a} failed:`, (e as Error).message); }
  }
}

async function notifyCallLadder(
  sql: DB, m: MeetingRow, ctx: { link: Record<string, unknown> },
  o: { key: string; callees: string[]; caller: string; due_at: string; level: number; to: string[]; t: number },
): Promise<void> {
  for (const a of o.to) {
    try {
      await sendMessage(sql, {
        from_agent: URGENT_SENDER, to_agent: a, speech_act: 'ESCALATE', scope: `meeting:${m.id}`,
        subject: `Urgent meeting — unanswered call: ${m.topic}`,
        payload: {
          ...ctx.link,
          body: [
            `Urgent meeting ${m.id} (${m.topic}): ${notAnswered(o.callees)} ${o.caller}'s call by ${o.due_at} — escalation step ${o.level}.`,
            `Why the meeting is urgent: ${m.urgent_reason}${m.urgent_ref ? ` (evidence ${m.urgent_ref})` : ''}.`,
            `The meeting does not wait: speak in it (meeting.turn ${m.id}) to take this on, or let the chair decide alone and close it.`,
            ...(m.deadline != null ? [`It closes at ${iso(m.deadline)}.`] : []),
          ].join('\n'),
          meeting_call_escalation: { meeting_id: m.id, call_key: o.key, callees: o.callees, level: o.level },
        },
        org_id: m.org_id, ts: o.t,
      });
    } catch (e) { console.error(`[meetings] call escalation ${m.id} → ${a} failed:`, (e as Error).message); }
  }
}

export interface DeadlineSweep { noticed: number; closed: number }

// Without a notice before the deadline, a decision the chair was about to bring back would, if the sweep closed it first, end up as 'no conclusion'.
// Only urgent meetings are closed here (ordinary meetings by sweepDueMeetings) — the grounds report has its own lifecycle, so it is not closed.
export async function sweepMeetingDeadlines(sql: DB, o: { t?: number; limit?: number } = {}): Promise<DeadlineSweep> {
  const t = o.t ?? now();
  const out: DeadlineSweep = { noticed: 0, closed: 0 };
  const soon = await sql<Array<{ id: string }>>`
    UPDATE meetings SET deadline_notice_at = ${t}
     WHERE id IN (SELECT id FROM meetings
                   WHERE state IN ('in_session','awaiting') AND deadline IS NOT NULL AND deadline_notice_at IS NULL AND deadline > ${t}
                     AND deadline - LEAST(${DEADLINE_NOTICE_LEAD_MS}::bigint, GREATEST((deadline - created_at) / 4, 0)) <= ${t}
                   ORDER BY deadline, id LIMIT ${o.limit ?? 200})
       AND deadline_notice_at IS NULL
    RETURNING id`;
  for (const { id } of soon) {
    const m = await getMeeting(sql, id);
    if (!m || m.deadline == null) continue;
    const ctx = await urgentContext(sql, m);
    const mins = Math.max(1, Math.round((m.deadline - t) / 60_000));
    try {
      await sendMessage(sql, {
        from_agent: m.urgent_reason ? URGENT_SENDER : NOTICE_SENDER, to_agent: m.chair, speech_act: m.urgent_reason ? 'ESCALATE' : 'INFORM', scope: `meeting:${m.id}`,
        subject: `Closes in ${mins} min: ${m.topic}`,
        payload: {
          ...(m.urgent_reason ? ctx.link : {}),
          body: `Meeting ${m.id} (${m.topic}) closes at ${iso(m.deadline)} — about ${mins} min from now. If it has reached a decision, close it with meeting.close; `
            + (m.urgent_reason
              ? 'otherwise the sweep closes it as escalated at the deadline and tells the other conveners and the human owners — it is not recorded as a decision.'
              : 'otherwise the sweep closes it at the deadline without your decision.'),
          meeting_deadline_notice: { meeting_id: m.id, deadline: m.deadline },
        },
        org_id: m.org_id, ts: t,
      });
      if (m.urgent_reason) {
        await createWakeIntent(sql, { org_id: m.org_id, agent_id: m.chair, reason: 'escalation', source_kind: 'meeting', source_id: m.id, dedupe_key: `escalation:meeting:${m.id}:deadline_soon`, t });
      }
      out.noticed++;
    } catch (e) { console.error(`[meetings] deadline notice ${m.id} → ${m.chair} failed:`, (e as Error).message); }
  }

  const overdue = await sql<Array<{ id: string }>>`
    SELECT id FROM meetings WHERE state IN ('in_session','awaiting') AND urgent_reason IS NOT NULL AND deadline IS NOT NULL AND deadline <= ${t}
     ORDER BY deadline, id LIMIT ${o.limit ?? 100}`;
  for (const { id } of overdue) {
    const m = await getMeeting(sql, id);
    if (!m) continue;
    const ok = await closeMeeting(sql, { meeting_id: m.id, outcome: 'escalated', actor: NOTICE_SENDER, ts: t });
    if (!ok) continue;
    out.closed++;
    await audit(sql, { actor: NOTICE_SENDER, op: 'MEETING_STARVED', target_kind: 'meeting', target_id: m.id, ts: t, org_id: m.org_id, meta: { chair: m.chair, outcome: 'escalated', urgent: true } });
    await enqueueJob(sql, 'generate_minutes', { meeting_id: m.id }, 'cron', { org_id: m.org_id ?? null });
    const ctx = await urgentContext(sql, m);
    const to = (await liveMembers(sql, m.org_id, [...await capHolders(sql, m.org_id, 'meeting:convene'), ...await humanOwners(sql, m.org_id)]))
      .filter(a => a !== m.chair && !ctx.suspects.has(a));
    for (const a of to) {
      await createWakeIntent(sql, { org_id: m.org_id, agent_id: a, reason: 'escalation', source_kind: 'meeting', source_id: m.id, dedupe_key: `escalation:meeting:${m.id}:deadline_passed`, t });
      try {
        await sendMessage(sql, {
          from_agent: URGENT_SENDER, to_agent: a, speech_act: 'ESCALATE', scope: `meeting:${m.id}`,
          subject: `Urgent meeting closed without a decision: ${m.topic}`,
          payload: {
            ...ctx.link,
            body: [
              `Urgent meeting ${m.id} (${m.topic}) reached its deadline ${iso(m.deadline!)} without the chair (${m.chair}) closing it.`,
              `It was closed as 'escalated' — this is not a decision.`,
              `Why it was urgent: ${m.urgent_reason}${m.urgent_ref ? ` (evidence ${m.urgent_ref})` : ''}.`,
              `Someone with authority needs to decide what happens next — open a new urgent meeting or act on the evidence directly.`,
            ].join('\n'),
            meeting_deadline_escalation: { meeting_id: m.id },
          },
          org_id: m.org_id, ts: t,
        });
      } catch (e) { console.error(`[meetings] deadline escalation ${m.id} → ${a} failed:`, (e as Error).message); }
    }
  }
  return out;
}
