// Comments must not carry development history — dates, run numbers, decision ids and the like belong in git history.
import { test, expect, describe } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import ts from 'typescript';

const abs = (p: string): string => new URL(`../${p}`, import.meta.url).pathname;
const ROOTS = ['src', 'test', 'agent-web', 'web', 'examples'];
const SKIP = new Set(['node_modules', 'dist']);

const MARKERS: Array<[RegExp, string]> = [
  [/\b20\d\d-[01]\d(?:-[0-3]\d)?\b/, 'date'],
  [/\brun\d+[a-z]*\b/, 'run-number'],
  [/\bD-\d+\b/, 'decision-id'],
  [/§/, 'section-sign'],
  [/★/, 'star'],
  [/ChatGPT/, 'chat-memo'],
];

function walk(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(abs(dir)).sort()) {
    if (SKIP.has(e)) continue;
    const rel = `${dir}/${e}`;
    if (statSync(abs(rel)).isDirectory()) walk(rel, acc);
    else if (/\.(tsx?|sql)$/.test(rel)) acc.push(rel);
  }
  return acc;
}

const SQL_TAG = /(^|\.)(sql|tx)$/;
const SQL_COMMENT = /(^|[ \t])(--(?=[ \t\r\n]|$)(?:(?!\$\{)[^\n`])*)/gm;
const isTemplatePiece = (n: ts.Node): boolean =>
  ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n);

function inSqlTemplate(n: ts.Node, sf: ts.SourceFile): boolean {
  let p: ts.Node | undefined = n.parent;
  while (p && (ts.isTemplateExpression(p) || ts.isTemplateSpan(p))) p = p.parent;
  return !!p && ts.isTaggedTemplateExpression(p) && SQL_TAG.test(p.tag.getText(sf));
}

type Comment = { pos: number; text: string };

function tsComments(file: string, text: string): Comment[] {
  // Parent pointers on (4th argument): inSqlTemplate walks up from template pieces.
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out = new Map<number, string>();
  const add = (p: number, e: number): void => { if (!out.has(p)) out.set(p, text.slice(p, e)); };
  const visit = (n: ts.Node): void => {
    if (n.kind === ts.SyntaxKind.JsxText || (n.kind >= ts.SyntaxKind.FirstJSDocNode && n.kind <= ts.SyntaxKind.LastJSDocNode)) return;
    if (ts.isJsxExpression(n) && !n.expression) {
      // TypeScript reports a comment on the same line as `{` as trailing, not leading.
      ts.forEachTrailingCommentRange(text, n.getStart(sf) + 1, add);
      ts.forEachLeadingCommentRange(text, n.getStart(sf) + 1, add);
      return;
    }
    ts.forEachLeadingCommentRange(text, n.pos, add);
    ts.forEachTrailingCommentRange(text, n.end, add);
    if (isTemplatePiece(n) && inSqlTemplate(n, sf)) {
      const s = n.getStart(sf);
      for (const m of text.slice(s, n.end).matchAll(SQL_COMMENT)) add(s + m.index! + m[1]!.length, s + m.index! + m[0]!.length);
    }
    n.getChildren(sf).forEach(visit);
  };
  visit(sf);
  return [...out].map(([pos, t]) => ({ pos, text: t }));
}

// `--` and `/* */` outside '…', E'…' and "…"; dollar-quoted bodies are function bodies, so they are scanned as SQL too.
function sqlComments(text: string): Comment[] {
  const out: Comment[] = []; const stack: string[] = []; const n = text.length;
  const idc = (c: string | undefined): boolean => !!c && /[A-Za-z0-9_$]/.test(c);
  let i = 0;
  while (i < n) {
    const c = text[i]!;
    if (c === '-' && text[i + 1] === '-') { const e = text.indexOf('\n', i); const end = e < 0 ? n : e; out.push({ pos: i, text: text.slice(i, end) }); i = end; continue; }
    if (c === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); const end = e < 0 ? n : e + 2; out.push({ pos: i, text: text.slice(i, end) }); i = end; continue; }
    if (c === "'") { const esc = (text[i - 1] === 'E' || text[i - 1] === 'e') && !idc(text[i - 2]); let j = i + 1; while (j < n) { if (esc && text[j] === '\\') { j += 2; continue; } if (text[j] === "'") { if (text[j + 1] === "'") { j += 2; continue; } break; } j++; } i = j + 1; continue; }
    if (c === '"') { let j = i + 1; while (j < n && text[j] !== '"') j++; i = j + 1; continue; }
    if (c === '$' && !idc(text[i - 1])) { const m = /^\$(?:[A-Za-z_]\w*)?\$/.exec(text.slice(i, i + 80)); if (m) { if (stack[stack.length - 1] === m[0]) stack.pop(); else stack.push(m[0]); i += m[0].length; continue; } }
    i++;
  }
  return out;
}

export function historyMarkers(file: string, text: string): string[] {
  const lineOf = (p: number): number => text.slice(0, p).split('\n').length;
  const hits: string[] = [];
  for (const c of file.endsWith('.sql') ? sqlComments(text) : tsComments(file, text)) {
    for (const [re, label] of MARKERS) {
      const m = re.exec(c.text);
      if (m) hits.push(`${file}:${lineOf(c.pos)} ${label} '${m[0]}' — ${c.text.replace(/\s+/g, ' ').slice(0, 100)}`);
    }
  }
  return hits;
}

describe('comments carry no development history', () => {
  test('CH-1 no dates, run numbers, decision ids, section signs, stars or chat memos in comments', () => {
    const hits = ROOTS.flatMap((r) => walk(r)).flatMap((f) => historyMarkers(f, readFileSync(abs(f), 'utf8')));
    expect(hits).toEqual([]);
  });

  test('CH-2 the scanner reads comments (line, block, JSX, SQL template, .sql) and skips strings', () => {
    const label = (h: string): string => h.split(' ').slice(0, 2).join(' ');
    const tsx = [
      "const a = '2026-01-01';",
      '// fixed on 2026-01-02',
      '/** found in run7 */',
      'const q = sql`SELECT 1 -- per D-15',
      '  FROM t`;',
      'const v = <div>{/* ★ note */}</div>;',
      "const u = 'https://example.test/run9';",
    ].join('\n');
    expect(historyMarkers('x.tsx', tsx).map(label)).toEqual(['x.tsx:2 date', 'x.tsx:3 run-number', 'x.tsx:4 decision-id', 'x.tsx:6 star']);
    const sql = ["CREATE TABLE t (a TEXT DEFAULT '2026-01-01 -- not a comment');", '-- see § 3', 'SELECT 1; -- ChatGPT memo'].join('\n');
    expect(historyMarkers('x.sql', sql).map(label)).toEqual(['x.sql:2 section-sign', 'x.sql:3 chat-memo']);
  });
});
