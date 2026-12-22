import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, contentHash, now, type DB } from '../src/db.ts';
import { proposeCanon, adoptCanon } from '../src/org.ts';
import { detectAnomalies } from '../src/anomaly.ts';
import { openChallenge, resolveChallenge, listChallengesWithEvidence } from '../src/challenge.ts';
import { seedOrg, insertFact, insertBelief } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function twoCanons(sql: DB, ORG: string) {
  await seedOrg(sql, ORG, ['agent:a', 'agent:b', 'agent:c', 'agent:d']);
  const P = await insertFact(sql, { org_id: ORG, topic: 'which way the market moves' });
  const A = await insertBelief(sql, { org_id: ORG, parent_id: P, holder: 'agent:a', topic: 'version A of the premise' });
  const B = await insertBelief(sql, { org_id: ORG, parent_id: P, holder: 'agent:c', topic: 'version B of the premise' });
  await insertBelief(sql, { org_id: ORG, parent_id: P, holder: 'agent:d', topic: 'version A of the premise' });   // the same wording as A = a divergent position against B
  const t = now();
  await sql`UPDATE memories SET valid_at = ${t - 10_000} WHERE id = ${A}`;
  await sql`UPDATE memories SET valid_at = ${t - 5_000} WHERE id = ${B}`;
  expect(await proposeCanon(sql, A, 'agent:a', { falsification_condition: 'x' })).toBe(true);
  expect((await adoptCanon(sql, A, 'agent:b')).ok).toBe(true);
  expect(await proposeCanon(sql, B, 'agent:c', { falsification_condition: 'y' })).toBe(true);   // stands even when a conflict is detected
  return { P, A, B };
}

describe('the reference canon for grounds', () => {
  test('challenging B makes divergent positions relative to B — a belief written like A is divergent and the wording of B itself is not · confidence is also relative to B', async () => {
    const sql = await openTestDb();
    const ORG = 'org:woch1';
    const { P, A, B } = await twoCanons(sql, ORG);
    expect((await detectAnomalies(sql, { parent_id: P, org_id: ORG })).canon_id).toBe(A);   // the detector picks the oldest canon — the condition under which it differs from the challenged canon (B)

    const opened = await openChallenge(sql, { canon_id: B, actor: 'agent:b', org_id: ORG });
    expect(opened.ok).toBe(true);
    expect(opened.independent_divergence).toBe(1);
    expect(opened.independent_actor_divergence).toBe(2);

    const [ev] = (await listChallengesWithEvidence(sql, { org_id: ORG, viewer: {} })).filter(e => e.id === B);
    expect(ev!.positions).toEqual([{ text: 'version A of the premise', holders: ['agent:a', 'agent:d'], hidden_holders: 0 }]);
    expect(ev!.positions.some(p => p.text === 'version B of the premise')).toBe(false);
    expect(ev!.divergent_holder_count).toBe(2);
    expect(ev!.divergent_controller_count).toBe(2);
  });

  test('upheld leaves only the B-relative divergent positions as "adjudicated" — the wording of B itself is not included', async () => {
    const sql = await openTestDb();
    const ORG = 'org:woch2';
    const { B } = await twoCanons(sql, ORG);
    expect((await openChallenge(sql, { canon_id: B, actor: 'agent:b', org_id: ORG })).ok).toBe(true);
    const r = await resolveChallenge(sql, { canon_id: B, resolution: 'upheld', actor: 'agent:b', org_id: ORG });
    expect(r).toMatchObject({ ok: true, executed: true, resolution: 'upheld' });
    const [m] = await sql<Array<{ h: string[] }>>`SELECT meta_json->'adjudicated_hashes' AS h FROM memories WHERE id = ${B}`;
    expect(m!.h).toEqual([contentHash('version A of the premise')]);
    expect(m!.h).not.toContain(contentHash('version B of the premise'));
    expect((await openChallenge(sql, { canon_id: B, actor: 'agent:b', org_id: ORG })).reason).toBe('no_new_evidence');
  });

  test('a parent with only one canon gets the same answer as before (the detector result is used as is)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:woch3';
    await seedOrg(sql, ORG, ['agent:a', 'agent:b', 'agent:d']);
    const P = await insertFact(sql, { org_id: ORG, topic: 'single' });
    const C = await insertBelief(sql, { org_id: ORG, parent_id: P, holder: 'agent:a', topic: 'the only canon' });
    await insertBelief(sql, { org_id: ORG, parent_id: P, holder: 'agent:d', topic: 'a dissent' });
    expect(await proposeCanon(sql, C, 'agent:a', { falsification_condition: 'x' })).toBe(true);
    const det = await detectAnomalies(sql, { parent_id: P, org_id: ORG });
    expect((await openChallenge(sql, { canon_id: C, actor: 'agent:b', org_id: ORG })).independent_divergence).toBe(det.independent_divergence);
    const [ev] = await listChallengesWithEvidence(sql, { org_id: ORG, viewer: {} });
    expect(ev!.positions).toEqual(det.divergent_positions.map(p => ({ text: p.sample_text, holders: p.holders, hidden_holders: 0 })));
  });
});
