// Authority rollup: a node sees only canon endorsed by itself and its ancestors (not siblings or descendants). Canon without an edge is not hidden; only canon explicitly endorsed by another node is hidden.
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { promoteToCanon, promoteToOperational, getOrgPreamble } from '../../src/org.ts';
import {
  createOrgNode, endorseBelief, unendorseBelief, addNodeMember,
  getNodeEndorsedCanonIds, getOrCreateAuthorityRoot,
} from '../../src/org-node.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function multiNode(sql: any, ORG: string) {
  await seedOrg(sql, ORG, ['agent:alice', 'agent:bob']);
  const root = await getOrCreateAuthorityRoot(sql, ORG);
  const eng = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Engineering', kind: 'team', parent_node_id: root });
  const fin = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Finance', kind: 'team', parent_node_id: root });
  await addNodeMember(sql, eng, 'agent:alice');
  await addNodeMember(sql, fin, 'agent:bob');

  const mk = async (topic: string) => {
    const p = await insertFact(sql, { org_id: ORG, topic: `${topic}-anchor` });
    const b = await insertBelief(sql, { org_id: ORG, parent_id: p, holder: ORG, topic });
    await promoteToCanon(sql, b, 'founder');
    await promoteToOperational(sql, b, 'founder'); // so it shows up as "Canon" in the preamble (operational)
    return b;
  };
  const cCo = await mk('전사 공통 교리');
  const cEng = await mk('엔지니어링 팀 교리');
  const cFin = await mk('재무 팀 교리');
  await unendorseBelief(sql, root, cEng); await endorseBelief(sql, eng, cEng);
  await unendorseBelief(sql, root, cFin); await endorseBelief(sql, fin, cFin);
  return { root, eng, fin, cCo, cEng, cFin };
}

describe('node-scoped canon — a different endorsement per team', () => {
  test('getNodeEndorsedCanonIds: node plus ancestors rolled up, siblings excluded', async () => {
    const sql = await openTestDb();
    const ORG = 'org:nsc-rollup';
    const { root, eng, fin, cCo, cEng, cFin } = await multiNode(sql, ORG);

    const engSees = await getNodeEndorsedCanonIds(sql, eng);
    expect(engSees.has(cCo)).toBe(true);
    expect(engSees.has(cEng)).toBe(true);
    expect(engSees.has(cFin)).toBe(false);

    const finSees = await getNodeEndorsedCanonIds(sql, fin);
    expect(finSees.has(cCo)).toBe(true);
    expect(finSees.has(cFin)).toBe(true);
    expect(finSees.has(cEng)).toBe(false);

    const rootSees = await getNodeEndorsedCanonIds(sql, root);
    expect(rootSees.has(cCo)).toBe(true);
    expect(rootSees.has(cEng)).toBe(false);
    expect(rootSees.has(cFin)).toBe(false);
  });

  test('getOrgPreamble node scoping (opt-in): alice = company-wide + engineering, bob = company-wide + finance', async () => {
    const sql = await openTestDb();
    const ORG = 'org:nsc-preamble';
    await multiNode(sql, ORG);

    const alice = await getOrgPreamble(sql, ORG, { agent_id: 'agent:alice', nodeScopedCanon: true });
    expect(alice).toContain('전사 공통 교리');
    expect(alice).toContain('엔지니어링 팀 교리');
    expect(alice).not.toContain('재무 팀 교리');

    const bob = await getOrgPreamble(sql, ORG, { agent_id: 'agent:bob', nodeScopedCanon: true });
    expect(bob).toContain('전사 공통 교리');
    expect(bob).toContain('재무 팀 교리');
    expect(bob).not.toContain('엔지니어링 팀 교리');
  });

  test('non-destructive: with node scoping off (default) everyone sees all canon (no regression)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:nsc-off';
    await multiNode(sql, ORG);
    const alice = await getOrgPreamble(sql, ORG, { agent_id: 'agent:alice' });
    expect(alice).toContain('전사 공통 교리');
    expect(alice).toContain('엔지니어링 팀 교리');
    expect(alice).toContain('재무 팀 교리');
  });

  test('non-destructive: canon without an edge (legacy) stays visible under node scoping — only canon explicitly endorsed by another node is hidden', async () => {
    const sql = await openTestDb();
    const ORG = 'org:nsc-legacy';
    const { eng, root } = await multiNode(sql, ORG);
    const p = await insertFact(sql, { org_id: ORG, topic: 'legacy-anchor' });
    const cLegacy = await insertBelief(sql, { org_id: ORG, parent_id: p, holder: ORG, topic: '레거시 무-edge 교리' });
    await promoteToCanon(sql, cLegacy, 'founder');
    await promoteToOperational(sql, cLegacy, 'founder');
    await unendorseBelief(sql, root, cLegacy);

    const alice = await getOrgPreamble(sql, ORG, { agent_id: 'agent:alice', nodeScopedCanon: true });
    expect(alice).toContain('레거시 무-edge 교리');
    expect(alice).not.toContain('재무 팀 교리');
    void eng;
  });
});
