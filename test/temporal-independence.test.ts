import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, setClock, now } from '../src/db.ts';
import { createActionItem, scanStaleActions, DEFAULT_ACTION_STALE_MS } from '../src/actions.ts';
import { computeScore, DEFAULT_PRIORITY_POLICY, MEETING_TIMEBOX_MS } from '../src/attention.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const DAY = 86_400_000;
const START = Date.parse('2026-01-01T00:00:00Z');

function virtualClock(startMs: number) {
  let t = startMs;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

describe('time mechanisms fire on the logical clock alone (zero env knobs)', () => {
  test('STALE_ACTION — one logical week makes it stale (without SEDEON_ACTION_STALE_MS)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:temporal-stale';
    await seedOrg(sql, ORG, ['a']);
    expect(process.env['SEDEON_ACTION_STALE_MS']).toBeUndefined();

    const clock = virtualClock(START);
    setClock(clock);
    try {
      await createActionItem(sql, { org_id: ORG, description: '논리시간 액션' });
      expect((await scanStaleActions(sql, ORG)).length).toBe(0);

      clock.advance(6 * DAY);
      expect((await scanStaleActions(sql, ORG)).length).toBe(0);

      clock.advance(2 * DAY);
      const stale = await scanStaleActions(sql, ORG);
      expect(stale.length).toBe(1);
      expect(stale[0]!.description).toBe('논리시간 액션');
    } finally { setClock(null); }
    expect(DEFAULT_ACTION_STALE_MS).toBe(7 * DAY);
  });

  test('attention age — first_seen and the comparison ts are on the same logical axis, so age_term fills naturally', async () => {
    const clock = virtualClock(START);
    setClock(clock);
    try {
      const item = { first_seen: now(), meta_json: { severity: 0.3, confidence: 1 } };
      const fresh = computeScore(item, DEFAULT_PRIORITY_POLICY, now());
      clock.advance(14 * DAY);
      const aged = computeScore(item, DEFAULT_PRIORITY_POLICY, now());
      expect(aged).toBeGreaterThan(fresh);
    } finally { setClock(null); }
  });

  test('the meeting timebox is a constant (logical 4h) — the injected clock, not an env, sets the speed', () => {
    expect(MEETING_TIMEBOX_MS).toBe(4 * 3600_000);
    const clock = virtualClock(START);
    setClock(clock);
    try {
      const deadline = now() + MEETING_TIMEBOX_MS;
      clock.advance(3 * 3600_000);
      expect(now() < deadline).toBe(true);
      clock.advance(2 * 3600_000);
      expect(now() >= deadline).toBe(true);
    } finally { setClock(null); }
  });

  test('ulid() uses logical time even with no argument — the id prefix does not diverge from created_at', async () => {
    const { ulid } = await import('../src/db.ts');
    const clock = virtualClock(START);
    setClock(clock);
    try {
      const a = ulid();
      clock.advance(30 * DAY);
      const b = ulid();
      expect(b.slice(0, 10) > a.slice(0, 10)).toBe(true);   // the first 10 characters are the time
      const wall = ulid(Date.now());
      expect(b.slice(0, 10)).not.toBe(wall.slice(0, 10));
    } finally { setClock(null); }
  });
});
