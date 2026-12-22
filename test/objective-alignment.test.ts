import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import {
  setObjective, alignObjective, unalignObjective,
  getObjectiveParents, getObjectiveChildren, getAlignmentAncestors, getObjectiveDescendants,
} from '../src/okr.ts';
import { createActionItem } from '../src/actions.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function mkObjectives(sql: never, org: string, refs: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const r of refs) out[r] = await setObjective(sql, { org_id: org, objective_ref: r, title: r });
  return out;
}

describe('Phase C — Objective Alignment (Planning Graph)', () => {
  test('align → parent/children lookup', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-basic';
    await seedOrg(sql, ORG, ['a']);
    const o = await mkObjectives(sql as never, ORG, ['company', 'research']);
    expect(await alignObjective(sql, o['research']!, o['company']!)).toBe(true);
    expect(await getObjectiveParents(sql, o['research']!)).toEqual([o['company']!]);
    expect(await getObjectiveChildren(sql, o['company']!)).toEqual([o['research']!]);
    expect(await getObjectiveParents(sql, o['company']!)).toEqual([]);
  });

  test('self-align / cross-org / cycle are refused', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-guard';
    const ORG2 = 'org:pc-guard2';
    await seedOrg(sql, ORG, ['a']);
    await seedOrg(sql, ORG2, ['b']);
    const o = await mkObjectives(sql as never, ORG, ['A', 'B', 'C']);
    const x = await mkObjectives(sql as never, ORG2, ['X']);

    await expect(alignObjective(sql, o['A']!, o['A']!)).rejects.toThrow(/self_align/);
    await expect(alignObjective(sql, o['A']!, x['X']!)).rejects.toThrow(/cross_org/);

    await alignObjective(sql, o['B']!, o['A']!);
    await alignObjective(sql, o['C']!, o['B']!);
    await expect(alignObjective(sql, o['A']!, o['C']!)).rejects.toThrow(/cycle/);
  });

  test('DAG — several parents per child (align adds an edge, it does not replace)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-dag';
    await seedOrg(sql, ORG, ['a']);
    const o = await mkObjectives(sql as never, ORG, ['p1', 'p2', 'child']);
    await alignObjective(sql, o['child']!, o['p1']!);
    await alignObjective(sql, o['child']!, o['p2']!);
    expect((await getObjectiveParents(sql, o['child']!)).sort()).toEqual([o['p1']!, o['p2']!].sort());
    expect(await getObjectiveChildren(sql, o['p1']!)).toEqual([o['child']!]);
    expect(await getObjectiveChildren(sql, o['p2']!)).toEqual([o['child']!]);
    await unalignObjective(sql, o['child']!, o['p1']!);
    expect(await getObjectiveParents(sql, o['child']!)).toEqual([o['p2']!]);
    await alignObjective(sql, o['child']!, o['p2']!);
    expect(await getObjectiveParents(sql, o['child']!)).toEqual([o['p2']!]);
  });

  test('getAlignmentAncestors — multi-level chain (the ROI rollup path)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-anc';
    await seedOrg(sql, ORG, ['a']);
    const o = await mkObjectives(sql as never, ORG, ['company', 'dept', 'team']);
    await alignObjective(sql, o['dept']!, o['company']!);
    await alignObjective(sql, o['team']!, o['dept']!);
    expect(await getAlignmentAncestors(sql, o['team']!)).toEqual([o['dept']!, o['company']!]);
    expect(await getAlignmentAncestors(sql, o['company']!)).toEqual([]);
    await unalignObjective(sql, o['dept']!);
    expect(await getAlignmentAncestors(sql, o['team']!)).toEqual([o['dept']!]);
  });

  test('ROI rollup smoke — action cost travels up the align tree and aggregates into the parent objective', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-roi';
    await seedOrg(sql, ORG, ['a']);
    const o = await mkObjectives(sql as never, ORG, ['company', 'team']);
    await alignObjective(sql, o['team']!, o['company']!);
    await createActionItem(sql, { org_id: ORG, description: 't1', objective_id: o['team']!, execution_purpose: 'OBJECTIVE' });
    await createActionItem(sql, { org_id: ORG, description: 't2', objective_id: o['team']!, execution_purpose: 'OBJECTIVE' });

    const descendants = await sql<Array<{ id: string }>>`
      WITH RECURSIVE dtree AS (
        SELECT ${o['company']!}::text AS id
        UNION ALL
        SELECT a.child_objective_id FROM objective_aligns_to a JOIN dtree ON a.parent_objective_id = dtree.id
      ) SELECT id FROM dtree`;
    const ids = descendants.map(r => r.id);
    const rollup = await sql<Array<{ n: string }>>`
      SELECT count(*) AS n FROM action_items WHERE org_id = ${ORG} AND objective_id = ANY(${ids})`;
    expect(Number(rollup[0]!.n)).toBe(2);
  });

  test('DAG diamond — a shared child is deduplicated in descendants (no double counting)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:pc-diamond';
    await seedOrg(sql, ORG, ['a']);
    const o = await mkObjectives(sql as never, ORG, ['top', 'A', 'B', 'shared']);
    await alignObjective(sql, o['A']!, o['top']!);
    await alignObjective(sql, o['B']!, o['top']!);
    await alignObjective(sql, o['shared']!, o['A']!);
    await alignObjective(sql, o['shared']!, o['B']!);

    // shared appears only once in top's descendants — with UNION, two paths still give no duplicate (UNION ALL would give two).
    const desc = await getObjectiveDescendants(sql, o['top']!);
    expect(desc.filter(id => id === o['shared']!).length).toBe(1);
    expect(new Set(desc)).toEqual(new Set([o['A']!, o['B']!, o['shared']!]));

    await createActionItem(sql, { org_id: ORG, description: 's1', objective_id: o['shared']!, execution_purpose: 'OBJECTIVE' });
    const ids = [o['top']!, ...desc];
    const rollup = await sql<Array<{ n: string }>>`SELECT count(*) AS n FROM action_items WHERE org_id = ${ORG} AND objective_id = ANY(${ids})`;
    expect(Number(rollup[0]!.n)).toBe(1);

    expect(await getObjectiveDescendants(sql, o['A']!)).toContain(o['shared']!);
    expect(await getObjectiveDescendants(sql, o['B']!)).toContain(o['shared']!);
    expect((await getObjectiveParents(sql, o['shared']!)).sort()).toEqual([o['A']!, o['B']!].sort());
    expect((await getAlignmentAncestors(sql, o['shared']!)).sort()).toEqual([o['A']!, o['B']!, o['top']!].sort());
  });
});
