// Visibility (ACL) ⊥ Working Set (Attention) — a node with no membership falls back to org-wide, and sibling OKRs are not hidden.

import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { ensureObjective, alignObjective, defineKR, renderOkrProgress } from '../src/okr.ts';
import { createOrgNode, addNodeMember, endorseObjective } from '../src/org-node.ts';
import { getAgentWorkingSetObjectives } from '../src/routing.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('Attention Projection — Agent Working Set', () => {
  test('working set = my node + ancestor nodes + align ancestors, siblings excluded', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ws';
    await seedOrg(sql, ORG, ['agent:a']);
    const P = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Platform' });
    const C = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Auth', parent_node_id: P });
    const S = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Sales' });
    await addNodeMember(sql, C, 'agent:a');
    const oC = await ensureObjective(sql, ORG, 'O_C');
    const oP = await ensureObjective(sql, ORG, 'O_P');
    const oS = await ensureObjective(sql, ORG, 'O_S');
    const oRoot = await ensureObjective(sql, ORG, 'O_ROOT');
    await endorseObjective(sql, C, oC);
    await endorseObjective(sql, P, oP);
    await endorseObjective(sql, S, oS);
    await alignObjective(sql, oC, oRoot);

    const ws = await getAgentWorkingSetObjectives(sql, 'agent:a');
    expect(ws).not.toBeNull();
    expect(ws!.has(oC)).toBe(true);
    expect(ws!.has(oP)).toBe(true);
    expect(ws!.has(oRoot)).toBe(true);
    expect(ws!.has(oS)).toBe(false);
  });

  test('an agent with no node membership → null (org-wide fallback signal)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ws-nonode';
    await seedOrg(sql, ORG, ['agent:x']);
    expect(await getAgentWorkingSetObjectives(sql, 'agent:x')).toBeNull();
  });

  test('renderOkrProgress(agent_id) — only the KRs of my objective, sibling KRs excluded', async () => {
    const sql = await openTestDb();
    const ORG = 'org:ws-render';
    await seedOrg(sql, ORG, ['agent:a']);
    const C = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Auth' });
    const S = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Sales' });
    await addNodeMember(sql, C, 'agent:a');
    const oC = await ensureObjective(sql, ORG, 'O_C');
    const oS = await ensureObjective(sql, ORG, 'O_S');
    await endorseObjective(sql, C, oC);
    await endorseObjective(sql, S, oS);
    await defineKR(sql, { org_id: ORG, objective_ref: 'O_C', description: 'AUTH_KR_MARKER' });
    await defineKR(sql, { org_id: ORG, objective_ref: 'O_S', description: 'SALES_KR_MARKER' });

    const scoped = await renderOkrProgress(sql, ORG, { agent_id: 'agent:a' });
    expect(scoped).toContain('AUTH_KR_MARKER');
    expect(scoped).not.toContain('SALES_KR_MARKER');

    const orgWide = await renderOkrProgress(sql, ORG);
    expect(orgWide).toContain('AUTH_KR_MARKER');
    expect(orgWide).toContain('SALES_KR_MARKER');

    const fallback = await renderOkrProgress(sql, ORG, { agent_id: 'agent:nobody' });
    expect(fallback).toContain('AUTH_KR_MARKER');
    expect(fallback).toContain('SALES_KR_MARKER');
  });
});
