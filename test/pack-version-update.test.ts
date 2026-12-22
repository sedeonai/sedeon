import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { previewPack, installPack } from '../src/pack-loader.ts';
import { applyPack, decidePackNeed, PackApplyError } from '../src/pack-apply.ts';
import { describeNeeds, retireNeed, reviveNeed, previewReviveNeed, linkNeedImplementation } from '../src/needs.ts';
import { ExtensionRefused } from '../src/extension-installs.ts';
import { queryAudit } from '../src/perms.ts';
import { seedOrg } from './adversarial/_helpers.ts';

let ROOT = '';
const ORG = 'org:pack-version';
const FOUNDER = 'user:founder';
const saved = process.env['SEDEON_PACK_PLUGINS_DIR'];
const need = (over: Record<string, unknown> = {}) => ({ id: 'n1', statement: '외부 작업 추적 시스템에서 항목을 읽는다', direction: 'acquired', examples: [], ...over });
const manifest = (over: Record<string, unknown> = {}) => ({
  manifest_version: 1, kind: 'pack', package_id: 'community/acme/lineage_ops', name: 'lineage_ops', version: '1.0.0', license: { spdx: 'CC-BY-4.0' }, title: '예시',
  metric_categories: [], metrics: [], kr_templates: [], role_patterns: [], needs: [need()], ...over,
});
async function install(sql: DB, m: unknown, dir = 'lin') {
  const d = path.join(ROOT, dir);
  fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(m, null, 2));
  const pv = await previewPack(sql, dir);
  return installPack(sql, { package: dir, expect_sha256: pv.install_request.expect_sha256, installed_by: 'operator:test' });
}
const apply = (sql: DB, name = 'lineage_ops') => applyPack(sql, { org_id: ORG, name, path: 'adoption', applied_by: FOUNDER, applied_jti: 'jti-f' });
const needItems = async (sql: DB, name = 'lineage_ops') => (await apply(sql, name)).items.filter(i => i.layer === 'need').map(i => [i.item_id, i.classified_as]);
const openCandidate = async (sql: DB, item = 'n1') => (await sql<Array<{ id: string; state: string }>>`
  SELECT id, state FROM pack_candidates WHERE org_id = ${ORG} AND item_id = ${item} AND state IN ('pending','deferred') ORDER BY created_at DESC, id DESC LIMIT 1`)[0]!;
const decide = (sql: DB, candidate_id: string, decision: 'accept' | 'modify' | 'reject' | 'defer', reason?: string, after?: unknown) =>
  decidePackNeed(sql, { candidate_id, decision, ...(reason ? { reason } : {}), ...(after ? { after: after as never } : {}), decided_by: FOUNDER, decided_jti: 'jti-f' });
async function reason(p: Promise<unknown>): Promise<string> {
  try { await p; return 'ok'; } catch (e) { return e instanceof PackApplyError || e instanceof ExtensionRefused ? e.reason : `error:${(e as Error).message}`; }
}
const lastItem = async (sql: DB, item = 'n1') => (await sql<Array<{ classified_as: string; carried_from: string | null; prior_decision_id: string | null }>>`
  SELECT classified_as, carried_from, prior_decision_id FROM pack_application_items WHERE org_id = ${ORG} AND layer = 'need' AND item_id = ${item} ORDER BY created_at DESC, id DESC LIMIT 1`)[0]!;

beforeAll(() => { ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-pack-version-')); process.env['SEDEON_PACK_PLUGINS_DIR'] = ROOT; });
afterAll(async () => {
  if (saved === undefined) delete process.env['SEDEON_PACK_PLUGINS_DIR']; else process.env['SEDEON_PACK_PLUGINS_DIR'] = saved;
  fs.rmSync(ROOT, { recursive: true, force: true }); await closeTestDb();
});
beforeEach(async () => { const sql = await openTestDb(); await seedOrg(sql, ORG, [FOUNDER]); });

describe('lineage · need key · provenance', () => {
  test('the need key is the lineage name · provenance is the installed version of the decision that made the need (lineage continues after a package_id swap)', async () => {
    const sql = await openTestDb();
    await install(sql, manifest());
    await apply(sql);
    await decide(sql, (await openCandidate(sql)).id, 'accept');
    const [n] = await sql<Array<{ need_key: string }>>`SELECT need_key FROM org_needs WHERE org_id = ${ORG}`;
    expect(n!.need_key).toBe('pack:lineage_ops#n1');
    expect((await describeNeeds(sql, ORG, { view: 'governance' }))[0]!.origin).toEqual({ package_id: 'community/acme/lineage_ops', item_id: 'n1' });
    const d = path.join(ROOT, 'lin'); fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(manifest({ package_id: 'community/other/lineage_ops', version: '2.0.0' })));
    const pv = await previewPack(sql, 'lin');
    await installPack(sql, { package: 'lin', expect_sha256: pv.install_request.expect_sha256, installed_by: 'operator:test', replace_package: 'community/acme/lineage_ops' });
    expect(await needItems(sql)).toEqual([['n1', 'carried']]);
  });
});

describe('package_id belongs to exactly one (kind, name)', () => {
  test('a different name claiming the same package_id gives package_id_in_use in preview and install — the lineage would split', async () => {
    const sql = await openTestDb();
    await install(sql, manifest());
    const other = manifest({ name: 'lineage_copy' });
    const d = path.join(ROOT, 'copy'); fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(other));
    const pv = await previewPack(sql, 'copy');
    expect(pv.admission).toMatchObject({ admitted: false, reason: 'package_id_in_use' });
    expect((pv.admission as { message: string }).message).toMatch(/lineage_ops/);
    expect(await reason(installPack(sql, { package: 'copy', expect_sha256: pv.install_request.expect_sha256, installed_by: 'operator:test' }))).toBe('package_id_in_use');
  });
});

describe('carry-over', () => {
  test('a deferral carries to a new candidate in the same state (carried_open) · so does an open one · the previous candidate is superseded', async () => {
    const sql = await openTestDb();
    await install(sql, manifest({ needs: [need(), need({ id: 'n2', statement: '바깥 수치를 관측한다' })] }));
    await apply(sql);
    const c1 = await openCandidate(sql, 'n1');
    const def = await decide(sql, c1.id, 'defer', '연결할 구현이 아직 없다');
    await install(sql, manifest({ version: '1.1.0', needs: [need(), need({ id: 'n2', statement: '바깥 수치를 관측한다' })] }));
    expect(await needItems(sql)).toEqual([['n1', 'carried_open'], ['n2', 'carried_open']]);
    expect(await lastItem(sql, 'n1')).toMatchObject({ classified_as: 'carried_open', carried_from: def.decision_id });
    expect(await lastItem(sql, 'n2')).toMatchObject({ classified_as: 'carried_open', carried_from: null });
    expect((await openCandidate(sql, 'n1')).state).toBe('deferred');
    expect((await openCandidate(sql, 'n2')).state).toBe('pending');
    expect((await sql`SELECT state FROM pack_candidates WHERE id = ${c1.id}`)[0]!['state']).toBe('superseded');
  });

  test('a version whose hash returns is asked again — a decision on another hash changed the need in between', async () => {
    const sql = await openTestDb();
    await install(sql, manifest());
    await apply(sql);
    await decide(sql, (await openCandidate(sql)).id, 'accept');
    await install(sql, manifest({ version: '1.1.0', needs: [need({ statement: '항목을 매일 읽는다' })] }));
    expect(await needItems(sql)).toEqual([['n1', 'new']]);
    const acc2 = await decide(sql, (await openCandidate(sql)).id, 'accept');
    await install(sql, manifest({ version: '1.2.0' }));
    expect(await needItems(sql)).toEqual([['n1', 'new']]);
    expect(await lastItem(sql)).toMatchObject({ classified_as: 'new', prior_decision_id: acc2.decision_id });
    expect((await sql`SELECT statement FROM org_needs WHERE org_id = ${ORG}`)[0]!['statement']).toBe('항목을 매일 읽는다');
  });

  test('deferral reasons chain across three versions', async () => {
    const sql = await openTestDb();
    await install(sql, manifest());
    await apply(sql);
    const d1 = await decide(sql, (await openCandidate(sql)).id, 'defer', '첫 보류');
    await install(sql, manifest({ version: '1.1.0' }));
    await apply(sql);
    expect(await lastItem(sql)).toMatchObject({ classified_as: 'carried_open', carried_from: d1.decision_id });
    const d2 = await decide(sql, (await openCandidate(sql)).id, 'defer', '둘째 보류 — 아직 같다');
    await install(sql, manifest({ version: '1.2.0' }));
    await apply(sql);
    expect(await lastItem(sql)).toMatchObject({ classified_as: 'carried_open', carried_from: d2.decision_id });
    // Chain: third version's candidate → d2 → (d2's candidate is the second version's carried_open → d1)
    const chain = await sql<Array<{ reason: string }>>`
      SELECT d.reason FROM pack_decisions d WHERE d.org_id = ${ORG} ORDER BY d.decided_at, d.id`;
    expect(chain.map(r => r.reason)).toEqual(['첫 보류', '둘째 보류 — 아직 같다']);
    const [second] = await sql<Array<{ carried_from: string | null }>>`
      SELECT i.carried_from FROM pack_application_items i JOIN pack_decisions d ON d.candidate_id = i.target_id WHERE d.id = ${d2.decision_id}`;
    expect(second!.carried_from).toBe(d1.decision_id);
  });

  test('an open candidate for an item dropped from the new version is superseded', async () => {
    const sql = await openTestDb();
    await install(sql, manifest({ needs: [need(), need({ id: 'n2', statement: '바깥 수치를 관측한다' })] }));
    await apply(sql);
    await install(sql, manifest({ version: '1.1.0' }));
    expect(await needItems(sql)).toEqual([['n1', 'carried_open']]);
    expect((await sql`SELECT state FROM pack_candidates WHERE item_id = 'n2'`).map(r => r['state'])).toEqual(['superseded']);
  });
});

describe('retire · revive', () => {
  test('a retired need is not revived by a pack decision (need_retired) · reject and defer are allowed · reviving records the remaining links', async () => {
    const sql = await openTestDb();
    await install(sql, manifest());
    await apply(sql);
    await decide(sql, (await openCandidate(sql)).id, 'accept');
    const [n] = await sql<Array<{ id: string }>>`SELECT id FROM org_needs WHERE org_id = ${ORG}`;
    await linkNeedImplementation(sql, { org_id: ORG, need_id: n!.id, kind: 'connector', name: 'meeting_count', linked_by: 'operator:test' });
    await retireNeed(sql, { org_id: ORG, need_id: n!.id, reason: '더 필요 없다', actor: FOUNDER });
    await install(sql, manifest({ version: '1.1.0', needs: [need({ statement: '항목을 매일 읽는다' })] }));
    await apply(sql);
    const c = await openCandidate(sql);
    expect(await reason(decide(sql, c.id, 'accept'))).toBe('need_retired');
    expect(await reason(decide(sql, c.id, 'modify', '좁힌다', need({ statement: '항목을 매주 읽는다' })))).toBe('need_retired');
    const [still] = await sql<Array<{ retired_at: string | null; statement: string }>>`SELECT retired_at, statement FROM org_needs WHERE id = ${n!.id}`;
    expect(still!.retired_at).not.toBeNull();
    expect(still!.statement).toBe('외부 작업 추적 시스템에서 항목을 읽는다');
    expect(await describeNeeds(sql, ORG, { view: 'governance' })).toEqual([]);
    expect((await describeNeeds(sql, ORG, { view: 'governance', include_retired: true }))[0]!.retired).toMatchObject({ by: FOUNDER, reason: '더 필요 없다' });
    expect(await describeNeeds(sql, ORG, { view: 'resident', include_retired: true })).toEqual([]);
    await decide(sql, c.id, 'defer', '되살릴지 먼저 정한다');
    const [snap] = await sql<Array<{ existing_json: Record<string, unknown> }>>`SELECT existing_json FROM pack_decisions WHERE decision = 'defer'`;
    expect(snap!.existing_json['retire_reason']).toBe('더 필요 없다');
    const pv = await previewReviveNeed(sql, { org_id: ORG, need_id: n!.id });
    expect(pv.links.map(l => [l.kind, l.name])).toEqual([['connector', 'meeting_count']]);
    expect((await reviveNeed(sql, { org_id: ORG, need_id: n!.id, reason: '다시 필요하다', actor: FOUNDER })).links).toHaveLength(1);
    const aud = await queryAudit(sql, { op: 'NEED_REVIVED' });
    expect(aud.map(a => (a.meta_json as { reason: string; links: unknown[] }).links.length)).toEqual([1]);
    expect((await describeNeeds(sql, ORG, { view: 'governance' })).map(x => x.need_id)).toEqual([n!.id]);
  });
});
