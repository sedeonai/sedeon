import type { DB } from './db.ts';
import { now } from './db.ts';
import { countedWindow, windowNote, clipWithMarker, type ListWindow } from './list-window.ts';

/** MCP enum, REST validation and the console use this list as is — written separately they would diverge. */
export const CHANGELOG_KINDS = [
  'mission_changed',
  'okr_changed',
  'objective_changed',
  'kr_changed',
  'canon_proposed',
  'canon_ratified',
  'canon_adopted',
  'canon_superseded',
  'canon_revoked',
  'canon_under_review',
  'canon_reaffirmed',
  'canon_challenged',
  'canon_annotated',
  /** Comes only from old audit rows ('canon:promote') — nothing writes it now, but it is kept so past records can be read. */
  'canon_promoted',
  'meeting_decided',
] as const;
export type ChangelogKind = typeof CHANGELOG_KINDS[number];

export interface ChangelogItem {
  ts: number;
  kind: ChangelogKind;
  actor: string;
  target_id: string;
  title: string;
  source_id?: string;
  meta: {
    meeting_id?: string;
    meeting_topic?: string;
    holder?: string;
    quarter?: string;
    confidential?: boolean;
    event?: string;
    superseded_by?: string;
    via?: string;
    change?: string;
    status?: string;
    outcome?: string;
    objective_ref?: string;
  };
}

// In the vocabulary table below, the order of OKR target keys is the priority — if one meta has several event keys (a propose row also has status), the earlier one is the event.
// jsonb does not preserve key order, so it cannot be decided by meta's first key.
export type ChangelogVocabEntry =
  | { kind: ChangelogKind; change?: string }
  | { kinds: readonly ChangelogKind[]; rule: string }
  | { excluded: string };

export const CHANGELOG_AUDIT_VOCABULARY: Readonly<Record<string, ChangelogVocabEntry>> = {
  'org:mission': { kind: 'mission_changed' },
  'org:okr': { kind: 'okr_changed' },
  'canon:propose': { kind: 'canon_proposed' },
  'canon:ratify': { kind: 'canon_ratified' },
  'canon:adopt': { kind: 'canon_adopted' },
  'canon:operational': { kind: 'canon_adopted' },
  'canon:supersede': { kind: 'canon_superseded' },
  'canon:revoke': { kind: 'canon_revoked' },
  'canon:annotate': { kind: 'canon_annotated' },
  'canon:promote': { kind: 'canon_promoted' },
  'canon:confidential': { excluded: 'visibility flag only — the premise did not change, and announcing it would show a now-confidential title' },
  'canon:tier': { excluded: 'classification metadata (type · volatility · stakes) — canon.get shows the current values' },
  'canon_review:continue': { excluded: 'duplicate — org.ts resolveCanonReview records the same decision as reason canon_review_resolved, which is the row read' },
  'canon_review:withdraw': { excluded: 'duplicate — org.ts resolveCanonReview records the same decision as reason canon_review_resolved, which is the row read' },
  'challenge:open': { kind: 'canon_challenged' },
  'challenge:resolve_vote': { kinds: ['canon_revoked', 'canon_reaffirmed'], rule: 'executed revoked on a candidate → canon_revoked (via challenge); executed upheld → canon_reaffirmed; executed revoked on an adopted canon keeps it binding (listed by reason canon_evidence_refuted instead); a vote below quorum is not a decision' },
  'reason:canon_review_resolved': { kinds: ['canon_revoked', 'canon_reaffirmed'], rule: 'decision withdraw → canon_revoked (via review); continue → canon_reaffirmed (via review)' },
  'reason:canon_evidence_refuted': { kind: 'canon_under_review' },
  'reason:canon_conflict_detected': { excluded: 'advisory — the proposal itself is listed as canon_proposed, and its author got a meeting suggestion' },
  'objective:propose': { kind: 'objective_changed', change: 'proposed' },
  'objective:migration_executed': { kind: 'objective_changed', change: 'superseded' },
  'objective:review_request_accepted': { kind: 'objective_changed', change: 'retrospective' },
  'objective:objective_review': { kind: 'objective_changed', change: 'retrospective' },
  'objective:objective_challenge': { kind: 'objective_changed', change: 'challenged' },
  'objective:challenge_decision': { kind: 'objective_changed', change: 'challenge_decided' },
  'objective:objective_ref': { kind: 'objective_changed', change: 'set' },
  'objective:status': { kinds: ['objective_changed'], rule: "status 'rejected' → change rejected (sent back to its proposer); any other status → change status" },
  'objective:planning_review': { excluded: 'advisory annotation — planning.list_objective_reviews shows it' },
  'objective:planning_review_reply': { excluded: 'advisory annotation — planning.list_objective_reviews shows it' },
  'objective:review_request': { excluded: 'a request to open a retrospective — process, not a decision' },
  'objective:review_request_rejected': { excluded: 'a request to open a retrospective was declined — process, not a decision' },
  'objective:review_author': { excluded: 'retrospective authoring step — planning.list_objective_reviews shows its state' },
  'objective:review_validation': { excluded: 'retrospective validation step — planning.list_objective_reviews shows its state' },
  'objective:migration_plan': { excluded: 'a migration plan changes nothing until executed — the execution is listed' },
  'objective:migration_decision': { excluded: 'approval of a migration plan changes nothing until executed — the execution is listed' },
  'org_node:endorse': { kind: 'objective_changed', change: 'endorsed' },
  'org_node:endorse_belief': { excluded: 'node-scoped endorsement of a canon — its organization-wide standing did not change' },
  'org_node:label': { excluded: 'organization structure, not governance content' },
  'org_node:parent_node_id': { excluded: 'organization structure, not governance content' },
  'org_node:deleted': { excluded: 'organization structure, not governance content' },
  'kr:propose_kr': { kind: 'kr_changed', change: 'proposed' },
  'kr:ratify_kr': { kinds: ['kr_changed'], rule: "'active' → change ratified; 'review_rejected' → change rejected; 'pack_metric_pending' changed nothing" },
  'kr:retire_kr': { kind: 'kr_changed', change: 'retired' },
  'kr:kr_outcome': { kind: 'kr_changed', change: 'decided' },
  'kr:review_status': { kind: 'kr_changed', change: 'rejected' },
  'kr:kr_outcome_claim': { excluded: 'a claim is input to a decision — the decision is listed' },
  'kr:kr_execution': { excluded: 'execution report (completed is not satisfied) — the outcome decision is listed' },
  'kr:notify_failed': { excluded: 'delivery failure of a notice, not a governance change' },
  'op:PROPOSAL_WITHDRAWN': { kind: 'kr_changed', change: 'withdrawn' },
  'key_result:kr_type_changed': { kind: 'kr_changed', change: 'retyped' },
  'key_result:kr_review': { excluded: 'machine static review verdict, recorded on every define/ratify — the ratification is listed' },
  'op:FRICTION_DERIVED': { excluded: 'derived friction signal (a decision left waiting, a meeting loop, review churn) — about the process, not a governance change; the friction surfaces show it' },
  'op:MEETING_LOOP_CAPPED': { excluded: 'auto-convene cap signal for a ref that meetings did not resolve — about the process, not a governance change' },
};

export function changelogAuditKey(row: { target_kind: string; op: string; reason?: string | null; meta?: Record<string, unknown> | null }): string | null {
  const meta = row.meta ?? {};
  if (row.target_kind === 'memory') {
    for (const fam of MEMORY_FAMILIES) {
      const v = meta[fam];
      if (v !== undefined && v !== null) return `${fam}:${String(v)}`;
    }
    return row.reason ? `reason:${row.reason}` : null;
  }
  if (row.op !== 'WRITE') return `op:${row.op}`;
  const prefix = `${row.target_kind}:`;
  for (const key of Object.keys(CHANGELOG_AUDIT_VOCABULARY)) {
    if (key.startsWith(prefix) && Object.prototype.hasOwnProperty.call(meta, key.slice(prefix.length))) return key;
  }
  const keys = Object.keys(meta).sort();
  return keys.length ? `${prefix}{${keys.join(',')}}` : null;
}
const MEMORY_FAMILIES = ['canon', 'canon_review', 'challenge', 'org'] as const;
const MEMORY_REASONS = Object.keys(CHANGELOG_AUDIT_VOCABULARY).filter(k => k.startsWith('reason:')).map(k => k.slice('reason:'.length));
const OKR_TARGET_KINDS = ['objective', 'kr', 'org_node', 'key_result'] as const;

export const CHANGELOG_DEFAULT_LIMIT = 200;
export const CHANGELOG_MAX_LIMIT = 500;
export function changelogLimit(limit: unknown): number {
  if (limit === undefined || limit === null) return CHANGELOG_DEFAULT_LIMIT;
  const n = Number(limit);
  if (!Number.isFinite(n)) return CHANGELOG_DEFAULT_LIMIT;
  return Math.min(CHANGELOG_MAX_LIMIT, Math.max(1, Math.floor(n)));
}
export const CHANGELOG_ORDER = 'oldest first; when cut, the newest are kept';

export interface GetChangelogOpts {
  /** If empty, all organizations (operator, internal use). */
  org_id?: string;
  since: number;
  until?: number;
  kinds?: ChangelogKind[];
  limit?: number;
  before?: string;
  /** The default true shows even confidential items — if the viewer cannot see confidential items, pass false so they drop out of both rows and counts. */
  confidential?: boolean;
  /** If not given, meetings hidden by an urgent report are also shown — always pass it when there is a viewer. */
  viewer?: string;
}

export interface ChangelogPage {
  items: ChangelogItem[];
  window: ListWindow;
  since: number;
  until: number;
  /** The until value the query actually used — re-measuring the time at response would drop items between it and the next since. */
  next_since: number;
  earlier_before: string | null;
  unrecognized_events: string[];
}

function parseBefore(before: string): { ts: number; id: string } {
  const i = before.indexOf(':');
  const ts = i > 0 ? Number(before.slice(0, i)) : NaN;
  const id = i > 0 ? before.slice(i + 1) : '';
  if (!Number.isFinite(ts) || !id) throw new Error(`changelog: before must be the earlier_before value of a previous response ("<ts>:<id>") — got '${before}'`);
  return { ts, id };
}
const keyOf = (it: ChangelogItem): string => it.source_id ?? it.target_id;
function cmpItems(a: ChangelogItem, b: ChangelogItem): number {
  const ka = keyOf(a), kb = keyOf(b);
  return a.ts - b.ts || (ka < kb ? -1 : ka > kb ? 1 : 0);
}

type Meta = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
/** Did two timestamps come from the same request — consecutive writes in one request are separated by ms. */
const near = (a: unknown, b: number): boolean => Number.isFinite(Number(a)) && Math.abs(Number(a) - b) <= 10_000;

function classifyMemory(key: string, entry: ChangelogVocabEntry, meta: Meta, memMeta: Meta, ts: number): { kind: ChangelogKind; via?: string } | null {
  if ('excluded' in entry) return null;
  if ('kind' in entry) return { kind: entry.kind };
  if (key === 'reason:canon_review_resolved') {
    return meta['decision'] === 'withdraw' ? { kind: 'canon_revoked', via: 'review' }
      : meta['decision'] === 'continue' ? { kind: 'canon_reaffirmed', via: 'review' } : null;
  }
  if (key === 'challenge:resolve_vote') {
    if (meta['executed'] !== true) return null;
    if (meta['resolution'] === 'upheld') return { kind: 'canon_reaffirmed', via: 'challenge' };
    if (meta['resolution'] !== 'revoked') return null;
    // Adopted canon does not come down even if the vote passes — only its grounds are refuted and it goes to human review (that event is raised separately as canon_under_review).
    // An old row without endorsement_retained is identified by the traces the same request left (uncanon_at, review_opened_at).
    if (meta['endorsement_retained'] === true) return null;
    if (meta['endorsement_retained'] === false || near(memMeta['uncanon_at'], ts)) return { kind: 'canon_revoked', via: 'challenge' };
    if (memMeta['review_reason'] === 'evidence_refuted' && near(memMeta['review_opened_at'], ts)) return null;
    return String(memMeta['canon']) === 'true' ? null : { kind: 'canon_revoked', via: 'challenge' };
  }
  return null;
}

function classifyOkr(key: string, entry: ChangelogVocabEntry, meta: Meta): { kind: ChangelogKind; change: string; status?: string; outcome?: string } | null {
  if ('excluded' in entry) return null;
  if ('kind' in entry) {
    const change = entry.change ?? 'changed';
    return {
      kind: entry.kind, change,
      ...(change === 'decided' && str(meta['kr_outcome']) ? { outcome: str(meta['kr_outcome'])! } : {}),
      ...(change === 'retrospective' && str(meta['outcome']) ? { outcome: str(meta['outcome'])! } : {}),
      ...(change === 'challenge_decided' && str(meta['challenge_decision']) ? { status: str(meta['challenge_decision'])! } : {}),
    };
  }
  if (key === 'objective:status') {
    const s = str(meta['status']);
    return s === 'rejected' ? { kind: 'objective_changed', change: 'rejected' } : { kind: 'objective_changed', change: 'status', ...(s ? { status: s } : {}) };
  }
  if (key === 'kr:ratify_kr') {
    return meta['ratify_kr'] === 'active' ? { kind: 'kr_changed', change: 'ratified' }
      : meta['ratify_kr'] === 'review_rejected' ? { kind: 'kr_changed', change: 'rejected' } : null;
  }
  return null;
}

/** If it overflows, drop the older ones and keep the latest limit items — what a returning resident has to catch up on is the recent change. */
export async function getChangelogWindow(sql: DB, opts: GetChangelogOpts): Promise<ChangelogPage> {
  const until = opts.until ?? now();
  const limit = changelogLimit(opts.limit);
  const filterKinds = opts.kinds && opts.kinds.length > 0 ? new Set<ChangelogKind>(opts.kinds) : null;
  const want = (k: ChangelogKind): boolean => !filterKinds || filterKinds.has(k);
  const seeConf = opts.confidential ?? true;
  const before = opts.before ? parseBefore(opts.before) : null;
  const org = opts.org_id;
  const items: ChangelogItem[] = [];
  const unrecognized = new Set<string>();

  // Filter by memory's organization — for an old row with empty org_id, user_id is the organization.
  const memKinds = CHANGELOG_KINDS.filter(k => k.startsWith('canon_') || k === 'mission_changed' || k === 'okr_changed');
  if (memKinds.some(want)) {
    const rows = await sql<Array<{
      id: string; ts: string | number; actor: string; reason: string | null; meta: Meta | null; target_id: string;
      title: string; holder: string | null; mem_meta: Meta | null;
    }>>`
      SELECT a.id, a.ts, a.actor, a.reason, a.meta_json AS meta, a.target_id,
             m.topic_summary AS title, m.holder, m.meta_json AS mem_meta
        FROM audit_log a
        JOIN memories m ON m.id = a.target_id
       WHERE a.op = 'WRITE' AND a.target_kind = 'memory'
         AND a.ts > ${opts.since} AND a.ts <= ${until}
         AND (a.meta_json ?| ${[...MEMORY_FAMILIES]}::text[] OR a.reason = ANY(${MEMORY_REASONS}::text[]))
         ${org !== undefined ? sql`AND COALESCE(m.org_id, m.user_id) = ${org}` : sql``}
       ORDER BY a.ts, a.id`;
    const meetingIds = new Set<string>();
    for (const r of rows) {
      const meta = r.meta ?? {}, memMeta = r.mem_meta ?? {};
      const ts = Number(r.ts);
      const key = changelogAuditKey({ target_kind: 'memory', op: 'WRITE', reason: r.reason, meta });
      const entry = key ? CHANGELOG_AUDIT_VOCABULARY[key] : undefined;
      if (!key || !entry) { if (key) unrecognized.add(key); continue; }
      const cls = classifyMemory(key, entry, meta, memMeta, ts);
      if (!cls || !want(cls.kind)) continue;
      const confidential = memMeta['confidential'] === true || meta['confidential'] === true;
      if (confidential && !seeConf) continue;
      const isCanon = cls.kind.startsWith('canon_');
      const meetingId = isCanon ? (str(meta['meeting_id']) ?? str(memMeta['meeting_id'])) : undefined;
      if (meetingId) meetingIds.add(meetingId);
      items.push({
        ts, kind: cls.kind, actor: r.actor, target_id: r.target_id, title: r.title, source_id: r.id,
        meta: {
          event: key,
          ...(isCanon && r.holder ? { holder: r.holder } : {}),
          ...(meetingId ? { meeting_id: meetingId } : {}),
          ...(!isCanon && str(meta['quarter']) ? { quarter: str(meta['quarter'])! } : {}),
          ...(cls.kind === 'canon_superseded' && str(meta['superseded_by']) ? { superseded_by: str(meta['superseded_by'])! } : {}),
          ...(cls.via ? { via: cls.via } : {}),
          ...(confidential ? { confidential: true } : {}),
        },
      });
    }
    if (meetingIds.size) {
      const topics = new Map((await sql<Array<{ id: string; topic: string }>>`
        SELECT id, topic FROM meetings WHERE id = ANY(${[...meetingIds]}::text[])`).map(m => [m.id, m.topic]));
      for (const it of items) {
        const t = it.meta.meeting_id ? topics.get(it.meta.meeting_id) : undefined;
        if (t) it.meta.meeting_topic = t;
      }
    }
  }

  // The organization is filtered by the audit row's org (from the signed token); only for an old row with empty org, take the target row's organization.
  if (want('objective_changed') || want('kr_changed')) {
    const rows = await sql<Array<{
      id: string; ts: string | number; actor: string; op: string; target_kind: string; target_id: string; reason: string | null; meta: Meta | null; org_id: string | null;
    }>>`
      SELECT a.id, a.ts, a.actor, a.op, a.target_kind, a.target_id, a.reason, a.meta_json AS meta, a.org_id
        FROM audit_log a
       WHERE a.target_kind = ANY(${[...OKR_TARGET_KINDS]}::text[]) AND a.op NOT IN ('READ', 'DENY')
         AND a.ts > ${opts.since} AND a.ts <= ${until}
         ${org !== undefined ? sql`AND (a.org_id = ${org} OR (a.org_id IS NULL AND (
               EXISTS (SELECT 1 FROM objectives o WHERE o.id = a.target_id AND o.org_id = ${org})
            OR EXISTS (SELECT 1 FROM key_results k WHERE k.id = a.target_id AND k.org_id = ${org}))))` : sql``}
       ORDER BY a.ts, a.id`;
    type Pending = { row: typeof rows[number]; key: string; cls: NonNullable<ReturnType<typeof classifyOkr>>; objRef?: string; challengeId?: string; krId?: string };
    const pend: Pending[] = [];
    for (const r of rows) {
      const meta = r.meta ?? {};
      const key = changelogAuditKey({ target_kind: r.target_kind, op: r.op, reason: r.reason, meta });
      const entry = key ? CHANGELOG_AUDIT_VOCABULARY[key] : undefined;
      if (!key || !entry) { if (key) unrecognized.add(key); continue; }
      const cls = classifyOkr(key, entry, meta);
      if (!cls || !want(cls.kind)) continue;
      const p: Pending = { row: r, key, cls };
      if (cls.kind === 'objective_changed') {
        if (key === 'org_node:endorse') p.objRef = str(meta['endorse']);
        else if (key === 'objective:challenge_decision') p.challengeId = r.target_id;
        else p.objRef = r.target_id;
      } else p.krId = r.target_id;
      pend.push(p);
    }
    // An objective target is an id or an objective_ref — the status route records it by ref.
    const challengeIds = [...new Set(pend.flatMap(p => p.challengeId ? [p.challengeId] : []))];
    const chToObj = new Map(challengeIds.length ? (await sql<Array<{ id: string; objective_id: string }>>`
      SELECT id, objective_id FROM objective_challenges WHERE id = ANY(${challengeIds}::text[])`).map(c => [c.id, c.objective_id]) : []);
    for (const p of pend) if (p.challengeId && chToObj.has(p.challengeId)) p.objRef = chToObj.get(p.challengeId);
    const objKeys = [...new Set(pend.flatMap(p => p.objRef ? [p.objRef] : []))];
    const objRows = objKeys.length ? await sql<Array<{ id: string; objective_ref: string; title: string; org_id: string }>>`
      SELECT id, objective_ref, title, org_id FROM objectives
       WHERE (id = ANY(${objKeys}::text[]) OR objective_ref = ANY(${objKeys}::text[]))
         ${org !== undefined ? sql`AND org_id = ${org}` : sql``}` : [];
    // ref (O1 …) is numbered per organization — look up by (org, ref) so that a query across organizations does not attach another organization's title.
    const objBy = new Map<string, { id: string; objective_ref: string; title: string }>();
    for (const o of objRows) { objBy.set(o.id, o); objBy.set(`${o.org_id}\u0000${o.objective_ref}`, o); }
    const objOf = (p: Pending): { id: string; objective_ref: string; title: string } | undefined => !p.objRef ? undefined
      : objBy.get(p.objRef) ?? objBy.get(`${org ?? p.row.org_id ?? ''}\u0000${p.objRef}`);
    const krIds = [...new Set(pend.flatMap(p => p.krId ? [p.krId] : []))];
    const krBy = new Map(krIds.length ? (await sql<Array<{ id: string; description: string; objective_ref: string }>>`
      SELECT id, description, objective_ref FROM key_results WHERE id = ANY(${krIds}::text[])`).map(k => [k.id, k]) : []);
    for (const p of pend) {
      const o = objOf(p);
      const k = p.krId ? krBy.get(p.krId) : undefined;
      const target = o?.id ?? k?.id ?? p.objRef ?? p.krId ?? p.row.target_id;
      items.push({
        ts: Number(p.row.ts), kind: p.cls.kind, actor: p.row.actor, target_id: target,
        title: o?.title ?? k?.description ?? target, source_id: p.row.id,
        meta: {
          event: p.key, change: p.cls.change,
          ...(p.cls.status ? { status: p.cls.status } : {}),
          ...(p.cls.outcome ? { outcome: p.cls.outcome } : {}),
          ...((o?.objective_ref ?? k?.objective_ref) ? { objective_ref: (o?.objective_ref ?? k?.objective_ref)! } : {}),
        },
      });
    }
  }

  if (want('meeting_decided')) {
    const rows = await sql<Array<{ id: string; topic: string; chair: string | null; convener: string; closed_at: string | number; urgent_report_id: string | null }>>`
      SELECT id, topic, chair, convener, closed_at, urgent_report_id
        FROM meetings
       WHERE outcome = 'decided'
         AND closed_at IS NOT NULL
         AND closed_at > ${opts.since} AND closed_at <= ${until}
         ${org !== undefined ? sql`AND org_id = ${org}` : sql``}
       ORDER BY closed_at, id`;
    let hiddenFrom: ((m: { urgent_report_id: string | null }) => Promise<boolean>) | null = null;
    if (opts.viewer && rows.some(m => m.urgent_report_id)) {
      const { meetingHiddenFrom } = await import('./meetings.ts');
      const viewer = opts.viewer;
      hiddenFrom = (m) => meetingHiddenFrom(sql, m, viewer);
    }
    for (const m of rows) {
      if (hiddenFrom && m.urgent_report_id && await hiddenFrom(m)) continue;   // a hidden meeting is put in neither rows nor counts
      items.push({
        ts: Number(m.closed_at), kind: 'meeting_decided', actor: m.chair ?? m.convener,
        target_id: m.id, title: m.topic, source_id: m.id, meta: {},
      });
    }
  }

  // the resume cursor relies on this (ts, source id) order — if the order changes, change the cursor with it
  items.sort(cmpItems);
  const inRange = before
    ? items.filter(it => it.ts < before.ts || (it.ts === before.ts && keyOf(it) < before.id))
    : items;
  const total = inRange.length;
  const shown = total > limit ? inRange.slice(total - limit) : inRange;
  const window = countedWindow(shown.length, total, limit, CHANGELOG_ORDER);
  return {
    items: shown, window, since: opts.since, until, next_since: until,
    earlier_before: window.more && shown[0] ? `${shown[0].ts}:${keyOf(shown[0])}` : null,
    unrecognized_events: [...unrecognized].sort(),
  };
}

export async function getChangelog(sql: DB, opts: GetChangelogOpts): Promise<ChangelogItem[]> {
  return (await getChangelogWindow(sql, opts)).items;
}

export function changelogNote(p: Pick<ChangelogPage, 'window' | 'since' | 'earlier_before'>): string {
  const hint = p.window.more && p.earlier_before
    ? `read the earlier ones with org.changes_since {"since": ${p.since}, "before": "${p.earlier_before}"}`
    : undefined;
  return windowNote(p.window, 'governance changes', hint);
}

export interface ChangelogResponse {
  note: string;
  window: ListWindow;
  since: number;
  until: number;
  next_since: number;
  earlier_before: string | null;
  unrecognized_events: string[];
  items: ChangelogItem[];
}
export function changelogResponse(p: ChangelogPage): ChangelogResponse {
  return {
    note: changelogNote(p), window: p.window, since: p.since, until: p.until, next_since: p.next_since,
    earlier_before: p.earlier_before, unrecognized_events: p.unrecognized_events, items: p.items,
  };
}

function fmtDate(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export const CHANGELOG_TITLE_CHARS = 200;

export interface FormatChangelogOpts {
  sinceLabel?: string;
  emitEmptyMarker?: boolean;
  window?: ListWindow;
  earlierBefore?: string | null;
  unrecognized?: string[];
}

function itemLine(it: ChangelogItem): string {
  const date = fmtDate(it.ts);
  const conf = it.meta.confidential ? ' [confidential]' : '';
  const title = clipWithMarker(it.title.replace(/\s+/g, ' ').trim(), CHANGELOG_TITLE_CHARS, 'org.changes_since has the full title');
  const holder = it.meta.holder ? `, from belief held by ${it.meta.holder}` : '';
  const via = it.meta.via === 'review' ? ' (after review)' : it.meta.via === 'challenge' ? ' (after a challenge)' : '';
  const obj = `Objective ${it.meta.objective_ref && it.meta.objective_ref !== title ? `${it.meta.objective_ref} ` : ''}"${title}"`;
  const kr = `KR "${title}"${it.meta.objective_ref ? ` (${it.meta.objective_ref})` : ''}`;
  switch (it.kind) {
    case 'mission_changed':
      return `• Mission "${title}" updated on ${date} by ${it.actor}${conf}.`;
    case 'okr_changed': {
      const q = it.meta.quarter ? ` (${it.meta.quarter})` : '';
      return `• OKR${q} "${title}" updated on ${date} by ${it.actor}${conf}.`;
    }
    case 'canon_promoted': {
      const meet = it.meta.meeting_id
        ? `. Decided in meeting ${it.meta.meeting_id}${it.meta.meeting_topic ? ` ("${it.meta.meeting_topic}")` : ''}`
        : '';
      return `• Canon "${title}" promoted on ${date} by ${it.actor}${holder}${meet}${conf}.`;
    }
    case 'canon_proposed':
      return `• ${it.actor} proposed canon "${title}" on ${date} — a proposal, not binding until another member adopts it${conf}.`;
    case 'canon_ratified':
      return `• Canon proposal "${title}" ratified onto the table on ${date} by ${it.actor} — still a proposal until adopted${conf}.`;
    case 'canon_adopted':
      return `• Canon "${title}" adopted on ${date} by ${it.actor}${holder} — now a binding premise${conf}.`;
    case 'canon_superseded':
      return `• Canon "${title}" superseded on ${date} by ${it.actor}${it.meta.superseded_by ? ` — replaced by ${it.meta.superseded_by}` : ''}${conf}.`;
    case 'canon_revoked':
      return `• Canon "${title}" revoked on ${date} by ${it.actor}${via}${conf}.`;
    case 'canon_under_review':
      return `• Canon "${title}": its backing evidence was refuted on ${date} (${it.actor}) — still binding, waiting for a human review${conf}.`;
    case 'canon_reaffirmed':
      return `• Canon "${title}" kept on ${date} by ${it.actor}${via}${conf}.`;
    case 'canon_challenged':
      return `• Canon "${title}" formally challenged on ${date} by ${it.actor}${conf}.`;
    case 'canon_annotated':
      return `• ${it.actor} annotated canon "${title}" on ${date} — canon.get shows the note${conf}.`;
    case 'objective_changed':
      switch (it.meta.change) {
        case 'proposed': return `• ${obj} proposed on ${date} by ${it.actor} — not active until endorsed.`;
        case 'endorsed': return `• ${obj} endorsed on ${date} by ${it.actor} — now active.`;
        case 'rejected': return `• ${obj} sent back to its proposer on ${date} by ${it.actor}.`;
        case 'status': return `• ${obj} status → ${it.meta.status ?? '?'} on ${date} by ${it.actor}.`;
        case 'set': return `• ${obj} set on ${date} by ${it.actor}.`;
        case 'challenged': return `• ${obj} challenged on ${date} by ${it.actor}.`;
        case 'challenge_decided': return `• Challenge to ${obj} decided on ${date} by ${it.actor}${it.meta.status ? `: ${it.meta.status}` : ''}.`;
        case 'superseded': return `• ${obj} superseded on ${date} by ${it.actor} — its commitments were ended.`;
        case 'retrospective': return `• Retrospective of ${obj} recorded on ${date} by ${it.actor}${it.meta.outcome ? ` (outcome: ${it.meta.outcome})` : ''}.`;
        default: return `• ${obj} changed (${it.meta.change ?? '?'}) on ${date} by ${it.actor}.`;
      }
    case 'kr_changed':
      switch (it.meta.change) {
        case 'proposed': return `• ${kr} proposed on ${date} by ${it.actor} — not active until ratified.`;
        case 'ratified': return `• ${kr} ratified on ${date} by ${it.actor} — now active.`;
        case 'rejected': return `• ${kr} rejected on ${date} by ${it.actor}.`;
        case 'retired': return `• ${kr} retired on ${date} by ${it.actor}.`;
        case 'decided': return `• ${kr} outcome decided on ${date} by ${it.actor}${it.meta.outcome ? `: ${it.meta.outcome}` : ''}.`;
        case 'withdrawn': return `• ${kr} proposal withdrawn on ${date} by ${it.actor}.`;
        case 'retyped': return `• ${kr} type changed on ${date} by ${it.actor}.`;
        default: return `• ${kr} changed (${it.meta.change ?? '?'}) on ${date} by ${it.actor}.`;
      }
    case 'meeting_decided':
      return `• Meeting "${title}" decided on ${date} (chair: ${it.actor}).`;
    default: {
      const never: never = it.kind;
      return `• ${String(never)} "${title}" on ${date} by ${it.actor}.`;
    }
  }
}

export function formatChangelogAsNarrative(
  since: number,
  items: ChangelogItem[],
  opts: FormatChangelogOpts = {},
): string {
  const sinceStr = opts.sinceLabel ?? fmtDate(since);
  const emitEmpty = opts.emitEmptyMarker ?? true;
  const unknown = opts.unrecognized?.length
    ? `(${opts.unrecognized.length} kind(s) of change record could not be read and are not listed: ${opts.unrecognized.join(', ')})`
    : '';

  if (items.length === 0) {
    const base = emitEmpty ? `Since ${sinceStr}: no governance changes.` : '';
    return unknown ? [base, unknown].filter(Boolean).join('\n') : base;
  }

  const lines: string[] = [`Since ${sinceStr}:`];
  // Put the overflow notice first — at the end, until a long list is fully read it would be read as 'this is everything'.
  if (opts.window?.more) lines.push(`(${changelogNote({ window: opts.window, since, earlier_before: opts.earlierBefore ?? null })})`);
  for (const it of items) lines.push(itemLine(it));
  if (unknown) lines.push(unknown);
  return lines.join('\n');
}

export function formatChangelogPage(p: ChangelogPage, opts: Pick<FormatChangelogOpts, 'sinceLabel' | 'emitEmptyMarker'> = {}): string {
  return formatChangelogAsNarrative(p.since, p.items, { ...opts, window: p.window, earlierBefore: p.earlier_before, unrecognized: p.unrecognized_events });
}
