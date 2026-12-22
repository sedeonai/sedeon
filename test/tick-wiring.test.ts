import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { tickOptsFromEnv, observeTriggerFromEnv, runTick } from '../src/triggers.ts';
import { remember } from '../src/memory.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('tick switches are turned on from env', () => {
  test('when unset, meeting cleanup and the reclaim queue are on (the public default) and the rest are off · off turns them off', () => {
    const o = tickOptsFromEnv({});
    expect(o.sweep_meetings).toBe(true);
    expect(o.reclaim_probes).toBe(true);
    expect(o.scan_proposals).toBe(false);
    expect(o.scan_exploration).toBe(false);
    expect(o.idle_minutes).toBeUndefined();
    const off = tickOptsFromEnv({ SEDEON_MEETING_SWEEP: 'off', SEDEON_PROBE_QUEUE: 'off' });
    expect([off.sweep_meetings, off.reclaim_probes]).toEqual([false, false]);
  });

  test('`sweep_meetings` and `scan_proposals` can be turned on (previously the key did not exist)', () => {
    const o = tickOptsFromEnv({ SEDEON_MEETING_SWEEP: 'on', SEDEON_TRIGGER_PROPOSAL_TIMER: 'on' });
    expect(o.sweep_meetings).toBe(true);
    expect(o.scan_proposals).toBe(true);
  });

  test('runTick actually goes through those switches (the branch runs and counts 0 even on an empty DB)', async () => {
    const sql = await openTestDb();
    const off = await runTick(sql, {});
    expect(off.swept_meetings).toBe(0);
    expect(off.enqueued_proposals).toBe(0);
    const on = await runTick(sql, { sweep_meetings: true, scan_proposals: true });
    expect(on.swept_meetings).toBe(0);
    expect(on.enqueued_proposals).toBe(0);
  });
});

describe('the observation noise gate is turned on in the product path', () => {
  test('unset gives undefined (zero regression), on brings the classifier', () => {
    expect(observeTriggerFromEnv({})).toBeUndefined();
    const t = observeTriggerFromEnv({ SEDEON_OBSERVE_GATE: 'on' });
    expect(t?.classifier.kind).toBe('heuristic');
  });

  test('when the gate is on, spam observations are marked as noise (previously the gate never ran)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:observe-gate';
    await seedOrg(sql, ORG, ['agent:a']);
    const t = now();
    const parent = await remember(sql, '경쟁사 가격 정책', { user_id: ORG, org_id: ORG, agent_id: 'agent:a', kind: 'utterance', ts: t });
    const observe = observeTriggerFromEnv({ SEDEON_OBSERVE_GATE: 'on' })!;

    const noisy = await remember(sql, '...', {
      user_id: ORG, org_id: ORG, agent_id: 'agent:a', kind: 'observation',
      meta: { observe_parent: parent }, trigger: { observe }, ts: t + 1,
    });
    const [row] = await sql<Array<{ noise: string | null }>>`
      SELECT meta_json->>'noise' AS noise FROM events WHERE id = ${noisy}`;
    expect(row?.noise).toBeTruthy();

    const ungated = await remember(sql, '...', {
      user_id: ORG, org_id: ORG, agent_id: 'agent:a', kind: 'observation',
      meta: { observe_parent: parent }, ts: t + 2,
    });
    const [row2] = await sql<Array<{ noise: string | null }>>`
      SELECT meta_json->>'noise' AS noise FROM events WHERE id = ${ungated}`;
    expect(row2?.noise ?? null).toBeNull();
  });
});
