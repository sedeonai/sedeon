import { test, expect, describe } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import ts from 'typescript';

const abs = (p: string): string => new URL(`../${p}`, import.meta.url).pathname;
const ROOTS = ['agent-web/src', 'web/src'];
const HANGUL = /[가-힣]/;

function walk(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(abs(dir)).sort()) {
    const rel = `${dir}/${e}`;
    if (statSync(abs(rel)).isDirectory()) walk(rel, acc);
    else if (/\.tsx?$/.test(rel)) acc.push(rel);
  }
  return acc;
}

function koreanPhrases(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || ts.isJsxText(n)) {
      const s = n.text.replace(/\s+/g, ' ').trim();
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

describe('screen strings are in English', () => {
  test('no Korean phrases in screen source — write new strings in English (multilingual goes through an i18n list)', () => {
    const found = Object.entries(current()).flatMap(([f, ps]) => ps.map(p => `${f}: "${p}" — screen strings are English (translations belong in i18n catalogs, not in source)`));
    expect(found).toEqual([]);
  });

  test('how phrases are picked — comments are not counted; strings, templates, JSX attributes and JSX text are', () => {
    const src = [
      '// 한국어 주석',
      '/* 블록 주석 */',
      "const a = '정지';",
      'const b = `${x} 해제`;',
      "const c = 'English only';",
      'const el = <div title="제목">본문',
      '   둘째 줄</div>;',
      "const d = ['정지', 'stop'];",
    ].join('\n');
    expect(koreanPhrases('x.tsx', src)).toEqual(['본문 둘째 줄', '정지', '정지', '제목', '해제']);
  });
});
