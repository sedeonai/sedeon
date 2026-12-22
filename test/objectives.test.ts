import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import {
  setObjective, setObjectiveStatus, getObjectives, defineKR, resolveKR, renderOkrProgress,
} from '../src/okr.ts';
import { registerMetric, setMetricValue } from '../src/okr.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('Objective first-class object — CRUD + lifecycle', () => {
  test('set → upsert; status changes only through setObjectiveStatus (a metadata update does not revert it)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:obj-crud';
    await seedOrg(sql, ORG, ['a']);
    const id1 = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '유료 고객 성장', quarter: '2026-q3', start_date: '2026-07-01', end_date: '2026-09-30' });
    let objs = await getObjectives(sql, ORG);
    expect(objs.length).toBe(1);
    expect(objs[0]!.title).toBe('유료 고객 성장');
    expect(objs[0]!.status).toBe('active');
    expect(objs[0]!.quarter).toBe('2026-q3');

    expect(await setObjectiveStatus(sql, ORG, 'O1', 'closed')).toBe(true);
    expect((await getObjectives(sql, ORG))[0]!.status).toBe('closed');

    const id2 = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '유료 고객 성장(수정)' });
    expect(id2).toBe(id1);
    objs = await getObjectives(sql, ORG);
    expect(objs[0]!.title).toBe('유료 고객 성장(수정)');
    expect(objs[0]!.status).toBe('closed');
  });

  test('activeOnly filter', async () => {
    const sql = await openTestDb();
    const ORG = 'org:obj-filter';
    await seedOrg(sql, ORG, ['a']);
    await setObjective(sql, { org_id: ORG, objective_ref: 'A', title: 'active one' });
    await setObjective(sql, { org_id: ORG, objective_ref: 'D', title: 'draft one', status: 'draft' });
    expect((await getObjectives(sql, ORG)).length).toBe(2);
    expect((await getObjectives(sql, ORG, { activeOnly: true })).length).toBe(1);
  });
});

describe('Objective preamble exposure control (active only)', () => {
  async function seedKR(sql: any, ORG: string, objRef: string) {
    await registerMetric(sql, { org_id: ORG, name: `paying_customers_${objRef}`, unit: 'count' });
    await setMetricValue(sql, { org_id: ORG, name: `paying_customers_${objRef}`, value: 800 });
    const kr = await defineKR(sql, { org_id: ORG, objective_ref: objRef, description: 'Reach 1500 paying', metric: `paying_customers_${objRef}`, target: 1500 });
    await resolveKR(sql, kr, { org_id: ORG, metric: `paying_customers_${objRef}`, target: 1500 });
    return kr;
  }

  test('an active Objective shows its title as a header; non-active is excluded from the preamble', async () => {
    const sql = await openTestDb();
    const ORG = 'org:obj-preamble';
    await seedOrg(sql, ORG, ['a']);
    await seedKR(sql, ORG, 'O1');
    await seedKR(sql, ORG, 'O2');
    await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: '고객 성장', quarter: '2026-q3' });
    await setObjective(sql, { org_id: ORG, objective_ref: 'O2', title: '비활성 목표' });
    await setObjectiveStatus(sql, ORG, 'O2', 'archived');

    const pre = await renderOkrProgress(sql, ORG);
    console.log(`[FINDING obj-preamble]\n${pre}`);
    expect(pre).toContain('고객 성장 (2026-q3)');
    expect(pre).not.toContain('비활성 목표');
    expect(pre).not.toContain('### O2');
  });

  test('a KR without objective_id (not migrated) shows under the objective_ref header (no regression)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:obj-legacy';
    await seedOrg(sql, ORG, ['a']);
    await seedKR(sql, ORG, 'LEGACY');
    await sql`UPDATE key_results SET objective_id = NULL WHERE org_id = ${ORG}`;
    await sql`DELETE FROM objectives WHERE org_id = ${ORG}`;
    const pre = await renderOkrProgress(sql, ORG);
    expect(pre).toContain('### LEGACY');
  });
});

describe('Objective REST (for agent-web input)', () => {
  test('POST /api/objectives (okr:write) + GET + status transition + capability gate', async () => {
    const sql = await openTestDb();
    const ORG = 'org:obj-rest';
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    await seedOrg(sql, ORG, ['a']);
    const { privateKey, publicKey } = await generateTestKeyPair();
    const { handle, base } = await startTestServer(sql, publicKey);
    const mk = async (caps: string[]) => (await issueToken(sql, { sub: 'agent:x', caps, privateKey, org: ORG })).token;
    const reader = await mk(['memory:read']);
    const writer = await mk(['okr:write', 'memory:read']);
    const H = (t: string) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });
    try {
      expect((await fetch(`${base}/api/objectives`, { method: 'POST', headers: H(reader), body: JSON.stringify({ objective_ref: 'O1', title: 'T' }) })).status).toBe(403);
      expect((await fetch(`${base}/api/objectives`, { method: 'POST', headers: H(writer), body: JSON.stringify({ objective_ref: 'O1' }) })).status).toBe(400);
      expect((await fetch(`${base}/api/objectives`, { method: 'POST', headers: H(writer), body: JSON.stringify({ objective_ref: 'O1', title: '고객 성장', quarter: '2026-q3' }) })).status).toBe(200);
      const list = await (await fetch(`${base}/api/objectives`, { headers: H(reader) })).json() as any;
      expect(list.objectives.length).toBe(1);
      expect(list.objectives[0].title).toBe('고객 성장');
      expect((await fetch(`${base}/api/objectives/status`, { method: 'POST', headers: H(writer), body: JSON.stringify({ objective_ref: 'O1', status: 'archived' }) })).status).toBe(200);
      const active = await (await fetch(`${base}/api/objectives`, { headers: H(reader) })).json() as any;
      expect(active.objectives.length).toBe(0);
      const all = await (await fetch(`${base}/api/objectives?all=1`, { headers: H(reader) })).json() as any;
      expect(all.objectives.length).toBe(1);
      expect(all.objectives[0].status).toBe('archived');
      expect((await fetch(`${base}/api/objectives/status`, { method: 'POST', headers: H(writer), body: JSON.stringify({ objective_ref: 'O1', status: 'bogus' }) })).status).toBe(400);
    } finally {
      await handle.stop();
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
    }
  });
});

describe('KR → Objective FK migration', () => {
  test('defineKR fills the objective_id FK and points to a real objectives row', async () => {
    const sql = await openTestDb();
    const ORG = 'org:obj-fk';
    await seedOrg(sql, ORG, ['a']);
    const kr = await defineKR(sql, { org_id: ORG, objective_ref: 'O1', description: 'grow' });
    const rows = await sql<Array<{ objective_id: string | null }>>`SELECT objective_id FROM key_results WHERE id = ${kr}`;
    expect(rows[0]!.objective_id).not.toBeNull();
    const obj = await sql<Array<{ objective_ref: string }>>`SELECT objective_ref FROM objectives WHERE id = ${rows[0]!.objective_id}`;
    expect(obj[0]!.objective_ref).toBe('O1');
    expect((await getObjectives(sql, ORG)).map(o => o.objective_ref)).toContain('O1');
  });

  test('backfill: migrates a legacy KR that predates objectives (objective_id NULL, no objectives row)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:obj-backfill';
    await sql`INSERT INTO key_results (id, org_id, objective_ref, description, status, created_at, updated_at)
              VALUES ('kr_legacy', ${ORG}, 'OLD', 'legacy kr', 'unresolved', 100, 100)`;
    expect((await sql`SELECT id FROM objectives WHERE org_id=${ORG} AND objective_ref='OLD'`).length).toBe(0);

    // Same statement as the backfill DML in schema.sql — change both together.
    await sql`INSERT INTO objectives (id, org_id, objective_ref, title, status, created_at, updated_at)
              SELECT 'obj_' || gen_random_uuid(), org_id, objective_ref, objective_ref, 'active', min(created_at), min(created_at)
                FROM key_results WHERE org_id IS NOT NULL AND objective_ref IS NOT NULL
                GROUP BY org_id, objective_ref ON CONFLICT (org_id, objective_ref) DO NOTHING`;
    await sql`UPDATE key_results kr SET objective_id = o.id FROM objectives o
               WHERE o.org_id = kr.org_id AND o.objective_ref = kr.objective_ref AND kr.objective_id IS DISTINCT FROM o.id`;

    const obj = await sql<Array<{ id: string; title: string; status: string }>>`SELECT id, title, status FROM objectives WHERE org_id=${ORG} AND objective_ref='OLD'`;
    expect(obj.length).toBe(1);
    expect(obj[0]!.title).toBe('OLD');
    expect(obj[0]!.status).toBe('active');
    const kr = await sql<Array<{ objective_id: string | null }>>`SELECT objective_id FROM key_results WHERE id='kr_legacy'`;
    expect(kr[0]!.objective_id).toBe(obj[0]!.id);

    await sql`INSERT INTO objectives (id, org_id, objective_ref, title, status, created_at, updated_at)
              SELECT 'obj_' || gen_random_uuid(), org_id, objective_ref, objective_ref, 'active', min(created_at), min(created_at)
                FROM key_results WHERE org_id IS NOT NULL AND objective_ref IS NOT NULL
                GROUP BY org_id, objective_ref ON CONFLICT (org_id, objective_ref) DO NOTHING`;
    expect((await sql`SELECT id FROM objectives WHERE org_id=${ORG} AND objective_ref='OLD'`).length).toBe(1);
  });
});
