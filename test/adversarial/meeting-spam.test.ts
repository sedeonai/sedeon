import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { createMeeting, parkForQuorum, escalateStaleAwaiting } from '../../src/meetings.ts';
import { seedOrg } from './_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:spam';

describe('adversarial: meeting spam', () => {
  test('N stale awaiting → escalate once for N items, 0 on rerun (idempotent)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['rogue']);
    const N = 25;
    const T0 = 1_000_000_000_000;
    const MAX_WAIT = 1000;

    for (let i = 0; i < N; i++) {
      const m = await createMeeting(sql, {
        org_id: ORG, topic: `spam meeting ${i}`, kind: 'decision',
        convener: 'rogue', max_wait: MAX_WAIT, ts: T0,
      });
      await parkForQuorum(sql, m, T0);
    }

    let calls = 0;
    const cb = async () => { calls++; };

    const n1 = await escalateStaleAwaiting(sql, cb, T0 + MAX_WAIT + 1);
    expect(n1).toBe(N);
    expect(calls).toBe(N);

    const n2 = await escalateStaleAwaiting(sql, cb, T0 + MAX_WAIT + 999_999);
    expect(n2).toBe(0);
    expect(calls).toBe(N);
  });

  test('an awaiting not past max_wait is not an escalation target (defence against over-escalation)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['rogue']);
    const T0 = 1_000_000_000_000;
    const m = await createMeeting(sql, {
      org_id: ORG, topic: 'patient meeting', kind: 'decision',
      convener: 'rogue', max_wait: 60_000, ts: T0,
    });
    await parkForQuorum(sql, m, T0);
    let calls = 0;
    const n = await escalateStaleAwaiting(sql, async () => { calls++; }, T0 + 1000);
    expect(n).toBe(0);
    expect(calls).toBe(0);
  });
});
