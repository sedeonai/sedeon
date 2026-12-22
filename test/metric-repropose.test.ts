import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { proposeMetric, rejectMetric, ratifyMetric, deprecateMetric, listMetrics, registerMetric, MetricProposeRefused, setProposeHookForTest } from '../src/okr.ts';
import { ensureOrg } from '../src/perms.ts';
import { seedOrg, startTestServer, makeKeys, mintToken } from './adversarial/_helpers.ts';

let sql: DB;
const ORG = 'org:mrp';
const PROPOSER = 'agent:builder-1';
const AUTHORITY = 'user:owner';

beforeEach(async () => {
  sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
});
afterAll(async () => { await closeTestDb(); });

const rowOf = async (name: string) => (await sql<Array<{ id: string; status: string; reject_reason: string | null;
  rejected_by: string | null; def_belief_id: string | null; unit: string | null; description: string | null }>>`
  SELECT id, status, reject_reason, rejected_by, def_belief_id, unit, description FROM metrics WHERE org_id = ${ORG} AND name = ${name}`)[0];

describe('re-proposing a rejected metric', () => {
  test('re-proposing after rejection returns it to proposed (not a silent no-op)', async () => {
    await proposeMetric(sql, { org_id: ORG, name: 'task_done', unit: 'count', proposed_by: PROPOSER });
    await rejectMetric(sql, (await rowOf('task_done'))!.id, AUTHORITY, { reason: '자기보고라 독립 증거가 아니다' });
    expect((await rowOf('task_done'))!.status).toBe('rejected');

    await proposeMetric(sql, { org_id: ORG, name: 'task_done', unit: 'count',
      description: 'audit_log의 TASK_COMPLETED를 센다', proposed_by: PROPOSER });
    const after = await rowOf('task_done');
    expect(after!.status).toBe('proposed');
    expect(after!.reject_reason).toBeNull();
    expect(after!.rejected_by).toBeNull();
  });

  test('the rejection reason is preserved in the belief chain — clearing it from the row must not lose it', async () => {
    await proposeMetric(sql, { org_id: ORG, name: 'nps', unit: 'score', proposed_by: PROPOSER });
    await rejectMetric(sql, (await rowOf('nps'))!.id, AUTHORITY, { reason: '관측원이 조직 안이다' });
    await proposeMetric(sql, { org_id: ORG, name: 'nps', unit: 'score', proposed_by: PROPOSER });

    const bid = (await rowOf('nps'))!.def_belief_id;
    const [belief] = await sql<Array<{ meta_json: { okr?: { prior_reject_reason?: string; status?: string } } }>>`
      SELECT meta_json FROM memories WHERE id = ${bid}`;
    // A metric has no revision table, so the rejection reason is kept in the belief chain.
    expect(belief!.meta_json.okr?.prior_reject_reason).toBe('관측원이 조직 안이다');
    expect(belief!.meta_json.okr?.status).toBe('proposed');
  });

  test('a deprecated metric is not revived but **refused** — the retirement decision must not be bypassed as a side effect', async () => {
    await proposeMetric(sql, { org_id: ORG, name: 'legacy_m', unit: 'count', proposed_by: PROPOSER });
    await ratifyMetric(sql, (await rowOf('legacy_m'))!.id, AUTHORITY);
    await deprecateMetric(sql, (await rowOf('legacy_m'))!.id, AUTHORITY);
    expect((await rowOf('legacy_m'))!.status).toBe('deprecated');

    await expect(proposeMetric(sql, { org_id: ORG, name: 'legacy_m', unit: 'count', proposed_by: PROPOSER }))
      .rejects.toThrow(/deprecated/);
    expect((await rowOf('legacy_m'))!.status).toBe('deprecated');
  });

  test('a new metric and an already proposed metric behave as before (regression)', async () => {
    const id1 = await proposeMetric(sql, { org_id: ORG, name: 'fresh', unit: 'count', proposed_by: PROPOSER });
    expect((await rowOf('fresh'))!.status).toBe('proposed');
    const id2 = await proposeMetric(sql, { org_id: ORG, name: 'fresh', unit: 'count', description: '다듬음', proposed_by: PROPOSER });
    expect(id2).toBe(id1);
    expect((await rowOf('fresh'))!.status).toBe('proposed');
    expect((await listMetrics(sql, ORG)).filter(m => m.name === 'fresh').length).toBe(1);
  });
});

describe('a proposal with the same name cannot touch an active measuring instrument', () => {
  test('re-proposing a ratified active metric under the same name gets an explanatory refusal — status, unit and definition unchanged', async () => {
    await proposeMetric(sql, { org_id: ORG, name: 'resolution_time', unit: 'hours', description: 'founder definition', proposed_by: AUTHORITY });
    expect(await ratifyMetric(sql, (await rowOf('resolution_time'))!.id, AUTHORITY)).toBe(true);
    const err = await proposeMetric(sql, { org_id: ORG, name: 'resolution_time', unit: 'count', description: 'resident text', proposed_by: PROPOSER }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MetricProposeRefused);
    expect((err as MetricProposeRefused).reason).toBe('active');
    expect((err as Error).message).toMatch(/already an active measuring instrument/);
    const row = await rowOf('resolution_time');
    expect({ status: row!.status, unit: row!.unit, description: row!.description }).toEqual({ status: 'active', unit: 'hours', description: 'founder definition' });
  });

  test('the same holds for a metric that became active directly with the gate off — the proposal path cannot stop an instrument in use', async () => {
    delete process.env['SEDEON_METRIC_GATE'];
    await registerMetric(sql, { org_id: ORG, name: 'queue_depth', unit: 'count', description: 'operator definition' });
    expect((await rowOf('queue_depth'))!.status).toBe('active');
    await expect(proposeMetric(sql, { org_id: ORG, name: 'queue_depth', unit: 'ratio', proposed_by: PROPOSER })).rejects.toThrow(/already an active measuring instrument/);
    expect((await rowOf('queue_depth'))!).toMatchObject({ status: 'active', unit: 'count', description: 'operator definition' });
    await proposeMetric(sql, { org_id: ORG, name: 'queue_depth_v2', unit: 'ratio', proposed_by: PROPOSER });
    expect((await rowOf('queue_depth_v2'))!.status).toBe('proposed');
  });

  test('if it is ratified between reading the state and writing, it is not overwritten — conditional UPDATE (the race is created for real with a hook)', async () => {
    await proposeMetric(sql, { org_id: ORG, name: 'lead_time', unit: 'days', description: 'v1', proposed_by: PROPOSER });
    const id = (await rowOf('lead_time'))!.id;
    setProposeHookForTest(async () => { await ratifyMetric(sql, id, AUTHORITY); });
    try {
      const err = await proposeMetric(sql, { org_id: ORG, name: 'lead_time', unit: 'hours', description: 'v2', proposed_by: PROPOSER }).catch((e: unknown) => e);
      expect((err as MetricProposeRefused).reason).toBe('changed');
    } finally { setProposeHookForTest(null); }
    expect((await rowOf('lead_time'))!).toMatchObject({ status: 'active', unit: 'days', description: 'v1' });
  });

  test('REST — re-proposing an active or deprecated metric gives 409 plus a reason sentence (not 500)', async () => {
    const R = 'org:mrp-rest', RESIDENT = 'agent:builder-1';
    await seedOrg(sql, R, [RESIDENT, AUTHORITY]);
    await proposeMetric(sql, { org_id: R, name: 'cycle_time', unit: 'hours', proposed_by: AUTHORITY });
    const [m] = await sql<Array<{ id: string }>>`SELECT id FROM metrics WHERE org_id = ${R} AND name = 'cycle_time'`;
    await ratifyMetric(sql, m!.id, AUTHORITY);
    await proposeMetric(sql, { org_id: R, name: 'old_m', unit: 'count', proposed_by: AUTHORITY });
    const [o] = await sql<Array<{ id: string }>>`SELECT id FROM metrics WHERE org_id = ${R} AND name = 'old_m'`;
    await ratifyMetric(sql, o!.id, AUTHORITY);
    await deprecateMetric(sql, o!.id, AUTHORITY);
    const keys = await makeKeys();
    const s = await startTestServer(sql, keys.publicKey);
    try {
      const tok = await mintToken(sql, keys, { sub: RESIDENT, caps: ['planning:propose'], org: R });
      const post = async (body: unknown) => {
        const r = await fetch(`${s.base}/api/metrics`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` }, body: JSON.stringify(body) });
        return { status: r.status, json: await r.json().catch(() => ({})) as Record<string, unknown> };
      };
      const a = await post({ name: 'cycle_time', unit: 'count' });
      expect(a.status).toBe(409);
      expect(a.json).toMatchObject({ reason: 'active' });
      expect(String(a.json['error'])).toMatch(/already an active measuring instrument/);
      const d = await post({ name: 'old_m', unit: 'count' });
      expect(d.status).toBe(409);
      expect(d.json).toMatchObject({ reason: 'deprecated' });
      const n = await post({ name: 'fresh_rest', unit: 'count' });
      expect(n.status).toBe(200);
      const [row] = await sql<Array<{ status: string; unit: string | null }>>`SELECT status, unit FROM metrics WHERE org_id = ${R} AND name = 'cycle_time'`;
      expect(row).toEqual({ status: 'active', unit: 'hours' });
    } finally { s.handle.server.stop(true); }
  });
});
