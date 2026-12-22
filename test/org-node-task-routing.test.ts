import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, alignObjective } from '../src/okr.ts';
import {
  createOrgNode, endorseObjective,
  addNodeMember, removeNodeMember, getNodeMembers, getAgentNodes,
} from '../src/org-node.ts';
import { enqueueTask, listAvailableTasks, claimNextForAgent } from '../src/execqueue.ts';
import { getAgentRelevantObjectives, rankTasks } from '../src/routing.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('org-node membership (M:N) + task routing', () => {
  test('membership M:N — one agent in several nodes, one node with several agents + organization boundary', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-mem';
    await seedOrg(sql, ORG, ['alice', 'bob', 'carol']);
    const dept = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Dept' });
    const team = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });

    await addNodeMember(sql, dept, 'alice');
    await addNodeMember(sql, team, 'alice');
    await addNodeMember(sql, dept, 'bob');
    expect((await getAgentNodes(sql, 'alice')).sort()).toEqual([dept, team].sort());
    expect(await getNodeMembers(sql, dept)).toEqual(['alice', 'bob'].sort());

    await addNodeMember(sql, dept, 'alice');
    expect(await getNodeMembers(sql, dept)).toEqual(['alice', 'bob'].sort());
    await removeNodeMember(sql, dept, 'bob');
    expect(await getNodeMembers(sql, dept)).toEqual(['alice']);

    await expect(addNodeMember(sql, dept, 'stranger')).rejects.toThrow(/not_org_member/);
  });

  test('getAgentRelevantObjectives — endorsed objectives of the member node + its align descendants', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-rel';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Research' });
    await addNodeMember(sql, node, 'a');

    const oDept = await setObjective(sql, { org_id: ORG, objective_ref: 'O-dept', title: 'dept goal' });
    const oSub = await setObjective(sql, { org_id: ORG, objective_ref: 'O-sub', title: 'subgoal' });
    const oOther = await setObjective(sql, { org_id: ORG, objective_ref: 'O-other', title: 'unrelated' });
    await endorseObjective(sql, node, oDept);
    await alignObjective(sql, oSub, oDept);

    const rel = await getAgentRelevantObjectives(sql, 'a');
    expect(rel.has(oDept)).toBe(true);
    expect(rel.has(oSub)).toBe(true);
    expect(rel.has(oOther)).toBe(false);
  });

  test('rankTasks — relevant first, irrelevant moved back rather than dropped (not a filter)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-rank';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await addNodeMember(sql, node, 'a');
    const mine = await setObjective(sql, { org_id: ORG, objective_ref: 'MINE', title: 'my goal' });
    const other = await setObjective(sql, { org_id: ORG, objective_ref: 'OTHER', title: 'other goal' });
    await endorseObjective(sql, node, mine);

    const relTask = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r-rel', objective_id: mine, execution_purpose: 'OBJECTIVE' });
    const offTask = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r-off', objective_id: other, execution_purpose: 'OBJECTIVE' });
    const expTask = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'r-exp', lane: 'explore', execution_purpose: 'EXPLORATION' });

    const candidates = [
      { id: offTask.id, objective_id: other },
      { id: expTask.id, objective_id: null },
      { id: relTask.id, objective_id: mine },
    ];
    const ranked = await rankTasks(sql, 'a', candidates);
    expect(ranked[0]!.id).toBe(relTask.id);
    expect(ranked.length).toBe(3);
    expect(ranked.map(t => t.id).sort()).toEqual([offTask.id, expTask.id, relTask.id].sort());
  });

  test('wiring — listAvailableTasks(rank_for_agent) moves relevant tasks first in a real pull (reverses created_at order)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-wired';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await addNodeMember(sql, node, 'a');
    const mine = await setObjective(sql, { org_id: ORG, objective_ref: 'MINE', title: 'my goal' });
    await endorseObjective(sql, node, mine);

    // Unrelated task *first* (small ts = older), related task *later* (large ts) → with created_at ASC the related one comes last.
    const off = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'off' }, 1000);
    const rel = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'rel', objective_id: mine, execution_purpose: 'OBJECTIVE' }, 2000);

    const plain = await listAvailableTasks(sql, { org_id: ORG }, { ts: 3000 });
    expect(plain.map(r => r.id)).toEqual([off.id, rel.id]);

    const ranked = await listAvailableTasks(sql, { org_id: ORG }, { ts: 3000, rank_for_agent: 'a' });
    expect(ranked[0]!.id).toBe(rel.id);
    expect(ranked.length).toBe(2);
  });

  test('selection policy — claimNextForAgent claims the related task first (before an older unrelated one)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-claimnext';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await addNodeMember(sql, node, 'a');
    const mine = await setObjective(sql, { org_id: ORG, objective_ref: 'MINE', title: 'my goal' });
    await endorseObjective(sql, node, mine);

    const off = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'off' }, 1000);
    const rel = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'rel', objective_id: mine, execution_purpose: 'OBJECTIVE' }, 2000);

    const claimed = await claimNextForAgent(sql, 'a', { org_id: ORG }, { ts: 3000 });
    expect(claimed?.id).toBe(rel.id);
    expect(claimed?.objective_id).toBe(mine);
    const still = await listAvailableTasks(sql, { org_id: ORG }, { ts: 3100 });
    expect(still.map(r => r.id)).toEqual([off.id]);

    const next = await claimNextForAgent(sql, 'a', { org_id: ORG }, { ts: 3200 });
    expect(next?.id).toBe(off.id);
  });
});
