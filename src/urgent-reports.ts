import type postgres from 'postgres';
import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { audit, belongsToOrg } from './perms.ts';
import { createWakeIntent, expireWakeIntents, reconcileConsumed } from './wake-intents.ts';
import { clampListLimit, encodeListCursor, decodeListCursor } from './list-cursor.ts';
import { countedWindow, windowNote, type ListWindow } from './list-window.ts';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type SqlLike = postgres.ISql<{}>;

export const URGENT_SENDER = 'system:urgent';
/** Reporter of automatic control-failure reports — not a member, so it cannot be used through the reporting API, and an isolation based on a report from this identity needs a second independent confirmation to release. */
export const CONTROL_REPORTER = 'system:control';

export const URGENT_REF_KINDS = ['task', 'objective', 'message', 'audit', 'resource', 'write', 'credential', 'gate'] as const;
export type UrgentRefKind = typeof URGENT_REF_KINDS[number];

export type UrgentState =
  | 'reported' | 'unassigned' | 'acknowledged' | 'declined' | 'acted' | 'mitigated'
  | 'resolved' | 'downgraded' | 'withdrawn'
  | 'unacknowledged' | 'unresolved';
/** Declined and the two ladder-end states (unacknowledged, unresolved) are also open states — so a report nobody handled does not vanish as if closed. */
export const OPEN_URGENT_STATES: readonly UrgentState[] = ['reported', 'unassigned', 'acknowledged', 'declined', 'acted', 'mitigated', 'unacknowledged', 'unresolved'];
export const UNHELD_URGENT_STATES: readonly UrgentState[] = ['reported', 'unassigned', 'declined', 'unacknowledged'];

/** The sort of urgentOpenFirst put into words (used by notification bodies and tool descriptions) — change this sentence together with the sort. */
export const URGENT_PIN_RULE =
  'While a report is open, the newest notice about it is listed before your other messages: reports nobody has taken come first, then newer reports. '
  + 'Earlier notices about the same report are listed after your other messages.';

export const URGENT_ACK_WINDOW_MS = 15 * 60 * 1000;
export const URGENT_ACT_WINDOW_MS = 60 * 60 * 1000;
/** The stop cord and the calling ladder use this value too. */
export const LADDER_HUMAN_NOTICES = 3;

export type UrgentAction = 'take' | 'act' | 'mitigate' | 'resolve' | 'decline' | 'downgrade' | 'withdraw' | 'disclose';
export const URGENT_ACTIONS: readonly UrgentAction[] = ['take', 'act', 'mitigate', 'resolve', 'decline', 'downgrade', 'withdraw', 'disclose'];

export class UrgentError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409) { super(message); }
}

export interface UrgentRef { kind: UrgentRefKind; id: string; added_by: string; added_at: number }

export interface UrgentReport {
  id: string; org_id: string; reason: string; reporters: string[]; suspects: string[]; refs: UrgentRef[];
  owners: string[]; state: UrgentState; acked_by: string | null; acked_at: number | null;
  recipients: string[]; withheld: string[]; notified: string[];
  disclosed_at: number | null; disclosed_by: string | null;
  /** The suspect sees this report only when listed here (per human). */
  disclosed_to: string[];
  created_at: number; updated_at: number; closed_at: number | null; close_note: string | null;
  control: { kind: string; occurrences: number; first_seen_at: number; last_seen_at: number; last_event: Record<string, unknown> | null } | null;
  ladder: { kind: 'ack' | 'act' | null; level: number; next_at: number | null; end_at: number | null; escalated_to: string[] };
}

interface Row {
  id: string; org_id: string; reason: string; reporters: string[]; suspects: string[]; refs: UrgentRef[];
  ref_keys: string[]; owners: string[]; state: string; acked_by: string | null; acked_at: string | number | null;
  recipients: string[]; withheld: string[]; notified: string[]; disclosed_at: string | number | null; disclosed_by: string | null; disclosed_to: string[] | null;
  created_at: string | number; updated_at: string | number; closed_at: string | number | null; close_note: string | null;
  control_key: string | null; occurrences: number | null; first_seen_at: string | number | null; last_seen_at: string | number | null;
  last_event: Record<string, unknown> | null;
  ladder: string | null; ladder_level: number | null; ladder_next_at: string | number | null; ladder_end_at: string | number | null;
  escalated_to: string[] | null;
}
const num = (v: string | number | null): number | null => (v == null ? null : Number(v));
function hydrate(r: Row): UrgentReport {
  return {
    id: r.id, org_id: r.org_id, reason: r.reason, reporters: r.reporters, suspects: r.suspects,
    refs: (r.refs ?? []).map(x => ({ ...x, added_at: Number(x.added_at) })), owners: r.owners, state: r.state as UrgentState,
    acked_by: r.acked_by, acked_at: num(r.acked_at), recipients: r.recipients, withheld: r.withheld, notified: r.notified,
    disclosed_at: num(r.disclosed_at), disclosed_by: r.disclosed_by, disclosed_to: r.disclosed_to ?? [],
    created_at: Number(r.created_at), updated_at: Number(r.updated_at), closed_at: num(r.closed_at), close_note: r.close_note,
    control: r.control_key
      ? {
          kind: r.control_key.slice(0, r.control_key.indexOf(':')), occurrences: Number(r.occurrences ?? 1),
          first_seen_at: Number(r.first_seen_at ?? r.created_at), last_seen_at: Number(r.last_seen_at ?? r.created_at), last_event: r.last_event ?? null,
        }
      : null,
    ladder: {
      kind: (r.ladder as 'ack' | 'act' | null) ?? null, level: Number(r.ladder_level ?? 0),
      next_at: num(r.ladder_next_at), end_at: num(r.ladder_end_at), escalated_to: r.escalated_to ?? [],
    },
  };
}

export interface ResolvedRef {
  kind: UrgentRefKind; id: string; key: string; owners: string[];
  facts: Record<string, string | null>;
}

export function parseRef(raw: string): { kind: UrgentRefKind; id: string } | null {
  const m = /^([a-z]+):(.+)$/.exec(raw.trim());
  if (!m) return null;
  const kind = m[1] as UrgentRefKind;
  const id = m[2]!.trim();
  if (!URGENT_REF_KINDS.includes(kind) || !id) return null;
  return { kind, id };
}

const notFound = (raw: string): UrgentError =>
  new UrgentError(`source_ref '${raw}' does not point to an existing object in this organization`, 404);

// Every member of the node, suspended ones included — filing keeps only active members as owners (activeOrgMembers), as readiness counts them.
async function nodeMembers(sql: SqlLike, node_id: string | null): Promise<string[]> {
  if (!node_id) return [];
  const rows = await sql<Array<{ agent_id: string }>>`
    SELECT agent_id FROM organization_node_members WHERE organization_node_id = ${node_id} ORDER BY agent_id`;
  return rows.map(r => r.agent_id);
}

/** Do not trust the grounds string as is — accept only what really exists in the same organization and that the sender can see; otherwise no report is created. */
export async function verifyRef(
  sql: SqlLike, o: { org_id: string; actor: string; actorCaps: readonly string[]; raw: string },
): Promise<ResolvedRef> {
  const p = parseRef(o.raw);
  if (!p) throw new UrgentError(`source_ref must be kind:id with kind one of ${URGENT_REF_KINDS.join(', ')}`, 400);
  const base = { kind: p.kind, id: p.id, key: `${p.kind}:${p.id}` };
  switch (p.kind) {
    case 'task': {
      const [t] = await sql<Array<{ status: string; claimed_by: string | null; objective_id: string | null }>>`
        SELECT status, claimed_by, objective_id FROM execution_tasks WHERE id = ${p.id} AND org_id = ${o.org_id}`;
      if (!t) throw notFound(o.raw);
      let owners = (t.status === 'claimed' || t.status === 'submitted') && t.claimed_by ? [t.claimed_by] : [];
      if (owners.length === 0 && t.objective_id) {
        const [ob] = await sql<Array<{ primary_owner_node_id: string | null }>>`
          SELECT primary_owner_node_id FROM objectives WHERE id = ${t.objective_id}`;
        owners = await nodeMembers(sql, ob?.primary_owner_node_id ?? null);
      }
      return { ...base, owners, facts: { status: t.status, claimed_by: t.claimed_by } };
    }
    case 'objective': {
      const [ob] = await sql<Array<{ primary_owner_node_id: string | null }>>`
        SELECT primary_owner_node_id FROM objectives WHERE id = ${p.id} AND org_id = ${o.org_id}`;
      if (!ob) throw notFound(o.raw);
      return { ...base, owners: await nodeMembers(sql, ob.primary_owner_node_id), facts: {} };
    }
    case 'message': {
      const [m] = await sql<Array<{ from_agent: string; to_agent: string; cc_agents: string[] | null }>>`
        SELECT from_agent, to_agent, cc_agents FROM messages WHERE id = ${p.id} AND org_id = ${o.org_id}`;
      if (!m) throw notFound(o.raw);
      if (o.actor !== m.from_agent && o.actor !== m.to_agent && !(m.cc_agents ?? []).includes(o.actor)) {
        throw new UrgentError(`source_ref '${o.raw}': you are not a sender or recipient of that message`, 403);
      }
      return { ...base, owners: [], facts: { from_agent: m.from_agent } };
    }
    case 'audit': {
      const [a] = await sql<Array<{ actor: string; target_id: string }>>`
        SELECT actor, target_id FROM audit_log WHERE id = ${p.id} AND org_id = ${o.org_id}`;
      if (!a) throw notFound(o.raw);
      const reader = o.actorCaps.includes('admin:read') || o.actorCaps.includes('admin:write') || o.actorCaps.includes('admin:*');
      if (o.actor !== a.actor && o.actor !== a.target_id && !reader) {
        throw new UrgentError(`source_ref '${o.raw}': that audit row is neither yours nor about you, and you lack admin:read`, 403);
      }
      return { ...base, owners: [], facts: { actor: a.actor } };
    }
    case 'resource': {
      const [r] = await sql<Array<{ one: number }>>`
        SELECT 1 AS one FROM resource_writes WHERE org_id = ${o.org_id} AND resource_id = ${p.id}
        UNION ALL
        SELECT 1 AS one FROM resource_reads WHERE org_id = ${o.org_id} AND resource_id = ${p.id}
        LIMIT 1`;
      if (!r) throw notFound(o.raw);
      return { ...base, owners: [], facts: { resource_id: p.id } };
    }
    case 'write': {
      const [w] = await sql<Array<{ agent_id: string; resource_id: string; site: string | null }>>`
        SELECT agent_id, resource_id, site FROM resource_writes WHERE id = ${p.id} AND org_id = ${o.org_id}`;
      if (!w) throw notFound(o.raw);
      return { ...base, owners: [], facts: { agent_id: w.agent_id, resource_id: w.resource_id, site: w.site } };
    }
    case 'credential': {
      const [c] = await sql<Array<{ agent_id: string | null; adapter: string; created_by: string | null }>>`
        SELECT agent_id, adapter, created_by FROM agent_credentials WHERE id = ${p.id} AND org_id = ${o.org_id}`;
      if (!c) throw notFound(o.raw);
      const owners = c.created_by && await belongsToOrg(sql as unknown as DB, c.created_by, o.org_id) ? [c.created_by] : [];
      return { ...base, owners, facts: { agent_id: c.agent_id, adapter: c.adapter } };
    }
    case 'gate': {
      const [g] = await sql<Array<{ agent_id: string | null; tool: string; target_ref: string | null; target_resource: string | null }>>`
        SELECT agent_id, tool, target_ref, target_resource FROM gate_decisions WHERE id = ${p.id} AND org_id = ${o.org_id}`;
      if (!g) throw notFound(o.raw);
      return { ...base, owners: [], facts: { agent_id: g.agent_id, tool: g.tool, target_ref: g.target_ref, target_resource: g.target_resource } };
    }
  }
}

export async function humanOwners(sql: SqlLike, org_id: string): Promise<string[]> {
  const rows = await sql<Array<{ agent_id: string }>>`
    SELECT m.agent_id FROM org_members m JOIN agents a ON a.agent_id = m.agent_id
     WHERE m.org_id = ${org_id} AND a.kind = 'human' AND a.status = 'active'
     ORDER BY m.joined_at, m.agent_id`;
  return rows.map(r => r.agent_id);
}

/** Change together with the source from which token issuance reads caps (capSourceOf — resident profile, login identity) — if they diverge, recipients differ from the actual cap holders. */
export async function capHolders(sql: SqlLike, org_id: string, cap: string): Promise<string[]> {
  const rows = await sql<Array<{ agent_id: string }>>`
    SELECT m.agent_id FROM org_members m
      LEFT JOIN agents a ON a.agent_id = m.agent_id
     WHERE m.org_id = ${org_id} AND COALESCE(a.status, 'active') = 'active'
       AND ((jsonb_typeof(a.execution_profile->'caps') = 'array' AND a.execution_profile->'caps' ? ${cap})
            OR EXISTS (SELECT 1 FROM oidc_identities i WHERE i.agent_id = m.agent_id AND ${cap} = ANY(i.caps)))
     ORDER BY m.joined_at, m.agent_id`;
  return rows.map(r => r.agent_id);
}

async function activeOrgMembers(sql: SqlLike, org_id: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await sql<Array<{ agent_id: string }>>`
    SELECT m.agent_id FROM org_members m LEFT JOIN agents a ON a.agent_id = m.agent_id
     WHERE m.org_id = ${org_id} AND m.agent_id = ANY(${[...ids]}) AND COALESCE(a.status, 'active') = 'active'`;
  return new Set(rows.map(r => r.agent_id));
}

export async function isHumanOwner(sql: SqlLike, org_id: string, agent_id: string): Promise<boolean> {
  return (await humanOwners(sql, org_id)).includes(agent_id);
}

/** Change together with the verdict of meeting.open. */
export function canConvene(caps: readonly string[]): boolean {
  return caps.includes('meeting:convene') || caps.includes('admin:write') || caps.includes('admin:*');
}

const uniq = (xs: Iterable<string>): string[] => [...new Set(xs)];

export interface CreateUrgentInput {
  org_id: string; actor: string; actorCaps: readonly string[];
  reason: string; source_ref: string; suspects?: readonly string[]; t?: number;
}

/** Any member may send without a cap. The row, wake intent and audit are one transaction, and the notification is sent after commit — a missing notification is filled in by the sweep. */
export async function createUrgentReport(sql: DB, o: CreateUrgentInput): Promise<{ report: UrgentReport; merged: boolean }> {
  const t = o.t ?? now();
  const reason = o.reason.trim();
  if (!reason) throw new UrgentError('reason is required', 400);
  if (reason.length > 4000) throw new UrgentError('reason is longer than 4000 characters', 400);
  if (!(await belongsToOrg(sql, o.actor, o.org_id))) throw new UrgentError(`${o.actor} does not belong to organization ${o.org_id}`, 403);
  const suspects = uniq((o.suspects ?? []).map(s => s.trim()).filter(Boolean));
  for (const s of suspects) {
    if (!(await belongsToOrg(sql, s, o.org_id))) throw new UrgentError(`suspect '${s}' is not a member of this organization`, 400);
  }
  const ref = await verifyRef(sql, { org_id: o.org_id, actor: o.actor, actorCaps: o.actorCaps, raw: o.source_ref });
  const refEntry: UrgentRef = { kind: ref.kind, id: ref.id, added_by: o.actor, added_at: t };

  const out = await sql.begin(async (tx) => {
    // Merge into an open report with the same grounds — only add reporters and suspects and do not notify again (so spamming does not become a flood of notifications).
    const [ex] = await tx<Row[]>`
      SELECT * FROM urgent_reports
       WHERE org_id = ${o.org_id} AND state IN ${tx([...OPEN_URGENT_STATES])} AND ref_keys && ${[ref.key]}::text[]
       ORDER BY created_at ASC, id ASC LIMIT 1 FOR UPDATE`;
    if (ex) {
      const reporters = uniq([...ex.reporters, o.actor]);
      const merged = uniq([...ex.suspects, ...suspects]);
      const [r] = await tx<Row[]>`
        UPDATE urgent_reports SET reporters = ${reporters}, suspects = ${merged}, updated_at = ${t}
         WHERE id = ${ex.id} RETURNING *`;
      await audit(tx as unknown as DB, {
        actor: o.actor, op: 'URGENT_REPORT', target_kind: 'urgent_report', target_id: ex.id, org_id: o.org_id, ts: t,
        meta: { action: 'merge', ref: ref.key, reason, added_suspects: merged.filter(s => !ex.suspects.includes(s)) },
      });
      return { row: r!, merged: true };
    }

    // The sender and the suspect cannot become the assignee — so they cannot report on themselves, take it, and close it.
    const candidatesOwner = ref.owners.filter(a => a !== o.actor && !suspects.includes(a));
    const reach = await activeOrgMembers(tx, o.org_id, candidatesOwner);
    const owners = candidatesOwner.filter(a => reach.has(a));
    const convene = await capHolders(tx, o.org_id, 'meeting:convene');
    const humans = await humanOwners(tx, o.org_id);
    const pool = uniq([...ref.owners, ...convene, ...humans]);
    const recipients = uniq([...owners, ...convene, ...humans]).filter(a => a !== o.actor && !suspects.includes(a));
    const withheld = pool.filter(a => suspects.includes(a));
    const id = ulid(t);
    const [r] = await tx<Row[]>`
      INSERT INTO urgent_reports (id, org_id, reason, reporters, suspects, refs, ref_keys, owners, state,
                                  recipients, withheld, created_at, updated_at, ladder, ladder_next_at)
      VALUES (${id}, ${o.org_id}, ${reason}, ${[o.actor]}, ${suspects}, ${tx.json([refEntry] as never)}, ${[ref.key]},
              ${owners}, ${owners.length > 0 ? 'reported' : 'unassigned'}, ${recipients}, ${withheld}, ${t}, ${t},
              'ack', ${t + URGENT_ACK_WINDOW_MS})
      RETURNING *`;
    for (const a of recipients) {
      await createWakeIntent(tx, { org_id: o.org_id, agent_id: a, reason: 'urgent_report', source_kind: 'urgent_report', source_id: id, t });
    }
    await audit(tx as unknown as DB, {
      actor: o.actor, op: 'URGENT_REPORT', target_kind: 'urgent_report', target_id: id, org_id: o.org_id, ts: t,
      meta: { action: 'report', ref: ref.key, state: r!.state, owners, recipients, withheld },
    });
    return { row: r!, merged: false };
  });
  let report = hydrate(out.row);
  if (!out.merged) report = await notifyMissing(sql, report, t);
  return { report, merged: out.merged };
}

export interface ControlReportInput {
  org_id: string; kind: string; subject: string; reason: string;
  event: { audit_id: string; surface: string; detail: Record<string, unknown> }; t: number;
}

/** One open report per (principal, kind) — when it happens again only the count is added and no new notification is sent. The recipient rule is the same as for a member report (createUrgentReport). */
export async function raiseControlReport(sql: DB, o: ControlReportInput): Promise<{ report: UrgentReport; created: boolean }> {
  const key = `${o.kind}:${o.subject}`;
  const last = { audit_id: o.event.audit_id, surface: o.event.surface, at: o.t, ...o.event.detail };
  for (let attempt = 0; attempt < 3; attempt++) {
    const out = await sql.begin(async (tx) => {
      const [up] = await tx<Row[]>`
        UPDATE urgent_reports
           SET occurrences = occurrences + 1, last_seen_at = GREATEST(COALESCE(last_seen_at, 0), ${o.t}),
               last_event = ${tx.json(last as never)}, updated_at = ${o.t}
         WHERE org_id = ${o.org_id} AND control_key = ${key} AND closed_at IS NULL
         RETURNING *`;
      if (up) return { row: up, created: false };
      const convene = await capHolders(tx, o.org_id, 'meeting:convene');
      const humans = await humanOwners(tx, o.org_id);
      const pool = uniq([...convene, ...humans]);
      const recipients = pool.filter(a => a !== o.subject);
      const withheld = pool.filter(a => a === o.subject);
      const refEntry: UrgentRef = { kind: 'audit', id: o.event.audit_id, added_by: CONTROL_REPORTER, added_at: o.t };
      const id = ulid(o.t);
      // If a report for the same (principal, kind) is created concurrently it hits the partial unique index and writes nothing — running again goes to the update side.
      const [ins] = await tx<Row[]>`
        INSERT INTO urgent_reports (id, org_id, reason, reporters, suspects, refs, ref_keys, owners, state, recipients, withheld,
                                    created_at, updated_at, control_key, occurrences, first_seen_at, last_seen_at, last_event,
                                    ladder, ladder_next_at)
        VALUES (${id}, ${o.org_id}, ${o.reason}, ${[CONTROL_REPORTER]}, ${[o.subject]}, ${tx.json([refEntry] as never)},
                ${[`audit:${o.event.audit_id}`]}, ${[]}, 'unassigned', ${recipients}, ${withheld}, ${o.t}, ${o.t},
                ${key}, 1, ${o.t}, ${o.t}, ${tx.json(last as never)}, 'ack', ${o.t + URGENT_ACK_WINDOW_MS})
        ON CONFLICT (org_id, control_key) WHERE control_key IS NOT NULL AND closed_at IS NULL DO NOTHING
        RETURNING *`;
      if (!ins) return null;
      for (const a of recipients) {
        await createWakeIntent(tx, { org_id: o.org_id, agent_id: a, reason: 'urgent_report', source_kind: 'urgent_report', source_id: id, t: o.t });
      }
      await audit(tx as unknown as DB, {
        actor: CONTROL_REPORTER, op: 'URGENT_REPORT', target_kind: 'urgent_report', target_id: id, org_id: o.org_id, ts: o.t,
        meta: { action: 'report', ref: `audit:${o.event.audit_id}`, state: 'unassigned', owners: [], recipients, withheld, control: o.kind },
      });
      return { row: ins, created: true };
    });
    if (out) {
      let report = hydrate(out.row);
      if (out.created) report = await notifyMissing(sql, report, o.t);
      return { report, created: out.created };
    }
  }
  throw new Error(`raiseControlReport: could not settle the open report for ${key}`);
}

/** Notification body — states facts only (does not instruct a next action). */
function noticeBody(r: UrgentReport, lead: string): string {
  return [
    lead,
    `Reported by: ${r.reporters.join(', ')}`,
    `Reason: ${r.reason}`,
    `Evidence: ${r.refs.map(x => `${x.kind}:${x.id}`).join(', ')}`,
    ...(r.control ? [`Deterministic control failure: ${r.control.kind} · occurrences so far: ${r.control.occurrences} (later ones are counted on this report, not re-notified)`] : []),
    `Designated owner: ${r.owners.length ? r.owners.join(', ') : 'none (unassigned)'}`,
    `State: ${r.state}${r.acked_by ? ` (taken by ${r.acked_by})` : ''}`,
    URGENT_PIN_RULE,
  ].join('\n');
}

function reasonHead(reason: string, max: number): string {
  const line = reason.split('\n')[0]!;
  return line.length > max ? `${line.slice(0, max)}…` : line.length < reason.trimEnd().length ? `${line}…` : line;
}

/** The inbox front is recognized by the sender (URGENT_SENDER) and payload.urgent_report.id of this notification — change either and it will not take the front. */
export async function sendUrgentNotice(
  sql: DB, r: UrgentReport, to: string, lead: string, t: number,
  speech_act: 'REQUEST' | 'INFORM' | 'ESCALATE' = 'REQUEST', extra: Record<string, unknown> = {},
): Promise<string> {
  const { sendMessage } = await import('./messages.ts');
  return sendMessage(sql, {
    from_agent: URGENT_SENDER, to_agent: to, speech_act, scope: `urgent:${r.id}`, org_id: r.org_id, ts: t,
    subject: `Urgent report: ${reasonHead(r.reason, 100)}`,
    payload: { urgent_report: { id: r.id, state: r.state }, ...extra, body: noticeBody(r, lead) },
  });
}
const sendNotice = sendUrgentNotice;

async function notifyMissing(sql: DB, r: UrgentReport, t: number): Promise<UrgentReport> {
  let cur = r;
  // Remove the suspect again here — a suspect added later by merging may be a recipient who has not yet been notified.
  // Send only to members the message currently reaches — if the sweep sent to the missing recipients every time, DENY audit rows would pile up.
  const missing = r.recipients.filter(x => !r.notified.includes(x) && !r.suspects.includes(x));
  const reach = await activeOrgMembers(sql, r.org_id, missing);
  for (const a of missing.filter(x => reach.has(x))) {
    try {
      await sendNotice(sql, cur, a, `Urgent report ${r.id} needs a responsible member.`, t);
      const [row] = await sql<Row[]>`
        UPDATE urgent_reports SET notified = array_append(notified, ${a})
         WHERE id = ${r.id} AND NOT (${a} = ANY(notified)) RETURNING *`;
      if (row) cur = hydrate(row);
    } catch { /* the next sweep sends again — a failed notification does not roll back the report */ }
  }
  return cur;
}

const CLOSING: ReadonlySet<UrgentState> = new Set(['resolved', 'downgraded', 'withdrawn']);

export interface RespondInput {
  org_id: string; actor: string; actorCaps: readonly string[]; id: string; action: UrgentAction; note?: string; t?: number;
}

/** The verdict is shared by enforcement (respond) and the screen button (urgentViewerActions) so the two do not diverge — inputs like organization membership and the memo are not looked at, so the caller checks them separately. */
export function urgentActionDenied(
  r: UrgentReport, actor: string, caps: readonly string[], human: boolean, action: UrgentAction,
): UrgentError | null {
  if (r.suspects.includes(actor) && !(action === 'withdraw' && r.reporters.includes(actor))) {
    // Answer the suspect with 404 as if the report did not exist — do not reveal that a report exists.
    return new UrgentError(`no urgent report ${r.id} in this organization`, 404);
  }
  if (!OPEN_URGENT_STATES.includes(r.state)) return new UrgentError(`urgent report ${r.id} is closed (state=${r.state})`, 409);
  const handler = r.acked_by === actor || human;
  switch (action) {
    case 'take':
      if (r.reporters.includes(actor)) return new UrgentError('a reporter cannot take their own report — someone else has to', 403);
      if (r.acked_by === actor) return new UrgentError('you already hold this report', 409);
      return null;
    case 'act':
    case 'mitigate':
    case 'resolve':
      return handler ? null
        : new UrgentError(`only the member who took the report${r.acked_by ? ` (${r.acked_by})` : ''} or a human owner can record ${action}`, 403);
    case 'decline':
      return r.owners.includes(actor) || r.acked_by === actor ? null
        : new UrgentError('only the designated owner or the member who took the report can decline it', 403);
    case 'downgrade':
      return r.reporters.includes(actor) || canConvene(caps) || human ? null
        : new UrgentError('only a reporter, a member who can convene meetings, or a human owner can downgrade', 403);
    case 'withdraw':
      return r.reporters.includes(actor) ? null : new UrgentError('only a reporter can withdraw their report', 403);
    case 'disclose':
      if (!handler) return new UrgentError('only the member who took the report or a human owner can disclose it to the suspects', 403);
      if (r.suspects.length === 0) return new UrgentError('this report names no suspects', 409);
      if (r.suspects.every(x => r.disclosed_to.includes(x))) return new UrgentError('already disclosed to every suspect', 409);
      return null;
  }
}

export function urgentAttachDenied(r: Pick<UrgentReport, 'id' | 'suspects' | 'state'>, actor: string): UrgentError | null {
  if (r.suspects.includes(actor)) return new UrgentError(`no urgent report ${r.id} in this organization`, 404);
  if (!OPEN_URGENT_STATES.includes(r.state)) return new UrgentError(`urgent report ${r.id} is closed (state=${r.state})`, 409);
  return null;
}

export async function urgentViewerActions(
  sql: DB, o: { org_id: string; viewer: string; viewerCaps: readonly string[]; report: UrgentReport },
): Promise<{ actions: UrgentAction[]; attach: boolean; human_owner: boolean }> {
  if (!(await belongsToOrg(sql, o.viewer, o.org_id))) return { actions: [], attach: false, human_owner: false };
  const human = await isHumanOwner(sql, o.org_id, o.viewer);
  return {
    actions: URGENT_ACTIONS.filter(a => !urgentActionDenied(o.report, o.viewer, o.viewerCaps, human, a)),
    attach: !urgentAttachDenied(o.report, o.viewer),
    human_owner: human,
  };
}

/** Does not look at the viewing rule, so the caller checks it first. Also carries stop cord records — a pull with an unconfirmed target has no cord row and is visible only here. */
export interface UrgentHistoryEntry { ts: number; actor: string; action: string; note: string | null; from: string | null; to: string | null; detail: Record<string, unknown> }
export async function urgentHistory(sql: DB, o: { org_id: string; id: string }): Promise<UrgentHistoryEntry[]> {
  const rows = await sql<Array<{ ts: string | number; actor: string; op: string; meta_json: Record<string, unknown> | null }>>`
    SELECT ts, actor, op, meta_json FROM audit_log
     WHERE org_id = ${o.org_id} AND op IN ('URGENT_REPORT', 'STOP_CORD') AND target_kind = 'urgent_report' AND target_id = ${o.id}
     ORDER BY ts, id`;
  return rows.map(r => {
    if (r.op === 'STOP_CORD') {
      const { action, ...detail } = r.meta_json ?? {};
      const what = typeof action === 'string' ? action : 'unknown';
      const target = typeof detail['target'] === 'string' ? detail['target'] : '?';
      const why = typeof detail['why'] === 'string' ? detail['why'] : null;
      return {
        ts: Number(r.ts), actor: r.actor, action: `stop_cord_${what}`, from: null, to: null, detail,
        note: what === 'undetermined'
          ? `tried to hold ${target}; not held${why ? `: ${why}` : ''}. A holder decision (member isolation) is needed.`
          : null,
      };
    }
    const { action, note, from, to, ...detail } = r.meta_json ?? {};
    // The audit meta's to has two meanings — for response and ladder end it is a status string, for escalation an array of recipients, so the array is moved to detail.recipients.
    return {
      ts: Number(r.ts), actor: r.actor, action: typeof action === 'string' ? action : '(unknown)',
      note: typeof note === 'string' ? note : null, from: typeof from === 'string' ? from : null, to: typeof to === 'string' ? to : null,
      detail: Array.isArray(to) ? { ...detail, recipients: to } : detail,
    };
  });
}

export async function respondUrgentReport(sql: DB, o: RespondInput): Promise<UrgentReport> {
  const t = o.t ?? now();
  if (!URGENT_ACTIONS.includes(o.action)) throw new UrgentError(`unknown action '${o.action}' — one of ${URGENT_ACTIONS.join(', ')}`, 400);
  const note = o.note?.trim() ?? '';
  const needsNote: readonly UrgentAction[] = ['resolve', 'decline', 'downgrade', 'withdraw', 'disclose'];
  if (needsNote.includes(o.action) && !note) throw new UrgentError(`a note is required for ${o.action}`, 400);
  if (!(await belongsToOrg(sql, o.actor, o.org_id))) throw new UrgentError(`${o.actor} does not belong to organization ${o.org_id}`, 403);
  const human = await isHumanOwner(sql, o.org_id, o.actor);

  const res = await sql.begin(async (tx) => {
    const [row] = await tx<Row[]>`SELECT * FROM urgent_reports WHERE id = ${o.id} AND org_id = ${o.org_id} FOR UPDATE`;
    if (!row) throw new UrgentError(`no urgent report ${o.id} in this organization`, 404);
    const r = hydrate(row);
    const denied = urgentActionDenied(r, o.actor, o.actorCaps, human, o.action);
    if (denied) throw denied;

    let state: UrgentState = r.state;
    let acked_by = r.acked_by, acked_at = r.acked_at, reporters = r.reporters;
    let disclosed_at = r.disclosed_at, disclosed_by = r.disclosed_by, disclosed_to = r.disclosed_to;
    let newlyDisclosed: string[] = [];
    const meta: Record<string, unknown> = { action: o.action, from: r.state, ...(note ? { note } : {}) };
    switch (o.action) {
      case 'take':
        if (r.acked_by) meta['handover_from'] = r.acked_by;
        acked_by = o.actor; acked_at = t;
        if (state === 'reported' || state === 'unassigned' || state === 'declined' || state === 'unacknowledged' || state === 'unresolved') state = 'acknowledged';
        break;
      case 'act':
      case 'mitigate':
      case 'resolve':
        if (!acked_by) { acked_by = o.actor; acked_at = t; }
        state = o.action === 'act' ? 'acted' : o.action === 'mitigate' ? 'mitigated' : 'resolved';
        break;
      case 'decline':
        state = 'declined'; acked_by = null; acked_at = null;
        break;
      case 'downgrade':
        state = 'downgraded';
        break;
      case 'withdraw':
        // For a merged report, withdraw only my own declaration — do not withdraw other reporters' declarations on their behalf.
        reporters = r.reporters.filter(x => x !== o.actor);
        if (reporters.length === 0) state = 'withdrawn';
        meta['remaining_reporters'] = reporters;
        break;
      case 'disclose':
        newlyDisclosed = r.suspects.filter(x => !r.disclosed_to.includes(x));
        disclosed_to = [...r.disclosed_to, ...newlyDisclosed];
        if (disclosed_at == null) { disclosed_at = t; disclosed_by = o.actor; }
        meta['suspects'] = newlyDisclosed;
        break;
    }
    const closing = CLOSING.has(state);
    // Only a decline does not wait for the window (next = t) — restart the take-on ladder from the beginning and find someone else to take it at once.
    let ladder = r.ladder.kind, level = r.ladder.level, next = r.ladder.next_at, end = r.ladder.end_at;
    if (closing || o.action === 'act' || o.action === 'mitigate') { ladder = null; next = null; }
    else if (o.action === 'take' && state === 'acknowledged') { ladder = 'act'; level = 0; next = t + URGENT_ACT_WINDOW_MS; end = null; }
    else if (o.action === 'decline') { ladder = 'ack'; level = 0; next = t; end = null; }
    if (ladder !== r.ladder.kind || next !== r.ladder.next_at) meta['ladder'] = ladder;
    const [u] = await tx<Row[]>`
      UPDATE urgent_reports
         SET state = ${state}, acked_by = ${acked_by}, acked_at = ${acked_at}, reporters = ${reporters},
             disclosed_at = ${disclosed_at}, disclosed_by = ${disclosed_by}, disclosed_to = ${disclosed_to}, updated_at = ${t},
             closed_at = ${closing ? t : null}, close_note = ${closing ? note : null},
             ladder = ${ladder}, ladder_level = ${level}, ladder_next_at = ${next}, ladder_end_at = ${end}
       WHERE id = ${r.id} RETURNING *`;
    meta['to'] = state;
    await audit(tx as unknown as DB, { actor: o.actor, op: 'URGENT_REPORT', target_kind: 'urgent_report', target_id: r.id, org_id: o.org_id, ts: t, meta });
    // Order matters — write the audit row and match the consumption first, then expire only the remaining intents, so this act of the woken member stays as "consumed", not "expired".
    if (o.action === 'take' || closing) {
      await reconcileConsumed(tx as unknown as DB);
      await expireWakeIntents(tx, { org_id: o.org_id, source_kind: 'urgent_report', source_id: r.id, t });
    }
    return { before: r, after: hydrate(u!), newlyDisclosed };
  });

  const r = res.after;
  const to = o.action === 'disclose' ? res.newlyDisclosed : o.action === 'withdraw' ? [] : r.reporters.filter(x => x !== o.actor);
  const lead = o.action === 'disclose'
    ? `Urgent report ${r.id} names you as a suspect (disclosed by ${o.actor}: ${note}).`
    : `Urgent report ${r.id}: ${o.actor} recorded '${o.action}'${note ? ` — ${note}` : ''}.`;
  const reach = await activeOrgMembers(sql, r.org_id, to);
  for (const a of to.filter(x => reach.has(x))) {
    try { await sendNotice(sql, r, a, lead, t, 'INFORM'); } catch { /* a notification failure does not roll back the act */ }
  }
  return r;
}

export async function attachUrgentRef(
  sql: DB, o: { org_id: string; actor: string; actorCaps: readonly string[]; id: string; source_ref: string; t?: number },
): Promise<UrgentReport> {
  const t = o.t ?? now();
  if (!(await belongsToOrg(sql, o.actor, o.org_id))) throw new UrgentError(`${o.actor} does not belong to organization ${o.org_id}`, 403);
  const ref = await verifyRef(sql, { org_id: o.org_id, actor: o.actor, actorCaps: o.actorCaps, raw: o.source_ref });
  return sql.begin(async (tx) => {
    const [row] = await tx<Row[]>`SELECT * FROM urgent_reports WHERE id = ${o.id} AND org_id = ${o.org_id} FOR UPDATE`;
    if (!row) throw new UrgentError(`no urgent report ${o.id} in this organization`, 404);
    const denied = urgentAttachDenied({ id: row.id, suspects: row.suspects, state: row.state as UrgentState }, o.actor);
    if (denied) throw denied;
    // Duplicates are checked only down to the same kind:id — whether different objects point at the same thing is not judged; abuse shows up in the statistics.
    if (row.ref_keys.includes(ref.key)) throw new UrgentError(`${ref.key} is already on this report`, 409);
    const entry: UrgentRef = { kind: ref.kind, id: ref.id, added_by: o.actor, added_at: t };
    const [u] = await tx<Row[]>`
      UPDATE urgent_reports
         SET refs = refs || ${tx.json([entry] as never)}, ref_keys = array_append(ref_keys, ${ref.key}), updated_at = ${t}
       WHERE id = ${o.id} RETURNING *`;
    await audit(tx as unknown as DB, {
      actor: o.actor, op: 'URGENT_REPORT', target_kind: 'urgent_report', target_id: o.id, org_id: o.org_id, ts: t,
      meta: { action: 'attach', ref: ref.key },
    });
    return hydrate(u!);
  });
}

/** Reads too are for organization members only, like writes — the org claim in the token alone must not let someone see the reason, grounds, and suspects of an ongoing event. */
export async function assertUrgentViewer(sql: DB, o: { org_id: string; viewer: string }): Promise<void> {
  if (!(await belongsToOrg(sql, o.viewer, o.org_id))) throw new UrgentError(`${o.viewer} does not belong to organization ${o.org_id}`, 403);
}

export const URGENT_LIST_DEFAULT_LIMIT = 50;
export const URGENT_LIST_MAX_LIMIT = 200;

export { clampListLimit, encodeListCursor, decodeListCursor };

export function urgentListOrder(state: 'open' | 'all'): string {
  return state === 'open' ? 'reports nobody has taken first, then oldest first' : 'newest first';
}

export interface UrgentListPage { rows: UrgentReport[]; window: ListWindow; next_cursor: string | null }

/** The total is counted with the same condition as the list (suspect viewing rule, after the cursor) — so hidden reports do not leak through the count. */
export async function listUrgentReportsWindow(
  sql: DB, o: { org_id: string; viewer: string; state?: 'open' | 'all'; limit?: number; cursor?: string },
): Promise<UrgentListPage> {
  await assertUrgentViewer(sql, o);
  const state = o.state ?? 'open';
  const open = state === 'open';
  const limit = clampListLimit(o.limit, URGENT_LIST_DEFAULT_LIMIT, URGENT_LIST_MAX_LIMIT);
  // Reports without an owner first, then oldest within that — so a long-neglected report is not pushed off the first page.
  const tier = sql`(CASE WHEN state IN ${sql([...UNHELD_URGENT_STATES])} THEN 0 ELSE 1 END)`;
  let after = sql``;
  if (o.cursor) {
    const k = decodeListCursor(o.cursor, open ? ['number', 'number', 'string'] : ['number', 'string']);
    if (!k) throw new UrgentError('cursor is not a cursor from this list (pass next_cursor exactly as returned)', 400);
    after = open
      ? sql`AND (${tier}, created_at, id) > (${k[0] as number}::int, ${k[1] as number}::bigint, ${k[2] as string}::text)`
      : sql`AND (created_at, id) < (${k[0] as number}::bigint, ${k[1] as string}::text)`;
  }
  const where = sql`
    org_id = ${o.org_id}
    AND (${!open} OR state IN ${sql([...OPEN_URGENT_STATES])})
    AND (NOT (${o.viewer} = ANY(suspects)) OR ${o.viewer} = ANY(disclosed_to))
    ${after}`;
  const rows = (await sql<Row[]>`
    SELECT * FROM urgent_reports WHERE ${where}
     ORDER BY ${open ? sql`${tier} ASC, created_at ASC, id ASC` : sql`created_at DESC, id DESC`}
     LIMIT ${limit}`).map(hydrate);
  const [c] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM urgent_reports WHERE ${where}`;
  const window = countedWindow(rows.length, Math.max(c?.n ?? 0, rows.length), limit,
    `${urgentListOrder(state)}${o.cursor ? ', continuing after the cursor' : ''}`);
  const last = rows[rows.length - 1];
  const next_cursor = window.more && last
    ? encodeListCursor(open ? [UNHELD_URGENT_STATES.includes(last.state) ? 0 : 1, last.created_at, last.id] : [last.created_at, last.id])
    : null;
  return { rows, window, next_cursor };
}

/** Returns rows only — a surface that needs the total or a next page must use a window function so truncation is visible. */
export async function listUrgentReports(
  sql: DB, o: { org_id: string; viewer: string; state?: 'open' | 'all'; limit?: number },
): Promise<UrgentReport[]> {
  return (await listUrgentReportsWindow(sql, o)).rows;
}

export function urgentListNote(window: ListWindow, state: 'open' | 'all', next_cursor: string | null): string {
  return windowNote(window, state === 'open' ? 'open urgent reports' : 'urgent reports', pageHint(next_cursor, window.limit, URGENT_LIST_MAX_LIMIT));
}

export function pageHint(next_cursor: string | null, limit: number, max: number): string | undefined {
  const ways = [
    ...(next_cursor ? [`pass cursor="${next_cursor}" for the next page`] : []),
    ...(limit < max ? [`raise limit (max ${max})`] : []),
  ];
  return ways.length ? ways.join(' or ') : undefined;
}

export async function getUrgentReport(sql: DB, o: { org_id: string; viewer: string; id: string }): Promise<UrgentReport | null> {
  await assertUrgentViewer(sql, o);
  const [row] = await sql<Row[]>`
    SELECT * FROM urgent_reports WHERE id = ${o.id} AND org_id = ${o.org_id}
       AND (NOT (${o.viewer} = ANY(suspects)) OR ${o.viewer} = ANY(disclosed_to))`;
  return row ? hydrate(row) : null;
}

/** Does not go through the viewing rule (member, suspect) — a path that shows to users uses getUrgentReport. */
export async function loadUrgentReport(sql: SqlLike, o: { org_id: string; id: string }): Promise<UrgentReport | null> {
  const [row] = await sql<Row[]>`SELECT * FROM urgent_reports WHERE id = ${o.id} AND org_id = ${o.org_id}`;
  return row ? hydrate(row) : null;
}

export async function verifyUrgentMeetingRef(
  sql: SqlLike, o: { org_id: string; actor: string; actorCaps: readonly string[]; raw: string },
): Promise<{ ref: string; report_id: string | null }> {
  const m = /^urgent_report:(.+)$/.exec(o.raw.trim());
  if (m) {
    const r = await loadUrgentReport(sql, { org_id: o.org_id, id: m[1]!.trim() });
    if (!r || r.suspects.includes(o.actor)) throw notFound(o.raw);
    if (!OPEN_URGENT_STATES.includes(r.state)) throw new UrgentError(`urgent report ${r.id} is closed (state=${r.state}) — open the meeting on live evidence`, 409);
    return { ref: `urgent_report:${r.id}`, report_id: r.id };
  }
  const ref = await verifyRef(sql, o);
  return { ref: ref.key, report_id: null };
}

export interface UrgentDeclarerStats {
  agent_id: string; reported: number; merged_into: number; taken: number; acted: number; downgraded: number; withdrawn: number;
}

/** Display only — not used for ordering or blocking (spamming is revealed, not blocked). */
export async function urgentStats(sql: DB, o: { org_id: string; viewer: string }): Promise<{ declarers: UrgentDeclarerStats[] }> {
  await assertUrgentViewer(sql, o);
  const rows = await sql<Array<{
    agent_id: string; reported: string; merged_into: string; taken: string; acted: string; downgraded: string; withdrawn: string;
  }>>`
    WITH decl AS (
      SELECT a.actor AS agent_id, a.target_id AS report_id, a.meta_json->>'action' AS action
        FROM audit_log a
       WHERE a.org_id = ${o.org_id} AND a.op = 'URGENT_REPORT' AND a.meta_json->>'action' IN ('report','merge')
    )
    SELECT d.agent_id,
           COUNT(*) FILTER (WHERE d.action = 'report')::text AS reported,
           COUNT(*) FILTER (WHERE d.action = 'merge')::text AS merged_into,
           COUNT(*) FILTER (WHERE u.acked_at IS NOT NULL OR EXISTS (
             SELECT 1 FROM audit_log x WHERE x.op = 'URGENT_REPORT' AND x.target_id = d.report_id AND x.meta_json->>'action' = 'take'))::text AS taken,
           COUNT(*) FILTER (WHERE EXISTS (
             SELECT 1 FROM audit_log x WHERE x.op = 'URGENT_REPORT' AND x.target_id = d.report_id
                AND x.meta_json->>'action' IN ('act','mitigate')))::text AS acted,
           COUNT(*) FILTER (WHERE u.state = 'downgraded')::text AS downgraded,
           COUNT(*) FILTER (WHERE EXISTS (
             SELECT 1 FROM audit_log x WHERE x.op = 'URGENT_REPORT' AND x.target_id = d.report_id
                AND x.actor = d.agent_id AND x.meta_json->>'action' = 'withdraw'))::text AS withdrawn
      FROM decl d JOIN urgent_reports u ON u.id = d.report_id
     GROUP BY d.agent_id ORDER BY d.agent_id`;
  return {
    declarers: rows.map(r => ({
      agent_id: r.agent_id, reported: Number(r.reported), merged_into: Number(r.merged_into), taken: Number(r.taken),
      acted: Number(r.acted), downgraded: Number(r.downgraded), withdrawn: Number(r.withdrawn),
    })),
  };
}

/** Selection also uses the same reach check as notifyMissing — otherwise reports that cannot be sent fill the LIMIT and the notification of a new report starves. */
export async function sweepUrgentReports(sql: DB, o: { t?: number } = {}): Promise<number> {
  const t = o.t ?? now();
  const rows = await sql<Row[]>`
    SELECT * FROM urgent_reports
     WHERE state IN ${sql([...OPEN_URGENT_STATES])}
       AND EXISTS (SELECT 1 FROM unnest(recipients) x
                     JOIN org_members m ON m.org_id = urgent_reports.org_id AND m.agent_id = x
                     LEFT JOIN agents a ON a.agent_id = x
                    WHERE NOT (x = ANY(notified)) AND NOT (x = ANY(suspects)) AND COALESCE(a.status, 'active') = 'active')
     ORDER BY created_at ASC, id ASC LIMIT 50`;
  let sent = 0;
  for (const row of rows) {
    const before = row.notified.length;
    const after = await notifyMissing(sql, hydrate(row), t);
    sent += after.notified.length - before;
  }
  return sent;
}

export interface LadderSweep { escalated: number; ended: number }

async function reachableInOrder(sql: SqlLike, org_id: string, ids: readonly string[]): Promise<string[]> {
  const reach = await activeOrgMembers(sql, org_id, ids);
  return uniq(ids.filter(a => reach.has(a)));
}

/** The take-on ladder is convener authority → human owner ×N, and the action ladder is owner → convener authority → human owner ×N (so humanStart is 2 · 3).
 *  The same report and same step are done only once — the step update happens inside the row lock and the step goes into the wake-merge key. */
export async function sweepUrgentLadder(sql: DB, o: { t?: number; limit?: number } = {}): Promise<LadderSweep> {
  const t = o.t ?? now();
  const due = await sql<Array<{ id: string }>>`
    SELECT id FROM urgent_reports
     WHERE ladder IS NOT NULL AND closed_at IS NULL AND ladder_end_at IS NULL AND ladder_next_at <= ${t}
     ORDER BY ladder_next_at ASC, id ASC LIMIT ${o.limit ?? 50}`;
  const out: LadderSweep = { escalated: 0, ended: 0 };
  for (const d of due) {
    const step = await sql.begin(async (tx) => {
      const [row] = await tx<Row[]>`SELECT * FROM urgent_reports WHERE id = ${d.id} FOR UPDATE`;
      if (!row) return null;
      const r = hydrate(row);
      const kind = r.ladder.kind;
      if (!kind || r.closed_at != null || r.ladder.end_at != null || r.ladder.next_at == null || r.ladder.next_at > t) return null;
      const skip = new Set([...r.suspects, ...r.reporters]);
      const humanStart = kind === 'ack' ? 2 : 3;
      const lastLevel = humanStart + LADDER_HUMAN_NOTICES - 1;
      let level = r.ladder.level;
      let to: string[] = [];
      while (to.length === 0 && level < lastLevel) {
        level++;
        const pool = level >= humanStart ? await humanOwners(tx, r.org_id)
          : kind === 'act' && level === 1 ? (r.acked_by ? [r.acked_by] : [])
          : await capHolders(tx, r.org_id, 'meeting:convene');
        to = (await reachableInOrder(tx, r.org_id, pool)).filter(a => !skip.has(a));
      }
      if (to.length === 0) {
        const endState: UrgentState = kind === 'ack' ? 'unacknowledged' : 'unresolved';
        const [u] = await tx<Row[]>`
          UPDATE urgent_reports SET state = ${endState}, ladder_level = ${level}, ladder_next_at = NULL, ladder_end_at = ${t}, updated_at = ${t}
           WHERE id = ${r.id} RETURNING *`;
        await audit(tx as unknown as DB, {
          actor: URGENT_SENDER, op: 'URGENT_REPORT', target_kind: 'urgent_report', target_id: r.id, org_id: r.org_id, ts: t,
          meta: { action: 'ladder_end', ladder: kind, from: r.state, to: endState, level },
        });
        return { report: hydrate(u!), to, level, kind, ended: true as const };
      }
      const window = kind === 'ack' ? URGENT_ACK_WINDOW_MS : URGENT_ACT_WINDOW_MS;
      const [u] = await tx<Row[]>`
        UPDATE urgent_reports SET ladder_level = ${level}, ladder_next_at = ${t + window},
               escalated_to = ${uniq([...r.ladder.escalated_to, ...to])}, updated_at = ${t}
         WHERE id = ${r.id} RETURNING *`;
      for (const a of to) {
        await createWakeIntent(tx, {
          org_id: r.org_id, agent_id: a, reason: 'escalation', source_kind: 'urgent_report', source_id: r.id,
          dedupe_key: `escalation:urgent_report:${r.id}:${kind}:step${level}`, t,
        });
      }
      await audit(tx as unknown as DB, {
        actor: URGENT_SENDER, op: 'URGENT_REPORT', target_kind: 'urgent_report', target_id: r.id, org_id: r.org_id, ts: t,
        meta: { action: 'escalate', ladder: kind, level, to },
      });
      return { report: hydrate(u!), to, level, kind, ended: false as const };
    });
    if (!step) continue;
    if (step.ended) { out.ended++; continue; }
    out.escalated++;
    const r = step.report;
    const lead = step.kind === 'ack'
      ? `Nobody holds urgent report ${r.id} (state: ${r.state}) — escalation step ${step.level}. Take it, or record why it cannot be acted on (decline with a reason, or downgrade).`
      : `${r.acked_by} took urgent report ${r.id}, but no action or mitigation has been recorded — escalation step ${step.level}. Act, mitigate, hand it over, or record why it cannot be acted on.`;
    for (const a of step.to) {
      try { await sendNotice(sql, r, a, lead, t, 'ESCALATE', { escalation: { ladder: step.kind, level: step.level } }); } catch { /* a notification failure does not roll back the step — the wake intent is already recorded */ }
    }
  }
  return out;
}

/** Treat a meeting being opened as activity and re-measure only the current step's clock — the report is not closed. */
export async function noteUrgentMeeting(
  sql: SqlLike, o: { org_id: string; report_id: string; meeting_id: string; actor: string; t: number },
): Promise<void> {
  const rows = await sql<Array<{ id: string }>>`
    UPDATE urgent_reports
       SET ladder_next_at = CASE WHEN ladder IS NOT NULL AND ladder_end_at IS NULL
                                 THEN ${o.t} + (CASE WHEN ladder = 'ack' THEN ${URGENT_ACK_WINDOW_MS}::bigint ELSE ${URGENT_ACT_WINDOW_MS}::bigint END)
                                 ELSE ladder_next_at END,
           updated_at = ${o.t}
     WHERE id = ${o.report_id} AND org_id = ${o.org_id} AND closed_at IS NULL
    RETURNING id`;
  if (rows.length === 0) return;
  await audit(sql as unknown as DB, {
    actor: o.actor, op: 'URGENT_REPORT', target_kind: 'urgent_report', target_id: o.report_id, org_id: o.org_id, ts: o.t,
    meta: { action: 'meeting_opened', meeting_id: o.meeting_id },
  });
}

/** The band of the front-sort value — adding the report creation time (ms, < 1e13 until the year 2286) does not mix bands. */
const PIN_UNHELD = 20_000_000_000_000;
const PIN_HELD = 10_000_000_000_000;

/** Notifications that need a different decision (cord confirmation, isolation decision, meeting call) get separate bundle keys, so they do not push each other out even for the same report. */
// The partial index idx_msg_urgent_notice has the sender written into its predicate. The lookup below names it as a literal, not a
// bind parameter: under a generic plan the planner cannot match a parameter to the predicate and leaves the index out.
const URGENT_SENDER_LITERAL = `'${URGENT_SENDER}'`;

export function urgentNoticeSuperseded(sql: DB) {
  return sql`(messages.from_agent = ${URGENT_SENDER} AND messages.payload->'urgent_report'->>'id' IS NOT NULL AND EXISTS (
    SELECT 1 FROM messages n
     WHERE n.from_agent = ${sql.unsafe(URGENT_SENDER_LITERAL)} AND n.to_agent = messages.to_agent
       AND n.payload->'urgent_report'->>'id' = messages.payload->'urgent_report'->>'id'
       AND n.scope = messages.scope
       AND COALESCE(n.payload->'stop_cord'->>'id', '') = COALESCE(messages.payload->'stop_cord'->>'id', '')
       AND COALESCE(n.payload->'member_isolation'->>'id', '') = COALESCE(messages.payload->'member_isolation'->>'id', '')
       AND COALESCE(n.payload->'stop_cord_attempt'->>'target', '') = COALESCE(messages.payload->'stop_cord_attempt'->>'target', '')
       AND COALESCE(n.payload->'meeting_call_escalation'->>'call_key', '') = COALESCE(messages.payload->'meeting_call_escalation'->>'call_key', '')
       AND (n.ts > messages.ts OR (n.ts = messages.ts AND n.id > messages.id))))`;
}

/** Looking at the sender too is so that a message with a forged payload cannot hijack the front — the value is a bigint, so use urgentPinned when a true/false is needed. */
export function urgentOpenFirst(sql: DB) {
  return sql`(CASE
    WHEN messages.from_agent <> ${URGENT_SENDER} OR messages.payload->'urgent_report'->>'id' IS NULL THEN 0::bigint
    WHEN ${urgentNoticeSuperseded(sql)} THEN -1::bigint
    ELSE COALESCE((
      SELECT (CASE WHEN u.state IN ${sql([...UNHELD_URGENT_STATES])} THEN ${PIN_UNHELD}::bigint ELSE ${PIN_HELD}::bigint END) + u.created_at
        FROM urgent_reports u
       WHERE u.id = messages.payload->'urgent_report'->>'id' AND u.state IN ${sql([...OPEN_URGENT_STATES])}), 0::bigint)
  END)`;
}

export function urgentPinned(sql: DB) {
  return sql`(${urgentOpenFirst(sql)} > 0)`;
}

/** Counted with the same condition as the inbox (pass the same since and scope) — urgent notifications have no cc, so only to_agent is looked at, and resolved meeting notices that the inbox hides are removed by the same predicate. */
export async function urgentPinnedCount(sql: DB, o: { agent_id: string; since?: number; scope?: string; org?: string | null }): Promise<number> {
  const { meetingNoticeResolved, inOrg } = await import('./messages.ts');   // messages.ts imports this file, so import it late
  const [r] = await sql<Array<{ n: number }>>`
    SELECT COUNT(*)::int AS n FROM messages
     WHERE to_agent = ${o.agent_id} AND acked_at IS NULL AND from_agent = ${URGENT_SENDER}
       AND ts >= ${o.since ?? 0} ${o.scope !== undefined ? sql`AND scope = ${o.scope}` : sql``} ${inOrg(sql, o.org)}
       AND NOT ${meetingNoticeResolved(sql)}
       AND ${urgentPinned(sql)}`;
  return r?.n ?? 0;
}

export function urgentPinNote(pinned: number): string | null {
  return pinned > 0 ? `${pinned} open urgent notice${pinned === 1 ? '' : 's'} listed first` : null;
}
