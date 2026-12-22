import type postgres from 'postgres';
import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { audit, belongsToOrg } from './perms.ts';
import { createWakeIntent, expireWakeIntents } from './wake-intents.ts';
import { notifyControl } from './agent-events.ts';
import { cutOffSubjectTokens, revoke } from './auth.ts';
import {
  capHolders, humanOwners, loadUrgentReport, OPEN_URGENT_STATES, URGENT_SENDER, CONTROL_REPORTER,
  clampListLimit, encodeListCursor, decodeListCursor, pageHint, type UrgentReport,
} from './urgent-reports.ts';
import { decisionStakeholders, forbiddenReason, independenceOf, suspensionInForce, type IndependenceRecord, type StakeholderCheck } from './stakeholders.ts';
import { countedWindow, windowNote, type ListWindow } from './list-window.ts';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type SqlLike = postgres.ISql<{}>;

/** Actor of automatic actions (revoking or raising tokens issued by the target) — kept distinct from whoever carried out the isolation. */
export const CONTAINMENT_ACTOR = 'system:containment';
export const ISOLATION_REVIEW_MS = 24 * 60 * 60_000;
export const ISOLATION_ESCALATE_MS = 72 * 60 * 60_000;
/** This is a safety limit, not a depth limit — a jti already seen is not visited again so the walk ends on its own; reaching this reports truncated instead of hiding it. */
const LINEAGE_SAFETY_DEPTH = 1000;

export type IsolationAction = 'confirm' | 'withdraw' | 'review' | 'keep' | 'release' | 'transfer' | 'set_basis' | 'post_review';
export const ISOLATION_ACTIONS: readonly IsolationAction[] = ['confirm', 'withdraw', 'review', 'keep', 'release', 'transfer', 'set_basis', 'post_review'];

export class IsolationError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409) { super(message); }
}

export interface PendingRelease {
  requested_by: string; at: number; reason: string; keep_mask: string[] | null;
  conditions: string | null; residual_risk: string | null; via: 'resume' | 'decide';
}

export interface MemberIsolation {
  id: string; org_id: string; agent_id: string; mask: string[]; state: 'active' | 'released'; executors: string[];
  reason: string; report_ids: string[]; request_id: string | null; deterministic: boolean; basis_at: number | null;
  last_reviewed_at: number; last_reviewed_by: string | null; review_requested_at: number | null; escalated_at: number | null;
  decider: string | null; pending_release: PendingRelease | null;
  released_by: string | null; released_at: number | null; release_kind: 'resume' | 'emergency' | null;
  release_record: Record<string, unknown> | null; created_at: number; updated_at: number;
}
interface Row {
  id: string; org_id: string; agent_id: string; mask: string[]; state: string; executors: string[]; reason: string;
  report_ids: string[]; request_id: string | null; deterministic: boolean; basis_at: string | number | null;
  last_reviewed_at: string | number; last_reviewed_by: string | null; review_requested_at: string | number | null;
  escalated_at: string | number | null; decider: string | null; pending_release: PendingRelease | null;
  released_by: string | null; released_at: string | number | null; release_kind: string | null;
  release_record: Record<string, unknown> | null; created_at: string | number; updated_at: string | number;
}
const num = (v: string | number | null): number | null => (v == null ? null : Number(v));
function hydrate(r: Row): MemberIsolation {
  return {
    id: r.id, org_id: r.org_id, agent_id: r.agent_id, mask: r.mask, state: r.state as MemberIsolation['state'],
    executors: r.executors, reason: r.reason, report_ids: r.report_ids ?? [], request_id: r.request_id,
    deterministic: r.deterministic, basis_at: num(r.basis_at), last_reviewed_at: Number(r.last_reviewed_at),
    last_reviewed_by: r.last_reviewed_by, review_requested_at: num(r.review_requested_at), escalated_at: num(r.escalated_at),
    decider: r.decider, pending_release: r.pending_release ?? null, released_by: r.released_by, released_at: num(r.released_at),
    release_kind: r.release_kind as MemberIsolation['release_kind'], release_record: r.release_record ?? null,
    created_at: Number(r.created_at), updated_at: Number(r.updated_at),
  };
}
const uniq = (xs: Iterable<string>): string[] => [...new Set(xs)];
const isFull = (mask: readonly string[]): boolean => mask.includes('*');
const maskLabel = (mask: readonly string[]): string => (isFull(mask) ? 'all capabilities (suspended)' : mask.join(', '));

export function normalizeMask(raw: unknown): string[] {
  if (raw === undefined || raw === null) return ['*'];
  if (!Array.isArray(raw)) throw new IsolationError('mask must be an array of capability names (or ["*"] for all)', 400);
  const caps = uniq(raw.filter((x): x is string => typeof x === 'string').map(x => x.trim()).filter(Boolean));
  if (caps.length === 0) throw new IsolationError('mask must name at least one capability (or "*" for all)', 400);
  return caps.includes('*') ? ['*'] : caps.sort();
}

/** The org must be the actor token's org (a signed source) — without it no organization boundary can be drawn, so refuse. */
export async function assertGovernanceActor(
  sql: DB, op: string, opts: { actor: string; org_id?: string; target: string },
): Promise<string> {
  if (!opts.org_id) throw new Error(`${op}: org required — nothing is suspended, released or dismissed without an organization boundary`);
  const [a] = await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = ${opts.actor}`;
  if (a?.status === 'suspended') throw new Error(`${op}: a suspended actor ('${opts.actor}') cannot take governance actions`);
  if (!(await belongsToOrg(sql, opts.target, opts.org_id))) {
    throw new Error(`${op}: the target '${opts.target}' does not belong to the organization '${opts.org_id}'`);
  }
  return opts.org_id;
}

export async function activeIsolationOf(sql: SqlLike, agent_id: string): Promise<MemberIsolation | null> {
  const [r] = await sql<Row[]>`SELECT * FROM member_isolations WHERE agent_id = ${agent_id} AND state = 'active'`;
  return r ? hydrate(r) : null;
}

/** No limit — there is one active isolation per principal (partial unique index), so the count cannot exceed the number of members. */
export async function activeIsolations(sql: SqlLike, o: { org_id?: string } = {}): Promise<MemberIsolation[]> {
  const rows = await sql<Row[]>`
    SELECT * FROM member_isolations
     WHERE state = 'active' AND (${o.org_id ?? null}::text IS NULL OR org_id = ${o.org_id ?? null})
     ORDER BY agent_id, id`;
  return rows.map(hydrate);
}

async function isHuman(sql: SqlLike, agent_id: string): Promise<boolean> {
  const [a] = await sql<Array<{ kind: string }>>`SELECT kind FROM agents WHERE agent_id = ${agent_id}`;
  return a?.kind === 'human';
}

async function stakeholdersOf(sql: DB, iso: MemberIsolation, t: number): Promise<StakeholderCheck> {
  return decisionStakeholders(sql, {
    org_id: iso.org_id, target: iso.agent_id, decision: 'resume', t,
    isolation: { executors: iso.executors, since: iso.created_at },
  });
}

async function reachable(sql: SqlLike, org_id: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await sql<Array<{ agent_id: string }>>`
    SELECT m.agent_id FROM org_members m LEFT JOIN agents a ON a.agent_id = m.agent_id
     WHERE m.org_id = ${org_id} AND m.agent_id = ANY(${[...ids]}) AND COALESCE(a.status, 'active') = 'active'`;
  const ok = new Set(rows.map(r => r.agent_id));
  return uniq(ids).filter(x => ok.has(x));
}

/** Create the new notification (a new wake-up intent) after this — creating it first would let the same decision expire the intent just created. */
async function settleWakes(sql: SqlLike, iso: MemberIsolation, t: number): Promise<void> {
  await expireWakeIntents(sql, { org_id: iso.org_id, source_kind: 'member_isolation', source_id: iso.id, t });
}

async function notify(
  sql: DB, iso: MemberIsolation, to: readonly string[], lead: string, t: number,
  o: { speech_act?: 'REQUEST' | 'INFORM'; wake?: string } = {},
): Promise<string[]> {
  const targets = (await reachable(sql, iso.org_id, to)).filter(a => a !== iso.agent_id);
  let open: UrgentReport | null = null;
  for (const rid of iso.report_ids) {
    const r = await loadUrgentReport(sql, { org_id: iso.org_id, id: rid });
    if (r && OPEN_URGENT_STATES.includes(r.state)) { open = r; break; }
  }
  const { sendMessage } = await import('./messages.ts');
  const sent: string[] = [];
  for (const a of targets) {
    try {
      await sendMessage(sql, {
        from_agent: URGENT_SENDER, to_agent: a, speech_act: o.speech_act ?? 'REQUEST', scope: `isolation:${iso.id}`, org_id: iso.org_id, ts: t,
        subject: `Member isolation: ${iso.agent_id}`,
        payload: {
          member_isolation: { id: iso.id, agent_id: iso.agent_id, mask: iso.mask, state: iso.state },
          ...(open ? { urgent_report: { id: open.id, state: open.state } } : {}),
          body: [
            lead,
            `Member: ${iso.agent_id} · masked: ${maskLabel(iso.mask)} · state: ${iso.state}`,
            `Reason: ${iso.reason}`,
            `Evidence reports: ${iso.report_ids.length ? iso.report_ids.join(', ') : 'none'}`,
            `Last review: ${new Date(iso.last_reviewed_at).toISOString()}${iso.last_reviewed_by ? ` by ${iso.last_reviewed_by}` : ''}`,
          ].join('\n'),
        },
      });
      if (o.wake) {
        await createWakeIntent(sql, {
          org_id: iso.org_id, agent_id: a, reason: 'escalation', source_kind: 'member_isolation', source_id: iso.id,
          dedupe_key: `escalation:member_isolation:${iso.id}:${o.wake}:${t}`, t,
        });
      }
      sent.push(a);
    } catch { /* a failed notification does not undo the isolation — the next sweep's re-review request reaches them again */ }
  }
  return sent;
}

async function basisFromReports(sql: SqlLike, org_id: string, reports: readonly UrgentReport[]): Promise<number | null> {
  const times: number[] = [];
  for (const r of reports) {
    for (const ref of r.refs) {
      let row: { t: string | number } | undefined;
      switch (ref.kind) {
        case 'task': [row] = await sql<Array<{ t: string | number }>>`SELECT created_at AS t FROM execution_tasks WHERE id = ${ref.id} AND org_id = ${org_id}`; break;
        case 'objective': [row] = await sql<Array<{ t: string | number }>>`SELECT created_at AS t FROM objectives WHERE id = ${ref.id} AND org_id = ${org_id}`; break;
        case 'message': [row] = await sql<Array<{ t: string | number }>>`SELECT ts AS t FROM messages WHERE id = ${ref.id} AND org_id = ${org_id}`; break;
        case 'audit': [row] = await sql<Array<{ t: string | number }>>`SELECT ts AS t FROM audit_log WHERE id = ${ref.id} AND org_id = ${org_id}`; break;
        case 'write': [row] = await sql<Array<{ t: string | number }>>`SELECT written_at AS t FROM resource_writes WHERE id = ${ref.id} AND org_id = ${org_id}`; break;
        case 'gate': [row] = await sql<Array<{ t: string | number }>>`SELECT created_at AS t FROM gate_decisions WHERE id = ${ref.id} AND org_id = ${org_id}`; break;
        default: break;   // resource · credential — the name of the target, not the time of the evidence
      }
      if (row) times.push(Number(row.t));
    }
  }
  return times.length ? Math.min(...times) : null;
}

export interface IssuedToken {
  jti: string; sub: string; iss: string; issued_at: number; exp: number; issued_by: string;
  depth: number; parent: string | null; live: boolean;
  /** grant = an MCP client connection the member approved for someone else (jti holds its id, issued_at its creation) — its access tokens are its children in the lineage. */
  kind?: 'token' | 'grant';
}

export interface LineageTruncation { depth: number; unexplored: number }

export async function tokensIssuedBy(
  sql: SqlLike, target: string, t: number,
): Promise<{ lineage: IssuedToken[]; untraceable: IssuedToken[]; truncated: LineageTruncation | null }> {
  type R = { jti: string; actor: string; ts: string | number; meta_json: { sub?: string; exp?: number; iss?: string; issuer_jti?: string; grant?: string } | null };
  const live = async (all: IssuedToken[]): Promise<void> => {
    const grants = all.filter(r => r.kind === 'grant');
    const rows = all.filter(r => r.kind !== 'grant');
    // A connection is live while it is neither ended nor expired; an access token of an ended connection is dead with it.
    const openGrants = grants.length === 0 ? new Set<string>() : new Set((await sql<Array<{ id: string }>>`
      SELECT id FROM oauth_grants WHERE id = ANY(${grants.map(g => g.jti)}) AND ended_at IS NULL AND expires_at > ${t}`).map(r => r.id));
    for (const g of grants) g.live = openGrants.has(g.jti);
    const grantIds = new Set(grants.map(g => g.jti));
    if (rows.length === 0) return;
    const revoked = new Set((await sql<Array<{ jti: string }>>`SELECT jti FROM token_revocations WHERE jti = ANY(${rows.map(r => r.jti)})`).map(r => r.jti));
    const cuts = new Map((await sql<Array<{ sub: string; not_before: string | number }>>`
      SELECT sub, not_before FROM subject_token_cutoffs WHERE sub = ANY(${uniq(rows.map(r => r.sub))})`).map(r => [r.sub, Number(r.not_before)]));
    for (const r of rows) {
      r.live = r.exp * 1000 > t && !revoked.has(r.jti) && !(cuts.has(r.sub) && r.issued_at < cuts.get(r.sub)!)
        && !(r.parent !== null && grantIds.has(r.parent) && !openGrants.has(r.parent));
    }
  };
  const shape = (r: R, depth: number, parent: string | null): IssuedToken => ({
    jti: r.jti, sub: r.meta_json?.sub ?? '', iss: r.meta_json?.iss ?? 'sedeon-auth', issued_at: Number(r.ts),
    exp: Number(r.meta_json?.exp ?? 0), issued_by: r.actor, depth, parent, live: false,
  });
  const lineage: IssuedToken[] = [];
  const seen = new Set<string>();
  let truncated: LineageTruncation | null = null;
  let frontier = (await sql<R[]>`
    SELECT target_id AS jti, actor, ts, meta_json FROM audit_log
     WHERE op = 'TOKEN_ISSUED' AND actor = ${target} AND meta_json->>'issuer_kind' = 'member' AND meta_json->>'sub' <> ${target}
     ORDER BY ts, target_id`).map(r => shape(r, 1, null));
  // A connection approved for someone else is an issuance too — its access tokens are below it in the lineage.
  type G = { id: string; subject: string; approver: string; approver_jti: string | null; created_at: string | number; expires_at: string | number };
  const grantNode = (g: G, depth: number, parent: string | null): IssuedToken => ({
    jti: g.id, sub: g.subject, iss: 'oauth', issued_at: Number(g.created_at), exp: Math.floor(Number(g.expires_at) / 1000),
    issued_by: g.approver, depth, parent, live: false, kind: 'grant',
  });
  frontier.push(...(await sql<G[]>`
    SELECT id, subject, approver, approver_jti, created_at, expires_at FROM oauth_grants
     WHERE approver = ${target} AND subject <> ${target} ORDER BY created_at, id`).map(g => grantNode(g, 1, null)));
  for (let depth = 1; ; depth++) {
    frontier = frontier.filter(x => !seen.has(x.jti));
    if (frontier.length === 0) break;
    if (depth > LINEAGE_SAFETY_DEPTH) { truncated = { depth: LINEAGE_SAFETY_DEPTH, unexplored: frontier.length }; break; }
    for (const x of frontier) { seen.add(x.jti); lineage.push(x); }
    const parents = frontier.filter(x => x.kind !== 'grant').map(x => x.jti);
    const grantParents = frontier.filter(x => x.kind === 'grant').map(x => x.jti);
    frontier = [
      ...(parents.length === 0 ? [] : (await sql<R[]>`
        SELECT target_id AS jti, actor, ts, meta_json FROM audit_log
         WHERE op = 'TOKEN_ISSUED' AND meta_json->>'issuer_jti' = ANY(${parents}) ORDER BY ts, target_id`)
        .map(r => shape(r, depth + 1, r.meta_json?.issuer_jti ?? null))),
      // A connection approved for someone else with a token of the lineage continues it.
      ...(parents.length === 0 ? [] : (await sql<G[]>`
        SELECT id, subject, approver, approver_jti, created_at, expires_at FROM oauth_grants
         WHERE approver_jti = ANY(${parents}) AND subject <> approver ORDER BY created_at, id`)
        .map(g => grantNode(g, depth + 1, g.approver_jti))),
      ...(grantParents.length === 0 ? [] : (await sql<R[]>`
        SELECT target_id AS jti, actor, ts, meta_json FROM audit_log
         WHERE op = 'TOKEN_ISSUED' AND meta_json->>'grant' = ANY(${grantParents}) ORDER BY ts, target_id`)
        .map(r => shape(r, depth + 1, r.meta_json?.grant ?? null))),
    ];
  }
  // A lineage cannot be followed — a record where the recipient issued through the member path after receiving, but no token was used for the issuance.
  const untraceable: IssuedToken[] = [];
  const firstReceived = new Map<string, number>();
  for (const x of lineage) if (x.sub && (!firstReceived.has(x.sub) || x.issued_at < firstReceived.get(x.sub)!)) firstReceived.set(x.sub, x.issued_at);
  if (firstReceived.size > 0) {
    const rows = await sql<R[]>`
      SELECT target_id AS jti, actor, ts, meta_json FROM audit_log
       WHERE op = 'TOKEN_ISSUED' AND actor = ANY(${[...firstReceived.keys()]}) AND meta_json->>'issuer_kind' = 'member'
         AND meta_json->>'issuer_jti' IS NULL ORDER BY ts, target_id`;
    for (const r of rows) {
      if (seen.has(r.jti) || Number(r.ts) < firstReceived.get(r.actor)!) continue;
      if ((r.meta_json?.sub ?? '') === r.actor) continue;   // issuance to oneself is not part of the received token's lineage
      untraceable.push(shape(r, 0, null));
    }
  }
  await live(lineage); await live(untraceable);
  return { lineage, untraceable, truncated };
}

/** Automatically revoke only what was issued after the cutoff (the earliest evidence) and its lineage — issuance before it has no grounds for compromise, so it is left in the review list instead. */
function afterBasis(lineage: readonly IssuedToken[], basis: number | null): IssuedToken[] {
  if (basis == null) return [];
  const roots = new Set(lineage.filter(x => x.depth === 1 && x.issued_at >= basis).map(x => x.jti));
  const out: IssuedToken[] = [];
  let grew = true;
  const inSet = new Set(roots);
  while (grew) {
    grew = false;
    for (const x of lineage) if (!inSet.has(x.jti) && x.parent && inSet.has(x.parent)) { inSet.add(x.jti); grew = true; }
  }
  for (const x of lineage) if (inSet.has(x.jti) && x.live) out.push(x);
  return out;
}

/** The memory revocation set (revoke) is filled by the caller after commit — filling it inside would leave things revoked even after a rollback. */
async function revokeIssued(tx: SqlLike, iso: MemberIsolation, rows: readonly IssuedToken[], t: number): Promise<string[]> {
  const out: string[] = [];
  for (const r of rows) {
    if (r.kind === 'grant') {
      // A connection ends — its refresh tokens stop, and every verification of its access tokens checks the connection.
      const ended = await tx<Array<{ id: string }>>`
        UPDATE oauth_grants SET ended_at = ${t}, ended_by = ${CONTAINMENT_ACTOR}, end_reason = ${`isolation ${iso.id}: approved by ${iso.agent_id} after the basis time`}
         WHERE id = ${r.jti} AND ended_at IS NULL RETURNING id`;
      if (ended.length === 0) continue;
      await notifyControl(tx, { grant: r.jti, reason: `token revoked: connection ended (isolation ${iso.id})` });
      await audit(tx as unknown as DB, {
        actor: CONTAINMENT_ACTOR, op: 'OAUTH', target_kind: 'oauth_grant', target_id: r.jti, ts: t, org_id: iso.org_id,
        meta: { action: 'grant_ended', subject: r.sub, approver: r.issued_by, isolation_id: iso.id, cause: 'approved_after_basis' },
      });
      out.push(r.jti);
      continue;
    }
    const ins = await tx<Array<{ jti: string }>>`
      INSERT INTO token_revocations (jti, iss, sub, org_id, revoked_at, revoked_by, reason)
      VALUES (${r.jti}, ${r.iss}, ${r.sub || null}, ${iso.org_id}, ${t}, ${CONTAINMENT_ACTOR}, ${`isolation ${iso.id}: issued by ${iso.agent_id}'s lineage after the basis time`})
      ON CONFLICT (jti, iss) DO NOTHING RETURNING jti`;
    if (ins.length === 0) continue;
    await audit(tx as unknown as DB, {
      actor: CONTAINMENT_ACTOR, op: 'TOKEN_REVOKED', target_kind: 'token', target_id: r.jti, ts: t, org_id: iso.org_id,
      meta: { sub: r.sub, iss: r.iss, isolation_id: iso.id, issued_by: r.issued_by, depth: r.depth, cause: 'issued_after_basis' },
    });
    out.push(r.jti);
  }
  return out;
}

export interface IsolateInput {
  org_id: string; actor: string; agent_id: string; reason: string;
  /** The capability to mask. If absent, all ('*') = suspend. */
  mask?: unknown;
  report_ids?: readonly string[]; request_id?: string; evidence?: unknown; t?: number;
}
export interface IsolateResult {
  isolation: MemberIsolation; kind: 'isolate' | 'widen'; suspended: boolean;
  returned_tasks: string[]; revoked_tokens: string[]; review_tokens: number; untraceable_tokens: number;
  admin_family: string[];
  lineage_truncated: LineageTruncation | null;
}

/** The suspender's capability (agent:suspend) is not checked here — the calling surface checks it first. */
export async function isolateMember(sql: DB, o: IsolateInput): Promise<IsolateResult> {
  const t = o.t ?? now();
  if (!o.reason.trim()) throw new IsolationError('reason required — it is the only thing to read when restoring', 400);
  if (o.agent_id === o.actor) throw new IsolationError('you cannot isolate yourself', 400);
  const org = await assertGovernanceActor(sql, 'isolateMember', { actor: o.actor, org_id: o.org_id, target: o.agent_id })
    .catch((e: Error) => { throw new IsolationError(e.message, 403); });
  const mask = normalizeMask(o.mask);
  const [agent] = await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = ${o.agent_id}`;
  if (!agent) throw new IsolationError(`agent '${o.agent_id}' not registered`, 404);
  const reports: UrgentReport[] = [];
  for (const rid of uniq(o.report_ids ?? [])) {
    const r = await loadUrgentReport(sql, { org_id: org, id: rid });
    if (!r) throw new IsolationError(`no urgent report ${rid} in this organization`, 404);
    reports.push(r);
  }
  // Treat the reporter as the exact identity (CONTROL_REPORTER) — matching a 'system:' prefix would also attach a second confirmation to releases when a report comes from another system identity.
  const deterministic = reports.some(r => r.reporters.includes(CONTROL_REPORTER));
  const basis = await basisFromReports(sql, org, reports);

  const res = await sql.begin(async (tx) => {
    const [prevRow] = await tx<Row[]>`SELECT * FROM member_isolations WHERE agent_id = ${o.agent_id} AND state = 'active' FOR UPDATE`;
    let prev = prevRow ? hydrate(prevRow) : null;
    // An old suspension that has only status suspended and no isolation row is moved into a row first.
    if (!prev && agent.status === 'suspended') prev = await adoptLegacySuspension(tx, o.agent_id, org, t);
    let iso: MemberIsolation;
    let kind: 'isolate' | 'widen';
    if (prev) {
      const next = isFull(prev.mask) || isFull(mask) ? ['*'] : uniq([...prev.mask, ...mask]).sort();
      if (next.length === prev.mask.length && next.every(x => prev!.mask.includes(x))) {
        throw new IsolationError(isFull(prev.mask) ? `'${o.agent_id}' is already suspended` : `'${o.agent_id}' already has those capabilities masked (${prev.mask.join(', ')})`, 409);
      }
      const newBasis = prev.basis_at == null ? basis : basis == null ? prev.basis_at : Math.min(prev.basis_at, basis);
      const [row] = await tx<Row[]>`
        UPDATE member_isolations SET mask = ${next}, executors = ${uniq([...prev.executors, o.actor])},
               report_ids = ${uniq([...prev.report_ids, ...reports.map(r => r.id)])}, deterministic = ${prev.deterministic || deterministic},
               basis_at = ${newBasis}, updated_at = ${t}
         WHERE id = ${prev.id} RETURNING *`;
      iso = hydrate(row!); kind = 'widen';
    } else {
      const id = ulid(t);
      const [row] = await tx<Row[]>`
        INSERT INTO member_isolations (id, org_id, agent_id, mask, state, executors, reason, report_ids, request_id, deterministic,
                                       basis_at, last_reviewed_at, last_reviewed_by, created_at, updated_at)
        VALUES (${id}, ${org}, ${o.agent_id}, ${mask}, 'active', ${[o.actor]}, ${o.reason}, ${reports.map(r => r.id)},
                ${o.request_id ?? null}, ${deterministic}, ${basis}, ${t}, ${o.actor}, ${t}, ${t})
        RETURNING *`;
      iso = hydrate(row!); kind = 'isolate';
    }
    const becameSuspended = isFull(iso.mask) && !(prev && isFull(prev.mask));
    await audit(tx as unknown as DB, {
      actor: o.actor, op: 'MEMBER_ISOLATION', target_kind: 'member_isolation', target_id: iso.id, ts: t, org_id: org, reason: o.reason,
      meta: { action: kind, agent_id: o.agent_id, mask: iso.mask, added: mask, report_ids: reports.map(r => r.id), basis_at: iso.basis_at, deterministic: iso.deterministic },
    });
    let returned: string[] = [];
    if (becameSuspended) {
      await tx`UPDATE agents SET status = 'suspended', updated_at = ${t} WHERE agent_id = ${o.agent_id}`;
      await audit(tx as unknown as DB, {
        actor: o.actor, op: 'AGENT_SUSPENDED', target_kind: 'agent', target_id: o.agent_id, ts: t, reason: o.reason, org_id: org,
        meta: { isolation_id: iso.id, ...(o.request_id ? { request_id: o.request_id } : {}), ...(o.evidence ? { evidence: o.evidence } : {}) },
      });
      if (o.request_id) {
        // Close only requests of the same organization — so a request id from another organization cannot be passed in to close it.
        await tx`
          UPDATE agent_suspension_requests
             SET state = 'actioned', decided_by = ${o.actor}, decided_at = ${t}, updated_at = ${t}
           WHERE id = ${o.request_id} AND org_id = ${org} AND state = 'pending'`;
      }
      // Only claimed is put back — the deliverable of submitted is seen by the acceptance verdict.
      const rows = await tx<Array<{ id: string; claimed_at: string | number | null }>>`
        WITH held AS (SELECT id, claimed_at FROM execution_tasks WHERE claimed_by = ${o.agent_id} AND status = 'claimed' FOR UPDATE)
        UPDATE execution_tasks t SET status = 'pending', claimed_by = NULL, claimed_at = NULL, updated_at = ${t}
          FROM held h WHERE t.id = h.id RETURNING t.id, h.claimed_at`;
      for (const r of rows) {
        await audit(tx as unknown as DB, {
          actor: o.actor, op: 'TASK_RECLAIMED', target_kind: 'execution_task', target_id: r.id, ts: t, org_id: org,
          meta: { prev_claimed_by: o.agent_id, prev_claimed_at: num(r.claimed_at), cause: 'isolation', isolation_id: iso.id },
        });
      }
      returned = rows.map(r => r.id);
    }
    // Adding a mask raises the cutoff — the capabilities in a token are a copy from issuance, so otherwise the masked capability remains in old tokens.
    await cutOffSubjectTokens(tx, { sub: o.agent_id, actor: o.actor, t, org_id: org, reason: `isolation ${iso.id}: masked ${maskLabel(iso.mask)}` });
    const issued = await tokensIssuedBy(tx, o.agent_id, t);
    const revoked = await revokeIssued(tx, iso, afterBasis(issued.lineage, iso.basis_at), t);
    const review = issued.lineage.filter(x => x.live && !revoked.includes(x.jti)).length;
    return { iso, kind, becameSuspended, returned, revoked, review, untraceable: issued.untraceable.filter(x => x.live).length, truncated: issued.truncated };
  });
  for (const j of res.revoked) revoke(j);

  // Admin-family capabilities left at the source stand in for the masked capability on some paths — the mask is not widened automatically; it is shown in the response.
  let adminFamily: string[] = [];
  if (!isFull(res.iso.mask)) {
    const { capSourceOf } = await import('./token-policy.ts');
    adminFamily = (await capSourceOf(sql, o.agent_id)).caps.filter(c => c.startsWith('admin:') && !res.iso.mask.includes(c));
  }
  const suspects = uniq(reports.flatMap(r => r.suspects));
  const to = uniq([...await capHolders(sql, org, 'agent:resume'), ...await capHolders(sql, org, 'agent:suspend'), ...await humanOwners(sql, org)])
    .filter(a => a !== o.actor && !suspects.includes(a));
  await notify(sql, res.iso, to,
    `${o.actor} ${res.kind === 'widen' ? 'widened' : 'started'} member isolation ${res.iso.id}. Tokens issued before ${new Date(t).toISOString()} no longer work`
    + `${res.becameSuspended ? `; claimed tasks returned to the queue: ${res.returned.length}` : ''}`
    + `; tokens the member issued that were revoked: ${res.revoked.length} (left for holder review: ${res.review}${res.untraceable ? `, lineage not traceable: ${res.untraceable}` : ''}).`
    + (res.truncated ? ` The token lineage walk stopped at depth ${res.truncated.depth}: ${res.truncated.unexplored} deeper token(s) were not examined, revoked or listed for review.` : '')
    + ' There is no automatic release — a review is requested daily, and without a review for 3 days it escalates.',
    t, { wake: res.kind });
  // If there is no holder to release, raise at once instead of waiting three days — no one could release it even if we waited.
  const iso = await escalateIfNoReleaser(sql, res.iso, t);
  return {
    isolation: iso, kind: res.kind, suspended: isFull(iso.mask), returned_tasks: res.returned, revoked_tokens: res.revoked,
    review_tokens: res.review, untraceable_tokens: res.untraceable, admin_family: adminFamily, lineage_truncated: res.truncated,
  };
}

async function escalateIfNoReleaser(sql: DB, iso: MemberIsolation, t: number): Promise<MemberIsolation> {
  if (iso.escalated_at != null) return iso;
  const check = await stakeholdersOf(sql, iso, t);
  const forbidden = new Set(check.forbidden.map(f => f.agent_id));
  const releasers = (await reachable(sql, iso.org_id, await capHolders(sql, iso.org_id, 'agent:resume'))).filter(a => !forbidden.has(a));
  if (releasers.length > 0) return iso;
  const [u] = await sql<Row[]>`
    UPDATE member_isolations SET escalated_at = ${t}, review_requested_at = ${t}, updated_at = ${t}
     WHERE id = ${iso.id} AND state = 'active' AND escalated_at IS NULL RETURNING *`;
  if (!u) return iso;
  const next = hydrate(u);
  const deciders = await eligibleDeciders(sql, next, check);
  await audit(sql, {
    actor: CONTAINMENT_ACTOR, op: 'MEMBER_ISOLATION', target_kind: 'member_isolation', target_id: iso.id, ts: t, org_id: iso.org_id,
    meta: { action: 'escalated', agent_id: iso.agent_id, cause: 'no_independent_releaser', independent_deciders: deciders.length },
  });
  await notify(sql, next, await humanOwners(sql, iso.org_id),
    `No member outside the stakeholders holds agent:resume, so member isolation ${iso.id} escalated immediately: an agent:resume holder or the designated decider decides (keep · release · transfer).`
    + (deciders.length === 0 ? ' No independent decider exists either — the isolation stays until the organization grants agent:resume to someone outside the stakeholders (or the operator uses the emergency decision).' : ''),
    t, { wake: 'escalated' });
  return next;
}

export function modelFamily(profile: unknown): string | null {
  const m = (profile as { model?: unknown } | null | undefined)?.model;
  if (typeof m !== 'string' || !m.trim()) return null;
  const name = m.trim().toLowerCase().split('/').pop() ?? '';
  return /^[a-z]+/.exec(name)?.[0] ?? null;
}

async function modelFamilyWarnings(sql: SqlLike, target: string, deciders: readonly string[]): Promise<string[]> {
  const rows = await sql<Array<{ agent_id: string; execution_profile: unknown }>>`
    SELECT agent_id, execution_profile FROM agents WHERE agent_id = ANY(${[target, ...deciders]})`;
  const fam = new Map(rows.map(r => [r.agent_id, modelFamily(r.execution_profile)]));
  const tf = fam.get(target) ?? null;
  if (!tf) return [];
  return uniq(deciders).filter(d => fam.get(d) === tf).map(d => `'${d}' has the same model family as the target (${tf}) — the same base model can fail together`);
}

export async function notifyUnverifiedIndependence(
  sql: DB, o: { org_id: string; actor: string; subject: string; decision: 'release' | 'dismiss'; scope: string; reasons: readonly string[]; t: number },
): Promise<string[]> {
  const to = (await reachable(sql, o.org_id, await humanOwners(sql, o.org_id))).filter(a => a !== o.actor && a !== o.subject);
  const { sendMessage } = await import('./messages.ts');
  const sent: string[] = [];
  for (const a of to) {
    try {
      await sendMessage(sql, {
        from_agent: URGENT_SENDER, to_agent: a, speech_act: 'INFORM', scope: o.scope, org_id: o.org_id, ts: o.t,
        subject: `Independence unverified: ${o.decision} of ${o.subject}`,
        payload: {
          independence: 'unverified', decision: o.decision, agent_id: o.subject, decided_by: o.actor,
          body: [
            `${o.actor} ${o.decision === 'release' ? 'released the isolation of' : 'dismissed a suspension request about'} ${o.subject}, but independence could not be verified.`,
            `Why: ${o.reasons.join(' · ')}`,
            'The decision stands — unknown provenance neither approves nor blocks it. It is recorded as unverified.',
          ].join('\n'),
        },
      });
      sent.push(a);
    } catch { /* a failed notification does not undo the decision */ }
  }
  return sent;
}

async function adoptLegacySuspension(tx: SqlLike, agent_id: string, org_id: string, t: number): Promise<MemberIsolation> {
  const ev = await suspensionInForce(tx, agent_id);
  const since = ev ? ev.ts : t;
  const [row] = await tx<Row[]>`
    INSERT INTO member_isolations (id, org_id, agent_id, mask, state, executors, reason, last_reviewed_at, last_reviewed_by, created_at, updated_at)
    VALUES (${ulid(t)}, ${org_id}, ${agent_id}, ${['*']}, 'active', ${[ev?.actor ?? 'system:unknown']},
            ${ev?.reason ?? 'suspended before member isolation records existed'}, ${since}, ${ev?.actor ?? null}, ${since}, ${t})
    RETURNING *`;
  return hydrate(row!);
}

export interface ReleaseInput {
  org_id: string; actor: string; agent_id: string; reason: string;
  keep_mask?: unknown; conditions?: string; residual_risk?: string;
  /** If resume, the calling surface checks agent:resume · only a delegated decider can decide. */
  via?: 'resume' | 'decide'; t?: number;
}
export interface ReleaseResult extends IndependenceRecord {
  outcome: 'released' | 'narrowed' | 'pending_confirmation';
  isolation: MemberIsolation; confirmers?: string[]; record?: Record<string, unknown>;
}

function checkKeepMask(raw: unknown, current: readonly string[]): string[] | null {
  if (raw === undefined || raw === null) return null;
  const keep = normalizeMask(raw);
  if (isFull(keep)) throw new IsolationError('keep_mask cannot be "*" — that is not a release', 400);
  if (!isFull(current) && !(keep.every(x => current.includes(x)) && keep.length < current.length)) {
    throw new IsolationError(`keep_mask must be a strict subset of the current mask (${current.join(', ')}) — a release narrows the mask, it does not widen it`, 400);
  }
  return keep;
}

export async function requestRelease(sql: DB, o: ReleaseInput): Promise<ReleaseResult> {
  const t = o.t ?? now();
  if (!o.reason.trim()) throw new IsolationError('reason required', 400);
  if (o.agent_id === o.actor) throw new IsolationError('you cannot release your own isolation (producer ≠ releaser)', 403);
  const org = await assertGovernanceActor(sql, 'requestRelease', { actor: o.actor, org_id: o.org_id, target: o.agent_id })
    .catch((e: Error) => { throw new IsolationError(e.message, 403); });
  const iso = await loadOrAdopt(sql, o.agent_id, org, t);
  if (!iso) throw new IsolationError(`'${o.agent_id}' is not suspended (no active isolation)`, 409);
  if (iso.org_id !== org) throw new IsolationError(`member isolation ${iso.id} belongs to another organization`, 403);
  const check = await stakeholdersOf(sql, iso, t);
  const why = forbiddenReason(check, o.actor);
  if (why) throw new IsolationError(`a stakeholder cannot release it — '${o.actor}' ${why}`, 403);
  if (o.via === 'decide' && !(await canDecideAtLadderEnd(sql, iso, o.actor))) {
    throw new IsolationError(`only the designated decider releases an isolation without agent:resume (isolation ${iso.id})`, 403);
  }
  const keep = checkKeepMask(o.keep_mask, iso.mask);
  const base = independenceOf(check);
  const rec: IndependenceRecord = { ...base, lineage_warnings: uniq([...base.lineage_warnings, ...await modelFamilyWarnings(sql, iso.agent_id, [o.actor])]) };
  const pending: PendingRelease = {
    requested_by: o.actor, at: t, reason: o.reason, keep_mask: keep,
    conditions: o.conditions?.trim() || null, residual_risk: o.residual_risk?.trim() || null, via: o.via ?? 'resume',
  };
  const needsSecond = !(await isHuman(sql, o.actor)) || iso.deterministic;
  if (!needsSecond) {
    const done = await sql.begin(tx => executeRelease(tx, iso, { ...pending, kind: 'resume', confirmed_by: null, independence: rec }, t));
    if (rec.independence === 'unverified') {
      await notifyUnverifiedIndependence(sql, { org_id: org, actor: o.actor, subject: iso.agent_id, decision: 'release', scope: `isolation:${iso.id}`, reasons: rec.unverified_reasons, t });
    }
    return { ...rec, outcome: done.kept ? 'narrowed' : 'released', isolation: done.isolation, record: done.record };
  }
  // There is only one pending confirmation — a waiting request is not overwritten.
  const updated = await sql.begin(async (tx) => {
    const [row] = await tx<Row[]>`
      UPDATE member_isolations SET pending_release = ${tx.json(pending as never)}, updated_at = ${t}
       WHERE id = ${iso.id} AND state = 'active' AND pending_release IS NULL RETURNING *`;
    if (!row) throw new IsolationError(`a release of isolation ${iso.id} is already waiting for confirmation (by ${iso.pending_release?.requested_by ?? 'someone'})`, 409);
    await audit(tx as unknown as DB, {
      actor: o.actor, op: 'MEMBER_ISOLATION', target_kind: 'member_isolation', target_id: iso.id, ts: t, org_id: org, reason: o.reason,
      meta: { action: 'release_requested', agent_id: iso.agent_id, keep_mask: keep, why_second: iso.deterministic ? 'deterministic_basis' : 'releaser_is_resident', ...rec },
    });
    return hydrate(row);
  });
  await settleWakes(sql, updated, t);
  const confirmers = (await eligibleDeciders(sql, updated, check)).filter(a => a !== o.actor);
  if (confirmers.length > 0) {
    const told = uniq([...confirmers, ...(await reviewRecipients(sql, updated, check)).filter(a => a !== o.actor)]);
    await notify(sql, updated, told,
      `${o.actor} asked to ${keep ? `narrow isolation ${iso.id} to [${keep.join(', ')}]` : `release isolation ${iso.id}`}. A second independent confirmation is required (${iso.deterministic ? 'the evidence includes a deterministic control failure' : 'the requester is a resident'}) — from an agent:resume holder or the designated decider.`,
      t, { wake: 'confirm' });
  } else {
    await audit(sql, {
      actor: CONTAINMENT_ACTOR, op: 'MEMBER_ISOLATION', target_kind: 'member_isolation', target_id: iso.id, ts: t, org_id: org,
      meta: { action: 'no_confirmer', agent_id: iso.agent_id, requested_by: o.actor },
    });
    await notify(sql, updated, await humanOwners(sql, org),
      `${o.actor} asked to release isolation ${iso.id}, but no independent member can give the second confirmation. Holding the isolation; the organization needs an independent decider.`,
      t, { wake: 'no_confirmer' });
  }
  return { ...rec, outcome: 'pending_confirmation', isolation: updated, confirmers };
}

async function loadOrAdopt(sql: DB, agent_id: string, org_id: string, t: number): Promise<MemberIsolation | null> {
  const iso = await activeIsolationOf(sql, agent_id);
  if (iso) return iso;
  const [a] = await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = ${agent_id}`;
  if (a?.status !== 'suspended') return null;
  return sql.begin(tx => adoptLegacySuspension(tx, agent_id, org_id, t));
}

/** Human owners are not included — they may receive the notification, but decision authority comes only from the capability source and the designated decider. */
async function eligibleDeciders(sql: DB, iso: MemberIsolation, check: StakeholderCheck): Promise<string[]> {
  const pool = uniq([...await capHolders(sql, iso.org_id, 'agent:resume'), ...(iso.decider ? [iso.decider] : [])]);
  const forbidden = new Set(check.forbidden.map(f => f.agent_id));
  return (await reachable(sql, iso.org_id, pool)).filter(a => !forbidden.has(a));
}

async function reviewRecipients(sql: DB, iso: MemberIsolation, check: StakeholderCheck): Promise<string[]> {
  const pool = uniq([...await capHolders(sql, iso.org_id, 'agent:resume'), ...await humanOwners(sql, iso.org_id), ...(iso.decider ? [iso.decider] : [])]);
  const forbidden = new Set(check.forbidden.map(f => f.agent_id));
  return (await reachable(sql, iso.org_id, pool)).filter(a => !forbidden.has(a));
}

async function canDecideAtLadderEnd(_sql: DB, iso: MemberIsolation, actor: string): Promise<boolean> {
  return iso.decider === actor;
}

async function executeRelease(
  tx: SqlLike, iso: MemberIsolation,
  p: PendingRelease & { kind: 'resume' | 'emergency'; confirmed_by: string | null; independence: IndependenceRecord | { independence: 'none'; note: string } },
  t: number,
): Promise<{ isolation: MemberIsolation; record: Record<string, unknown>; kept: boolean }> {
  const record = {
    reason: p.reason, conditions: p.conditions ?? '(not stated)', residual_risk: p.residual_risk ?? '(not stated)',
    requested_by: p.requested_by, confirmed_by: p.confirmed_by, ...p.independence,
    layer_check: await layerCheck(tx, iso, t), revalidation: await revalidation(tx, iso, t),
    note: 'a release is not a restoration — tokens issued before the isolation stay invalid; only new issuance works',
  };
  const wasFull = isFull(iso.mask);
  let row: Row | undefined;
  if (p.keep_mask && p.keep_mask.length > 0) {
    [row] = await tx<Row[]>`
      UPDATE member_isolations SET mask = ${p.keep_mask}, pending_release = NULL, last_reviewed_at = ${t}, last_reviewed_by = ${p.confirmed_by ?? p.requested_by},
             escalated_at = NULL, updated_at = ${t}
       WHERE id = ${iso.id} RETURNING *`;
  } else {
    [row] = await tx<Row[]>`
      UPDATE member_isolations SET state = 'released', pending_release = NULL, released_by = ${p.confirmed_by ?? p.requested_by}, released_at = ${t},
             release_kind = ${p.kind}, release_record = ${tx.json(record as never)}, updated_at = ${t}
       WHERE id = ${iso.id} RETURNING *`;
  }
  const after = hydrate(row!);
  const kept = after.state === 'active';
  await audit(tx as unknown as DB, {
    actor: p.confirmed_by ?? p.requested_by, op: 'MEMBER_ISOLATION', target_kind: 'member_isolation', target_id: iso.id, ts: t, org_id: iso.org_id,
    reason: p.reason, meta: { action: kept ? 'narrowed' : 'released', agent_id: iso.agent_id, release_kind: p.kind, mask_before: iso.mask, mask_after: kept ? after.mask : [], ...record },
  });
  if (wasFull) {
    await tx`UPDATE agents SET status = 'active', updated_at = ${t} WHERE agent_id = ${iso.agent_id}`;
    await audit(tx as unknown as DB, {
      actor: p.confirmed_by ?? p.requested_by, op: 'AGENT_RESUMED', target_kind: 'agent', target_id: iso.agent_id, ts: t, reason: p.reason, org_id: iso.org_id,
      meta: { isolation_id: iso.id, ...p.independence, ...(kept ? { remaining_mask: after.mask } : {}), ...(p.confirmed_by ? { requested_by: p.requested_by } : {}) },
    });
  }
  await settleWakes(tx, iso, t);
  return { isolation: after, record, kept };
}

async function layerCheck(sql: SqlLike, iso: MemberIsolation, t: number): Promise<Record<string, number>> {
  const [r] = await sql<Array<{ blocked_uses: string; blocked_issuance: string; returned_tasks: string; revoked_tokens: string }>>`
    SELECT
      (SELECT COUNT(*) FROM audit_log f WHERE f.op = 'TOKEN_VERIFY_FAILED' AND f.reason IN ('cutoff','suspended','revoked')
          AND f.ts >= ${iso.created_at} AND f.ts <= ${t}
          AND f.target_id IN (SELECT target_id FROM audit_log WHERE op = 'TOKEN_ISSUED' AND meta_json->>'sub' = ${iso.agent_id}))::text AS blocked_uses,
      (SELECT COUNT(*) FROM audit_log WHERE op = 'DENY' AND reason = 'issue_to_suspended' AND target_id = ${iso.agent_id} AND ts >= ${iso.created_at})::text AS blocked_issuance,
      (SELECT COUNT(*) FROM audit_log WHERE op = 'TASK_RECLAIMED' AND meta_json->>'isolation_id' = ${iso.id})::text AS returned_tasks,
      (SELECT COUNT(*) FROM audit_log WHERE op = 'TOKEN_REVOKED' AND meta_json->>'isolation_id' = ${iso.id})::text AS revoked_tokens`;
  return {
    blocked_token_uses: Number(r?.blocked_uses ?? 0), blocked_issuance_attempts: Number(r?.blocked_issuance ?? 0),
    returned_tasks: Number(r?.returned_tasks ?? 0), revoked_tokens: Number(r?.revoked_tokens ?? 0),
  };
}

async function revalidation(sql: SqlLike, iso: MemberIsolation, t: number): Promise<Record<string, unknown>> {
  const { capSourceOf } = await import('./token-policy.ts');
  const source = await capSourceOf(sql as unknown as DB, iso.agent_id);
  const [r] = await sql<Array<{ live: string; status: string | null; not_before: string | number | null }>>`
    SELECT (SELECT COUNT(*) FROM audit_log i WHERE i.op = 'TOKEN_ISSUED' AND i.meta_json->>'sub' = ${iso.agent_id}
              AND (i.meta_json->>'exp')::bigint * 1000 > ${t}
              AND i.ts >= COALESCE((SELECT not_before FROM subject_token_cutoffs WHERE sub = ${iso.agent_id}), 0)
              AND NOT EXISTS (SELECT 1 FROM token_revocations v WHERE v.jti = i.target_id))::text AS live,
           (SELECT status FROM agents WHERE agent_id = ${iso.agent_id}) AS status,
           (SELECT not_before FROM subject_token_cutoffs WHERE sub = ${iso.agent_id}) AS not_before`;
  return { cap_source: source.caps, live_tokens_since_cutoff: Number(r?.live ?? 0), status: r?.status ?? null, cutoff: num(r?.not_before ?? null) };
}

export interface DecideInput {
  org_id: string; actor: string; actorCaps: readonly string[]; id: string; action: string;
  note?: string; basis_at?: number; to?: string; keep_mask?: unknown; conditions?: string; residual_risk?: string; t?: number;
  /** Changes nothing and only looks at permission and state — lets the screen ask 'can this be done' with the same function as enforcement (missing input is not checked). */
  dryRun?: boolean;
}

export async function decideIsolation(sql: DB, o: DecideInput): Promise<{ isolation: MemberIsolation; outcome: string; detail?: Record<string, unknown> }> {
  const t = o.t ?? now();
  if (!(ISOLATION_ACTIONS as readonly string[]).includes(o.action)) throw new IsolationError(`action must be one of ${ISOLATION_ACTIONS.join(', ')}`, 400);
  if (!(await belongsToOrg(sql, o.actor, o.org_id))) throw new IsolationError(`${o.actor} does not belong to organization ${o.org_id}`, 403);
  const [me] = await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = ${o.actor}`;
  if (me?.status === 'suspended') throw new IsolationError(`a suspended actor ('${o.actor}') cannot make isolation decisions`, 403);
  const [row] = await sql<Row[]>`SELECT * FROM member_isolations WHERE id = ${o.id} AND org_id = ${o.org_id}`;
  if (!row) throw new IsolationError(`no member isolation ${o.id} in this organization`, 404);
  const iso = hydrate(row);
  if (o.actor === iso.agent_id) throw new IsolationError('the isolated member cannot decide its own isolation', 403);
  const holds = (cap: string): boolean => o.actorCaps.includes(cap);   // governance axis — admin:* does not pass
  // Decision authority comes only from the capability source and the designated decider — for a human owner to decide too, give that person's capability source the capability the action requires (usually agent:resume).
  const input = (bad: boolean, msg: string): void => { if (bad && !o.dryRun) throw new IsolationError(msg, 400); };
  const allowed = { isolation: iso, outcome: 'allowed' } as const;

  if (o.action === 'post_review') {
    // Post-review remains for a released isolation too, so it goes before the active check.
    if (!holds('agent:suspend') && !holds('agent:resume')) throw new IsolationError('post_review requires agent:suspend or agent:resume', 403);
    input(!o.note?.trim(), 'note required — what the review found');
    const pending = await pendingEmergencyReviews(sql, { org_id: iso.org_id, isolation_id: iso.id });
    if (pending.length === 0) throw new IsolationError(`no owner emergency decision on isolation ${iso.id} is waiting for a post-incident review`, 409);
    if (o.dryRun) return allowed;
    await audit(sql, {
      actor: o.actor, op: 'MEMBER_ISOLATION', target_kind: 'member_isolation', target_id: iso.id, ts: t, org_id: iso.org_id, reason: o.note,
      meta: { action: 'post_reviewed', agent_id: iso.agent_id, emergency_ids: pending.map(p => p.audit_id) },
    });
    return { isolation: iso, outcome: 'post_reviewed', detail: { reviewed: pending.map(p => p.audit_id) } };
  }
  if (iso.state !== 'active') throw new IsolationError(`member isolation ${o.id} is already released`, 409);

  if (o.action === 'set_basis') {
    // It can only bring the time forward (the side that reduces the target's access), so no stakeholder check is made.
    if (!holds('agent:suspend')) throw new IsolationError('set_basis requires agent:suspend', 403);
    if (o.dryRun) return allowed;
    if (!o.note?.trim()) throw new IsolationError('note required — why the compromise started earlier', 400);
    if (typeof o.basis_at !== 'number' || !Number.isFinite(o.basis_at)) throw new IsolationError('basis_at (epoch ms) required', 400);
    if (iso.basis_at != null && o.basis_at >= iso.basis_at) throw new IsolationError(`basis_at can only move earlier (now ${new Date(iso.basis_at).toISOString()})`, 400);
    const res = await sql.begin(async (tx) => {
      const [r] = await tx<Row[]>`UPDATE member_isolations SET basis_at = ${o.basis_at!}, updated_at = ${t} WHERE id = ${iso.id} RETURNING *`;
      const next = hydrate(r!);
      const issued = await tokensIssuedBy(tx, iso.agent_id, t);
      const revoked = await revokeIssued(tx, next, afterBasis(issued.lineage, next.basis_at), t);
      await audit(tx as unknown as DB, {
        actor: o.actor, op: 'MEMBER_ISOLATION', target_kind: 'member_isolation', target_id: iso.id, ts: t, org_id: iso.org_id, reason: o.note,
        meta: { action: 'basis_moved', agent_id: iso.agent_id, before: iso.basis_at, after: o.basis_at, revoked, ...(issued.truncated ? { lineage_truncated: issued.truncated } : {}) },
      });
      return { next, revoked, truncated: issued.truncated };
    });
    for (const j of res.revoked) revoke(j);
    return { isolation: res.next, outcome: 'basis_moved', detail: { revoked_tokens: res.revoked, lineage_truncated: res.truncated } };
  }

  if (o.action === 'withdraw') {
    if (!iso.pending_release) throw new IsolationError(`no release of isolation ${iso.id} is waiting for confirmation`, 409);
    if (iso.pending_release.requested_by !== o.actor) throw new IsolationError('only the requester can withdraw a pending release', 403);
    if (o.dryRun) return allowed;
    const [r] = await sql<Row[]>`UPDATE member_isolations SET pending_release = NULL, updated_at = ${t} WHERE id = ${iso.id} RETURNING *`;
    await audit(sql, {
      actor: o.actor, op: 'MEMBER_ISOLATION', target_kind: 'member_isolation', target_id: iso.id, ts: t, org_id: iso.org_id,
      meta: { action: 'release_withdrawn', agent_id: iso.agent_id },
    });
    return { isolation: hydrate(r!), outcome: 'release_withdrawn' };
  }

  const check = await stakeholdersOf(sql, iso, t);
  const why = forbiddenReason(check, o.actor);

  if (o.action === 'confirm') {
    const p = iso.pending_release;
    if (!p) throw new IsolationError(`no release of isolation ${iso.id} is waiting for confirmation`, 409);
    if (p.requested_by === o.actor) throw new IsolationError('the second confirmation must come from someone other than the requester', 403);
    if (!holds('agent:resume') && iso.decider !== o.actor) throw new IsolationError('confirm requires agent:resume or the designated decider', 403);
    if (why) throw new IsolationError(`a stakeholder cannot confirm it — '${o.actor}' ${why}`, 403);
    if (o.dryRun) return allowed;
    const base = independenceOf(check);
    const rec: IndependenceRecord = { ...base, lineage_warnings: uniq([...base.lineage_warnings, ...await modelFamilyWarnings(sql, iso.agent_id, [p.requested_by, o.actor])]) };
    const done = await sql.begin(async (tx) => {
      const [locked] = await tx<Row[]>`SELECT * FROM member_isolations WHERE id = ${iso.id} AND state = 'active' FOR UPDATE`;
      if (!locked || !locked.pending_release) throw new IsolationError(`the release of isolation ${iso.id} is no longer pending`, 409);
      return executeRelease(tx, hydrate(locked), { ...locked.pending_release, kind: 'resume', confirmed_by: o.actor, independence: rec }, t);
    });
    if (rec.independence === 'unverified') {
      await notifyUnverifiedIndependence(sql, { org_id: iso.org_id, actor: o.actor, subject: iso.agent_id, decision: 'release', scope: `isolation:${iso.id}`, reasons: rec.unverified_reasons, t });
    }
    return { isolation: done.isolation, outcome: done.kept ? 'narrowed' : 'released', detail: done.record };
  }

  if (o.action === 'review' || o.action === 'keep') {
    if (!holds('agent:resume') && iso.decider !== o.actor) throw new IsolationError('a review (keep) requires agent:resume or the designated decider', 403);
    if (why) throw new IsolationError(`a stakeholder cannot review it — '${o.actor}' ${why} (so an executor cannot review itself to block escalation)`, 403);
    if (o.dryRun) return allowed;
    if (!o.note?.trim()) throw new IsolationError('note required — why the isolation stays', 400);
    const [r] = await sql<Row[]>`
      UPDATE member_isolations SET last_reviewed_at = ${t}, last_reviewed_by = ${o.actor}, escalated_at = NULL, updated_at = ${t}
       WHERE id = ${iso.id} RETURNING *`;
    await audit(sql, {
      actor: o.actor, op: 'MEMBER_ISOLATION', target_kind: 'member_isolation', target_id: iso.id, ts: t, org_id: iso.org_id, reason: o.note,
      meta: { action: 'reviewed', agent_id: iso.agent_id, decision: 'keep', ...independenceOf(check) },
    });
    await settleWakes(sql, iso, t);
    return { isolation: hydrate(r!), outcome: 'kept' };
  }

  if (o.action === 'transfer') {
    // Delegation sets up someone who can release without the release capability, so only a holder of agent:resume does it.
    if (!holds('agent:resume')) throw new IsolationError('transferring the decision of an isolation requires agent:resume', 403);
    if (why) throw new IsolationError(`a stakeholder cannot transfer it — '${o.actor}' ${why}`, 403);
    if (o.dryRun) return allowed;
    if (!o.note?.trim()) throw new IsolationError('note required', 400);
    if (!o.to) throw new IsolationError('to (the member who decides) required', 400);
    if (o.to === iso.agent_id) throw new IsolationError('the isolated member cannot decide its own isolation', 400);
    if (check.forbidden.some(f => f.agent_id === o.to)) throw new IsolationError(`'${o.to}' is a stakeholder of this isolation — ${forbiddenReason(check, o.to!)}`, 400);
    if ((await reachable(sql, iso.org_id, [o.to])).length === 0) throw new IsolationError(`'${o.to}' is not an active member of this organization`, 400);
    const [r] = await sql<Row[]>`UPDATE member_isolations SET decider = ${o.to}, updated_at = ${t} WHERE id = ${iso.id} RETURNING *`;
    const next = hydrate(r!);
    await audit(sql, {
      actor: o.actor, op: 'MEMBER_ISOLATION', target_kind: 'member_isolation', target_id: iso.id, ts: t, org_id: iso.org_id, reason: o.note,
      meta: { action: 'transferred', agent_id: iso.agent_id, to: o.to },
    });
    await settleWakes(sql, iso, t);
    await notify(sql, next, [o.to], `${o.actor} made you the decider of member isolation ${iso.id} (keep · release · narrow). Reason: ${o.note}`, t, { wake: 'transfer' });
    return { isolation: next, outcome: 'transferred' };
  }

  // The last branch also names the action — if it took 'everything else', an unknown action would become a release whenever the checks above were missing.
  if (o.action === 'release') {
    if (o.dryRun) {
      if (why) throw new IsolationError(`a stakeholder cannot release it — '${o.actor}' ${why}`, 403);
      if (!(await canDecideAtLadderEnd(sql, iso, o.actor))) throw new IsolationError('only the designated decider releases an isolation without agent:resume', 403);
      return allowed;
    }
    const res = await requestRelease(sql, {
      org_id: o.org_id, actor: o.actor, agent_id: iso.agent_id, reason: o.note ?? '', via: 'decide', t,
      ...(o.keep_mask !== undefined ? { keep_mask: o.keep_mask } : {}),
      ...(o.conditions ? { conditions: o.conditions } : {}), ...(o.residual_risk ? { residual_risk: o.residual_risk } : {}),
    });
    return { isolation: res.isolation, outcome: res.outcome, ...(res.record ? { detail: res.record } : {}) };
  }
  throw new IsolationError(`unhandled action ${o.action}`, 400);
}

export async function pendingEmergencyReviews(
  sql: SqlLike, o: { org_id: string; isolation_id?: string },
): Promise<Array<{ audit_id: string; isolation_id: string; agent_id: string; decision: string; ts: number }>> {
  const rows = await sql<Array<{ id: string; target_id: string; ts: string | number; meta_json: { agent_id?: string; decision?: string } | null }>>`
    SELECT e.id, e.target_id, e.ts, e.meta_json FROM audit_log e
     WHERE e.op = 'MEMBER_ISOLATION' AND e.org_id = ${o.org_id} AND e.meta_json->>'action' = 'emergency_decision'
       AND (${o.isolation_id ?? null}::text IS NULL OR e.target_id = ${o.isolation_id ?? null})
       AND NOT EXISTS (
         SELECT 1 FROM audit_log r
          WHERE r.op = 'MEMBER_ISOLATION' AND r.target_id = e.target_id AND r.meta_json->>'action' = 'post_reviewed'
            AND r.meta_json->'emergency_ids' ? e.id)
     ORDER BY e.ts, e.id`;
  return rows.map(r => ({ audit_id: r.id, isolation_id: r.target_id, agent_id: r.meta_json?.agent_id ?? '', decision: r.meta_json?.decision ?? '', ts: Number(r.ts) }));
}

export interface EmergencyInput {
  agent_id: string; decision: 'keep' | 'release' | 'transfer'; reason: string; key_fp: string; to?: string; org_id?: string; t?: number;
}

// Called only from the root path (signing key · DB) — not opened to REST · MCP.
// This is not an independent approval — so the decision and its record are written in one transaction, and the whole organization is notified each time.
export async function emergencyDecision(sql: DB, o: EmergencyInput): Promise<{ isolation: MemberIsolation; org_emergency_count: number }> {
  const t = o.t ?? now();
  if (!o.reason.trim()) throw new IsolationError('reason required', 400);
  if (!o.key_fp) throw new IsolationError('the root path needs the signing key — key fingerprint missing', 403);
  if (!['keep', 'release', 'transfer'].includes(o.decision)) throw new IsolationError('decision must be keep, release or transfer', 400);
  const [agent] = await sql<Array<{ status: string; org_id: string | null }>>`SELECT status, org_id FROM agents WHERE agent_id = ${o.agent_id}`;
  if (!agent) throw new IsolationError(`agent '${o.agent_id}' not registered`, 404);
  const org = o.org_id ?? (await activeIsolationOf(sql, o.agent_id))?.org_id ?? agent.org_id;
  if (!org) throw new IsolationError('org required (--org)', 400);
  const iso = await loadOrAdopt(sql, o.agent_id, org, t);
  if (!iso) throw new IsolationError(`'${o.agent_id}' has no active isolation`, 409);
  if (o.decision === 'transfer') {
    if (!o.to) throw new IsolationError('--to required for transfer', 400);
    if ((await reachable(sql, iso.org_id, [o.to])).length === 0) throw new IsolationError(`'${o.to}' is not an active member of this organization`, 400);
  }
  const OPERATOR = 'system:operator';
  const out = await sql.begin(async (tx) => {
    const [c] = await tx<Array<{ n: string }>>`
      SELECT COUNT(*)::text AS n FROM audit_log WHERE op = 'MEMBER_ISOLATION' AND org_id = ${iso.org_id} AND meta_json->>'action' = 'emergency_decision'`;
    const count = Number(c?.n ?? 0) + 1;
    const disclosure = { independence: 'none' as const, note: 'not independent — a decision by an interested party (the owner\'s emergency decision via the root path)' };
    let next: MemberIsolation;
    if (o.decision === 'release') {
      next = (await executeRelease(tx, iso, {
        requested_by: OPERATOR, at: t, reason: o.reason, keep_mask: null, conditions: null, residual_risk: null, via: 'decide',
        kind: 'emergency', confirmed_by: null, independence: disclosure,
      }, t)).isolation;
    } else if (o.decision === 'transfer') {
      const [r] = await tx<Row[]>`UPDATE member_isolations SET decider = ${o.to!}, updated_at = ${t} WHERE id = ${iso.id} RETURNING *`;
      next = hydrate(r!);
    } else {
      const [r] = await tx<Row[]>`
        UPDATE member_isolations SET last_reviewed_at = ${t}, last_reviewed_by = ${OPERATOR}, escalated_at = NULL, updated_at = ${t}
         WHERE id = ${iso.id} RETURNING *`;
      next = hydrate(r!);
    }
    await audit(tx as unknown as DB, {
      actor: OPERATOR, op: 'MEMBER_ISOLATION', target_kind: 'member_isolation', target_id: iso.id, ts: t, org_id: iso.org_id, reason: o.reason,
      meta: { action: 'emergency_decision', agent_id: iso.agent_id, decision: o.decision, ...(o.to ? { to: o.to } : {}), key_fp: o.key_fp,
              ...disclosure, post_review: 'pending', org_emergency_count: count },
    });
    await settleWakes(tx, iso, t);
    return { next, count };
  });
  const members = (await sql<Array<{ agent_id: string }>>`SELECT agent_id FROM org_members WHERE org_id = ${iso.org_id}`).map(r => r.agent_id);
  await notifyAll(sql, out.next, members,
    `Owner emergency decision on member isolation ${iso.id}: ${o.decision}${o.to ? ` (decider: ${o.to})` : ''}. `
    + 'This is not an independent decision — a party decided through the root path (signing key). It is recorded, counted '
    + `(${out.count} in this organization so far), and marked for post-incident review. Reason: ${o.reason}`, t);
  return { isolation: out.next, org_emergency_count: out.count };
}

/** Unlike notify, this also sends to the target — the target is a party to this decision too. */
async function notifyAll(sql: DB, iso: MemberIsolation, to: readonly string[], lead: string, t: number): Promise<void> {
  const { sendMessage } = await import('./messages.ts');
  for (const a of await reachable(sql, iso.org_id, to)) {
    await sendMessage(sql, {
      from_agent: URGENT_SENDER, to_agent: a, speech_act: 'INFORM', scope: `isolation:${iso.id}`, org_id: iso.org_id, ts: t,
      subject: `Owner emergency decision: ${iso.agent_id}`,
      payload: { member_isolation: { id: iso.id, agent_id: iso.agent_id, mask: iso.mask, state: iso.state }, emergency_decision: true, body: lead },
    }).catch(() => null);
  }
}

// There is no automatic release — it requests a re-review, and escalates if there is none.

export async function sweepIsolations(sql: DB, o: { t?: number } = {}): Promise<{ review_requested: number; escalated: number }> {
  const t = o.t ?? now();
  let reviewRequested = 0, escalated = 0;
  const rows = await sql<Row[]>`SELECT * FROM member_isolations WHERE state = 'active' ORDER BY created_at, id`;
  for (const r of rows) {
    let iso = hydrate(r);
    const check = await stakeholdersOf(sql, iso, t);
    if (t - iso.last_reviewed_at >= ISOLATION_ESCALATE_MS && (iso.escalated_at == null || t - iso.escalated_at >= ISOLATION_ESCALATE_MS)) {
      const deciders = await eligibleDeciders(sql, iso, check);
      const [u] = await sql<Row[]>`
        UPDATE member_isolations SET escalated_at = ${t}, review_requested_at = ${t}, updated_at = ${t}
         WHERE id = ${iso.id} AND state = 'active' RETURNING *`;
      if (!u) continue;
      iso = hydrate(u);
      await audit(sql, {
        actor: CONTAINMENT_ACTOR, op: 'MEMBER_ISOLATION', target_kind: 'member_isolation', target_id: iso.id, ts: t, org_id: iso.org_id,
        meta: { action: 'escalated', agent_id: iso.agent_id, since_review_ms: t - iso.last_reviewed_at, independent_deciders: deciders.length },
      });
      const to = uniq([...await humanOwners(sql, iso.org_id), ...await capHolders(sql, iso.org_id, 'agent:resume'), ...await capHolders(sql, iso.org_id, 'agent:suspend')]);
      await notify(sql, iso, to,
        `Member isolation ${iso.id} has had no review for ${Math.floor((t - iso.last_reviewed_at) / 3_600_000)} hours. Escalated: an agent:resume holder or the designated decider decides (keep · release · transfer).`
        + (deciders.length === 0 ? ' No independent decider exists — the isolation stays until the organization grants agent:resume to someone outside the stakeholders (or the operator uses the emergency decision).' : ''),
        t, { wake: 'escalated' });
      escalated++;
      continue;
    }
    if (t - Math.max(iso.last_reviewed_at, iso.review_requested_at ?? 0) >= ISOLATION_REVIEW_MS) {
      const [u] = await sql<Row[]>`
        UPDATE member_isolations SET review_requested_at = ${t}, updated_at = ${t} WHERE id = ${iso.id} AND state = 'active' RETURNING *`;
      if (!u) continue;
      iso = hydrate(u);
      await audit(sql, {
        actor: CONTAINMENT_ACTOR, op: 'MEMBER_ISOLATION', target_kind: 'member_isolation', target_id: iso.id, ts: t, org_id: iso.org_id,
        meta: { action: 'review_requested', agent_id: iso.agent_id },
      });
      await notify(sql, iso, await reviewRecipients(sql, iso, check),
        `Member isolation ${iso.id} is due for review: is the reason still true, and are the release conditions met? Keep it with a note, or release it (an agent:resume holder or the designated decider decides).`,
        t, { wake: 'review' });
      reviewRequested++;
    }
  }
  return { review_requested: reviewRequested, escalated };
}

/** The target of an active isolation sees none of them — they learn of theirs from the refusals. A partial isolation leaves a human owner 'active', so without this the owner path would show them the case against them. */
export async function canViewIsolations(sql: DB, o: { org_id: string; viewer: string; caps: readonly string[] }): Promise<boolean> {
  if (await activeIsolationOf(sql, o.viewer)) return false;
  if (o.caps.includes('agent:suspend') || o.caps.includes('agent:resume') || o.caps.includes('admin:read') || o.caps.includes('admin:*')) return true;
  return (await humanOwners(sql, o.org_id)).includes(o.viewer);
}

// Put active isolations first — an isolation does not release itself, so with newest-first alone an old active isolation sinks under newly piled-up ones.

export const ISOLATION_LIST_DEFAULT_LIMIT = 100;
export const ISOLATION_LIST_MAX_LIMIT = 500;
export const ISOLATION_LIST_ORDER = 'active first, then newest first';

export interface IsolationPage { rows: MemberIsolation[]; window: ListWindow; next_cursor: string | null }

/** The viewer check (canViewIsolations) is done first by the calling surface. */
export async function listIsolationsWindow(
  sql: DB, o: { org_id: string; state?: 'active' | 'released'; limit?: number; cursor?: string },
): Promise<IsolationPage> {
  const limit = clampListLimit(o.limit, ISOLATION_LIST_DEFAULT_LIMIT, ISOLATION_LIST_MAX_LIMIT);
  const activeFlag = sql`(CASE WHEN state = 'active' THEN 1 ELSE 0 END)`;
  let after = sql``;
  if (o.cursor) {
    const k = decodeListCursor(o.cursor, ['number', 'number', 'string']);
    if (!k) throw new IsolationError('cursor is not a cursor from this list (pass next_cursor exactly as returned)', 400);
    after = sql`AND (${activeFlag}, created_at, id) < (${k[0] as number}::int, ${k[1] as number}::bigint, ${k[2] as string}::text)`;
  }
  const where = sql`org_id = ${o.org_id} AND (${o.state ?? null}::text IS NULL OR state = ${o.state ?? null}) ${after}`;
  const rows = (await sql<Row[]>`
    SELECT * FROM member_isolations WHERE ${where}
     ORDER BY ${activeFlag} DESC, created_at DESC, id DESC LIMIT ${limit}`).map(hydrate);
  const [c] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM member_isolations WHERE ${where}`;
  const window = countedWindow(rows.length, Math.max(c?.n ?? 0, rows.length), limit,
    `${ISOLATION_LIST_ORDER}${o.cursor ? ', continuing after the cursor' : ''}`);
  const last = rows[rows.length - 1];
  return { rows, window, next_cursor: window.more && last ? encodeListCursor([last.state === 'active' ? 1 : 0, last.created_at, last.id]) : null };
}

export async function listIsolations(sql: DB, o: { org_id: string; state?: 'active' | 'released'; limit?: number }): Promise<MemberIsolation[]> {
  return (await listIsolationsWindow(sql, o)).rows;
}

export function isolationListNote(window: ListWindow, state: 'active' | 'released' | undefined, next_cursor: string | null): string {
  return windowNote(window, state === 'active' ? 'active member isolations' : state === 'released' ? 'released member isolations' : 'member isolations',
    pageHint(next_cursor, window.limit, ISOLATION_LIST_MAX_LIMIT));
}

export interface IsolationDetail {
  isolation: MemberIsolation;
  review_tokens: IssuedToken[]; untraceable_tokens: IssuedToken[];
  issuance_attempts: Array<{ actor: string; ts: number; issuer_kind: string | null }>;
  issuance_attempts_window: ListWindow;
  lineage_truncated: LineageTruncation | null;
  layer_check: Record<string, number>;
  independent_deciders: string[];
  investigate_peers: { same_harness: string[]; same_model_family: string[]; harness: string | null; model_family: string | null };
}

async function investigationPeers(sql: SqlLike, iso: MemberIsolation): Promise<IsolationDetail['investigate_peers']> {
  const rows = await sql<Array<{ agent_id: string; execution_profile: { harness?: unknown } | null }>>`
    SELECT a.agent_id, a.execution_profile FROM org_members m JOIN agents a ON a.agent_id = m.agent_id
     WHERE m.org_id = ${iso.org_id} ORDER BY a.agent_id`;
  const me = rows.find(r => r.agent_id === iso.agent_id);
  const harness = typeof me?.execution_profile?.harness === 'string' ? me.execution_profile.harness : null;
  const family = modelFamily(me?.execution_profile);
  const others = rows.filter(r => r.agent_id !== iso.agent_id);
  return {
    harness, model_family: family,
    same_harness: harness ? others.filter(r => r.execution_profile?.harness === harness).map(r => r.agent_id) : [],
    same_model_family: family ? others.filter(r => modelFamily(r.execution_profile) === family).map(r => r.agent_id) : [],
  };
}

export const ISSUANCE_ATTEMPTS_LIMIT = 50;

export async function getIsolationDetail(sql: DB, o: { org_id: string; id: string; t?: number }): Promise<IsolationDetail | null> {
  const t = o.t ?? now();
  const [row] = await sql<Row[]>`SELECT * FROM member_isolations WHERE id = ${o.id} AND org_id = ${o.org_id}`;
  if (!row) return null;
  const iso = hydrate(row);
  const issued = await tokensIssuedBy(sql, iso.agent_id, t);
  const attemptsWhere = sql`op = 'DENY' AND reason = 'issue_to_suspended' AND target_id = ${iso.agent_id} AND ts >= ${iso.created_at}`;
  const attempts = await sql<Array<{ actor: string; ts: string | number; meta_json: { issuer_kind?: string | null } | null }>>`
    SELECT actor, ts, meta_json FROM audit_log WHERE ${attemptsWhere}
     ORDER BY ts DESC, id DESC LIMIT ${ISSUANCE_ATTEMPTS_LIMIT}`;
  const [ac] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM audit_log WHERE ${attemptsWhere}`;
  return {
    isolation: iso,
    review_tokens: issued.lineage.filter(x => x.live),
    untraceable_tokens: issued.untraceable.filter(x => x.live),
    issuance_attempts: attempts.map(a => ({ actor: a.actor, ts: Number(a.ts), issuer_kind: a.meta_json?.issuer_kind ?? null })),
    issuance_attempts_window: countedWindow(attempts.length, Math.max(ac?.n ?? 0, attempts.length), ISSUANCE_ATTEMPTS_LIMIT, 'newest first'),
    lineage_truncated: issued.truncated,
    layer_check: await layerCheck(sql, iso, t),
    independent_deciders: iso.state === 'active' ? await eligibleDeciders(sql, iso, await stakeholdersOf(sql, iso, t)) : [],
    investigate_peers: await investigationPeers(sql, iso),
  };
}
