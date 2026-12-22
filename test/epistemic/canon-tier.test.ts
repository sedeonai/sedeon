import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { openChallenge, resolveChallenge, listChallenges } from '../../src/challenge.ts';
import { setCanonTier, getCanonBeliefs, resolveCanonReview } from '../../src/org.ts';
import { requiredResolveCap, requiredQuorum } from '../../src/canon-tier.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:tier';

async function setupCanon(sql: any, divergent: string[]) {
  await seedOrg(sql, ORG, ['a', ...divergent.map((_, i) => `h${i}`)]);
  const parent = await insertFact(sql, { org_id: ORG, topic: `p-${Math.floor(divergent.length)}-${divergent[0] ?? 'none'}` });
  const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'canon claim', canon: true });
  for (let i = 0; i < divergent.length; i++) {
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: `agent:h${i}`, topic: divergent[i]! });
  }
  return canon;
}

describe('epistemic: canon tier (canon_type + volatility)', () => {
  test('normative canon — the evidence path is refused even with strong evidence', async () => {
    const sql = await openTestDb();
    const canon = await setupCanon(sql, ['반박1', '반박2', '반박3']);
    await setCanonTier(sql, canon, { canon_type: 'normative' });
    const r = await openChallenge(sql, { canon_id: canon, actor: 'agent:h0', org_id: ORG });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('normative_decision_only');
  });

  test('volatile canon — a challenge opens with 1 independent source (low burden)', async () => {
    const sql = await openTestDb();
    const canon = await setupCanon(sql, ['단일 반박']);
    await setCanonTier(sql, canon, { canon_type: 'empirical', volatility: 'volatile' });
    const r = await openChallenge(sql, { canon_id: canon, actor: 'agent:h0', org_id: ORG });
    expect(r.ok).toBe(true);
    expect(r.required).toBe(1);
  });

  test('stable canon — 2 independent sources are not enough (4 required), 4 opens it (high burden)', async () => {
    const sql = await openTestDb();
    const canon = await setupCanon(sql, ['r1', 'r2']);
    await setCanonTier(sql, canon, { canon_type: 'empirical', volatility: 'stable' });
    const r2 = await openChallenge(sql, { canon_id: canon, actor: 'agent:h0', org_id: ORG });
    expect(r2.ok).toBe(false);
    expect(r2.reason).toBe('insufficient_independent_evidence');
    expect(r2.required).toBe(4);
    expect(r2.independent_divergence).toBe(2);

    const sql2 = await openTestDb();
    const canon4 = await setupCanon(sql2, ['r1', 'r2', 'r3', 'r4']);
    await setCanonTier(sql2, canon4, { volatility: 'stable' });
    const r4 = await openChallenge(sql2, { canon_id: canon4, actor: 'agent:h0', org_id: ORG });
    expect(r4.ok).toBe(true);
  });

  test('no tier defaults to empirical/steady (burden 2, existing behaviour kept)', async () => {
    const sql = await openTestDb();
    const canon = await setupCanon(sql, ['r1', 'r2']);
    const r = await openChallenge(sql, { canon_id: canon, actor: 'agent:h0', org_id: ORG });
    expect(r.ok).toBe(true);
    expect(r.required).toBe(2);
  });

  test('stakes decide the capability needed to resolve (normal=canon:ratify, high/critical=governance:critical)', () => {
    expect(requiredResolveCap('normal')).toBe('canon:ratify');
    expect(requiredResolveCap('high')).toBe('governance:critical');
    expect(requiredResolveCap('critical')).toBe('governance:critical');
  });

  test('quorum: normal 1 / high 2 / critical 3', () => {
    expect(requiredQuorum('normal')).toBe(1);
    expect(requiredQuorum('high')).toBe(2);
    expect(requiredQuorum('critical')).toBe(3);
  });

  test('critical canon — revoke runs only after 3 different approvers (a single or duplicate approver is blocked)', async () => {
    const sql = await openTestDb();
    // The open burden of critical is 2×2 = 4 — 4 independent counter-positions.
    const canon = await setupCanon(sql, ['r1', 'r2', 'r3', 'r4']);
    await setCanonTier(sql, canon, { stakes: 'critical' });
    expect((await openChallenge(sql, { canon_id: canon, actor: 'agent:h0', org_id: ORG })).ok).toBe(true);

    let r = await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:a' });
    expect(r.executed).toBe(false); expect(r.approvals).toBe(1); expect(r.required).toBe(3);
    r = await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:a' });
    expect(r.approvals).toBe(1);
    r = await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:b' });
    expect(r.executed).toBe(false); expect(r.approvals).toBe(2);
    expect((await getCanonBeliefs(sql, ORG)).map(b => b.id)).toContain(canon);
    r = await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:c' });
    expect(r.executed).toBe(true); expect(r.approvals).toBe(3);
    // Even if the revoke vote passes, operational canon does not automatically revoke the endorsement — only evidence drops to refuted and human review is awaited.
    expect(r.endorsement_retained).toBe(true);
    expect((await getCanonBeliefs(sql, ORG)).map(b => b.id)).toContain(canon);
    expect(await listChallenges(sql, { org_id: ORG })).toHaveLength(0);
    expect(await resolveCanonReview(sql, canon, 'withdraw', 'human:ceo', { org_id: ORG })).toBe(true);
    expect((await getCanonBeliefs(sql, ORG)).map(b => b.id)).not.toContain(canon);
  });

  test('a split vote (uphold vs revoke) fills quorum on neither side', async () => {
    const sql = await openTestDb();
    const canon = await setupCanon(sql, ['r1', 'r2']);
    await setCanonTier(sql, canon, { stakes: 'high' });
    await openChallenge(sql, { canon_id: canon, actor: 'agent:h0', org_id: ORG });
    await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:a' });
    const r = await resolveChallenge(sql, { canon_id: canon, resolution: 'upheld', actor: 'human:b' });
    expect(r.executed).toBe(false);
    expect((await getCanonBeliefs(sql, ORG)).map(b => b.id)).toContain(canon);
  });
});
