import { test, expect, describe } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { maxTokenTtlSec, maxHumanTokenTtlSec } from '../src/auth.ts';
import { periodicIntervalMs } from '../src/periodic.ts';
import { turnModuloThresholdFromEnv, tickOptsFromEnv, observeTriggerFromEnv } from '../src/triggers.ts';
import { pauseFromEnv } from '../src/resident-runner/main.ts';
import { orgClaimRequired } from '../src/token-policy.ts';
import { factExtractMode } from '../src/fact-extract.ts';

const ROOT = join(import.meta.dir, '..');
const SHEET = readFileSync(join(ROOT, '.env.example'), 'utf8');
const DOC = readFileSync(join(ROOT, 'doc/configuration.md'), 'utf8');
const COMPOSE = readFileSync(join(ROOT, 'compose.yaml'), 'utf8');

const NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
interface SheetLine { name: string; value: string; active: boolean; line: number }

function sheetLines(text: string): SheetLine[] {
  const out: SheetLine[] = [];
  text.split('\n').forEach((raw, i) => {
    const m = /^(#\s*)?([A-Z][A-Z0-9_]*)=(.*)$/.exec(raw);
    if (!m) return;
    let v = m[3]!;
    if (/^'.*'$/.test(v) || /^".*"$/.test(v)) v = v.slice(1, -1);
    out.push({ name: m[2]!, value: v, active: !m[1], line: i + 1 });
  });
  return out;
}

function docTableNames(md: string): string[] {
  const out = new Set<string>();
  for (const l of md.split('\n')) {
    const m = /^\|\s*([^|]+?)\s*\|/.exec(l);
    if (!m) continue;
    for (const t of m[1]!.matchAll(/`([^`]+)`/g)) if (NAME.test(t[1]!)) out.add(t[1]!);
  }
  return [...out];
}

const sedeonTokens = (text: string): string[] => [...new Set([...text.matchAll(/\bSEDEON_[A-Z0-9_]*[A-Z0-9]\b/g)].map((m) => m[0]))];

function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...srcFiles(p));
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

function srcReadNames(): Set<string> {
  const set = new Set<string>();
  for (const f of srcFiles(join(ROOT, 'src'))) {
    const t = readFileSync(f, 'utf8');
    for (const m of t.matchAll(/['"`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)['"`]|\benv\.([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g)) set.add((m[1] ?? m[2])!);
  }
  return set;
}

const LINES = sheetLines(SHEET);
function sheetValue(name: string): string {
  const rows = LINES.filter((l) => l.name === name);
  if (rows.length !== 1) throw new Error(`.env.example: ${name} has ${rows.length} lines (expected exactly one)`);
  return rows[0]!.value;
}
const onOff = (b: boolean): string => (b ? 'on' : 'off');

describe('public configuration sample and settings docs', () => {
  test('every setting name written in the sample and docs is read by the product or used by compose', () => {
    const read = srcReadNames();
    for (const m of COMPOSE.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)) read.add(m[1]!);
    const named = new Set([...sedeonTokens(SHEET), ...sedeonTokens(DOC), ...LINES.map((l) => l.name), ...docTableNames(DOC)]);
    const dead = [...named].filter((n) => !read.has(n)).sort();
    expect(dead).toEqual([]);
    expect(named.size).toBeGreaterThan(60);   // keeps an empty extraction from passing
  });

  test('defaults written in the sample = values the product functions give without env', () => {
    const env0: NodeJS.ProcessEnv = {};
    expect(String(maxTokenTtlSec(env0))).toBe(sheetValue('SEDEON_TOKEN_MAX_TTL_SEC'));
    expect(String(maxHumanTokenTtlSec(env0))).toBe(sheetValue('SEDEON_HUMAN_TOKEN_MAX_TTL_SEC'));
    expect(String(periodicIntervalMs(env0) / 1000)).toBe(sheetValue('SEDEON_PERIODIC_INTERVAL_SEC'));
    expect(String(turnModuloThresholdFromEnv(env0))).toBe(sheetValue('SEDEON_TRIGGER_TURN_MODULO'));
    const pause = pauseFromEnv(env0);
    expect(pause).not.toBeNull();
    expect(pause!.pauseAtUtilization).toBe(Number(sheetValue('SEDEON_RESIDENT_PAUSE_AT')));
    expect(pause!.resumeAtUtilization).toBeCloseTo(Number(sheetValue('SEDEON_RESIDENT_RESUME_AT')), 9);
    expect(onOff(orgClaimRequired(env0))).toBe(sheetValue('SEDEON_REQUIRE_ORG_CLAIM'));
    const tick = tickOptsFromEnv(env0);
    expect(onOff(tick.reclaim_probes === true)).toBe(sheetValue('SEDEON_PROBE_QUEUE'));
    expect(onOff(tick.sweep_meetings === true)).toBe(sheetValue('SEDEON_MEETING_SWEEP'));
    expect(onOff(tick.scan_proposals === true)).toBe(sheetValue('SEDEON_TRIGGER_PROPOSAL_TIMER'));
    expect(onOff(tick.scan_exploration === true)).toBe(sheetValue('SEDEON_TRIGGER_EXPLORATION'));
    expect(onOff(observeTriggerFromEnv(env0) !== undefined)).toBe(sheetValue('SEDEON_OBSERVE_GATE'));
    expect(factExtractMode(env0)).toBe('default_on');
    expect(sheetValue('SEDEON_FACT_EXTRACT')).toBe('');   // writing 'on' would change the meaning to 'fail without a key' — the sample leaves it unset
  });
});
