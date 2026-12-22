// If Date.now() leaks where logical time is required, time stalls in a compressed run — Date.now() is allowed only where the allowlist states why it is WORLD.
import { test, expect, describe } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const WORLD: Record<string, string> = {
  'db.ts': 'the Clock implementation itself (RealClock fallback) and the definition point of the ulid default',
  'adapters/google-drive.ts': 'OAuth access token expiry — expires by the real clock',
  'adapters/infisical.ts': 'vault token expiry cache — same reason',
  'slack-inbound.ts': 'receive time of external events + link-code expiry (a person waits in real time). All are injectable default arguments',
  'github-webhook.ts': 'webhook delivery time — the observation time of something that happened outside (Observation clock is v2+)',
  'files.ts': 'file backend (outside the Circuit, works without a DB). Not a logical-time principal',
  'cli.ts': 'benchmark duration measurement (performance) — only meaningful as physical time',
  'client-address.ts': 'when to look up the trusted proxy\'s name again — a restarted proxy gets a new address in real time',
};

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (e.endsWith('.ts')) out.push(p);
  }
  return out;
}

describe('Clock domain boundary', () => {
  test('LOGICAL modules do not use Date.now() directly (WORLD is allowlisted with a reason)', () => {
    const root = new URL('../src', import.meta.url).pathname;
    const offenders: string[] = [];
    for (const file of walk(root)) {
      const rel = file.slice(root.length + 1);
      if (WORLD[rel]) continue;
      const src = readFileSync(file, 'utf8');
      src.split('\n').forEach((line, i) => {
        const code = line.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '');
        if (code.includes('Date.now()')) offenders.push(`${rel}:${i + 1} ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  test('the allowlist does not grow without a reason (empty reasons are not allowed)', () => {
    for (const [file, why] of Object.entries(WORLD)) {
      expect(why.trim().length, `${file} has no reason for being WORLD`).toBeGreaterThan(10);
    }
  });
});
