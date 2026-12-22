// The moment a belief becomes canon, the endorse edge of the root node is written with it — refuting the grounds does not touch the edge; only revocation removes it.
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import {
  promoteToCanon, ratifyCanon, revokeCanon, markEvidenceRefuted,
  resolveCanonReview, getCanonBeliefs,
} from '../../src/org.ts';
import { getBeliefEndorsers, getOrCreateAuthorityRoot } from '../../src/org-node.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function canonBelief(sql: any, ORG: string, topic = 'market grows fast'): Promise<string> {
  const p = await insertFact(sql, { org_id: ORG, topic: 'market' });
  return insertBelief(sql, { org_id: ORG, parent_id: p, holder: 'agent:a', topic });
}

describe('③ belief endorse edge — write-path seam', () => {
  test('promoteToCanon(non-pending) → root node created lazily + endorse edge recorded', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bee-promote';
    await seedOrg(sql, ORG, ['a']);
    const b = await canonBelief(sql, ORG);

    expect(await getBeliefEndorsers(sql, b)).toEqual([]);
    await promoteToCanon(sql, b, 'agent:a');

    const root = await getOrCreateAuthorityRoot(sql, ORG);
    const endorsers = await getBeliefEndorsers(sql, b);
    expect(endorsers).toEqual([root]);
  });

  test('promote(pending) has canon=false so no edge; the edge appears only after ratify', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bee-pending';
    await seedOrg(sql, ORG, ['a']);
    const b = await canonBelief(sql, ORG);

    await promoteToCanon(sql, b, 'agent:a', { pending: true });
    expect(await getBeliefEndorsers(sql, b)).toEqual([]);

    await ratifyCanon(sql, b, 'agent:r');
    const root = await getOrCreateAuthorityRoot(sql, ORG);
    expect(await getBeliefEndorsers(sql, b)).toEqual([root]);
  });

  test('markEvidenceRefuted does not touch the edge (evidence⊥endorsement holds at the edge)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bee-refute';
    await seedOrg(sql, ORG, ['a']);
    const b = await canonBelief(sql, ORG);
    await promoteToCanon(sql, b, 'agent:a');
    const root = await getOrCreateAuthorityRoot(sql, ORG);

    expect(await markEvidenceRefuted(sql, b, 'agent:a', { org_id: ORG })).toBe(true);
    expect(await getBeliefEndorsers(sql, b)).toEqual([root]);
  });

  test("resolveCanonReview('continue') → edge kept / ('withdraw') → edge removed", async () => {
    const sql = await openTestDb();
    const ORG = 'org:bee-review';
    await seedOrg(sql, ORG, ['a']);
    const root = await getOrCreateAuthorityRoot(sql, ORG);

    const b1 = await canonBelief(sql, ORG, 'keep this');
    await promoteToCanon(sql, b1, 'agent:a');
    await markEvidenceRefuted(sql, b1, 'agent:a', { org_id: ORG });
    await resolveCanonReview(sql, b1, 'continue', 'agent:a', { org_id: ORG });
    expect(await getBeliefEndorsers(sql, b1)).toEqual([root]);

    const b2 = await canonBelief(sql, ORG, 'drop this');
    await promoteToCanon(sql, b2, 'agent:a');
    await markEvidenceRefuted(sql, b2, 'agent:a', { org_id: ORG });
    await resolveCanonReview(sql, b2, 'withdraw', 'agent:a', { org_id: ORG });
    expect(await getBeliefEndorsers(sql, b2)).toEqual([]);
  });

  test('calling revokeCanon directly → edge removed', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bee-revoke';
    await seedOrg(sql, ORG, ['a']);
    const b = await canonBelief(sql, ORG);
    await promoteToCanon(sql, b, 'agent:a');
    expect((await getBeliefEndorsers(sql, b)).length).toBe(1);

    await revokeCanon(sql, b);
    expect(await getBeliefEndorsers(sql, b)).toEqual([]);
  });

  test('Overlay: flat canon (getCanonBeliefs) is unchanged regardless of the edge', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bee-overlay';
    await seedOrg(sql, ORG, ['a']);
    const b = await canonBelief(sql, ORG, 'flat canon still works');
    await promoteToCanon(sql, b, 'agent:a');

    const canon = await getCanonBeliefs(sql, ORG);
    expect(canon.map(c => c.id)).toContain(b);
  });

  test('idempotent: duplicate promote / re-record → only one edge', async () => {
    const sql = await openTestDb();
    const ORG = 'org:bee-idem';
    await seedOrg(sql, ORG, ['a']);
    const b = await canonBelief(sql, ORG);
    await promoteToCanon(sql, b, 'agent:a');
    await promoteToCanon(sql, b, 'agent:a');
    expect((await getBeliefEndorsers(sql, b)).length).toBe(1);
  });
});
