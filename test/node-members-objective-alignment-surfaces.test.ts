import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { createOrgNode, addNodeMember, removeNodeMember, getNodeMembers } from '../src/org-node.ts';
import { setObjective, alignObjective, unalignObjective, getObjectiveParents, getAlignmentAncestors } from '../src/okr.ts';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url).pathname, 'utf8');
afterAll(async () => { await closeTestDb(); });

describe('organization_node_members — the door for adding and removing', () => {
  test('the REST surface exists and writes go through the authority-axis gate', () => {
    const s = read('src/server.ts');
    expect(s).toContain("app.get('/api/org-nodes/:id/members'");
    expect(s).toContain("app.post('/api/org-nodes/:id/members'");
    expect(s).toContain("app.delete('/api/org-nodes/:id/members/:agentId'");
    for (const verb of ["app.post('/api/org-nodes/:id/members'", "app.delete('/api/org-nodes/:id/members/:agentId'"]) {
      const i = s.indexOf(verb);
      expect(s.slice(i, i + 120), `${verb} does not go through orgNodeWrite`).toContain('orgNodeWrite');
    }
  });

  test('the CLI surface exists and shows in help', () => {
    const c = read('src/cli.ts');
    expect(c).toContain("sub === 'member'");
    expect(c).toContain('org-node member <add|remove|list>');
  });

  test('the invariant holds — an agent that is not an org member cannot become a node member', async () => {
    const sql = await openTestDb();
    const org = 'org:sw2a';
    await ensureOrg(sql, org, org);
    await addOrgMember(sql, org, 'agent:in', 'system:test');
    const node = await createOrgNode(sql, { trust_domain_id: org, label: 'team' });
    expect(await addNodeMember(sql, node, 'agent:in')).toBe(true);
    expect(await getNodeMembers(sql, node)).toEqual(['agent:in']);
    await expect(addNodeMember(sql, node, 'agent:out')).rejects.toThrow(/not_org_member/);
    expect(await removeNodeMember(sql, node, 'agent:in')).toBe(true);
    expect(await getNodeMembers(sql, node)).toEqual([]);
  });
});

describe('objective_aligns_to — Planning edge', () => {
  test('REST and CLI surfaces exist', () => {
    const s = read('src/server.ts');
    expect(s).toContain("app.get('/api/objectives/:id/alignment'");
    expect(s).toContain("app.post('/api/objectives/:id/alignment'");
    expect(s).toContain("app.delete('/api/objectives/:id/alignment'");
    const c = read('src/cli.ts');
    expect(c).toContain("cmd === 'objective'");
    expect(c).toContain('objective align <child_id> <parent_id>');
  });

  test('writes need the authority axis (hasGovCap) — admin:* does not pass', () => {
    const s = read('src/server.ts');
    for (const verb of ["app.post('/api/objectives/:id/alignment'", "app.delete('/api/objectives/:id/alignment'"]) {
      const i = s.indexOf(verb);
      expect(s.slice(i, i + 240)).toContain("hasGovCap(c, 'okr:write')");
    }
  });

  test('the invariant holds — self, cross-org and cycle are forbidden', async () => {
    const sql = await openTestDb();
    const A = 'org:sw2b', B = 'org:sw2c';
    for (const o of [A, B]) await ensureOrg(sql, o, o);
    const o1 = await setObjective(sql, { org_id: A, objective_ref: 'O1', title: 'o1', description: 'o1' });
    const o2 = await setObjective(sql, { org_id: A, objective_ref: 'O2', title: 'o2', description: 'o2' });
    const ox = await setObjective(sql, { org_id: B, objective_ref: 'OX', title: 'ox', description: 'ox' });
    await expect(alignObjective(sql, o1, o1)).rejects.toThrow(/self_align/);
    await expect(alignObjective(sql, o1, ox)).rejects.toThrow(/cross_org/);
    expect(await alignObjective(sql, o1, o2)).toBe(true);
    await expect(alignObjective(sql, o2, o1)).rejects.toThrow(/cycle/);
    expect(await getObjectiveParents(sql, o1)).toEqual([o2]);
    expect(await getAlignmentAncestors(sql, o1)).toEqual([o2]);
    expect(await unalignObjective(sql, o1, o2)).toBe(true);
    expect(await getObjectiveParents(sql, o1)).toEqual([]);
  });
});
