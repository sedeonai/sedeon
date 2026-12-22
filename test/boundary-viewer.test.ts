// The visibility gate is skipped entirely when no viewer is passed (fail-open) — every read call in a boundary file where an external identity enters must pass viewer_agent_id.
// A runtime test cannot catch the moment a new boundary appears, so this reads the source.

import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

const BOUNDARIES = [
  'src/mcp-server.ts',
  'src/server.ts',
  'src/cli.ts',
];

const READS = ['recall', 'recallWindow', 'listMemories', 'grepMemories', 'buildContext', 'memoryAsk'];

function callArgs(src: string, openIdx: number): string {
  let depth = 0;
  for (let j = openIdx; j < src.length; j++) {
    if (src[j] === '(') depth++;
    else if (src[j] === ')') {
      depth--;
      if (depth === 0) return src.slice(openIdx, j);
    }
  }
  return src.slice(openIdx);
}

function findReads(file: string): Array<{ line: number; fn: string; hasViewer: boolean }> {
  const src = readFileSync(file, 'utf8');
  const re = new RegExp(String.raw`\bawait\s+(${READS.join('|')})\s*\(`, 'g');
  const out: Array<{ line: number; fn: string; hasViewer: boolean }> = [];
  for (const m of src.matchAll(re)) {
    const open = src.indexOf('(', m.index! + m[0].length - 1);
    const args = callArgs(src, open);
    out.push({
      line: src.slice(0, m.index!).split('\n').length,
      fn: m[1]!,
      hasViewer: args.includes('viewer_agent_id'),
    });
  }
  return out;
}

describe('boundary guard — read calls carry a viewer', () => {
  for (const file of BOUNDARIES) {
    test(`every memory read in ${file} passes viewer_agent_id`, () => {
      const reads = findReads(file);
      // If a boundary file has no read call at all, the detector is broken (e.g. a rename in a refactoring).
      expect(reads.length).toBeGreaterThan(0);
      const missing = reads.filter(r => !r.hasViewer)
        .map(r => `${file}:${r.line} ${r.fn}()`);
      expect(missing).toEqual([]);
    });
  }

  test('the detector really catches an omission (self-check)', () => {
    const fake = `const x = await recall(sql, { user_id: u, query: q });`;
    const open = fake.indexOf('(', fake.indexOf('recall'));
    expect(callArgs(fake, open).includes('viewer_agent_id')).toBe(false);
  });
});
