import { test, expect, describe } from 'bun:test';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import ts from 'typescript';

const abs = (p: string): string => new URL(`../${p}`, import.meta.url).pathname;
const ROOTS = ['src', 'examples'];
const HANGUL = /[가-힣]/;

const ALLOW: Record<string, { max: number; why: string }> = {
  'src/product-rules.ts': { max: 6, why: 'product rule I-1 canonical text — the English surface and the send-gate judge text are written from it' },
  'src/context.ts': { max: 1, why: 'label for Korean records — records and labels are not mixed across languages' },
};

function walk(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(abs(dir)).sort()) {
    const rel = `${dir}/${e}`;
    if (statSync(abs(rel)).isDirectory()) walk(rel, acc);
    else if (/\.tsx?$/.test(rel)) acc.push(rel);
  }
  return acc;
}

function inTaggedTemplate(n: ts.Node): boolean {
  let p: ts.Node | undefined = n.parent;
  while (p && (ts.isTemplateSpan(p) || ts.isTemplateExpression(p))) p = p.parent;
  return !!p && ts.isTaggedTemplateExpression(p);
}

export function koreanPhrases(file: string, text: string): string[] {
  // turn parent links on (4th argument) — without them tagged templates cannot be recognized and SQL comments are caught as phrases.
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      const raw = inTaggedTemplate(n) ? n.text.replace(/--[^\n]*/g, '') : n.text;
      const s = raw.replace(/\s+/g, ' ').trim();
      if (HANGUL.test(s)) out.push(s);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out.sort();
}

function current(): Record<string, string[]> {
  const r: Record<string, string[]> = {};
  for (const f of ROOTS.flatMap(d => walk(d))) {
    const p = koreanPhrases(f, readFileSync(abs(f), 'utf8'));
    if (p.length > 0) r[f] = p;
  }
  return r;
}

describe('server and CLI strings are in English', () => {
  test('no Korean phrase outside the allow-list — errors, logs, CLI output and tool descriptions are written in English', () => {
    const found = Object.entries(current()).filter(([f]) => !ALLOW[f])
      .flatMap(([f, ps]) => ps.map(p => `${f}: "${p.slice(0, 120)}" — server and CLI strings are English`));
    expect(found).toEqual([]);
  });

  test('the allow-list ceiling equals the current count — lower the ceiling if it shrank, fails if it grew', () => {
    const now = current();
    const drift = Object.entries(ALLOW).flatMap(([f, a]) => {
      if (!existsSync(abs(f))) return [`${f}: listed but the file is gone — remove it from ALLOW`];
      const n = now[f]?.length ?? 0;
      if (n > a.max) return [`${f}: ${n} Korean phrase(s) > max ${a.max} — write new strings in English`];
      if (n < a.max) return [`${f}: ${n} Korean phrase(s) < max ${a.max} — lower max to ${n}${n === 0 ? ' (remove the entry)' : ''}`];
      return [];
    });
    expect(drift).toEqual([]);
  });

  test('how phrases are picked — comments and `--` comments in tagged templates are not counted; strings and template pieces are', () => {
    const src = [
      '// 주석은 세지 않는다',
      '/* 이것도 */',
      "const a = '문자열은 센다';",
      'const b = `템플릿도 센다 ${a} 뒤 조각도`;',
      'const q = sql`SELECT 1 -- SQL 주석은 세지 않는다\n  FROM t`;',
      'const r = sql`SELECT ${a} -- 조각 안 주석도 세지 않는다\n  , 2`;',
      "const s = '--플래그처럼 보여도 태그 없는 문자열은 센다';",
      'const u = sql`SELECT \'한국어 값\' AS v`;',
    ].join('\n');
    expect(koreanPhrases('x.ts', src)).toEqual([
      "--플래그처럼 보여도 태그 없는 문자열은 센다",
      "SELECT '한국어 값' AS v",
      '뒤 조각도',
      '문자열은 센다',
      '템플릿도 센다',
    ]);
  });
});
