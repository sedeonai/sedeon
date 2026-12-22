import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { setObjective, defineKR, updateKR, isTypeDowngrade, renderOkrProgress, registerMetric, setMetricValue } from '../src/okr.ts';
import { queryAudit } from '../src/perms.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:krtype';

describe('kr_type visibility (§9.2)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('the downgrade judgement is a pure function — only a move down from committed is a downgrade', () => {
    expect(isTypeDowngrade('committed', 'learning')).toBe(true);
    expect(isTypeDowngrade('committed', 'aspirational')).toBe(true);
    expect(isTypeDowngrade('aspirational', 'learning')).toBe(true);
    expect(isTypeDowngrade('learning', 'committed')).toBe(false);
    expect(isTypeDowngrade('committed', 'committed')).toBe(false);
  });

  test('a type reclassification is recorded in the audit and a downgrade is flagged (flagged, not forbidden)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'O1' });
    const id = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: '무언가 오른다', target: 10, kr_type: 'committed' });

    expect(await updateKR(sql, id, { kr_type: 'learning', changed_by: 'agent:a' })).toBe(true);
    const [row] = await sql`SELECT kr_type FROM key_results WHERE id = ${id}`;
    expect((row as { kr_type: string }).kr_type).toBe('learning');   // not blocked — only made visible

    const a = (await queryAudit(sql, { target_id: id })).filter(x => String(x.reason ?? '').startsWith('kr_type:'));
    expect(a.length).toBe(1);
    expect(a[0]!.reason).toBe('kr_type:committed→learning');
    const meta = a[0]!.meta_json as { kr_type_changed: { from: string; to: string; downgrade: boolean; leaves_committed: boolean } };
    // downgrade is a label on a linear grade; leaves_committed says whether the gate was actually released — aspirational→learning is true for the label only.
    expect(meta.kr_type_changed).toEqual({ from: 'committed', to: 'learning', downgrade: true, leaves_committed: true });

    await updateKR(sql, id, { kr_type: 'learning', changed_by: 'agent:a' });
    expect((await queryAudit(sql, { target_id: id })).filter(x => String(x.reason ?? '').startsWith('kr_type:')).length).toBe(1);
  });

  test('the preamble flags that there is no committed KR (the organization and the human see the same screen)', async () => {
    const sql = await openTestDb();
    const O = 'org:krtype-pre';
    await seedOrg(sql, O, ['a']);
    await setObjective(sql, { org_id: O, objective_ref: 'O1', title: 'O1', status: 'active' });
    await registerMetric(sql, { org_id: O, name: 'm' });
    await setMetricValue(sql, { org_id: O, name: 'm', value: 5, updated_by: 'source:test' });
    await defineKR(sql, { org_id: O, objective_ref: 'O1', description: '탐색한다', metric: 'm', target: 10, kr_type: 'learning' });

    const noCommitted = await renderOkrProgress(sql, O);
    expect(noCommitted).toContain('no committed KR');
    expect(noCommitted).toContain('learning 1');

    // the flag disappears once any committed KR exists — the warning attaches only to an empty space.
    await defineKR(sql, { org_id: O, objective_ref: 'O1', description: '지표가 오른다', metric: 'm', target: 10, kr_type: 'committed' });
    expect(await renderOkrProgress(sql, O)).not.toContain('no committed KR');
  });

  // an adopted objective must show in the preamble even with no active KR — otherwise the screen looks empty.
  test('with zero active KRs it shows "no active KR" together with the objective', async () => {
    const sql = await openTestDb();
    const O = 'org:krtype-nokr';
    await seedOrg(sql, O, ['a']);
    await setObjective(sql, { org_id: O, objective_ref: 'O1', title: '채택된 목표', status: 'active' });
    process.env['SEDEON_KR_REVIEW'] = 'on';
    try {
      await defineKR(sql, { org_id: O, objective_ref: 'O1', description: '탐색한다', target: 1, kr_type: 'learning' });
      const p = await renderOkrProgress(sql, O);
      expect(p).toContain('O1');
      expect(p).toContain('채택된 목표');
      expect(p).toContain('no active KR');
      expect(p).toContain('Authority ratifies');
    } finally { delete process.env['SEDEON_KR_REVIEW']; }
  });

  test('with no active objective it returns an empty string (nothing is made up)', async () => {
    const sql = await openTestDb();
    const O = 'org:krtype-empty';
    await seedOrg(sql, O, ['a']);
    expect(await renderOkrProgress(sql, O)).toBe('');
  });

  // an objective outside the narrowed list must not be explained as "no active KR" — the sentence would be wrong in both fact and cause.
  test('does not wrongly explain an objective outside the working set as "no active KR"', async () => {
    const sql = await openTestDb();
    const O = 'org:krtype-ws';
    await seedOrg(sql, O, ['ops', 'obs']);
    await setObjective(sql, { org_id: O, objective_ref: 'O1', title: '운영 팀 목표', status: 'active' });
    await registerMetric(sql, { org_id: O, name: 'm' });
    await setMetricValue(sql, { org_id: O, name: 'm', value: 5, updated_by: 'source:test' });
    await defineKR(sql, { org_id: O, objective_ref: 'O1', description: '지표가 오른다', metric: 'm', target: 10, kr_type: 'committed' });

    const { createOrgNode, addNodeMember, endorseObjective } = await import('../src/org-node.ts');
    const nodeOps = await createOrgNode(sql, { trust_domain_id: O, label: 'operations', kind: 'team' });
    const nodeObs = await createOrgNode(sql, { trust_domain_id: O, label: 'observation', kind: 'team' });
    await addNodeMember(sql, nodeOps, 'ops');
    await addNodeMember(sql, nodeObs, 'obs');
    const [o] = await sql<Array<{ id: string }>>`SELECT id FROM objectives WHERE org_id = ${O} AND objective_ref = 'O1'`;
    await endorseObjective(sql, nodeOps, o!.id);

    expect(await renderOkrProgress(sql, O)).toContain('지표가 오른다');
    expect(await renderOkrProgress(sql, O, { agent_id: 'ops' })).toContain('지표가 오른다');
    // the observer resident not seeing it because of narrowing is by design, but it must not say "none".
    const obs = await renderOkrProgress(sql, O, { agent_id: 'obs' });
    expect(obs).not.toContain('no active KR');
    expect(obs).not.toContain('운영 팀 목표');
  });
});
