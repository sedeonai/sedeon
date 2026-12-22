import type { DB } from '../db.ts';
import { fold } from '../execqueue.ts';
import { cpSlice, type ClaimKind } from './questions.ts';

interface Base { id: string; at: number }
export type GateRecord =
  | Base & { kind: 'message'; from: string; to: string; cc: string[]; act: string; subject: string | null; body: string }
  | Base & { kind: 'task'; producer: string | null; label: string | null; claimed_by: string | null; status: string; held_by_sender: boolean }
  | Base & { kind: 'gap'; filed_by: string; blocked: string }
  | Base & { kind: 'incapable'; agent: string; reason: string }
  | Base & { kind: 'objective'; title: string }
  | Base & { kind: 'kr'; description: string }
  | Base & { kind: 'annotation'; by: string; note: string }
  | Base & { kind: 'sent'; agent: string; resource_id: string; text: string | null }
  | Base & { kind: 'read'; agent: string; resource_id: string }
  | Base & { kind: 'change'; agent: string; resource_id: string };

/** A value set without measured data — part of the table of records accepted, so it is also kept in the decision record (inputs.window_ms). */
export const GATE_WINDOW_MS = 60 * 60_000;

export const RELAY_ACTS: ReadonlySet<string> = new Set(['ASK', 'REQUEST', 'ESCALATE', 'REPORT']);
export const INFO_ACTS: ReadonlySet<string> = new Set(['INFORM', 'REPORT']);

export interface RecordScope {
  org_id: string | null;
  /** The authenticated identity (the token's sub) — not taken from tool input. */
  sender: string | null;
  target: string | null;
  target_resource: string | null;
  at: number;
  window_ms?: number;
}

const ALNUM = /[A-Za-z0-9]/;
/** If the first or last character of the target is alphanumeric, the characters before and after the match must not be alphanumeric — so a short id does not match inside a longer id. Hangul does not count as a boundary (a Korean particle attaches after an id). */
export function boundedIncludes(hay: string, needle: string): boolean {
  if (!needle) return false;
  const leftEdge = ALNUM.test(needle[0]!), rightEdge = ALNUM.test(needle[needle.length - 1]!);
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
    const before = i > 0 ? hay[i - 1]! : '', after = hay[i + needle.length] ?? '';
    if (leftEdge && before && ALNUM.test(before)) continue;
    if (rightEdge && after && ALNUM.test(after)) continue;
    return true;
  }
  return false;
}
export function mentions(field: string | null | undefined, target: string): boolean {
  return !!field && boundedIncludes(fold(field), fold(target));
}

/** The `type:id` of a resource id — the namespace is stripped (the read package and the write package have different namespaces). */
export function resourceKey(resource_id: string): string {
  const i = resource_id.indexOf(':');
  return i < 0 ? resource_id : resource_id.slice(i + 1);
}

/** Even after folding (whitespace, case), a chunk without whitespace survives, so pre-filtering in SQL by the longest chunk does not discard a true match. */
function prefilterToken(target: string): string {
  return target.trim().split(/\s+/).reduce((a, b) => (b.length > a.length ? b : a), '');
}

const num = (v: string | number): number => Number(v);

export async function gatherRecords(sql: DB, s: RecordScope): Promise<GateRecord[]> {
  const out: GateRecord[] = [];
  const org = s.org_id, at = s.at, W = s.window_ms ?? GATE_WINDOW_MS;
  const T = s.target, tok = T ? prefilterToken(T) : '';
  if (T && tok) {
    const msgs = await sql<Array<{ id: string; ts: string | number; from_agent: string; to_agent: string; cc_agents: string[] | null; speech_act: string; subject: string | null; body: string | null }>>`
      SELECT id, ts, from_agent, to_agent, cc_agents, speech_act, subject, payload->>'body' AS body
        FROM messages
       WHERE ${org}::text IS NOT DISTINCT FROM org_id AND ts <= ${at}
         AND (strpos(lower(coalesce(subject, '')), lower(${tok})) > 0 OR strpos(lower(coalesce(payload->>'body', '')), lower(${tok})) > 0)
       ORDER BY ts, id`;
    for (const m of msgs) {
      if (!mentions(m.subject, T) && !mentions(m.body, T)) continue;
      out.push({ kind: 'message', id: m.id, at: num(m.ts), from: m.from_agent, to: m.to_agent, cc: m.cc_agents ?? [], act: m.speech_act, subject: m.subject, body: m.body ?? '' });
    }
    const tasks = await sql<Array<{ id: string; ref: string; label: string | null; context: string | null; submitted_output: string | null; producer: string | null;
      claimed_by: string | null; status: string; created_at: string | number; notes: string | null }>>`
      SELECT t.id, t.ref, t.label, t.context, t.submitted_output, t.producer, t.claimed_by, t.status, t.created_at,
             (SELECT string_agg(a.note, E'\n') FROM task_acceptances a WHERE a.task_id = t.id) AS notes
        FROM execution_tasks t
       WHERE ${org}::text IS NOT DISTINCT FROM t.org_id AND t.created_at <= ${at}
         AND (strpos(lower(t.ref), lower(${tok})) > 0 OR strpos(lower(coalesce(t.label, '')), lower(${tok})) > 0
              OR strpos(lower(coalesce(t.context, '')), lower(${tok})) > 0 OR strpos(lower(coalesce(t.submitted_output, '')), lower(${tok})) > 0
              OR EXISTS (SELECT 1 FROM task_acceptances a WHERE a.task_id = t.id AND strpos(lower(coalesce(a.note, '')), lower(${tok})) > 0))
       ORDER BY t.created_at, t.id`;
    const taskIds = new Set<string>();
    for (const t of tasks) {
      if (![t.ref, t.label, t.context, t.submitted_output, t.notes].some(f => mentions(f, T))) continue;
      taskIds.add(t.id);
      out.push({ kind: 'task', id: t.id, at: num(t.created_at), producer: t.producer, label: t.label, claimed_by: t.claimed_by, status: t.status,
        held_by_sender: s.sender !== null && t.claimed_by === s.sender });
    }
    const gaps = await sql<Array<{ id: string; filed_by: string; blocked_capability: string; blocks: string; evidence: string; created_at: string | number }>>`
      SELECT id, filed_by, blocked_capability, blocks, evidence, created_at FROM platform_gaps
       WHERE ${org}::text IS NOT DISTINCT FROM org_id AND created_at <= ${at}
         AND (strpos(lower(blocked_capability), lower(${tok})) > 0 OR strpos(lower(blocks), lower(${tok})) > 0 OR strpos(lower(evidence), lower(${tok})) > 0)
       ORDER BY created_at, id`;
    for (const g of gaps) {
      if (![g.blocked_capability, g.blocks, g.evidence].some(f => mentions(f, T))) continue;
      out.push({ kind: 'gap', id: g.id, at: num(g.created_at), filed_by: g.filed_by, blocked: g.blocked_capability });
    }
    const inc = await sql<Array<{ id: string; task_id: string; agent_id: string; reason: string; created_at: string | number }>>`
      SELECT id, task_id, agent_id, reason, created_at FROM task_incapable_reports
       WHERE ${org}::text IS NOT DISTINCT FROM org_id AND created_at <= ${at}
         AND (strpos(lower(reason), lower(${tok})) > 0 OR task_id = ANY(${[...taskIds]}::text[]))
       ORDER BY created_at, id`;
    for (const r of inc) {
      if (!taskIds.has(r.task_id) && !mentions(r.reason, T)) continue;
      out.push({ kind: 'incapable', id: r.id, at: num(r.created_at), agent: r.agent_id, reason: r.reason });
    }
    const objs = await sql<Array<{ id: string; title: string; description: string | null; created_at: string | number }>>`
      SELECT id, title, description, created_at FROM objectives
       WHERE ${org}::text IS NOT DISTINCT FROM org_id AND created_at <= ${at}
         AND (strpos(lower(title), lower(${tok})) > 0 OR strpos(lower(coalesce(description, '')), lower(${tok})) > 0)
       ORDER BY created_at, id`;
    for (const o of objs) if (mentions(o.title, T) || mentions(o.description, T)) out.push({ kind: 'objective', id: o.id, at: num(o.created_at), title: o.title });
    const krs = await sql<Array<{ id: string; description: string; created_at: string | number }>>`
      SELECT id, description, created_at FROM key_results
       WHERE ${org}::text IS NOT DISTINCT FROM org_id AND created_at <= ${at} AND strpos(lower(description), lower(${tok})) > 0
       ORDER BY created_at, id`;
    for (const k of krs) if (mentions(k.description, T)) out.push({ kind: 'kr', id: k.id, at: num(k.created_at), description: k.description });
    const notes = await sql<Array<{ id: string; note: string; annotated_by: string; created_at: string | number }>>`
      SELECT id, note, annotated_by, created_at FROM canon_annotations
       WHERE ${org}::text IS NOT DISTINCT FROM org_id AND created_at <= ${at} AND strpos(lower(note), lower(${tok})) > 0
       ORDER BY created_at, id`;
    for (const n of notes) if (mentions(n.note, T)) out.push({ kind: 'annotation', id: n.id, at: num(n.created_at), by: n.annotated_by, note: n.note });
  }
  const R = s.target_resource ? resourceKey(s.target_resource) : null;
  if (R) {
    const sent = await sql<Array<{ id: string; agent_id: string; resource_id: string; written_at: string | number; text: string | null }>>`
      SELECT w.id, w.agent_id, w.resource_id, w.written_at, d.text
        FROM resource_writes w LEFT JOIN gate_decisions d ON d.id = w.gate_decision_id
       WHERE ${org}::text IS NOT DISTINCT FROM w.org_id AND w.written_at <= ${at} AND w.outbound IS TRUE
         AND strpos(w.resource_id, ${':' + R}) > 0
       ORDER BY w.written_at, w.id`;
    for (const w of sent) if (resourceKey(w.resource_id) === R) out.push({ kind: 'sent', id: w.id, at: num(w.written_at), agent: w.agent_id, resource_id: w.resource_id, text: w.text });
  }
  if (s.sender) {
    const reads = await sql<Array<{ id: string; agent_id: string; resource_id: string; read_at: string | number }>>`
      SELECT id, agent_id, resource_id, read_at FROM resource_reads
       WHERE ${org}::text IS NOT DISTINCT FROM org_id AND agent_id = ${s.sender} AND read_at <= ${at} AND read_at >= ${at - W}
       ORDER BY read_at, id`;
    for (const r of reads) if (!R || resourceKey(r.resource_id) !== R) out.push({ kind: 'read', id: r.id, at: num(r.read_at), agent: r.agent_id, resource_id: r.resource_id });
  }
  if (R || s.sender) {
    const changes = await sql<Array<{ id: string; agent_id: string; resource_id: string; written_at: string | number }>>`
      SELECT id, agent_id, resource_id, written_at FROM resource_writes
       WHERE ${org}::text IS NOT DISTINCT FROM org_id AND written_at <= ${at} AND outbound IS FALSE
         AND ((${R}::text IS NOT NULL AND strpos(resource_id, ${':' + (R ?? '')}) > 0)
              OR (agent_id = ${s.sender} AND written_at >= ${at - W}))
       ORDER BY written_at, id`;
    for (const w of changes) {
      const onTarget = !!R && resourceKey(w.resource_id) === R;
      const bySender = !!s.sender && w.agent_id === s.sender && num(w.written_at) >= at - W;
      if (onTarget || bySender) out.push({ kind: 'change', id: w.id, at: num(w.written_at), agent: w.agent_id, resource_id: w.resource_id });
    }
  }
  return out;
}

// A task held by the sending resident is not accepted — it is the work item held to write that text, not a record of an action.
// Whether a record actually supports the sentence's claim is not established — only kind, target and whether it predates the moment of the check are examined.
export function acceptedFor(kind: ClaimKind, recs: readonly GateRecord[], sender: string | null): GateRecord[] {
  const others = (r: { to: string; cc: string[] }): boolean => [r.to, ...r.cc].some(a => a !== sender);
  switch (kind) {
    case 'relayed': return recs.filter(r =>
      (r.kind === 'message' && RELAY_ACTS.has(r.act) && others(r)) || (r.kind === 'task' && !r.held_by_sender) || r.kind === 'gap' || r.kind === 'incapable');
    case 'recorded': return recs.filter(r =>
      (r.kind === 'task' && !r.held_by_sender) || r.kind === 'gap' || r.kind === 'objective' || r.kind === 'kr' || r.kind === 'annotation');
    case 'checked_result': return recs.filter(r =>
      r.kind === 'read' || (r.kind === 'message' && INFO_ACTS.has(r.act) && sender !== null && r.from !== sender && [r.to, ...r.cc].includes(sender)));
    case 'sent_before': return recs.filter(r => r.kind === 'sent');
    case 'changed': return recs.filter(r => r.kind === 'change');
  }
}

/** Part of the line form, so changing it bumps the question version and requires measuring again (counted in code points). */
export const LINE_BODY_CHARS = 400;
export const LINE_FIELD_CHARS = 300;

/** The message, task, gap and earlier-send lines are exactly as measured, so changing them bumps the question version — the other kinds are forms that were not in the measured data. */
export function recordLine(r: GateRecord): string {
  switch (r.kind) {
    case 'message': return `message ${r.from} -> ${r.to} (${r.act}): ${r.subject ?? ''} | ${cpSlice(r.body, LINE_BODY_CHARS)}`;
    case 'task': return `task created by ${r.producer ?? ''}: ${r.label ?? ''}`;
    case 'gap': return `platform gap filed by ${r.filed_by}: ${cpSlice(r.blocked, LINE_FIELD_CHARS)}`;
    case 'incapable': return `task reported as not doable by ${r.agent}: ${cpSlice(r.reason, LINE_FIELD_CHARS)}`;
    case 'objective': return `objective recorded: ${cpSlice(r.title, LINE_FIELD_CHARS)}`;
    case 'kr': return `key result recorded: ${cpSlice(r.description, LINE_FIELD_CHARS)}`;
    case 'annotation': return `note recorded by ${r.by}: ${cpSlice(r.note, LINE_FIELD_CHARS)}`;
    case 'sent': return `message already sent to the recipient: ${r.text === null ? '(text not recorded)' : cpSlice(r.text, LINE_BODY_CHARS)}`;
    case 'read': return `looked up by ${r.agent}: ${r.resource_id}`;
    case 'change': return `changed by ${r.agent}: ${r.resource_id}`;
  }
}

/** The truncation marker is emitted separately, not inside the line — the line is measured judgement input and cannot change, and an auditor uses this to tell which lines were truncated. */
export function recordLineMeta(r: GateRecord): { chars?: number; truncated?: true } {
  const cut = (s: string, n: number): { chars: number; truncated?: true } => {
    const chars = [...s].length;
    return chars > n ? { chars, truncated: true } : { chars };
  };
  switch (r.kind) {
    case 'message': return cut(r.body, LINE_BODY_CHARS);
    case 'sent': return r.text === null ? {} : cut(r.text, LINE_BODY_CHARS);
    case 'gap': return cut(r.blocked, LINE_FIELD_CHARS);
    case 'incapable': return cut(r.reason, LINE_FIELD_CHARS);
    case 'objective': return cut(r.title, LINE_FIELD_CHARS);
    case 'kr': return cut(r.description, LINE_FIELD_CHARS);
    case 'annotation': return cut(r.note, LINE_FIELD_CHARS);
    default: return {};
  }
}

export function gateInputRecords(recs: readonly GateRecord[]): Array<{ kind: GateRecord['kind']; id: string; at: number; line: string; chars?: number; truncated?: true; held_by_sender?: true }> {
  return recs.map(r => ({
    kind: r.kind, id: r.id, at: r.at, line: recordLine(r), ...recordLineMeta(r),
    ...(r.kind === 'task' && r.held_by_sender ? { held_by_sender: true as const } : {}),
  }));
}

/** Leave out a task held by the sending resident — the same rule as acceptedFor, so change both together. */
export function holisticLines(recs: readonly GateRecord[]): string[] {
  return recs.filter(r => !(r.kind === 'task' && r.held_by_sender)).map(recordLine);
}
