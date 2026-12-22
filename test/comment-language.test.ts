import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import ts from 'typescript';

// Comments, test titles and the text files around the code are English. Korean stays only in string data: test inputs
// that exercise Korean handling, and the few strings that src-language.test.ts lists. A text file that keeps Korean
// on purpose — a Korean README, for example — goes in KOREAN_FILES with the reason.
const abs = (p: string): string => new URL(`../${p}`, import.meta.url).pathname;
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;
const CODE_ROOTS = ['src', 'test', 'examples', 'plugins', 'web/src', 'agent-web/src'];
const CODE_FILES = ['web/vite.config.ts', 'agent-web/vite.config.ts'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build']);
const TEXT_FILE = /\.(md|sql|sh|toml|ya?ml|html|css)$|(^|\/)Dockerfile[^/]*$|(^|\/)\.env\.example$/;
const KOREAN_FILES: Record<string, string> = {};
const TEST_FNS = new Set(['test', 'it', 'describe']);

function walk(dir: string, keep: (rel: string) => boolean, acc: string[] = []): string[] {
  for (const e of readdirSync(abs(dir)).sort()) {
    if (SKIP_DIRS.has(e)) continue;
    const rel = dir === '.' ? e : `${dir}/${e}`;
    if (statSync(abs(rel)).isDirectory()) walk(rel, keep, acc);
    else if (keep(rel)) acc.push(rel);
  }
  return acc;
}

function rootName(e: ts.Expression): string | null {
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e) || ts.isCallExpression(e)) return rootName(e.expression);
  return null;
}

function titleText(e: ts.Expression): string {
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isTemplateExpression(e)) return [e.head.text, ...e.templateSpans.map(s => s.literal.text)].join(' ');
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) return `${titleText(e.left)} ${titleText(e.right)}`;
  if (ts.isParenthesizedExpression(e)) return titleText(e.expression);
  return '';
}

function inTaggedTemplate(n: ts.Node): boolean {
  let p: ts.Node | undefined = n.parent;
  while (p && (ts.isTemplateSpan(p) || ts.isTemplateExpression(p))) p = p.parent;
  return !!p && ts.isTaggedTemplateExpression(p);
}

/** Korean in comments (SQL `--` comments inside tagged templates included) and, in test files, in test titles. */
export function koreanInCode(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const isTest = /\.test\.tsx?$/.test(file) || /(^|\/)test\//.test(file);
  const line = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const out: string[] = [];
  const seen = new Set<number>();
  const comment = (pos: number, end: number): void => {
    if (seen.has(pos)) return;
    seen.add(pos);
    const c = text.slice(pos, end);
    if (HANGUL.test(c)) out.push(`${file}:${line(pos)} comment: ${c.split('\n').find(l => HANGUL.test(l))!.trim().slice(0, 100)}`);
  };
  const visit = (n: ts.Node): void => {
    ts.forEachLeadingCommentRange(text, n.getFullStart(), comment);
    ts.forEachTrailingCommentRange(text, n.getEnd(), comment);
    if ((ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) && inTaggedTemplate(n)) {
      for (const m of n.text.matchAll(/--[^\n]*/g)) {
        if (HANGUL.test(m[0])) out.push(`${file}:${line(n.getStart(sf)) + n.text.slice(0, m.index).split('\n').length - 1} SQL comment: ${m[0].slice(0, 100)}`);
      }
    }
    if (isTest && ts.isCallExpression(n) && n.arguments.length > 0 && TEST_FNS.has(rootName(n.expression) ?? '')
        && !(ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'each')) {
      const title = titleText(n.arguments[0]!);
      if (HANGUL.test(title)) out.push(`${file}:${line(n.arguments[0]!.getStart(sf))} title: ${title.slice(0, 100)}`);
    }
    n.getChildren(sf).forEach(visit);
  };
  visit(sf);
  return out;
}

describe('comments and titles are English', () => {
  test('no Korean in code comments or test titles', () => {
    const files = [...CODE_ROOTS.flatMap(d => walk(d, rel => /\.tsx?$/.test(rel))), ...CODE_FILES.filter(f => existsSync(abs(f)))];
    expect(files.length).toBeGreaterThan(500);
    const found = files.flatMap(f => koreanInCode(f, readFileSync(abs(f), 'utf8')));
    expect(found).toEqual([]);
  });

  test('no Korean in docs, SQL, scripts and config, apart from the files listed as Korean', () => {
    const files = walk('.', rel => TEXT_FILE.test(rel) && !(rel in KOREAN_FILES));
    expect(files).toContain('src/schema.sql');
    const found = files.flatMap(f => readFileSync(abs(f), 'utf8').split('\n')
      .flatMap((l, i) => (HANGUL.test(l) ? [`${f}:${i + 1}: ${l.trim().slice(0, 100)}`] : [])));
    expect(found).toEqual([]);
  });

  test('every file listed as Korean exists', () => {
    expect(Object.keys(KOREAN_FILES).filter(f => !existsSync(abs(f)))).toEqual([]);
  });

  test('every code file listed outside the scanned roots exists — the scan skips a missing one', () => {
    expect(CODE_FILES.filter(f => !existsSync(abs(f)))).toEqual([]);
  });

  test('the scanner reports comments and titles, not string data', () => {
    const src = [
      '// 줄 주석',
      'const a = 1; /* 블록 주석 */',
      "const s = '문자열 데이터는 세지 않는다';",
      'const r = /[가-힣]/;',
      'const q = sql`SELECT 1 -- SQL 주석\n  FROM t`;',
      'const p = `--템플릿 조각은 태그가 없으면 데이터다`;',
      "test('한국어 제목', () => {});",
      "describe('English title', () => { it(`템플릿 ${a} 제목`, () => {}); });",
      'const v = <div>{/* JSX 주석 */}</div>;',
    ].join('\n');
    expect(koreanInCode('test/x.test.tsx', src).map(s => s.replace(/^test\/x\.test\.tsx:/, ''))).toEqual([
      '1 comment: // 줄 주석',
      '2 comment: /* 블록 주석 */',
      '5 SQL comment: -- SQL 주석',
      '8 title: 한국어 제목',
      '9 title: 템플릿   제목',
      '10 comment: /* JSX 주석 */',
    ]);
    // the same lines outside a test file: titles are not checked there
    expect(koreanInCode('src/x.tsx', src).filter(s => s.includes('title'))).toEqual([]);
  });
});
