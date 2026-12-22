// Extracts from the source the event names the writing side leaves (every audit call and raw INSERT in src) and checks that all are in the vocabulary table — a new name breaks this test. No DB is used.
import { test, expect, describe } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import {
  CHANGELOG_AUDIT_VOCABULARY, CHANGELOG_KINDS, changelogAuditKey, formatChangelogAsNarrative,
  type ChangelogItem, type ChangelogKind,
} from '../src/changelog.ts';

const root = new URL('..', import.meta.url).pathname;
function walk(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(root + dir)) {
    const rel = `${dir}/${e}`;
    if (statSync(root + rel).isDirectory()) walk(rel, acc); else if (rel.endsWith('.ts')) acc.push(rel);
  }
  return acc;
}

function skipString(s: string, i: number): number {
  const q = s[i]!;
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === '\\') { j++; continue; }
    if (q === '`' && s[j] === '$' && s[j + 1] === '{') { j = matchClose(s, j + 1) - 1; continue; }
    if (s[j] === q) return j;
  }
  return s.length;
}
function matchClose(s: string, i: number): number {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const ch = s[j]!;
    if (ch === "'" || ch === '"' || ch === '`') { j = skipString(s, j); continue; }
    if (ch === '/' && s[j + 1] === '/') { const nl = s.indexOf('\n', j); j = nl < 0 ? s.length : nl; continue; }
    if (ch === '{' || ch === '(' || ch === '[') depth++;
    else if (ch === '}' || ch === ')' || ch === ']') { depth--; if (depth === 0) return j + 1; }
  }
  return s.length;
}
function topLevel(body: string): Array<{ key: string; value: string }> {
  const parts: string[] = [];
  let start = 0, depth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === "'" || ch === '"' || ch === '`') { i = skipString(body, i); continue; }
    if (ch === '/' && body[i + 1] === '/') { const nl = body.indexOf('\n', i); i = nl < 0 ? body.length : nl; continue; }
    if (ch === '{' || ch === '(' || ch === '[') depth++;
    else if (ch === '}' || ch === ')' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) { parts.push(body.slice(start, i)); start = i + 1; }
  }
  parts.push(body.slice(start));
  const out: Array<{ key: string; value: string }> = [];
  for (const raw of parts) {
    const p = raw.replace(/\/\/.*$/gm, '').trim();
    if (!p || p.startsWith('...')) continue;
    const m = /^([A-Za-z_$][\w$]*)\s*(?::(?!:)\s*([\s\S]*))?$/.exec(p);
    if (m) out.push({ key: m[1]!, value: (m[2] ?? m[1]!).trim() });
  }
  return out;
}

interface Writer { where: string; target_kind: string | null; target_raw: string | null; op: string | null; reason: string | null; meta: Array<{ key: string; value: string }> | null }

function scanSource(f: string, s: string): Writer[] {
  const out: Writer[] = [];
  const lineOf = (idx: number) => s.slice(0, idx).split('\n').length;
  const isComment = (idx: number) => { const ls = s.lastIndexOf('\n', idx) + 1; const pre = s.slice(ls, idx).trim(); return pre.startsWith('//') || pre.startsWith('*'); };
  const lit = (v: string | null | undefined) => { const q = v && /^'([^']*)'$/.exec(v); return q ? q[1]! : null; };
  for (const m of s.matchAll(/\b(audit|auditIn|auditWithId)\(\s*([^,(){}]+?)\s*,\s*\{/g)) {
    if (isComment(m.index!) || /function\s+$/.test(s.slice(Math.max(0, m.index! - 20), m.index!))) continue;
    const open = m.index! + m[0].length - 1;
    const kv = topLevel(s.slice(open + 1, matchClose(s, open) - 1));
    const metaV = kv.find(x => x.key === 'meta')?.value ?? null;
    const targetRaw = kv.find(x => x.key === 'target_kind')?.value ?? null;
    out.push({
      where: `${f}:${lineOf(m.index!)}`,
      target_kind: lit(targetRaw), target_raw: targetRaw, op: lit(kv.find(x => x.key === 'op')?.value),
      reason: lit(kv.find(x => x.key === 'reason')?.value),
      meta: metaV && metaV.startsWith('{') ? topLevel(metaV.slice(1, matchClose(metaV, 0) - 1)) : null,
    });
  }
  for (const m of s.matchAll(/\bauditCanonDirect\(\s*[^,()]+\s*,\s*\{/g)) {
    if (isComment(m.index!)) continue;
    const open = m.index! + m[0].length - 1;
    out.push({ where: `${f}:${lineOf(m.index!)}`, target_kind: 'memory', target_raw: "'memory'", op: 'WRITE', reason: null, meta: topLevel(s.slice(open + 1, matchClose(s, open) - 1)) });
  }
  for (const m of s.matchAll(/INSERT INTO audit_log\s*\(([^)]*)\)\s*VALUES\s*\(/g)) {
    if (isComment(m.index!)) continue;
    const cols = m[1]!.split(',').map(c => c.trim());
    const open = m.index! + m[0].length - 1;
    const tuple = s.slice(open + 1, matchClose(s, open) - 1);
    const vals: string[] = [];
    let start = 0, depth = 0;
    for (let i = 0; i < tuple.length; i++) {
      const ch = tuple[i]!;
      if (ch === "'" || ch === '"') { i = skipString(tuple, i); continue; }
      if (ch === '$' && tuple[i + 1] === '{') { i = matchClose(tuple, i + 1) - 1; continue; }
      if (ch === '(') depth++; else if (ch === ')') depth--;
      else if (ch === ',' && depth === 0) { vals.push(tuple.slice(start, i).trim()); start = i + 1; }
    }
    vals.push(tuple.slice(start).trim());
    const col = (name: string) => { const k = cols.indexOf(name); return k >= 0 ? vals[k] ?? null : null; };
    const metaRaw = col('meta_json');
    const jm = metaRaw ? /json\(\s*\{/.exec(metaRaw) : null;
    let meta: Writer['meta'] = null;
    if (metaRaw && jm) { const o = metaRaw.indexOf('{', jm.index!); meta = topLevel(metaRaw.slice(o + 1, matchClose(metaRaw, o) - 1)); }
    const reasonRaw = col('reason');
    out.push({
      where: `${f}:${lineOf(m.index!)}`, target_kind: lit(col('target_kind')), target_raw: col('target_kind'), op: lit(col('op')),
      reason: lit(reasonRaw) ?? (reasonRaw ? /^\$\{\s*'([^']*)'/.exec(reasonRaw)?.[1] ?? null : null), meta,
    });
  }
  return out;
}

const OKR_TARGETS = new Set(['objective', 'kr', 'org_node', 'key_result']);
const FAMILIES = ['canon', 'canon_review', 'challenge', 'org'];
// writes whose value is a variable — list the values it can take here. A new variable-valued write breaks the test until it is listed.
const DYNAMIC: Record<string, string[]> = {
  'src/cli.ts|canon|sub': ['propose', 'adopt', 'revoke'],
  'src/cli.ts|canon_review|decision': ['continue', 'withdraw'],
  'src/server.ts|canon_review|body.decision': ['continue', 'withdraw'],
};

// writes whose target kind is a variable — list the kinds it can take (key = 'file|op', '?' when op is a variable, 'generic' = the write function itself).
// A new variable-valued write breaks the test until it is listed.
const REF_TARGETS = ['action', 'kr', 'objective', 'intent', 'execution_task', 'job', 'objective_review', 'review_request'];   // friction.ts REF_KIND_TO_TARGET
const DYNAMIC_TARGETS: Record<string, readonly string[] | 'generic'> = {
  'src/perms.ts|?': 'generic',
  'src/attention.ts|MEETING_LOOP_CAPPED': [...REF_TARGETS, 'org'],
  'src/friction.ts|FRICTION_DERIVED': [...REF_TARGETS, 'metric', 'declassify_request', 'suspension_request', 'objective_challenge'],
  'src/extension-installs.ts|?': ['adapter', 'connector', 'pack'],
  'src/extension-installs.ts|EXTENSION_DECLARATION_VIOLATED': ['adapter', 'connector', 'pack'],
};

function eventsOf(writers: Writer[], vocab: Readonly<Record<string, unknown>> = CHANGELOG_AUDIT_VOCABULARY): { found: Array<{ key: string; where: string }>; problems: string[] } {
  const found: Array<{ key: string; where: string }> = [];
  const problems: string[] = [];
  for (const w of writers) {
    if (!w.target_kind && w.target_raw) {
      const decl = DYNAMIC_TARGETS[`${w.where.split(':')[0]}|${w.op ?? '?'}`];
      if (!decl) { problems.push(`${w.where}: target_kind is a variable (${w.target_raw}) — list its possible values in DYNAMIC_TARGETS`); continue; }
      if (decl === 'generic' || !decl.some(k => OKR_TARGETS.has(k))) continue;
      if (!w.op) { problems.push(`${w.where}: op is a variable on a write that can land on an OKR target — the reader cannot name its event`); continue; }
      if (w.op !== 'WRITE') { found.push({ key: `op:${w.op}`, where: w.where }); continue; }
      problems.push(`${w.where}: a WRITE whose target_kind is a variable can land on an OKR target — give it a literal target_kind so its event can be checked`);
      continue;
    }
    if (!w.target_kind) continue;
    if (w.target_kind === 'memory') {
      const fam = w.meta?.find(x => FAMILIES.includes(x.key));
      if (!fam && !(w.reason ?? '').startsWith('canon_')) continue;
      if (!fam) { found.push({ key: changelogAuditKey({ target_kind: 'memory', op: w.op ?? 'WRITE', reason: w.reason, meta: {} })!, where: w.where }); continue; }
      const literal = /^'([^']*)'$/.exec(fam.value)?.[1];
      const values = literal !== undefined ? [literal] : DYNAMIC[`${w.where.split(':')[0]}|${fam.key}|${fam.value}`];
      if (!values) { problems.push(`${w.where}: ${fam.key} is a variable (${fam.value}) — list its possible values in DYNAMIC`); continue; }
      for (const v of values) {
        const meta: Record<string, unknown> = Object.fromEntries((w.meta ?? []).map(x => [x.key, 1]));
        meta[fam.key] = v;
        found.push({ key: changelogAuditKey({ target_kind: 'memory', op: w.op ?? 'WRITE', reason: w.reason, meta })!, where: w.where });
      }
      continue;
    }
    if (!OKR_TARGETS.has(w.target_kind)) continue;
    if (w.op && w.op !== 'WRITE') { found.push({ key: `op:${w.op}`, where: w.where }); continue; }
    if (!w.meta?.length) { problems.push(`${w.where}: ${w.target_kind} write without a literal meta object — the reader cannot name its event`); continue; }
    const key = changelogAuditKey({ target_kind: w.target_kind, op: 'WRITE', reason: w.reason, meta: Object.fromEntries(w.meta.map(x => [x.key, 1])) })!;
    const first = `${w.target_kind}:${w.meta[0]!.key}`;
    if (key !== first) problems.push(`${w.where}: the writer's event is '${first}' but the reader takes it as '${key}' (missing from the vocabulary, or a key listed earlier wins)`);
    found.push({ key, where: w.where });
  }
  for (const f of found) if (!(f.key in vocab)) problems.push(`${f.where}: '${f.key}' is not in CHANGELOG_AUDIT_VOCABULARY — map it to a kind or exclude it with a reason`);
  return { found, problems };
}

const allWriters = (): Writer[] => walk('src').filter(f => !f.endsWith('/changelog.ts')).flatMap(f => scanSource(f, readFileSync(root + f, 'utf8')));

describe('every event name on the writing side is in the changelog vocabulary', () => {
  test('every canon · OKR audit write in all of src is in the table (if not, it says where and what is missing)', () => {
    const { found, problems } = eventsOf(allWriters());
    expect(problems).toEqual([]);
    const keys = new Set(found.map(f => f.key));
    // set a floor so the parser cannot silently find 0
    expect(keys.size).toBeGreaterThanOrEqual(45);
    for (const k of ['canon:propose', 'canon:adopt', 'canon:supersede', 'canon:ratify', 'canon:operational', 'canon:revoke', 'canon:annotate',
      'challenge:resolve_vote', 'reason:canon_review_resolved', 'reason:canon_evidence_refuted', 'org:mission', 'org:okr',
      'objective:propose', 'objective:status', 'org_node:endorse', 'kr:ratify_kr', 'kr:retire_kr', 'kr:kr_outcome', 'op:PROPOSAL_WITHDRAWN',
      'key_result:kr_type_changed',
      // signals whose target kind is a variable (friction · attention) — they land on objective · kr rows, so the table must list them as left out
      'op:FRICTION_DERIVED', 'op:MEETING_LOOP_CAPPED']) {
      expect([...keys], k).toContain(k);
    }
  });

  test('negative control — this scanner really catches a new name not in the table · a variable form · a priority conflict', () => {
    const fake = [
      "await audit(sql, { actor: a, op: 'WRITE', target_kind: 'memory', target_id: id, meta: { canon: 'bogus_event' } });",
      "await audit(sql, { actor: a, op: 'WRITE', target_kind: 'memory', target_id: id, meta: { canon: mode } });",
      "await audit(sql, { actor: a, op: 'WRITE', target_kind: 'kr', target_id: id, meta: { kr_new_event: 1, review_status: 'rejected' } });",
      "await sql`INSERT INTO audit_log (id, ts, actor, op, target_kind, target_id, reason, meta_json, org_id) VALUES (${i}, ${t}, ${a}, 'WRITE', 'memory', ${m}, 'canon_new_reason', ${sql.json({ x: 1 } as never)}, ${o})`;",
    ].join('\n');
    const { problems } = eventsOf(scanSource('src/fake.ts', fake));
    expect(problems.some(p => p.includes("'canon:bogus_event' is not in CHANGELOG_AUDIT_VOCABULARY"))).toBe(true);
    expect(problems.some(p => p.includes('canon is a variable (mode)'))).toBe(true);
    expect(problems.some(p => p.includes("the writer's event is 'kr:kr_new_event' but the reader takes it as 'kr:review_status'"))).toBe(true);
    expect(problems.some(p => p.includes("'reason:canon_new_reason' is not in CHANGELOG_AUDIT_VOCABULARY"))).toBe(true);
    // removing one from the table must catch the real writing side — so shrinking the table does not pass silently
    const reduced = Object.fromEntries(Object.entries(CHANGELOG_AUDIT_VOCABULARY).filter(([k]) => k !== 'canon:adopt'));
    const caught = eventsOf(allWriters(), reduced).problems.filter(p => p.includes("'canon:adopt' is not in"));
    expect(caught.length).toBeGreaterThanOrEqual(3);
    expect(caught.some(p => p.startsWith('src/server.ts'))).toBe(true);
    expect(caught.some(p => p.startsWith('src/mcp-server.ts'))).toBe(true);
    expect(caught.some(p => p.startsWith('src/cli.ts'))).toBe(true);
  });

  test('negative control — writes whose target kind is a variable: catches undeclared ones and signals landing on an OKR target that are not in the table', () => {
    const fake = [
      "await audit(sql, { actor: a, op: 'NEW_SIGNAL', target_kind: kind, target_id: id, org_id: o });",
      "await audit(sql, { actor: a, op: 'WRITE', target_kind: 'org', target_id: id, org_id: o });",   // literal · not OKR — skipped
    ].join('\n');
    const { problems } = eventsOf(scanSource('src/fake.ts', fake));
    expect(problems).toEqual(["src/fake.ts:1: target_kind is a variable (kind) — list its possible values in DYNAMIC_TARGETS"]);
    // removing one signal from the table must catch the real writing side (friction.ts) — variable-form targets are scanned too
    const reduced = Object.fromEntries(Object.entries(CHANGELOG_AUDIT_VOCABULARY).filter(([k]) => k !== 'op:FRICTION_DERIVED'));
    const caught = eventsOf(allWriters(), reduced).problems.filter(p => p.includes("'op:FRICTION_DERIVED' is not in"));
    expect(caught.length).toBeGreaterThanOrEqual(1);
    expect(caught.every(p => p.startsWith('src/friction.ts'))).toBe(true);
  });

  test('every kind in the table is inside CHANGELOG_KINDS, and every kind has one descriptive line (no blank line · no unknown)', () => {
    for (const [k, e] of Object.entries(CHANGELOG_AUDIT_VOCABULARY)) {
      if ('kind' in e) expect(CHANGELOG_KINDS as readonly string[], k).toContain(e.kind);
      if ('kinds' in e) for (const kk of e.kinds) expect(CHANGELOG_KINDS as readonly string[], k).toContain(kk);
      if ('excluded' in e) expect(e.excluded.length, k).toBeGreaterThan(10);
    }
    const t = Date.parse('2026-11-20T00:00:00Z');
    for (const kind of CHANGELOG_KINDS) {
      const it: ChangelogItem = { ts: t, kind: kind as ChangelogKind, actor: 'agent:x', target_id: 'id1', title: 'T', source_id: 's1', meta: { change: 'proposed' } };
      const line = formatChangelogAsNarrative(t - 1, [it]).split('\n')[1]!;
      expect(line, kind).toMatch(/^• /);
      expect(line, kind).not.toContain('undefined');
    }
  });

  test('the event key of an OKR target follows priority order — it is not pulled by the status of a propose row or the review_status of a propose_kr row', () => {
    expect(changelogAuditKey({ target_kind: 'objective', op: 'WRITE', meta: { status: 'proposed', propose: 'O1', created: true } })).toBe('objective:propose');
    expect(changelogAuditKey({ target_kind: 'kr', op: 'WRITE', meta: { review_status: 'proposed', propose_kr: 'O1' } })).toBe('kr:propose_kr');
    expect(changelogAuditKey({ target_kind: 'objective', op: 'WRITE', meta: { objective_review: 'r', outcome: 'missed', review_request_accepted: 'q' } })).toBe('objective:review_request_accepted');
    expect(changelogAuditKey({ target_kind: 'kr', op: 'WRITE', meta: { kr_outcome_claim: 'c', outcome: 'satisfied' } })).toBe('kr:kr_outcome_claim');
    expect(changelogAuditKey({ target_kind: 'kr', op: 'PROPOSAL_WITHDRAWN', meta: { proposal_kind: 'key_result' } })).toBe('op:PROPOSAL_WITHDRAWN');
    expect(changelogAuditKey({ target_kind: 'memory', op: 'WRITE', reason: 'canon_review_resolved', meta: { decision: 'withdraw' } })).toBe('reason:canon_review_resolved');
    expect(changelogAuditKey({ target_kind: 'objective', op: 'WRITE', meta: { zz: 1, aa: 2 } })).toBe('objective:{aa,zz}');
  });
});
