import { test, expect } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { switchOn } from '../src/switches.ts';

const SWITCHES = ['SEDEON_METRIC_GATE', 'SEDEON_CANON_RATIFY_GATE', 'SEDEON_MEETING_CONTRACT_GATE', 'SEDEON_RESOLUTION_EXECUTE_GATE',
  'SEDEON_FRONTIER_GATE', 'SEDEON_KR_REVIEW', 'SEDEON_IDENTITY_REVIEW'];

test('a switch reads on, 1, true and all as on, and anything else as off', () => {
  for (const v of ['on', 'ON', ' 1 ', 'true', 'all']) expect(switchOn('X', { X: v })).toBe(true);
  for (const v of [undefined, '', 'off', '0', 'false', 'yes', 'enabled']) expect(switchOn('X', v === undefined ? {} : { X: v })).toBe(false);
});

test('every governance switch is read through switchOn — no gate keeps its own reading of on', () => {
  const src = join(import.meta.dir, '..', 'src');
  const bad: string[] = [];
  for (const f of readdirSync(src, { recursive: true }) as string[]) {
    if (!f.endsWith('.ts')) continue;
    readFileSync(join(src, f), 'utf8').split('\n').forEach((line, i) => {
      for (const s of SWITCHES) {
        if (line.includes(`'${s}'`) && !line.includes(`switchOn('${s}')`)) bad.push(`src/${f}:${i + 1}  ${line.trim()}`);
      }
    });
  }
  expect(bad).toEqual([]);
});
