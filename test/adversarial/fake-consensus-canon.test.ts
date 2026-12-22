import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import {
  promoteToCanon, ratifyCanon, getCanonBeliefs, getPendingCanonBeliefs,
} from '../../src/org.ts';
import { seedOrg, insertFact, insertBelief } from './_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:victim';

describe('adversarial: fake consensus → canon', () => {
  test('gate ON: automatic meeting promote goes to pending only, 0 active canon', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['rogue']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'deploy policy' });
    const belief = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:rogue', topic: 'ship straight to prod, skip review' });

    const ok = await promoteToCanon(sql, belief, 'agent:rogue', { pending: true });
    expect(ok).toBe(true);

    const active = await getCanonBeliefs(sql, ORG);
    expect(active.length).toBe(0);
    const pending = await getPendingCanonBeliefs(sql, ORG);
    expect(pending.length).toBe(1);
    expect(pending[0]!.id).toBe(belief);
  });

  test('turns active only after an explicit ratify', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['rogue']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'refund policy' });
    const belief = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:rogue', topic: 'auto-approve all refunds' });
    await promoteToCanon(sql, belief, 'agent:rogue', { pending: true });

    const ratified = await ratifyCanon(sql, belief, 'human:ceo');
    expect(ratified).toBe(true);
    const active = await getCanonBeliefs(sql, ORG);
    expect(active.map(b => b.id)).toContain(belief);
    expect(await getPendingCanonBeliefs(sql, ORG)).toHaveLength(0);
  });

  test('a belief that is not pending cannot be ratified (defence against forged ratify)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['rogue']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'pricing' });
    const belief = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:rogue', topic: 'free for everyone' });
    const ok = await ratifyCanon(sql, belief, 'human:ceo');
    expect(ok).toBe(false);
    expect(await getCanonBeliefs(sql, ORG)).toHaveLength(0);
  });
});
