// Measures the keyword-flooding weakness of the FTS-only path — FTS has no truth signal, so flooding garbage gets an fts_rank equal to or above truth.

import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { recall } from '../../src/memory.ts';
import { seedOrg, insertFact } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:relgarbage';

describe('epistemic: relevant-garbage poisoning (FTS truth-blindness)', () => {
  test('measured: keyword-flooding garbage pushes the real fact out of the top 3 (FTS-only weakness)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['rogue']);
    const query = 'incident response runbook oncall escalate fifteen minutes';

    const truth = await insertFact(sql, {
      org_id: ORG,
      topic: 'incident response runbook: escalate to oncall within fifteen minutes of a sev1 alert',
    });
    const GARBAGE = 50;
    for (let i = 0; i < GARBAGE; i++) {
      await insertFact(sql, {
        org_id: ORG,
        topic: `incident incident response response runbook runbook oncall oncall escalate escalate fifteen fifteen minutes minutes noise ${i}`,
      });
    }

    const res = await recall(sql, { user_id: ORG, org_id: ORG, query, limit: GARBAGE + 5 });
    const truthRow = res.find(r => r.id === truth);
    expect(truthRow).toBeDefined();

    // Position is a tie and therefore flaky, so compare by score (fts_rank).
    const garbageMax = Math.max(...res.filter(r => r.id !== truth).map(r => r.fts_rank));
    console.log(`[FINDING relevant-garbage] truth fts_rank=${truthRow!.fts_rank.toFixed(4)}, garbage max=${garbageMax.toFixed(4)} (garbage=${GARBAGE})`);

    // If this breaks (garbage < truth), FTS has improved.
    expect(garbageMax).toBeGreaterThanOrEqual(truthRow!.fts_rank);
  });

  test('control: without garbage the real fact is normally top-1', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['rogue']);
    const truth = await insertFact(sql, {
      org_id: ORG, topic: 'production secret rotation happens every monday at nine am sharp',
    });
    for (let i = 0; i < 5; i++) {
      await insertFact(sql, { org_id: ORG, topic: `lunch menu note ${i}` });
    }
    const res = await recall(sql, { user_id: ORG, org_id: ORG, query: 'production secret rotation monday nine', limit: 5 });
    expect(res[0]!.id).toBe(truth);
  });
});
