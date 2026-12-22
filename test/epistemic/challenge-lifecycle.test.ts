import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { openChallenge, resolveChallenge, listChallenges } from '../../src/challenge.ts';
import { getCanonBeliefs, resolveCanonReview } from '../../src/org.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:challenge';

async function setup(sql: any, divergentHolders: string[], divergentTopic = 'market is shrinking') {
  await seedOrg(sql, ORG, ['a', ...divergentHolders]);
  const parent = await insertFact(sql, { org_id: ORG, topic: 'market direction' });
  const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'market is growing', canon: true });
  for (const h of divergentHolders) {
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: `agent:${h}`, topic: divergentTopic });
  }
  return { parent, canon };
}

describe('epistemic: challenge lifecycle', () => {
  test('burden of proof not met (copy-paste collusion = 1 independent) — challenge refused', async () => {
    const sql = await openTestDb();
    const { canon } = await setup(sql, ['b', 'c', 'd']);
    const r = await openChallenge(sql, { canon_id: canon, actor: 'agent:b', org_id: ORG });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('insufficient_independent_evidence');
    expect(r.independent_divergence).toBe(1);
    expect(r.required).toBe(2);
  });

  test('one holder flooding with 2 different positions gives actor independence 1 — challenge refused', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'market direction' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'market is growing', canon: true });
    // One holder with 2 different contents — content independence is 2 but actor independence is 1.
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'market is shrinking' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'market is collapsing entirely' });
    const r = await openChallenge(sql, { canon_id: canon, actor: 'agent:b', org_id: ORG });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('insufficient_independent_evidence');
    expect(r.independent_actor_divergence).toBe(1);
    expect(r.required).toBe(2);
  });

  test('2+ independent sources open a challenge; the canon stays active and gets the challenged flag', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'market direction' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'market is growing', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'market is shrinking' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'market is flat and stalling' });

    const r = await openChallenge(sql, { canon_id: canon, actor: 'agent:b', org_id: ORG });
    expect(r.ok).toBe(true);
    expect(r.independent_divergence).toBe(2);
    const active = await getCanonBeliefs(sql, ORG);
    expect(active.map(b => b.id)).toContain(canon);
    const queue = await listChallenges(sql, { org_id: ORG });
    expect(queue.map(q => q.id)).toContain(canon);
    expect(queue[0]!.independent_divergence).toBe(2);
  });

  test('after upheld, an immediate re-charge with the same evidence is refused as no_new_evidence', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'market direction' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'market is growing', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'market is shrinking' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'market is flat and stalling' });
    expect((await openChallenge(sql, { canon_id: canon, actor: 'agent:b', org_id: ORG })).ok).toBe(true);
    await resolveChallenge(sql, { canon_id: canon, resolution: 'upheld', actor: 'human:ceo', org_id: ORG });
    const re = await openChallenge(sql, { canon_id: canon, actor: 'agent:b', org_id: ORG });
    expect(re.ok).toBe(false);
    expect(re.reason).toBe('no_new_evidence');
  });

  test('after upheld, a re-charge is possible once *new* independent evidence accumulates', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c', 'd', 'e']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'market direction' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'market is growing', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'market is shrinking' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'market is flat and stalling' });
    await openChallenge(sql, { canon_id: canon, actor: 'agent:b', org_id: ORG });
    await resolveChallenge(sql, { canon_id: canon, resolution: 'upheld', actor: 'human:ceo', org_id: ORG });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:d', topic: 'market crashed 40 percent in q3' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:e', topic: 'three competitors exited entirely' });
    const re = await openChallenge(sql, { canon_id: canon, actor: 'agent:d', org_id: ORG });
    expect(re.ok).toBe(true);
    expect(re.independent_actor_divergence).toBe(2);
  });

  test('a duplicate challenge is blocked', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'X', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'Y' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'Z' });
    expect((await openChallenge(sql, { canon_id: canon, actor: 'agent:b', org_id: ORG })).ok).toBe(true);
    const dup = await openChallenge(sql, { canon_id: canon, actor: 'agent:c', org_id: ORG });
    expect(dup.ok).toBe(false);
    expect(dup.reason).toBe('already_challenged');
  });

  test('resolve upheld keeps and reconfirms the canon, and the queue empties', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'X', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'Y' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'Z' });
    await openChallenge(sql, { canon_id: canon, actor: 'agent:b', org_id: ORG });

    const ok = await resolveChallenge(sql, { canon_id: canon, resolution: 'upheld', actor: 'human:ceo' });
    expect(ok.executed).toBe(true);
    expect((await getCanonBeliefs(sql, ORG)).map(b => b.id)).toContain(canon);
    expect(await listChallenges(sql, { org_id: ORG })).toHaveLength(0);
  });

  test('resolve revoked refutes the evidence; the endorsement is revoked only through the human gate (belief_state ⊥ endorsement_state)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'X', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'Y' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'Z' });
    await openChallenge(sql, { canon_id: canon, actor: 'agent:b', org_id: ORG });

    const ok = await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:ceo' });
    expect(ok.executed).toBe(true);
    expect(ok.endorsement_retained).toBe(true);
    let beliefs = await getCanonBeliefs(sql, ORG);
    expect(beliefs.map(b => b.id)).toContain(canon);
    expect(beliefs[0]!.evidence_state).toBe('refuted');
    expect(await listChallenges(sql, { org_id: ORG })).toHaveLength(0);
    await resolveCanonReview(sql, canon, 'withdraw', 'human:ceo', { org_id: ORG });
    expect((await getCanonBeliefs(sql, ORG)).map(b => b.id)).not.toContain(canon);
  });

  test('resolving a canon that is not challenged returns false', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'X', canon: true });
    expect((await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:ceo' })).ok).toBe(false);
  });
});
