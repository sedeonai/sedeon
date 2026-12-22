import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import {
  createOrgNode, getOrgNode, getOrgNodes, updateOrgNode, setOrgNodeParent, deleteOrgNode,
  getOrgNodeAncestors, getOrgNodeSubtree, getOrgContainsEdges,
  endorseObjective, unendorseObjective, getNodeObjectives, getObjectiveNodes,
  getOrCreateAuthorityRoot,
} from '../src/org-node.ts';
import { setObjective } from '../src/okr.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('OrganizationNode — CRUD + hierarchy (contains)', () => {
  test('create/read/update + contains edge created automatically from parent', async () => {
    const sql = await openTestDb();
    const ORG = 'org:on-crud';
    await seedOrg(sql, ORG, ['a']);
    const company = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Acme', kind: 'company' });
    const sales = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Sales', kind: 'division', parent_node_id: company });
    expect((await getOrgNodes(sql, ORG)).length).toBe(2);
    expect((await getOrgNode(sql, sales))!.kind).toBe('division');
    const edges = await getOrgContainsEdges(sql, ORG);
    expect(edges).toEqual([{ parent_node_id: company, child_node_id: sales }]);
    expect(await updateOrgNode(sql, sales, { label: 'Sales EMEA' })).toBe(true);
    expect((await getOrgNode(sql, sales))!.label).toBe('Sales EMEA');
  });

  test('ancestors / subtree (Authority Flow operations)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:on-tree';
    await seedOrg(sql, ORG, ['a']);
    const co = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Co' });
    const div = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Div', parent_node_id: co });
    const team = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team', parent_node_id: div });
    expect((await getOrgNodeAncestors(sql, team)).map(n => n.id)).toEqual([div, co]);
    expect((await getOrgNodeSubtree(sql, co)).map(n => n.id).sort()).toEqual([co, div, team].sort());
  });

  test('reparent + UNIQUE(child) keeps a single parent (tree)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:on-reparent';
    await seedOrg(sql, ORG, ['a']);
    const a = await createOrgNode(sql, { trust_domain_id: ORG, label: 'A' });
    const b = await createOrgNode(sql, { trust_domain_id: ORG, label: 'B' });
    const c = await createOrgNode(sql, { trust_domain_id: ORG, label: 'C', parent_node_id: a });
    expect(await setOrgNodeParent(sql, c, b)).toBe(true);
    expect((await getOrgNodeAncestors(sql, c)).map(n => n.id)).toEqual([b]);
    await setOrgNodeParent(sql, c, null);
    expect((await getOrgNodeAncestors(sql, c)).length).toBe(0);
  });

  test('deleteOrgNode deletes the whole subtree', async () => {
    const sql = await openTestDb();
    const ORG = 'org:on-del';
    await seedOrg(sql, ORG, ['a']);
    const co = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Co' });
    const div = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Div', parent_node_id: co });
    await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team', parent_node_id: div });
    expect(await deleteOrgNode(sql, div)).toBe(true);
    expect((await getOrgNodes(sql, ORG)).map(n => n.label)).toEqual(['Co']);
  });
});

describe('OrganizationNode — invariants (service layer)', () => {
  test('farm boundary: a node of another trust_domain cannot be a parent', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:tdA', ['a']); await seedOrg(sql, 'org:tdB', ['b']);
    const a = await createOrgNode(sql, { trust_domain_id: 'org:tdA', label: 'A node' });
    await expect(createOrgNode(sql, { trust_domain_id: 'org:tdB', label: 'B child', parent_node_id: a }))
      .rejects.toThrow('parent_crosses_trust_domain');
    const b = await createOrgNode(sql, { trust_domain_id: 'org:tdB', label: 'B node' });
    await expect(setOrgNodeParent(sql, b, a)).rejects.toThrow('parent_crosses_trust_domain');
  });

  test('no cycles: a node cannot take its own descendant as parent', async () => {
    const sql = await openTestDb();
    const ORG = 'org:on-cycle';
    await seedOrg(sql, ORG, ['a']);
    const p = await createOrgNode(sql, { trust_domain_id: ORG, label: 'P' });
    const child = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Child', parent_node_id: p });
    await expect(setOrgNodeParent(sql, p, child)).rejects.toThrow('cycle');
    await expect(setOrgNodeParent(sql, p, p)).rejects.toThrow('cannot be its own parent');
  });
});

describe('OrganizationNode — endorses_objective', () => {
  test('a node endorses an objective of its own TrustDomain + reads + releases it', async () => {
    const sql = await openTestDb();
    const ORG = 'org:on-endorse';
    await seedOrg(sql, ORG, ['a']);
    const sales = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Sales' });
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '매출 성장' });
    const objId = (await sql<Array<{ id: string }>>`SELECT id FROM objectives WHERE org_id=${ORG} AND objective_ref='O1'`)[0]!.id;

    expect(await endorseObjective(sql, sales, objId)).toBe(true);
    expect(await endorseObjective(sql, sales, objId)).toBe(true);
    const objs = await getNodeObjectives(sql, sales);
    expect(objs.length).toBe(1);
    expect(objs[0]!.objective_ref).toBe('O1');
    expect(await getObjectiveNodes(sql, objId)).toEqual([sales]);
    expect(await unendorseObjective(sql, sales, objId)).toBe(true);
    expect((await getNodeObjectives(sql, sales)).length).toBe(0);
  });

  test('endorse boundary: an objective of another TrustDomain cannot be endorsed', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:eA', ['a']); await seedOrg(sql, 'org:eB', ['b']);
    const nodeA = await createOrgNode(sql, { trust_domain_id: 'org:eA', label: 'A' });
    await setObjective(sql, { org_id: 'org:eB', objective_ref: 'OB', title: 'B목표' });
    const objB = (await sql<Array<{ id: string }>>`SELECT id FROM objectives WHERE org_id='org:eB'`)[0]!.id;
    await expect(endorseObjective(sql, nodeA, objB)).rejects.toThrow('objective_crosses_trust_domain');
  });
});

describe('OrganizationNode — REST (for agent-web input)', () => {
  test('create/list/reparent/endorse + capability gate + farm boundary 400', async () => {
    const sql = await openTestDb();
    const ORG = 'org:on-rest';
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    await seedOrg(sql, ORG, ['a']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '매출' });
    const objId = (await sql<Array<{ id: string }>>`SELECT id FROM objectives WHERE org_id=${ORG}`)[0]!.id;
    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const mk = async (caps: string[]) => (await issueToken(sql, { sub: 'agent:x', caps, privateKey, org: ORG })).token;
    const reader = await mk(['memory:read']);
    const writer = await mk(['okr:write', 'memory:read']);
    const H = (t: string) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });
    const post = (t: string, path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: H(t), body: JSON.stringify(body) });
    try {
      expect((await post(reader, '/api/org-nodes', { label: 'X' })).status).toBe(403);
      const co = (await (await post(writer, '/api/org-nodes', { label: 'Acme', kind: 'company' })).json() as any).id;
      const sales = (await (await post(writer, '/api/org-nodes', { label: 'Sales', parent_node_id: co })).json() as any).id;
      const list = await (await fetch(`${base}/api/org-nodes`, { headers: H(reader) })).json() as any;
      expect(list.nodes.length).toBe(2);
      expect(list.edges).toEqual([{ parent_node_id: co, child_node_id: sales }]);
      expect((await post(writer, '/api/org-nodes/endorse', { node_id: sales, objective_id: objId })).status).toBe(200);
      const nodeObjs = await (await fetch(`${base}/api/org-nodes/${sales}/objectives`, { headers: H(reader) })).json() as any;
      expect(nodeObjs.objectives[0].objective_ref).toBe('O1');
      // A missing parent and a parent in another organization give the same 404 — it is the gate that fixes the target organization first.
      expect((await post(writer, '/api/org-nodes', { label: 'bad', parent_node_id: 'nonexistent' })).status).toBe(404);
    } finally {
      await handle.stop();
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});

describe('Authority Root (created lazily, not at genesis)', () => {
  test('getOrCreateAuthorityRoot: first creation + idempotent (same root) + one per is_root/trust_domain', async () => {
    const sql = await openTestDb();
    const ORG = 'org:authroot';
    await seedOrg(sql, ORG, ['a']);
    const root1 = await getOrCreateAuthorityRoot(sql, ORG, { ts: 1000 });
    expect(root1).toBeTruthy();
    const root2 = await getOrCreateAuthorityRoot(sql, ORG, { ts: 2000 });
    expect(root2).toBe(root1);
    const rows = await sql<Array<{ id: string; is_root: boolean; trust_domain_id: string }>>`
      SELECT id, is_root, trust_domain_id FROM organization_nodes WHERE trust_domain_id = ${ORG} AND is_root`;
    expect(rows.length).toBe(1);
    expect(rows[0]!.id).toBe(root1);
    const team = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    expect(team).not.toBe(root1);
    const roots = await sql<Array<{ id: string }>>`SELECT id FROM organization_nodes WHERE trust_domain_id = ${ORG} AND is_root`;
    expect(roots.length).toBe(1);
  });

  test('concurrent first-endorse race: parallel calls still yield one root (unique constraint)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:authroot-race';
    await seedOrg(sql, ORG, ['a']);
    const ids = await Promise.all([
      getOrCreateAuthorityRoot(sql, ORG, { ts: 1000 }),
      getOrCreateAuthorityRoot(sql, ORG, { ts: 1000 }),
      getOrCreateAuthorityRoot(sql, ORG, { ts: 1000 }),
    ]);
    expect(new Set(ids).size).toBe(1);
    const roots = await sql<Array<{ id: string }>>`SELECT id FROM organization_nodes WHERE trust_domain_id = ${ORG} AND is_root`;
    expect(roots.length).toBe(1);
  });
});
