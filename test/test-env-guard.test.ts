import { test, expect } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { connString } from '../src/db.ts';

const PROBE = 'test/fixtures/env-guard/probe.test.ts';
const run = (env: Record<string, string | undefined>): { code: number; out: string } => {
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k !== 'SEDEON_API_URL' && k !== 'SEDEON_DATABASE_URL') base[k] = v;
  for (const [k, v] of Object.entries(env)) if (v !== undefined) base[k] = v;
  const r = Bun.spawnSync([process.execPath, 'test', PROBE], { env: base, cwd: process.cwd() });
  return { code: r.exitCode ?? -1, out: r.stdout.toString() + r.stderr.toString() };
};
const good = connString();

test('control — the probe runs against a test DB', () => {
  const r = run({ SEDEON_DATABASE_URL: good });
  expect(r.out).toContain('1 pass');
  expect(r.code).toBe(0);
});

test('SEDEON_API_URL from the shell is blocked before start', () => {
  const r = run({ SEDEON_DATABASE_URL: good, SEDEON_API_URL: 'http://localhost:8787' });
  expect(r.code).not.toBe(0);
  expect(r.out).toContain('SEDEON_API_URL');
  expect(r.out).not.toContain('1 pass');
});

test('a DB that is not sedeon_test… is blocked — when env is missing (default = dev DB) · another name · another project\'s test DB', () => {
  for (const db of [undefined, good.replace(/\/[^/]+$/, '/sedeon'), good.replace(/\/[^/]+$/, '/sedeon_run12'), good.replace(/\/[^/]+$/, '/other_test')]) {
    const r = run({ SEDEON_DATABASE_URL: db });
    expect(r.code, String(db)).not.toBe(0);
    expect(r.out, String(db)).toContain('is not sedeon_test…');
    expect(r.out, String(db)).not.toContain('1 pass');
  }
});

test('test code has no test DB address literal — a child process inherits the DB of the test process', () => {
  const needle = ['55432', 'sedeon_test'].join('/');           // split so this file itself does not trip
  const hits: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith('.ts') && fs.readFileSync(p, 'utf8').includes(needle)) hits.push(p);
    }
  };
  walk(path.resolve(process.cwd(), 'test'));
  expect(hits).toEqual([]);
});
