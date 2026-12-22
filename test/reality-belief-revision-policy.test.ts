import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { reviseRealityBelief, currentRealityBelief, type RealityObservation } from '../src/reality-belief.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:brp';
const REF = 'github:o/r#1';
const obs = (value: string, observed_at: number, observation_id?: string): RealityObservation =>
  ({ entity_ref: REF, field: 'state', value, observed_at, source: 'test', confidence: 0.9, observation_id });

async function beliefCount(sql: any): Promise<number> {
  const r = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM memories m JOIN memories a ON a.id = m.parent_id
     WHERE m.kind='belief' AND m.belief_kind='REALITY_STATE' AND a.meta_json->'reality'->>'entity_ref'=${REF}`;
  return r[0]!.n;
}

describe('Belief Revision Policy', () => {
  beforeEach(async () => { await openTestDb(); });

  test('ACCEPT: new value → supersede', async () => {
    const sql = await openTestDb();
    expect((await reviseRealityBelief(sql, ORG, obs('open', 1000), { ts: 1000 })).decision).toBe('ACCEPT');
    expect((await reviseRealityBelief(sql, ORG, obs('closed', 2000), { ts: 2000 })).decision).toBe('ACCEPT');
    expect((await currentRealityBelief(sql, ORG, REF))?.observed).toBe('closed');
    expect(await beliefCount(sql)).toBe(2);
  });

  test('UNCHANGED: re-observing the same value → belief unchanged (new evidence but no supersede)', async () => {
    const sql = await openTestDb();
    await reviseRealityBelief(sql, ORG, obs('open', 1000), { ts: 1000 });
    const r = await reviseRealityBelief(sql, ORG, obs('open', 2000), { ts: 2000 });
    expect(r.decision).toBe('UNCHANGED');
    expect(await beliefCount(sql)).toBe(1);
  });

  test('IGNORE_DUPLICATE: redelivery of the same observation_id → ignored (identity)', async () => {
    const sql = await openTestDb();
    await reviseRealityBelief(sql, ORG, obs('open', 1000, 'evt-7'), { ts: 1000 });
    const r = await reviseRealityBelief(sql, ORG, obs('open', 1500, 'evt-7'), { ts: 1500 });
    expect(r.decision).toBe('IGNORE_DUPLICATE');
    expect(await beliefCount(sql)).toBe(1);
  });

  test('IGNORE_STALE: an observation older than the current one → does not regress the model (late observation)', async () => {
    const sql = await openTestDb();
    await reviseRealityBelief(sql, ORG, obs('open', 2000), { ts: 2000 });
    const r = await reviseRealityBelief(sql, ORG, obs('closed', 1000), { ts: 3000 });
    expect(r.decision).toBe('IGNORE_STALE');
    expect((await currentRealityBelief(sql, ORG, REF))?.observed).toBe('open');
    expect(await beliefCount(sql)).toBe(1);
  });

  test('closure: belief stabilises as observations grow — 5 observations (3 noise) → only 2 belief revisions, final value correct', async () => {
    const sql = await openTestDb();
    const decisions: string[] = [];
    decisions.push((await reviseRealityBelief(sql, ORG, obs('open', 1000, 'e1'), { ts: 1000 })).decision);
    decisions.push((await reviseRealityBelief(sql, ORG, obs('open', 1500, 'e1'), { ts: 1500 })).decision);
    decisions.push((await reviseRealityBelief(sql, ORG, obs('closed', 500), { ts: 2000 })).decision);
    decisions.push((await reviseRealityBelief(sql, ORG, obs('open', 2500), { ts: 2500 })).decision);
    decisions.push((await reviseRealityBelief(sql, ORG, obs('closed', 3000, 'e2'), { ts: 3000 })).decision);

    expect(decisions).toEqual(['ACCEPT', 'IGNORE_DUPLICATE', 'IGNORE_STALE', 'UNCHANGED', 'ACCEPT']);
    expect(await beliefCount(sql)).toBe(2);
    expect((await currentRealityBelief(sql, ORG, REF))?.observed).toBe('closed');
  });
});
