import type { DB } from './db.ts';
import { beliefPermsEnabled, factAclEnabled, hidesConfidential } from './visibility.ts';
import { isoOf } from './readable-times.ts';
import { countedWindow, windowNote, type ListWindow } from './list-window.ts';

export interface MemoryCanonState {
  state: 'candidate' | 'operational' | 'pending' | 'withdrawn';
  proposed_by: string | null;
  adopted_by: string | null;
  adopted_at: number | null;
  withdrawn_reason: string | null;
  withdrawn_at: number | null;
  replaced_by: string | null;
}
export interface MemoryRecord {
  id: string; kind: string; unit: string | null; type: string | null;
  session: string | null; written_by: string | null;
  valid_at: number | null; created_at: number | null;
  invalid_at: number | null; superseded_by: string | null;
  holder: string | null; confidence: number | null; parent_id: string | null;
  occurred_start: number | null; occurred_end: number | null;
  topic: string | null; summary: string | null; text: string;
  canon: MemoryCanonState | null;
}
export type MemoryGetResult =
  | { status: 'ok'; memory: MemoryRecord }
  | {
    status: 'not_visible';
    session_members?: Array<{ id: string; current: boolean }>;
    session_window?: ListWindow;
  };

export interface MemoryGetOpts {
  id: string;
  user_id?: string;              // if empty, scope by org only (a request with no tenant)
  org_id?: string;
  viewer_agent_id?: string;      // if absent, the belief · source gates are skipped
  sees_confidential: boolean;    // seesConfidentialCaps (token capabilities)
}

export interface GateRow { id: string; user_id: string; kind: string; meta_json: Record<string, unknown> | null }
export interface GateOpts { user_id?: string | undefined; viewer_agent_id?: string | undefined; sees_confidential?: boolean | undefined }

type Row = {
  id: string; user_id: string; kind: string; unit: string | null; type: string | null; context: string | null; agent_id: string | null;
  topic_summary: string | null; compiled_truth: string | null; raw_dialogue: string | null;
  valid_at: string | number | null; created_at: string | number | null; invalid_at: string | number | null; superseded_by: string | null;
  holder: string | null; confidence: number | null; parent_id: string | null;
  occurred_start: string | number | null; occurred_end: string | number | null;
  meta_json: Record<string, unknown> | null;
};
const num = (v: unknown): number | null => v == null ? null : Number.isFinite(Number(v)) ? Number(v) : null;
// A jsonb true arrives as boolean true or as the string 'true' — both are read as true.
const isTrue = (v: unknown): boolean => v === true || v === 'true';
const str = (v: unknown): string | null => typeof v === 'string' && v ? v : null;

/** Confidentiality is not checked here — the caller filters it first. record is turned on only when returning the body (a read record). */
async function passesGates(sql: DB, r: GateRow, o: GateOpts, record: boolean, site: string): Promise<boolean> {
  if (!o.viewer_agent_id) return true;
  if (r.kind === 'belief' && beliefPermsEnabled()) {
    const { canReadBelief } = await import('./perms.ts');
    const acc = await canReadBelief(sql, { belief_memory_id: r.id, viewer_agent_id: o.viewer_agent_id, viewer_user_id: o.user_id ?? r.user_id });
    if (!acc.allowed) return false;
  }
  if (factAclEnabled()) {
    const guarded = await sql`SELECT 1 FROM memory_perms WHERE memory_id = ${r.id} LIMIT 1`;
    if (guarded.length > 0) {
      const { canAccess } = await import('./perms.ts');
      const acc = await canAccess(sql, { memory_id: r.id, user_id: o.user_id ?? r.user_id, agent_id: o.viewer_agent_id });
      if (!acc.allowed) return false;
      if (record && acc.cleared?.length) {
        const { recordResourceReads } = await import('./resource-reads.ts');
        await recordResourceReads(sql, { agent_id: o.viewer_agent_id, org_id: o.user_id ?? r.user_id, site,
          entries: acc.cleared.map(rid => ({ resource_id: rid, via: 'memory' as const, memory_id: r.id })) });
      }
    }
  }
  return true;
}

/** Confidential items are always excluded without a clearance — this surface always has a viewing principal, so it does not make the 'no viewing principal' exception of hidesConfidential. */
async function visible(sql: DB, r: Row, o: MemoryGetOpts, record: boolean): Promise<boolean> {
  if (isTrue(r.meta_json?.['confidential']) && !o.sees_confidential) return false;
  return passesGates(sql, r, o, record, 'get');
}

/** The gate used where memory is read directly without recall · grep — confidentiality follows the same rule as recall · grep (no filtering when there is no viewing principal), and rows that pass the restricted-source check leave a read record. */
// record: false only decides what is readable — for a caller that then shows the body of some of the rows and records those reads itself (by calling again).
export async function filterVisibleRows<T extends GateRow>(sql: DB, rows: T[], o: GateOpts, site: string, opts: { record?: boolean } = {}): Promise<T[]> {
  const out: T[] = [];
  for (const r of rows) {
    if (isTrue(r.meta_json?.['confidential']) && hidesConfidential(o)) continue;
    if (await passesGates(sql, r, o, opts.record ?? true, site)) out.push(r);
  }
  return out;
}

function canonOf(meta: Record<string, unknown> | null): MemoryCanonState | null {
  if (!meta) return null;
  const base = {
    proposed_by: str(meta['canon_by']), adopted_by: str(meta['operational_by']), adopted_at: num(meta['operational_at']),
    withdrawn_reason: null, withdrawn_at: null, replaced_by: null,
  };
  if (isTrue(meta['canon'])) return { ...base, state: meta['authority_level'] === 'operational' ? 'operational' : 'candidate' };
  if (isTrue(meta['canon_pending'])) return { ...base, state: 'pending' };
  if (num(meta['uncanon_at']) != null) {
    return { ...base, state: 'withdrawn', withdrawn_reason: str(meta['uncanon_reason']), withdrawn_at: num(meta['uncanon_at']), replaced_by: str(meta['superseded_by']) };
  }
  return null;
}

const COLS = (sql: DB) => sql`id, user_id, kind, unit, type, context, agent_id, topic_summary, compiled_truth, raw_dialogue,
  valid_at, created_at, invalid_at, superseded_by, holder, confidence, parent_id, occurred_start, occurred_end, meta_json`;

export async function getMemoryForViewer(sql: DB, o: MemoryGetOpts): Promise<MemoryGetResult> {
  const orgFilter = o.org_id ? sql`AND org_id = ${o.org_id}` : sql``;
  const tenantFilter = o.user_id ? sql`AND user_id = ${o.user_id}` : sql``;
  const [r] = await sql<Row[]>`SELECT ${COLS(sql)} FROM memories WHERE id = ${o.id} ${tenantFilter} ${orgFilter}`;
  if (r && await visible(sql, r, o, true)) {
    return { status: 'ok', memory: {
      id: r.id, kind: r.kind, unit: r.unit, type: r.type, session: r.context, written_by: r.agent_id,
      valid_at: num(r.valid_at), created_at: num(r.created_at), invalid_at: num(r.invalid_at), superseded_by: r.superseded_by,
      holder: r.holder, confidence: r.confidence, parent_id: r.parent_id,
      occurred_start: num(r.occurred_start), occurred_end: num(r.occurred_end),
      topic: r.topic_summary, summary: r.compiled_truth, text: r.raw_dialogue ?? r.topic_summary ?? '',
      canon: canonOf(r.meta_json),
    } };
  }
  // Not existing and not visible give the same answer — existence is not leaked.
  // For a session label it gives only the memory ids that can be seen, and since it gives no body it leaves no read record.
  const members = await sql<Row[]>`
    SELECT ${COLS(sql)} FROM memories WHERE context = ${o.id} ${tenantFilter} ${orgFilter}
     ORDER BY (invalid_at IS NULL) DESC, (unit = 'passage') DESC, valid_at ASC, id ASC LIMIT ${SESSION_MEMBER_SCAN + 1}`;
  const scanned = members.slice(0, SESSION_MEMBER_SCAN);
  const mask = await visibleMask(sql, scanned, o);
  const readable = scanned.filter((_, i) => mask[i]);
  if (readable.length === 0) return { status: 'not_visible' };
  const shown = readable.slice(0, SESSION_MEMBER_SHOW).map(m => ({ id: m.id, current: m.invalid_at == null }));
  const order = 'current first, passages first, then oldest first';
  // A session over the scan limit does not know its total count — it only says there are more
  const session_window: ListWindow = members.length > SESSION_MEMBER_SCAN
    ? { shown: shown.length, total: null, omitted: null, more: true, limit: SESSION_MEMBER_SHOW, order }
    : countedWindow(shown.length, readable.length, SESSION_MEMBER_SHOW, order);
  return { status: 'not_visible', session_members: shown, session_window };
}

const SESSION_MEMBER_SHOW = 20;
const SESSION_MEMBER_SCAN = 500;

/** Applies the same judgement as visible() to many rows (whether a source is restricted is asked once) — if the gate changes, change this too. */
async function visibleMask(sql: DB, rows: Row[], o: MemoryGetOpts): Promise<boolean[]> {
  const out = rows.map(r => !(isTrue(r.meta_json?.['confidential']) && !o.sees_confidential));
  const viewer = o.viewer_agent_id;
  if (!viewer || rows.length === 0) return out;
  const beliefOn = beliefPermsEnabled(), aclOn = factAclEnabled();
  const ids = rows.filter((_, i) => out[i]).map(r => r.id);
  const guarded = aclOn && ids.length > 0
    ? new Set((await sql<Array<{ memory_id: string }>>`SELECT memory_id FROM memory_perms WHERE memory_id = ANY(${ids})`).map(g => g.memory_id))
    : new Set<string>();
  if (!(beliefOn && rows.some(r => r.kind === 'belief')) && guarded.size === 0) return out;
  const { canReadBelief, canAccess } = await import('./perms.ts');
  await Promise.all(rows.map(async (r, i) => {
    if (!out[i]) return;
    if (beliefOn && r.kind === 'belief') {
      const acc = await canReadBelief(sql, { belief_memory_id: r.id, viewer_agent_id: viewer, viewer_user_id: o.user_id ?? r.user_id });
      if (!acc.allowed) { out[i] = false; return; }
    }
    if (guarded.has(r.id)) {
      const acc = await canAccess(sql, { memory_id: r.id, user_id: o.user_id ?? r.user_id, agent_id: viewer });
      if (!acc.allowed) out[i] = false;
    }
  }));
  return out;
}

const at = (ms: number | null): string => ms == null ? '-' : `${isoOf(ms) ?? String(ms)} (${ms})`;

/** The format is here in one place so both modes produce the same text. */
export function formatMemoryGet(id: string, r: MemoryGetResult): { text: string; isError: boolean } {
  if (r.status === 'not_visible') {
    if (r.session_members?.length) {
      const w = r.session_window;
      const note = w ? ` — ${windowNote(w, 'readable memories', 'this list stops there; find the one you need with memory.grep or memory.brief (their lines carry session= labels)')}` : '';
      return { isError: true, text: `${id} is not a memory id — it is a session label (shown as session= in memory.grep). `
        + `Memories in that session that you can read${note}: ${r.session_members.map(m => m.current ? m.id : `${m.id}(not current)`).join(', ')}. `
        + 'Read one with memory.get {id}.' };
    }
    return { isError: true, text: `no memory ${id} that you can read — it does not exist in this organization, or you are not allowed to read it. `
      + 'Memory ids are the memory= values in memory.grep and the memories= values in memory.brief [sources] (session= is a session label, not an id).' };
  }
  const m = r.memory;
  const lines: string[] = [];
  lines.push(`memory ${m.id} · ${m.kind}${m.unit ? `/${m.unit}` : ''}${m.type ? ` · ${m.type}` : ''} · session ${m.session ?? '-'} · written by ${m.written_by ?? '-'}`);
  lines.push(m.invalid_at == null ? 'status: current'
    : `★status: NOT CURRENT — invalidated ${at(m.invalid_at)}${m.superseded_by ? ` · superseded by ${m.superseded_by}` : ''}`
      + ' · memory.recall and memory.grep no longer return it; it is shown because you asked for this id');
  lines.push(`valid_at ${at(m.valid_at)} · recorded ${at(m.created_at)}`);
  if (m.occurred_start != null || m.occurred_end != null) lines.push(`occurred ${at(m.occurred_start)} ~ ${at(m.occurred_end)}`);
  if (m.kind === 'belief') lines.push(`belief of ${m.holder ?? '-'} · confidence ${m.confidence ?? '-'} · about ${m.parent_id ?? '-'}`);
  else if (m.parent_id) lines.push(`parent ${m.parent_id}`);
  if (m.canon) {
    const c = m.canon;
    lines.push(c.state === 'operational' ? `canon: operational — proposed by ${c.proposed_by ?? '-'} · adopted by ${c.adopted_by ?? '-'} at ${at(c.adopted_at)} (canon.get shows its condition and notes)`
      : c.state === 'candidate' ? `canon: candidate — proposed by ${c.proposed_by ?? '-'}, not yet adopted (canon.get shows its condition and notes)`
        : c.state === 'pending' ? 'canon: awaiting ratification'
          : `canon: withdrawn (${c.withdrawn_reason ?? '-'}) at ${at(c.withdrawn_at)}${c.replaced_by ? ` · replaced by canon ${c.replaced_by}` : ''}`);
  }
  if (m.topic && m.topic !== m.text) lines.push(`topic: ${m.topic}`);
  if (m.summary && m.summary !== m.text && m.summary !== m.topic) lines.push(`summary: ${m.summary}`);
  lines.push(`--- text (${m.text.length} chars)`);
  lines.push(m.text);
  return { isError: false, text: lines.join('\n') };
}
