import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective } from '../src/okr.ts';
import { createOrgNode, addNodeMember, endorseObjective } from '../src/org-node.ts';
import { rankTasks } from '../src/routing.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });
beforeEach(async () => { await openTestDb(); });

describe('Routing capability (domain) signal', () => {
  test('4-way order: relevant+domain > relevant > domain-only > neither', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rc';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await addNodeMember(sql, node, 'a');
    const mine = await setObjective(sql, { org_id: ORG, objective_ref: 'MINE', title: 'g' });
    const other = await setObjective(sql, { org_id: ORG, objective_ref: 'OTHER', title: 'o' });
    await endorseObjective(sql, node, mine);

    // The input order is deliberately the worst (neither first) → does ranking fix it?
    const candidates = [
      { id: 'neither', objective_id: other, domain: 'sales' },
      { id: 'domain-only', objective_id: other, domain: 'ml' },
      { id: 'relevant', objective_id: mine, domain: 'sales' },
      { id: 'rel+dom', objective_id: mine, domain: 'ml' },
    ];
    const ranked = await rankTasks(sql, 'a', candidates, { domains: ['ml'] });
    expect(ranked.map(t => t.id)).toEqual(['rel+dom', 'relevant', 'domain-only', 'neither']);
    expect(ranked.length).toBe(4);
  });

  test('no domains given → capability signal 0 (objective only, backward compatible)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rc-nodom';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await addNodeMember(sql, node, 'a');
    const mine = await setObjective(sql, { org_id: ORG, objective_ref: 'MINE', title: 'g' });
    await endorseObjective(sql, node, mine);

    const candidates = [
      { id: 'dom-only', objective_id: null, domain: 'ml' },
      { id: 'rel', objective_id: mine, domain: 'sales' },
    ];
    const ranked = await rankTasks(sql, 'a', candidates);
    expect(ranked[0]!.id).toBe('rel');
  });

  test('ties (same score) keep input order (stable = by age)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rc-tie';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await addNodeMember(sql, node, 'a');
    // Both are domain-only (score 1) → input order is kept.
    const candidates = [
      { id: 'first', objective_id: null, domain: 'ml' },
      { id: 'second', objective_id: null, domain: 'ml' },
    ];
    const ranked = await rankTasks(sql, 'a', candidates, { domains: ['ml'] });
    expect(ranked.map(t => t.id)).toEqual(['first', 'second']);
  });
});
