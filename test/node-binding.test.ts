import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, setPrimaryOwner } from '../src/okr.ts';
import { createOrgNode, endorseObjective, resolveResponsibleAuthority, addNodeMember } from '../src/org-node.ts';
import {
  resolveObjectiveRaci, openObjectiveReview, authorObjectiveReview, validateObjectiveReview, getObjectiveReviews,
} from '../src/objective-review.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const T = Date.parse('2026-07-15T12:00:00Z');

async function tree(sql: Awaited<ReturnType<typeof openTestDb>>, org: string, ref: string): Promise<{ div: string; team: string; obj: string }> {
  const div = await createOrgNode(sql, { trust_domain_id: org, label: 'Division', kind: 'division', ts: T });
  const team = await createOrgNode(sql, { trust_domain_id: org, label: 'Team', kind: 'team', parent_node_id: div, ts: T });
  const obj = await setObjective(sql, { org_id: org, objective_ref: ref, title: `목표 ${ref}`, ts: T });
  await endorseObjective(sql, team, obj, { ts: T });
  await setPrimaryOwner(sql, obj, team, T);
  return { div, team, obj };
}

describe('resolveResponsibleAuthority — nearest ancestor', () => {
  test('a child node → its direct parent (Accountable)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:nb-anc';
    await seedOrg(sql, ORG, ['a']);
    const { div, team } = await tree(sql, ORG, 'O1');
    expect(await resolveResponsibleAuthority(sql, team)).toEqual({ node_id: div, is_self: false });
  });
  test('a node without a parent (root/top) → itself (is_self=solo)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:nb-root';
    await seedOrg(sql, ORG, ['a']);
    const root = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Root', kind: 'company', ts: T });
    expect(await resolveResponsibleAuthority(sql, root)).toEqual({ node_id: root, is_self: true });
  });
  test('a grandchild → only the nearest (parent), not the grandparent', async () => {
    const sql = await openTestDb();
    const ORG = 'org:nb-gc';
    await seedOrg(sql, ORG, ['a']);
    const gp = await createOrgNode(sql, { trust_domain_id: ORG, label: 'GP', kind: 'company', ts: T });
    const p = await createOrgNode(sql, { trust_domain_id: ORG, label: 'P', kind: 'division', parent_node_id: gp, ts: T });
    const c = await createOrgNode(sql, { trust_domain_id: ORG, label: 'C', kind: 'team', parent_node_id: p, ts: T });
    expect(await resolveResponsibleAuthority(sql, c)).toEqual({ node_id: p, is_self: false });
  });
});

describe('resolveObjectiveRaci', () => {
  test('no owner given → null', async () => {
    const sql = await openTestDb();
    const ORG = 'org:nb-noowner';
    await seedOrg(sql, ORG, ['a']);
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '주인 없음', ts: T });
    expect(await resolveObjectiveRaci(sql, obj)).toBeNull();
  });
  test('owned by a team → Responsible=team, Accountable=div, separated', async () => {
    const sql = await openTestDb();
    const ORG = 'org:nb-sep';
    await seedOrg(sql, ORG, ['a']);
    const { div, team, obj } = await tree(sql, ORG, 'O1');
    const raci = await resolveObjectiveRaci(sql, obj);
    expect(raci).toMatchObject({ owner_node_id: team, owner_label: 'Team', responsible_node_id: div, responsible_label: 'Division', separated: true });
  });
  test('owned by the root node → separated=false (solo, one holder in both roles)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:nb-solo';
    await seedOrg(sql, ORG, ['a']);
    const root = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Root', kind: 'company', ts: T });
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'solo', ts: T });
    await endorseObjective(sql, root, obj, { ts: T });
    await setPrimaryOwner(sql, obj, root, T);
    const raci = await resolveObjectiveRaci(sql, obj);
    expect(raci).toMatchObject({ owner_node_id: root, responsible_node_id: root, separated: false });
  });
});

describe('validateObjectiveReview — RACI collusion gate', () => {
  async function openAuthored(sql: Awaited<ReturnType<typeof openTestDb>>, org: string, obj: string): Promise<string> {
    const rev = await openObjectiveReview(sql, { org_id: org, objective_id: obj, ts: T });
    await authorObjectiveReview(sql, { review_id: rev.id, explanation: '설명', lessons: ['l'], authored_by: 'owner-rep', ts: T });
    return rev.id;
  }

  test('separated and a member of the owner node self-validates → refused (throw)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:nb-collude';
    await seedOrg(sql, ORG, ['alice', 'bob']);
    const { team, obj } = await tree(sql, ORG, 'O1');
    await addNodeMember(sql, team, 'alice', { ts: T });
    const reviewId = await openAuthored(sql, ORG, obj);
    await expect(validateObjectiveReview(sql, { review_id: reviewId, validation: 'validated', validated_by: 'alice', ts: T }))
      .rejects.toThrow('review_raci_collusion');
  });

  test('a non-member of the owner node validates → allowed', async () => {
    const sql = await openTestDb();
    const ORG = 'org:nb-ok';
    await seedOrg(sql, ORG, ['alice', 'bob']);
    const { team, obj } = await tree(sql, ORG, 'O1');
    await addNodeMember(sql, team, 'alice', { ts: T });
    const reviewId = await openAuthored(sql, ORG, obj);
    expect(await validateObjectiveReview(sql, { review_id: reviewId, validation: 'validated', validated_by: 'bob', ts: T })).toBe(true);
    const [rev] = await getObjectiveReviews(sql, { org_id: ORG, objective_id: obj });
    expect(rev!.validation).toBe('validated');
    expect(rev!.raci).toMatchObject({ separated: true, owner_label: 'Team', responsible_label: 'Division' });
  });

  test('with solo (separated=false) a member of the owner node may validate too (Outcome Independence anchor)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:nb-solo-ok';
    await seedOrg(sql, ORG, ['carol']);
    const root = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Root', kind: 'company', ts: T });
    const obj = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'solo', ts: T });
    await endorseObjective(sql, root, obj, { ts: T });
    await setPrimaryOwner(sql, obj, root, T);
    await addNodeMember(sql, root, 'carol', { ts: T });
    const rev = await openObjectiveReview(sql, { org_id: ORG, objective_id: obj, ts: T });
    await authorObjectiveReview(sql, { review_id: rev.id, explanation: 'e', lessons: [], authored_by: 'carol', ts: T });
    expect(await validateObjectiveReview(sql, { review_id: rev.id, validation: 'validated', validated_by: 'carol', ts: T })).toBe(true);
  });
});
