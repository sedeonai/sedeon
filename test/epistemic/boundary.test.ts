import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now, ulid } from '../../src/db.ts';
import { remember } from '../../src/memory.ts';
import { boundaryScan } from '../../src/boundary.ts';
import { seedCandidateDimension } from '../../src/cluster.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:boundary';

async function observe(sql: any, agent: string, parent: string) {
  return remember(sql, `obs ${ulid()}`, {
    user_id: ORG, org_id: ORG, agent_id: agent, kind: 'observation',
    meta: { observe_parent: parent },
  });
}

describe('Boundary Scout: coverage holes', () => {
  test('observation-sparse areas, unchallenged canon and seed dimensions are found in descending deficit order', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b']);
    const ts = now();

    const pA = await insertFact(sql, { org_id: ORG, topic: 'well-covered' });
    const canonA = await insertBelief(sql, { org_id: ORG, parent_id: pA, holder: 'agent:a', topic: 'A canon', canon: true });
    await observe(sql, 'agent:a', pA);
    await observe(sql, 'agent:b', pA);
    await observe(sql, 'agent:a', pA);
    await sql`
      INSERT INTO anomalies (id, org_id, parent_id, canon_id, detected_at, updated_at,
                             independent_divergence, independent_actor_divergence, state)
      VALUES (${ulid()}, ${ORG}, ${pA}, ${canonA}, ${ts - 5 * 86400000}, ${ts - 5 * 86400000}, 1, 1, 'suspected')
    `;

    const pB = await insertFact(sql, { org_id: ORG, topic: 'never-looked' });
    await insertBelief(sql, { org_id: ORG, parent_id: pB, holder: 'agent:a', topic: 'B canon', canon: true });

    await seedCandidateDimension(sql, { org_id: ORG, label: 'coordination' });

    const gaps = await boundaryScan(sql, { org_id: ORG, ts });

    expect(gaps).toHaveLength(3);

    const a = gaps.find(g => g.ref === pA)!;
    expect(a.observation_count).toBe(3);
    expect(a.deficit).toBeCloseTo(0.25, 5);
    expect(a.challenge_vacuum_days).toBe(5);
    expect(gaps[gaps.length - 1]!.ref).toBe(pA);

    const b = gaps.find(g => g.ref === pB)!;
    expect(b.observation_count).toBe(0);
    expect(b.deficit).toBe(1);
    expect(b.challenge_vacuum_days).toBeNull();

    const s = gaps.find(g => g.kind === 'seed_dimension')!;
    expect(s.label).toBe('coordination');
    expect(s.deficit).toBe(1);

    expect(gaps.slice(0, 2).every(g => g.deficit === 1)).toBe(true);
  });

  test('no canon gives an empty result (nothing to scan against)', async () => {
    const ORG2 = 'org:boundary-empty';
    const sql = await openTestDb();
    await seedOrg(sql, ORG2, ['a']);
    const gaps = await boundaryScan(sql, { org_id: ORG2 });
    expect(gaps).toHaveLength(0);
  });
});
