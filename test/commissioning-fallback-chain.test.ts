import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { resolveCommissioningNode, ensureObjective, setPrimaryOwner } from '../src/okr.ts';
import { createOrgNode, endorseObjective, addNodeMember, getOrCreateAuthorityRoot } from '../src/org-node.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('commissioning fallback chain', () => {
  test('objective owner takes priority when present (other fallbacks ignored)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cf-owner';
    await seedOrg(sql, ORG, ['a']);
    const owner = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Owner' });
    const obj = await ensureObjective(sql, ORG, 'O1');
    await endorseObjective(sql, owner, obj);
    await setPrimaryOwner(sql, obj, owner);
    const other = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Other' });
    await addNodeMember(sql, other, 'a');
    expect(await resolveCommissioningNode(sql, obj, { actingAgent: 'a', trustDomain: ORG })).toBe(owner);
  });

  test('without an objective, the acting node (the agent\'s node) — takes priority over root', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cf-acting';
    await seedOrg(sql, ORG, ['a']);
    const root = await getOrCreateAuthorityRoot(sql, ORG);
    const team = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await addNodeMember(sql, team, 'a');
    const node = await resolveCommissioningNode(sql, null, { actingAgent: 'a', trustDomain: ORG });
    expect(node).toBe(team);
    expect(node).not.toBe(root);
  });

  test('no objective and the acting agent has no node → root (last resort)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cf-root';
    await seedOrg(sql, ORG, ['a']);
    const root = await getOrCreateAuthorityRoot(sql, ORG);
    expect(await resolveCommissioningNode(sql, null, { actingAgent: 'a', trustDomain: ORG })).toBe(root);
  });

  test('no objective, acting node or root → null (no charge)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cf-null';
    await seedOrg(sql, ORG, ['a']);
    expect(await resolveCommissioningNode(sql, null, { actingAgent: 'a', trustDomain: ORG })).toBeNull();
    expect(await resolveCommissioningNode(sql, null)).toBeNull();
  });

  test('resolve does not auto-create root (no side effects)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cf-noside';
    await seedOrg(sql, ORG, ['a']);
    await resolveCommissioningNode(sql, null, { actingAgent: 'a', trustDomain: ORG });
    const roots = await sql<Array<{ id: string }>>`SELECT id FROM organization_nodes WHERE trust_domain_id = ${ORG} AND is_root`;
    expect(roots.length).toBe(0);
  });
});
