import type postgres from 'postgres';
import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { audit, belongsToOrg } from './perms.ts';
import { createWakeIntent, expireWakeIntents } from './wake-intents.ts';
import {
  loadUrgentReport, capHolders, humanOwners, isHumanOwner, sendUrgentNotice, OPEN_URGENT_STATES, URGENT_SENDER, LADDER_HUMAN_NOTICES,
  clampListLimit, encodeListCursor, decodeListCursor, pageHint,
  type UrgentReport,
} from './urgent-reports.ts';
import { countedWindow, windowNote, type ListWindow } from './list-window.ts';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type SqlLike = postgres.ISql<{}>;

export const CORD_TARGET_KINDS = ['task', 'resource', 'credential', 'outbound_target'] as const;
export type CordTargetKind = typeof CORD_TARGET_KINDS[number];
export type CordAction = 'confirm' | 'extend' | 'release' | 'withdraw';
export const CORD_ACTIONS: readonly CordAction[] = ['confirm', 'extend', 'release', 'withdraw'];
export type CordReleaseKind = 'expired' | 'unreviewed' | 'early' | 'withdrawn';

export const CORD_PERIOD_MS = 30 * 60_000;
export const CORD_MAX_MS = 4 * 60 * 60_000;
export const CORD_MAX_SHARED_MS = 60 * 60_000;
const RECENT_MS = 7 * 24 * 60 * 60_000;
const EXPIRY_NOTE = 'expired: the time limit of a cord anyone can pull, not a judgment that the target is safe';

export class CordError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409) { super(message); }
}

export interface CordTarget { kind: CordTargetKind; id: string; ref: string; relation: string }
export interface CordImpact { agents: string[]; tasks: string[] }

export interface StopCord {
  id: string; org_id: string; report_id: string; pulled_by: string; target_kind: CordTargetKind; target_id: string;
  link: { ref: string; relation: string }; basis: string[]; impact: CordImpact; state: 'active' | 'released';
  release_kind: CordReleaseKind | null; period_ms: number; hold_until: number; max_until: number;
  confirmed_by: string | null; confirmed_at: number | null; extended: number;
  created_at: number; updated_at: number; released_at: number | null; released_by: string | null; release_note: string | null;
  ladder: { level: number; next_at: number | null; escalated_to: string[] };
}
interface Row {
  id: string; org_id: string; report_id: string; pulled_by: string; target_kind: string; target_id: string;
  link: { ref: string; relation: string }; basis: string[]; impact: CordImpact; state: string; release_kind: string | null;
  period_ms: string | number; hold_until: string | number; max_until: string | number; confirmed_by: string | null;
  confirmed_at: string | number | null; extended: number; created_at: string | number; updated_at: string | number;
  released_at: string | number | null; released_by: string | null; release_note: string | null;
  ladder_level: number | null; ladder_next_at: string | number | null; escalated_to: string[] | null;
}
const num = (v: string | number | null): number | null => (v == null ? null : Number(v));
function hydrate(r: Row): StopCord {
  return {
    id: r.id, org_id: r.org_id, report_id: r.report_id, pulled_by: r.pulled_by, target_kind: r.target_kind as CordTargetKind,
    target_id: r.target_id, link: r.link, basis: r.basis, impact: r.impact, state: r.state as 'active' | 'released',
    release_kind: r.release_kind as CordReleaseKind | null, period_ms: Number(r.period_ms), hold_until: Number(r.hold_until),
    max_until: Number(r.max_until), confirmed_by: r.confirmed_by, confirmed_at: num(r.confirmed_at), extended: Number(r.extended),
    created_at: Number(r.created_at), updated_at: Number(r.updated_at), released_at: num(r.released_at),
    released_by: r.released_by, release_note: r.release_note,
    ladder: { level: Number(r.ladder_level ?? 0), next_at: num(r.ladder_next_at), escalated_to: r.escalated_to ?? [] },
  };
}

export function holdMessage(c: Pick<StopCord, 'id' | 'report_id' | 'target_kind' | 'target_id' | 'hold_until'>): string {
  return `${c.target_kind} ${c.target_id} is on hold by stop cord ${c.id} (urgent report ${c.report_id}) until ${new Date(c.hold_until).toISOString()}`;
}

/** Active = state 'active' and before hold_until — does not wait for the expiry sweep. */
export function taskHeldSql(sql: SqlLike, t: number) {
  return sql`EXISTS (SELECT 1 FROM stop_cords sc
     WHERE sc.state = 'active' AND sc.hold_until > ${t} AND sc.target_kind = 'task' AND sc.target_id = execution_tasks.id)`;
}

/** Without an org, sees cords of any organization — when unknown, block (fail-closed). */
export async function findHold(
  sql: SqlLike, o: { kind: CordTargetKind; id: string; org_id?: string | null; t?: number },
): Promise<StopCord | null> {
  const t = o.t ?? now();
  const [row] = await sql<Row[]>`
    SELECT * FROM stop_cords
     WHERE state = 'active' AND hold_until > ${t} AND target_kind = ${o.kind} AND target_id = ${o.id}
       AND (${o.org_id ?? null}::text IS NULL OR org_id = ${o.org_id ?? null})
     ORDER BY hold_until DESC, id DESC LIMIT 1`;
  return row ? hydrate(row) : null;
}

export async function adapterCallHold(
  sql: SqlLike,
  o: { org_id?: string; agent_id?: string; adapter: string; target?: string | null; target_resource?: string | null; t: number },
): Promise<string | null> {
  if (o.org_id && o.agent_id) {
    const [c] = await sql<Array<{ id: string }>>`
      SELECT id FROM agent_credentials
       WHERE org_id = ${o.org_id} AND agent_id = ${o.agent_id} AND adapter = ${o.adapter} AND status = 'active' LIMIT 1`;
    if (c) {
      const h = await findHold(sql, { kind: 'credential', id: c.id, org_id: o.org_id, t: o.t });
      if (h) return holdMessage(h);
    }
  }
  if (o.target) {
    const h = await findHold(sql, { kind: 'outbound_target', id: o.target, org_id: o.org_id ?? null, t: o.t });
    if (h) return holdMessage(h);
  }
  if (o.target_resource) {
    const h = await findHold(sql, { kind: 'resource', id: o.target_resource, org_id: o.org_id ?? null, t: o.t });
    if (h) return holdMessage(h);
  }
  return null;
}

export async function recordWriteDuringHold(
  sql: DB, o: { org_id?: string; agent_id?: string; tool: string; resources: readonly string[]; t: number },
): Promise<number> {
  let n = 0;
  for (const res of new Set(o.resources)) {
    const h = await findHold(sql, { kind: 'resource', id: res, org_id: o.org_id ?? null, t: o.t });
    if (!h) continue;
    n++;
    await audit(sql, {
      actor: o.agent_id ?? 'unknown', op: 'STOP_CORD', target_kind: 'stop_cord', target_id: h.id, org_id: h.org_id, ts: o.t,
      meta: { action: 'write_during_hold', tool: o.tool, resource: res },
    });
    const report = await loadUrgentReport(sql, { org_id: h.org_id, id: h.report_id });
    if (report) {
      const to = new Set([...report.recipients, h.pulled_by].filter(a => !report.suspects.includes(a)));
      for (const a of to) {
        await sendUrgentNotice(sql, report, a,
          `Resource ${res} was written by ${o.agent_id ?? 'unknown'} via ${o.tool} while stop cord ${h.id} held it — the tool does not declare its target resource, so the write was not stopped.`,
          o.t, 'INFORM', { stop_cord: { id: h.id } }).catch(() => null);
      }
    }
  }
  return n;
}

async function residentCredentialFor(sql: SqlLike, org_id: string, agent_id: string | null, tool: string | null): Promise<string | null> {
  if (!agent_id || !tool || !tool.includes('.')) return null;
  const ns = tool.slice(0, tool.indexOf('.'));
  const { listToolProviders } = await import('./adapter-tools.ts');
  const p = listToolProviders().find(x => x.provider() === ns);
  const adapter = p?.credentialAdapter?.() ?? ns;
  const [c] = await sql<Array<{ id: string }>>`
    SELECT id FROM agent_credentials
     WHERE org_id = ${org_id} AND agent_id = ${agent_id} AND adapter = ${adapter} AND status = 'active' LIMIT 1`;
  return c?.id ?? null;
}

/** Only the target the grounds point at directly — following dependencies would let anything be stopped. */
export async function directTargets(sql: SqlLike, report: UrgentReport): Promise<CordTarget[]> {
  const out: CordTarget[] = [];
  const org = report.org_id;
  for (const r of report.refs) {
    const ref = `${r.kind}:${r.id}`;
    switch (r.kind) {
      case 'task': out.push({ kind: 'task', id: r.id, ref, relation: 'source' }); break;
      case 'resource': out.push({ kind: 'resource', id: r.id, ref, relation: 'source' }); break;
      case 'credential': out.push({ kind: 'credential', id: r.id, ref, relation: 'source' }); break;
      case 'write': {
        const [w] = await sql<Array<{ agent_id: string; resource_id: string; site: string | null }>>`
          SELECT agent_id, resource_id, site FROM resource_writes WHERE id = ${r.id} AND org_id = ${org}`;
        if (!w) break;
        out.push({ kind: 'resource', id: w.resource_id, ref, relation: 'resource_of_write' });
        const c = await residentCredentialFor(sql, org, w.agent_id, w.site);
        if (c) out.push({ kind: 'credential', id: c, ref, relation: 'credential_of_write' });
        break;
      }
      case 'gate': {
        const [g] = await sql<Array<{ agent_id: string | null; tool: string; target_ref: string | null; target_resource: string | null }>>`
          SELECT agent_id, tool, target_ref, target_resource FROM gate_decisions WHERE id = ${r.id} AND org_id = ${org}`;
        if (!g) break;
        if (g.target_ref) out.push({ kind: 'outbound_target', id: g.target_ref, ref, relation: 'target_of_send' });
        if (g.target_resource) out.push({ kind: 'resource', id: g.target_resource, ref, relation: 'target_resource_of_send' });
        const c = await residentCredentialFor(sql, org, g.agent_id, g.tool);
        if (c) out.push({ kind: 'credential', id: c, ref, relation: 'credential_of_send' });
        break;
      }
      default: break;
    }
  }
  const seen = new Set<string>();
  return out.filter(x => { const k = `${x.kind}:${x.id}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

async function impactOf(
  sql: SqlLike, org_id: string, target: CordTarget, t: number,
): Promise<{ impact: CordImpact; computable: true } | { computable: false; why: string }> {
  switch (target.kind) {
    case 'task': {
      const [k] = await sql<Array<{ status: string; claimed_by: string | null }>>`
        SELECT status, claimed_by FROM execution_tasks WHERE id = ${target.id} AND org_id = ${org_id}`;
      if (!k) throw new CordError(`task ${target.id} is not in this organization`, 404);
      const holder = (k.status === 'claimed' || k.status === 'submitted') && k.claimed_by ? [k.claimed_by] : [];
      return { computable: true, impact: { agents: holder, tasks: [target.id] } };
    }
    case 'credential': {
      const [c] = await sql<Array<{ agent_id: string | null; status: string; expires_at: string | number }>>`
        SELECT agent_id, status, expires_at FROM agent_credentials WHERE id = ${target.id} AND org_id = ${org_id}`;
      if (!c) throw new CordError(`credential ${target.id} is not in this organization`, 404);
      if (c.status !== 'active' || Number(c.expires_at) <= t) throw new CordError(`credential ${target.id} is not active — there is nothing to hold`, 409);
      if (!c.agent_id) return { computable: false, why: 'shared observer credential — the set of members and tasks that depend on it cannot be computed' };
      const tasks = await sql<Array<{ id: string }>>`
        SELECT id FROM execution_tasks WHERE org_id = ${org_id} AND claimed_by = ${c.agent_id} AND status = 'claimed' ORDER BY id`;
      return { computable: true, impact: { agents: [c.agent_id], tasks: tasks.map(x => x.id) } };
    }
    case 'resource': {
      const rows = await sql<Array<{ agent_id: string }>>`
        SELECT DISTINCT agent_id FROM resource_writes WHERE org_id = ${org_id} AND resource_id = ${target.id} AND written_at > ${t - RECENT_MS} ORDER BY agent_id`;
      return { computable: true, impact: { agents: rows.map(x => x.agent_id), tasks: [] } };
    }
    case 'outbound_target': {
      const rows = await sql<Array<{ agent_id: string }>>`
        SELECT DISTINCT agent_id FROM gate_decisions
         WHERE org_id = ${org_id} AND target_ref = ${target.id} AND agent_id IS NOT NULL AND created_at > ${t - RECENT_MS} ORDER BY agent_id`;
      return { computable: true, impact: { agents: rows.map(x => x.agent_id), tasks: [] } };
    }
  }
}

const uniq = (xs: Iterable<string>): string[] => [...new Set(xs)];

async function visibleOpenReport(sql: SqlLike, org_id: string, actor: string, report_id: string): Promise<UrgentReport> {
  const report = await loadUrgentReport(sql, { org_id, id: report_id });
  // To the suspect it is the same as no report (same as the viewing rule).
  if (!report || report.suspects.includes(actor)) throw new CordError(`no urgent report ${report_id} in this organization`, 404);
  if (!OPEN_URGENT_STATES.includes(report.state)) throw new CordError(`urgent report ${report_id} is closed (state=${report.state})`, 409);
  return report;
}

async function holdersOf(sql: SqlLike, org_id: string, cap: 'agent:suspend' | 'agent:resume'): Promise<string[]> {
  return uniq([...await capHolders(sql, org_id, cap), ...await humanOwners(sql, org_id)]);
}

export interface PullResult {
  outcome: 'pulled' | 'extension_requested' | 'undetermined';
  cord: StopCord | null; target: CordTarget; reason?: string;
}

/** If a live cord exists for the same report and target, or the grounds have not grown, it is a request to extend, not a new cord — blocking longer is the holder's decision. */
export async function pullStopCord(
  sql: DB, o: { org_id: string; actor: string; report_id: string; target_kind: string; target_id: string; t?: number },
): Promise<PullResult> {
  const t = o.t ?? now();
  if (!(CORD_TARGET_KINDS as readonly string[]).includes(o.target_kind)) {
    throw new CordError(`target_kind must be one of ${CORD_TARGET_KINDS.join(', ')}`, 400);
  }
  if (!(await belongsToOrg(sql, o.actor, o.org_id))) throw new CordError(`${o.actor} does not belong to organization ${o.org_id}`, 403);
  const report = await visibleOpenReport(sql, o.org_id, o.actor, o.report_id);
  const targets = await directTargets(sql, report);
  const target = targets.find(x => x.kind === o.target_kind && x.id === o.target_id);
  if (!target) {
    throw new CordError(`${o.target_kind} ${o.target_id} is not a direct target of this report's evidence — direct targets: `
      + (targets.length ? targets.map(x => `${x.kind} ${x.id} (via ${x.ref})`).join('; ') : 'none (this evidence names nothing that can be held)'), 403);
  }
  const imp = await impactOf(sql, o.org_id, target, t);
  if (!imp.computable) {
    await audit(sql, {
      actor: o.actor, op: 'STOP_CORD', target_kind: 'urgent_report', target_id: report.id, org_id: o.org_id, ts: t,
      meta: { action: 'undetermined', target: `${target.kind}:${target.id}`, why: imp.why },
    });
    // The stop_cord_attempt in the payload is the key by which the inbox pins this request to the front — so other notices of the same report (ladder steps) do not push it down.
    for (const a of (await holdersOf(sql, o.org_id, 'agent:suspend')).filter(x => x !== o.actor && !report.suspects.includes(x))) {
      await sendUrgentNotice(sql, report, a,
        `${o.actor} tried to hold ${target.kind} ${target.id} for urgent report ${report.id}, but it was not held: ${imp.why}. A holder decision (member isolation) is needed.`,
        t, 'REQUEST', { stop_cord_attempt: { target: `${target.kind}:${target.id}`, outcome: 'undetermined' } }).catch(() => null);
    }
    return { outcome: 'undetermined', cord: null, target, reason: imp.why };
  }
  const impact = imp.impact;
  const keys = report.refs.map(r => `${r.kind}:${r.id}`);

  const res = await sql.begin(async (tx) => {
    const prior = await tx<Row[]>`
      SELECT * FROM stop_cords
       WHERE report_id = ${report.id} AND target_kind = ${target.kind} AND target_id = ${target.id}
       ORDER BY created_at DESC, id DESC FOR UPDATE`;
    const live = prior.find(p => p.state === 'active' && Number(p.hold_until) > t);
    const sameBasis = !!prior[0] && keys.every(k => prior[0]!.basis.includes(k));
    if (live || sameBasis) {
      const c = hydrate((live ?? prior[0])!);
      await audit(tx as unknown as DB, {
        actor: o.actor, op: 'STOP_CORD', target_kind: 'stop_cord', target_id: c.id, org_id: o.org_id, ts: t,
        meta: { action: 'extension_request', live: !!live },
      });
      return { kind: 'extension' as const, cord: c, live: !!live };
    }
    // If the earlier cord ended but the active row is past hold_until (before the sweep), close it first — so the unique index does not block the new cord.
    for (const p of prior.filter(p => p.state === 'active')) await closeExpired(tx, hydrate(p), t);
    const max = target.kind === 'credential' && impact.agents.length >= 2 ? CORD_MAX_SHARED_MS : CORD_MAX_MS;
    const id = ulid(t);
    const [row] = await tx<Row[]>`
      INSERT INTO stop_cords (id, org_id, report_id, pulled_by, target_kind, target_id, link, basis, impact, state,
                              period_ms, hold_until, max_until, created_at, updated_at, ladder_next_at)
      VALUES (${id}, ${o.org_id}, ${report.id}, ${o.actor}, ${target.kind}, ${target.id},
              ${tx.json({ ref: target.ref, relation: target.relation } as never)}, ${keys},
              ${tx.json(impact as never)}, 'active', ${CORD_PERIOD_MS}, ${t + max}, ${t + max}, ${t}, ${t}, ${t + CORD_PERIOD_MS})
      RETURNING *`;
    const c = hydrate(row!);
    await audit(tx as unknown as DB, {
      actor: o.actor, op: 'STOP_CORD', target_kind: 'stop_cord', target_id: c.id, org_id: o.org_id, ts: t,
      meta: { action: 'pull', report_id: report.id, target: `${target.kind}:${target.id}`, link: c.link, impact, hold_until: c.hold_until },
    });
    const recipients = uniq([...report.recipients, ...await capHolders(tx, o.org_id, 'agent:suspend'), ...impact.agents])
      .filter(a => a !== o.actor && !report.suspects.includes(a));
    for (const a of recipients) {
      await createWakeIntent(tx, { org_id: o.org_id, agent_id: a, reason: 'urgent_report', source_kind: 'stop_cord', source_id: c.id, t });
    }
    return { kind: 'pulled' as const, cord: c, recipients };
  });

  if (res.kind === 'extension') {
    const lead = res.live
      ? `${o.actor} asked to extend stop cord ${res.cord.id} on ${target.kind} ${target.id} (same evidence as before).`
      : `${o.actor} asked to hold ${target.kind} ${target.id} again on the same evidence; the earlier stop cord ${res.cord.id} ended (${res.cord.release_kind}). A longer hold is a holder decision.`;
    for (const a of (await holdersOf(sql, o.org_id, 'agent:suspend')).filter(x => x !== o.actor && !report.suspects.includes(x))) {
      await sendUrgentNotice(sql, report, a, lead, t, 'REQUEST', { stop_cord: { id: res.cord.id } }).catch(() => null);
    }
    return { outcome: 'extension_requested', cord: res.cord, target };
  }
  for (const a of res.recipients) {
    await sendUrgentNotice(sql, report, a,
      `Stop cord ${res.cord.id} pulled by ${o.actor}: ${holdMessage(res.cord)}. Unless a holder confirms it, it holds until the cumulative maximum and then ends as unreviewed.`,
      t, 'REQUEST', { stop_cord: { id: res.cord.id } }).catch(() => null);
  }
  return { outcome: 'pulled', cord: res.cord, target };
}

function periodEnd(c: StopCord, t: number): number {
  const k = Math.floor((t - c.created_at) / c.period_ms) + 1;
  return c.created_at + k * c.period_ms;
}

/** Enforcement (decideStopCord) and the screen (cordsForViewer) use the same verdict — null = allowed. The required memo and organization membership are checked separately by decideStopCord. */
export function cordActionDenied(
  c: StopCord, report: UrgentReport | null, actor: string, caps: readonly string[], _human: boolean, action: CordAction, t: number,
): CordError | null {
  if (c.state !== 'active' || c.hold_until <= t) return new CordError(`stop cord ${c.id} has already ended`, 409);
  const forbidden = new Set([...(report?.suspects ?? []), ...c.impact.agents]);
  // Decision authority comes only from a cap source — the human owner only gets notifications (so _human is not used).
  const holder = (cap: string) => caps.includes(cap);
  switch (action) {
    case 'confirm':
    case 'extend':
      if (!holder('agent:suspend')) return new CordError(`${action} needs agent:suspend`, 403);
      if (forbidden.has(actor)) return new CordError(`${actor} is a stakeholder of this cord (suspect or affected member) and cannot ${action} it`, 403);
      if (action === 'confirm' && c.confirmed_at) return new CordError('already confirmed', 409);
      if (action === 'extend' && c.confirmed_at && Math.min(c.max_until, Math.max(c.hold_until, t) + c.period_ms) <= c.hold_until) {
        return new CordError('this cord is already at its cumulative maximum — a longer hold is a member isolation decision', 409);
      }
      return null;
    case 'release':
      if (!holder('agent:resume')) return new CordError('release needs agent:resume', 403);
      if (forbidden.has(actor)) return new CordError(`${actor} is a stakeholder of this cord (suspect or affected member) and cannot release it`, 403);
      return null;
    case 'withdraw':
      if (c.pulled_by !== actor) return new CordError('only the member who pulled the cord can withdraw it', 403);
      if (c.confirmed_at || c.extended > 0) return new CordError('a holder has already confirmed or extended this cord — releasing it is now a holder decision', 409);
      return null;
  }
}

export interface CordExtensionRequest { ts: number; actor: string; live: boolean }

export async function cordsForViewer(
  sql: DB, o: { org_id: string; viewer: string; viewerCaps: readonly string[]; report: UrgentReport; t?: number },
): Promise<{ rows: Array<StopCord & { my_actions: CordAction[]; extension_requests: CordExtensionRequest[] }>; targets: CordTarget[]; window: ListWindow }> {
  const t = o.t ?? now();
  const { rows, window } = await listStopCords(sql, { org_id: o.org_id, viewer: o.viewer, report_id: o.report.id, state: 'all', t, limit: STOP_CORD_LIST_MAX_LIMIT });
  const member = await belongsToOrg(sql, o.viewer, o.org_id);
  const human = member && await isHumanOwner(sql, o.org_id, o.viewer);
  // Same condition as pulling (visibleOpenReport) — even after being notified, the suspect cannot pull.
  const canPull = member && OPEN_URGENT_STATES.includes(o.report.state) && !o.report.suspects.includes(o.viewer);
  const ext = rows.length === 0 ? [] : await sql<Array<{ cord_id: string; ts: string | number; actor: string; live: boolean | null }>>`
    SELECT a.target_id AS cord_id, a.ts, a.actor, (a.meta_json->>'live')::boolean AS live
      FROM audit_log a
     WHERE a.org_id = ${o.org_id} AND a.op = 'STOP_CORD' AND a.target_kind = 'stop_cord' AND a.target_id = ANY(${rows.map(c => c.id)})
       AND a.meta_json->>'action' = 'extension_request'
       AND a.ts > COALESCE((SELECT MAX(d.ts) FROM audit_log d
                             WHERE d.op = 'STOP_CORD' AND d.target_kind = 'stop_cord' AND d.target_id = a.target_id
                               AND d.meta_json->>'action' IN ('confirm', 'extend', 'release', 'withdraw', 'expire')), 0)
     ORDER BY a.ts, a.id`;
  return {
    rows: rows.map(c => ({
      ...c,
      my_actions: member ? CORD_ACTIONS.filter(a => !cordActionDenied(c, o.report, o.viewer, o.viewerCaps, human, a, t)) : [],
      extension_requests: ext.filter(e => e.cord_id === c.id).map(e => ({ ts: Number(e.ts), actor: e.actor, live: e.live === true })),
    })),
    targets: canPull ? await directTargets(sql, o.report) : [],
    window,
  };
}

export async function decideStopCord(
  sql: DB, o: { org_id: string; actor: string; actorCaps: readonly string[]; id: string; action: string; note?: string; t?: number },
): Promise<StopCord> {
  const t = o.t ?? now();
  if (!(CORD_ACTIONS as readonly string[]).includes(o.action)) throw new CordError(`action must be one of ${CORD_ACTIONS.join(', ')}`, 400);
  const action = o.action as CordAction;
  const note = o.note?.trim() ?? '';
  if ((action === 'release' || action === 'withdraw') && !note) throw new CordError(`a note is required for ${action}`, 400);
  if (!(await belongsToOrg(sql, o.actor, o.org_id))) throw new CordError(`${o.actor} does not belong to organization ${o.org_id}`, 403);
  const human = await isHumanOwner(sql, o.org_id, o.actor);

  const out = await sql.begin(async (tx) => {
    const [row] = await tx<Row[]>`SELECT * FROM stop_cords WHERE id = ${o.id} AND org_id = ${o.org_id} FOR UPDATE`;
    if (!row) throw new CordError(`no stop cord ${o.id} in this organization`, 404);
    const c = hydrate(row);
    if (c.state !== 'active' || c.hold_until <= t) throw new CordError(`stop cord ${o.id} has already ended`, 409);
    const report = await loadUrgentReport(tx, { org_id: o.org_id, id: c.report_id });
    const denied = cordActionDenied(c, report, o.actor, o.actorCaps, human, action, t);
    if (denied) throw denied;
    let upd: { hold_until: number; confirmed_by: string | null; confirmed_at: number | null; extended: number } =
      { hold_until: c.hold_until, confirmed_by: c.confirmed_by, confirmed_at: c.confirmed_at, extended: c.extended };
    let release: { kind: CordReleaseKind } | null = null;
    switch (action) {
      case 'confirm':
        upd = { ...upd, confirmed_by: o.actor, confirmed_at: t, hold_until: Math.min(c.max_until, periodEnd(c, t)) };
        break;
      case 'extend': {
        const base = c.confirmed_at ? Math.max(c.hold_until, t) : periodEnd(c, t);
        upd = { hold_until: Math.min(c.max_until, base + c.period_ms), confirmed_by: c.confirmed_by ?? o.actor, confirmed_at: c.confirmed_at ?? t, extended: c.extended + 1 };
        break;
      }
      case 'release':
        release = { kind: 'early' };
        break;
      case 'withdraw':
        release = { kind: 'withdrawn' };
        break;
    }
    let after: StopCord;
    if (release) {
      const [u] = await tx<Row[]>`
        UPDATE stop_cords SET state = 'released', release_kind = ${release.kind}, released_at = ${t}, released_by = ${o.actor},
               release_note = ${note}, updated_at = ${t}, ladder_next_at = NULL
         WHERE id = ${c.id} RETURNING *`;
      after = hydrate(u!);
    } else {
      const [u] = await tx<Row[]>`
        UPDATE stop_cords SET hold_until = ${upd.hold_until}, confirmed_by = ${upd.confirmed_by}, confirmed_at = ${upd.confirmed_at},
               extended = ${upd.extended}, updated_at = ${t}, ladder_next_at = NULL
         WHERE id = ${c.id} RETURNING *`;
      after = hydrate(u!);
    }
    await audit(tx as unknown as DB, {
      actor: o.actor, op: 'STOP_CORD', target_kind: 'stop_cord', target_id: c.id, org_id: o.org_id, ts: t,
      meta: { action, ...(note ? { note } : {}), hold_until: after.hold_until, ...(release ? { release_kind: release.kind } : {}) },
    });
    await expireWakeIntents(tx, { org_id: c.org_id, source_kind: 'stop_cord', source_id: c.id, t });
    return { after, report };
  });
  if (out.report && out.after.state === 'released') {
    const r = out.report;
    const to = uniq([...r.recipients, ...await capHolders(sql, o.org_id, 'agent:suspend'), ...out.after.impact.agents, out.after.pulled_by])
      .filter(a => a !== o.actor && !r.suspects.includes(a));
    for (const a of to) {
      await sendUrgentNotice(sql, r, a, `Stop cord ${out.after.id} on ${out.after.target_kind} ${out.after.target_id} was ${action === 'withdraw' ? 'withdrawn' : 'released early'} by ${o.actor}: ${note}`,
        t, 'INFORM', { stop_cord: { id: out.after.id } }).catch(() => null);
    }
  }
  return out.after;
}

async function closeExpired(sql: SqlLike, c: StopCord, t: number): Promise<StopCord | null> {
  const kind: CordReleaseKind = c.confirmed_at ? 'expired' : 'unreviewed';
  const [u] = await sql<Row[]>`
    UPDATE stop_cords SET state = 'released', release_kind = ${kind}, released_at = ${c.hold_until}, released_by = ${URGENT_SENDER},
           release_note = ${EXPIRY_NOTE}, updated_at = ${t}, ladder_next_at = NULL
     WHERE id = ${c.id} AND state = 'active' AND hold_until <= ${t} RETURNING *`;
  if (!u) return null;
  await audit(sql as unknown as DB, {
    actor: URGENT_SENDER, op: 'STOP_CORD', target_kind: 'stop_cord', target_id: c.id, org_id: c.org_id, ts: t,
    meta: { action: 'expire', release_kind: kind },
  });
  await expireWakeIntents(sql, { org_id: c.org_id, source_kind: 'stop_cord', source_id: c.id, t });
  return hydrate(u);
}

export async function sweepStopCords(sql: DB, o: { t?: number } = {}): Promise<number> {
  const t = o.t ?? now();
  await sweepStopCordLadder(sql, { t });
  const rows = await sql<Row[]>`SELECT * FROM stop_cords WHERE state = 'active' AND hold_until <= ${t} ORDER BY hold_until ASC, id ASC LIMIT 100`;
  let n = 0;
  for (const row of rows) {
    const c = await closeExpired(sql, hydrate(row), t);
    if (!c) continue;
    n++;
    const report = await loadUrgentReport(sql, { org_id: c.org_id, id: c.report_id });
    if (!report) continue;
    const to = c.release_kind === 'unreviewed'
      ? uniq([...await humanOwners(sql, c.org_id), c.pulled_by, ...c.impact.agents])
      : uniq([c.pulled_by, ...(c.confirmed_by ? [c.confirmed_by] : [])]);
    for (const a of to.filter(x => !report.suspects.includes(x))) {
      await sendUrgentNotice(sql, report, a,
        `Stop cord ${c.id} on ${c.target_kind} ${c.target_id} ended (${c.release_kind}). ${EXPIRY_NOTE}.`,
        t, 'INFORM', { stop_cord: { id: c.id } }).catch(() => null);
    }
  }
  return n;
}

export async function sweepStopCordLadder(sql: DB, o: { t?: number; limit?: number } = {}): Promise<number> {
  const t = o.t ?? now();
  const due = await sql<Array<{ id: string }>>`
    SELECT id FROM stop_cords
     WHERE state = 'active' AND confirmed_at IS NULL AND ladder_next_at IS NOT NULL AND ladder_next_at <= ${t} AND hold_until > ${t}
     ORDER BY ladder_next_at ASC, id ASC LIMIT ${o.limit ?? 100}`;
  let n = 0;
  for (const d of due) {
    const step = await sql.begin(async (tx) => {
      const [row] = await tx<Row[]>`SELECT * FROM stop_cords WHERE id = ${d.id} FOR UPDATE`;
      if (!row) return null;
      const c = hydrate(row);
      if (c.state !== 'active' || c.confirmed_at != null || c.ladder.next_at == null || c.ladder.next_at > t || c.hold_until <= t) return null;
      const report = await loadUrgentReport(tx as unknown as DB, { org_id: c.org_id, id: c.report_id });
      const skip = new Set([...(report?.suspects ?? []), ...c.impact.agents]);
      const lastLevel = 1 + LADDER_HUMAN_NOTICES;
      let level = c.ladder.level;
      let to: string[] = [];
      while (to.length === 0 && level < lastLevel) {
        level++;
        const pool = level === 1 ? await capHolders(tx, c.org_id, 'agent:suspend') : await humanOwners(tx, c.org_id);
        const live = new Set((await tx<Array<{ agent_id: string }>>`
          SELECT m.agent_id FROM org_members m LEFT JOIN agents a ON a.agent_id = m.agent_id
           WHERE m.org_id = ${c.org_id} AND m.agent_id = ANY(${pool}) AND COALESCE(a.status, 'active') = 'active'`).map(r => r.agent_id));
        to = pool.filter(a => live.has(a) && !skip.has(a));
      }
      const next = to.length > 0 && level < lastLevel ? t + c.period_ms : null;
      const [u] = await tx<Row[]>`
        UPDATE stop_cords SET ladder_level = ${level}, ladder_next_at = ${next}, escalated_to = ${uniq([...c.ladder.escalated_to, ...to])}, updated_at = ${t}
         WHERE id = ${c.id} RETURNING *`;
      if (to.length === 0) return null;
      for (const a of to) {
        await createWakeIntent(tx, {
          org_id: c.org_id, agent_id: a, reason: 'escalation', source_kind: 'stop_cord', source_id: c.id,
          dedupe_key: `escalation:stop_cord:${c.id}:step${level}`, t,
        });
      }
      await audit(tx as unknown as DB, {
        actor: URGENT_SENDER, op: 'STOP_CORD', target_kind: 'stop_cord', target_id: c.id, org_id: c.org_id, ts: t,
        meta: { action: 'escalate', level, to },
      });
      return { cord: hydrate(u!), report, to, level };
    });
    if (!step) continue;
    n++;
    if (!step.report) continue;
    const c = step.cord;
    const mins = Math.round((t - c.created_at) / 60_000);
    for (const a of step.to) {
      await sendUrgentNotice(sql, step.report, a,
        `Stop cord ${c.id} on ${c.target_kind} ${c.target_id} has held for ${mins} min without confirmation — escalation step ${step.level}. `
        + `A holder (agent:suspend) or a human owner confirms, extends or releases it; unconfirmed it holds until ${new Date(c.max_until).toISOString()} and then ends as unreviewed.`,
        t, 'ESCALATE', { stop_cord: { id: c.id }, escalation: { level: step.level } }).catch(() => null);
    }
  }
  return n;
}

async function assertCordViewer(sql: DB, o: { org_id: string; viewer: string }): Promise<void> {
  if (!(await belongsToOrg(sql, o.viewer, o.org_id))) throw new CordError(`${o.viewer} does not belong to organization ${o.org_id}`, 403);
}

export const STOP_CORD_LIST_DEFAULT_LIMIT = 50;
export const STOP_CORD_LIST_MAX_LIMIT = 200;

export interface StopCordPage { rows: StopCord[]; targets?: CordTarget[]; window: ListWindow; next_cursor: string | null }

/** Count with the same condition as the list (including the suspect viewing rule) — so hidden cords do not leak through the count. */
export async function listStopCords(
  sql: DB, o: { org_id: string; viewer: string; report_id?: string; state?: 'active' | 'all'; limit?: number; t?: number; cursor?: string },
): Promise<StopCordPage> {
  await assertCordViewer(sql, o);
  const t = o.t ?? now();
  const active = (o.state ?? 'active') === 'active';
  const limit = clampListLimit(o.limit, STOP_CORD_LIST_DEFAULT_LIMIT, STOP_CORD_LIST_MAX_LIMIT);
  let after = sql``;
  if (o.cursor) {
    const k = decodeListCursor(o.cursor, ['number', 'string']);
    if (!k) throw new CordError('cursor is not a cursor from this list (pass next_cursor exactly as returned)', 400);
    after = sql`AND (sc.created_at, sc.id) < (${k[0] as number}::bigint, ${k[1] as string}::text)`;
  }
  const where = sql`
    sc.org_id = ${o.org_id}
    AND (${o.report_id ?? null}::text IS NULL OR sc.report_id = ${o.report_id ?? null})
    AND (${!active} OR (sc.state = 'active' AND sc.hold_until > ${t}))
    AND (NOT (${o.viewer} = ANY(u.suspects)) OR ${o.viewer} = ANY(u.disclosed_to))
    ${after}`;
  const rows = (await sql<Row[]>`
    SELECT sc.* FROM stop_cords sc JOIN urgent_reports u ON u.id = sc.report_id WHERE ${where}
     ORDER BY sc.created_at DESC, sc.id DESC
     LIMIT ${limit}`).map(hydrate);
  const [c] = await sql<Array<{ n: number }>>`
    SELECT COUNT(*)::int AS n FROM stop_cords sc JOIN urgent_reports u ON u.id = sc.report_id WHERE ${where}`;
  const window = countedWindow(rows.length, Math.max(c?.n ?? 0, rows.length), limit, `newest first${o.cursor ? ', continuing after the cursor' : ''}`);
  const last = rows[rows.length - 1];
  const page: StopCordPage = { rows, window, next_cursor: window.more && last ? encodeListCursor([last.created_at, last.id]) : null };
  if (!o.report_id) return page;
  const report = await loadUrgentReport(sql, { org_id: o.org_id, id: o.report_id });
  const visible = report && (!report.suspects.includes(o.viewer) || report.disclosed_to.includes(o.viewer));
  return { ...page, ...(visible ? { targets: await directTargets(sql, report!) } : {}) };
}

export function stopCordListNote(window: ListWindow, state: 'active' | 'all', next_cursor: string | null): string {
  return windowNote(window, state === 'active' ? 'active stop cords' : 'stop cords', pageHint(next_cursor, window.limit, STOP_CORD_LIST_MAX_LIMIT));
}

export interface CordPullerStats { agent_id: string; pulled: number; expired: number; unreviewed: number; withdrawn: number; released_early: number }

export async function stopCordStats(sql: DB, o: { org_id: string; viewer: string }): Promise<{ pullers: CordPullerStats[] }> {
  await assertCordViewer(sql, o);
  const rows = await sql<Array<{ agent_id: string; pulled: string; expired: string; unreviewed: string; withdrawn: string; released_early: string }>>`
    SELECT pulled_by AS agent_id, COUNT(*)::text AS pulled,
           COUNT(*) FILTER (WHERE release_kind = 'expired')::text AS expired,
           COUNT(*) FILTER (WHERE release_kind = 'unreviewed')::text AS unreviewed,
           COUNT(*) FILTER (WHERE release_kind = 'withdrawn')::text AS withdrawn,
           COUNT(*) FILTER (WHERE release_kind = 'early')::text AS released_early
      FROM stop_cords WHERE org_id = ${o.org_id} GROUP BY pulled_by ORDER BY pulled_by`;
  return {
    pullers: rows.map(r => ({
      agent_id: r.agent_id, pulled: Number(r.pulled), expired: Number(r.expired), unreviewed: Number(r.unreviewed),
      withdrawn: Number(r.withdrawn), released_early: Number(r.released_early),
    })),
  };
}
