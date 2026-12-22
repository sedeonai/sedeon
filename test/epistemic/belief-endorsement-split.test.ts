// Refuted evidence does not automatically revoke the endorsement — only evidence drops to refuted, and human review is forced.

import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import {
  promoteToCanon, promoteToOperational, getCanonBeliefs,
  getCanonReviewQueue, resolveCanonReview, getOrgPreamble,
} from '../../src/org.ts';
import { openChallenge, resolveChallenge } from '../../src/challenge.ts';
import { seedOrg, insertFact, insertBelief, startTestServer } from '../adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

async function setupChallengeable(sql: any, ORG: string) {
  await seedOrg(sql, ORG, ['a', 'b', 'c', 'r']);
  const p = await insertFact(sql, { org_id: ORG, topic: 'market' });
  const canon = await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'market grows fast' });
  await promoteToCanon(sql, canon, 'agent:a');
  // The endorser must differ from the proposer — otherwise it is refused as self_adoption.
  await promoteToOperational(sql, canon, 'agent:b');
  await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:b', topic: 'market shrinks one' });
  await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:c', topic: 'market flat two' });
  return { canon, p };
}

describe('belief_state ⊥ endorsement_state — operational', () => {
  test('a passed revoke vote keeps the endorsement, marks evidence refuted and waits for human review', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bes-oper';
    const { canon } = await setupChallengeable(sql, ORG);
    expect((await openChallenge(sql, { canon_id: canon, actor: 'agent:r', org_id: ORG })).ok).toBe(true);

    const rc = await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:1', org_id: ORG });
    expect(rc.executed).toBe(true);
    expect(rc.endorsement_retained).toBe(true);

    const beliefs = await getCanonBeliefs(sql, ORG);
    expect(beliefs.length).toBe(1);
    expect(beliefs[0]!.evidence_state).toBe('refuted');
    expect(beliefs[0]!.review_required).toBe(true);

    const queue = await getCanonReviewQueue(sql, ORG);
    expect(queue.length).toBe(1);
    expect(queue[0]!.review_reason).toBe('evidence_refuted');
    console.log(`[FINDING bes] operational revoke → endorsement kept, review queue=${queue.length}`);

    const pre = await getOrgPreamble(sql, ORG);
    expect(pre).toContain('market grows fast');
    expect(pre).toContain('backing evidence refuted');
  });

  test('human review continue keeps the endorsement and resolves the review (evidence honestly stays refuted)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bes-continue';
    const { canon } = await setupChallengeable(sql, ORG);
    await openChallenge(sql, { canon_id: canon, actor: 'agent:r', org_id: ORG });
    await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:1', org_id: ORG });

    expect(await resolveCanonReview(sql, canon, 'continue', 'human:boss', { org_id: ORG })).toBe(true);
    const beliefs = await getCanonBeliefs(sql, ORG);
    expect(beliefs.length).toBe(1);
    expect(beliefs[0]!.review_required).toBe(false);
    expect(beliefs[0]!.evidence_state).toBe('refuted');
    expect((await getCanonReviewQueue(sql, ORG)).length).toBe(0);
  });

  test('human review withdraw revokes the canon only now (endorsement withdrawn)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bes-withdraw';
    const { canon } = await setupChallengeable(sql, ORG);
    await openChallenge(sql, { canon_id: canon, actor: 'agent:r', org_id: ORG });
    await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:1', org_id: ORG });

    expect(await resolveCanonReview(sql, canon, 'withdraw', 'human:boss', { org_id: ORG })).toBe(true);
    expect((await getCanonBeliefs(sql, ORG)).length).toBe(0);
    expect((await getCanonReviewQueue(sql, ORG)).length).toBe(0);
  });

  test('a new challenge cannot open while review is pending (review_pending) — the human gate comes first', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bes-guard';
    const { canon } = await setupChallengeable(sql, ORG);
    await openChallenge(sql, { canon_id: canon, actor: 'agent:r', org_id: ORG });
    await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:1', org_id: ORG });

    const re = await openChallenge(sql, { canon_id: canon, actor: 'agent:r', org_id: ORG });
    expect(re.ok).toBe(false);
    expect(re.reason).toBe('review_pending');
  });

  test('resolveCanonReview is a no-op (false) for a canon without review_required', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bes-noop';
    await seedOrg(sql, ORG, ['a']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'x' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'plain canon' });
    await promoteToCanon(sql, canon, 'agent:a');
    await promoteToOperational(sql, canon, 'agent:b');
    expect(await resolveCanonReview(sql, canon, 'continue', 'human:x', { org_id: ORG })).toBe(false);
  });
});

describe('belief_state ⊥ endorsement_state — REST (review queue + gate)', () => {
  test('GET /api/canon/review-queue + POST /api/canon/review (canon:ratify)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bes-rest';
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { canon } = await setupChallengeable(sql, ORG);
    await openChallenge(sql, { canon_id: canon, actor: 'agent:r', org_id: ORG });
    await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:1', org_id: ORG });

    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const mk = async (caps: string[]) => (await issueToken(sql, { sub: 'agent:x', caps, privateKey, org: ORG })).token;
    const reader = await mk(['memory:read']);
    const ratifier = await mk(['canon:ratify', 'memory:read']);
    const H = (t: string) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });
    try {
      const q = await (await fetch(`${base}/api/canon/review-queue`, { headers: H(reader) })).json() as any;
      expect(q.queue.length).toBe(1);
      expect(q.queue[0].id).toBe(canon);
      expect((await fetch(`${base}/api/canon/review`, { method: 'POST', headers: H(reader), body: JSON.stringify({ memory_id: canon, decision: 'withdraw' }) })).status).toBe(403);
      expect((await fetch(`${base}/api/canon/review`, { method: 'POST', headers: H(ratifier), body: JSON.stringify({ memory_id: canon, decision: 'bogus' }) })).status).toBe(400);
      expect((await fetch(`${base}/api/canon/review`, { method: 'POST', headers: H(ratifier), body: JSON.stringify({ memory_id: canon, decision: 'withdraw' }) })).status).toBe(200);
      expect((await getCanonBeliefs(sql, ORG)).length).toBe(0);
    } finally {
      await handle.stop();
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});

describe('belief_state ⊥ endorsement_state — a candidate is cheap to revoke (existing behaviour kept)', () => {
  test('candidate revoke revokes the canon immediately (skips the review gate)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bes-cand';
    await seedOrg(sql, ORG, ['a', 'b', 'r']);
    const p = await insertFact(sql, { org_id: ORG, topic: 'provisional' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic: 'provisional claim' });
    await promoteToCanon(sql, canon, 'agent:a');
    await insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:b', topic: 'one dissent' });
    expect((await openChallenge(sql, { canon_id: canon, actor: 'agent:r', org_id: ORG })).ok).toBe(true);

    const rc = await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:solo', org_id: ORG });
    expect(rc.executed).toBe(true);
    expect(rc.endorsement_retained).toBeUndefined();
    expect((await getCanonBeliefs(sql, ORG)).length).toBe(0);
    expect((await getCanonReviewQueue(sql, ORG)).length).toBe(0);
  });
});
