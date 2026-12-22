import { test, expect, describe } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { domainHits } from './_domain-words.ts';

const ROOT = join(import.meta.dir, '..');
const DIRS = ['src', 'agent-web/src', 'web/src', 'examples'];
const EXT = /\.(ts|tsx|sql|js|mjs|json|css|html|md|ya?ml)$/;

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (EXT.test(name)) out.push(p);
  }
  return out;
}

describe('product code has no domain content', () => {
  test('product source has no run scenario names or industry words of the former starter pack', () => {
    const hits: string[] = [];
    for (const d of DIRS) for (const f of files(join(ROOT, d))) {
      const lines = readFileSync(f, 'utf8').split('\n');
      lines.forEach((line, i) => { const w = domainHits(line); if (w.length) hits.push(`${relative(ROOT, f)}:${i + 1} ${w.join(',')}`); });
    }
    expect(hits).toEqual([]);
  });

  test('the name of the removed starter pack does not reappear in product source (static guard)', () => {
    const removed = ['SEED_PACKS', 'getSeedPack', 'listSeedPackDomains', 'applySeedOKR', 'SeedPack'];
    const hits: string[] = [];
    for (const d of DIRS) for (const f of files(join(ROOT, d))) {
      const text = readFileSync(f, 'utf8');
      for (const n of removed) if (new RegExp(`(^|[^A-Za-z0-9_])${n}([^A-Za-z0-9_]|$)`).test(text)) hits.push(`${relative(ROOT, f)} ${n}`);
    }
    expect(hits).toEqual([]);
  });

  test('word matching — only whole words are caught (not parts of other words; letter case)', () => {
    expect(domainHits("{ name: 'retention_rate' }")).toEqual(['retention_rate']);
    expect(domainHits('A SaaS starter')).toEqual(['saas']);
    expect(domainHits('org:vellumtrack-x')).toEqual(['vellumtrack']);
    expect(domainHits('retention_rate_v2 · saasy · mrr')).toEqual([]);
  });
});
