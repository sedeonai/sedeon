import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const literals = (src: string): string[] => [...src.matchAll(/'([a-z]+:[a-z*]+)'/g)].map(m => m[1]!);
function between(text: string, start: string, end: string): string {
  const i = text.indexOf(start);
  if (i < 0) throw new Error(`not found: ${start}`);
  const j = text.indexOf(end, i + start.length);
  if (j < 0) throw new Error(`no ${end} after ${start}`);
  return text.slice(i + start.length, j);
}

// Caps the first admin gets that the wizard does not hand out, each with the reason.
const NOT_IN_WIZARD: Record<string, string> = {
  'canon:propose': 'canon:promote, which the CEO and C-suite roles hold, passes every gate that reads canon:propose',
};

test('D22: every cap init-admin gives the first admin is offered by the onboarding wizard or listed with the reason it is not', () => {
  const cli = readFileSync(join(ROOT, 'src/cli.ts'), 'utf8');
  const wizard = readFileSync(join(ROOT, 'web/src/components/OnboardingWizard.tsx'), 'utf8');
  const firstAdmin = literals(between(cli, 'const FIRST_ADMIN_DEFAULT_CAPS = [', '];'));
  const options = literals(between(wizard, 'const CAPS_OPTIONS = [', '];'));
  const ceo = literals(between(between(wizard, 'const ROLE_CAPS', '};'), 'CEO: [', ']'));
  for (const list of [firstAdmin, options, ceo]) expect(list.length).toBeGreaterThan(5);
  const offered = new Set([...options, ...ceo]);
  expect(firstAdmin.filter(c => !offered.has(c) && !NOT_IN_WIZARD[c])).toEqual([]);
  // An exception that is now offered, or that init-admin no longer gives, is stale.
  expect(Object.keys(NOT_IN_WIZARD).filter(c => offered.has(c) || !firstAdmin.includes(c))).toEqual([]);
});

test('the wizard knows the same grant-guarded caps as the server, and the CEO role carries both', () => {
  const server = readFileSync(join(ROOT, 'src/cap-source.ts'), 'utf8');
  const wizard = readFileSync(join(ROOT, 'web/src/components/OnboardingWizard.tsx'), 'utf8');
  const guarded = literals(between(server, 'export const GRANT_GUARDED_CAPS: readonly string[] = [', '];'));
  expect(guarded.length).toBeGreaterThan(0);
  expect(literals(between(wizard, 'const GRANT_GUARDED = [', '];'))).toEqual(guarded);
  expect(literals(between(between(wizard, 'const ROLE_CAPS', '};'), 'CEO: [', ']'))).toEqual(expect.arrayContaining(guarded));
});
