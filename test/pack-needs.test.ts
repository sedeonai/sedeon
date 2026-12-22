import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { previewPack, installPack } from '../src/pack-loader.ts';
import { applyPack, decidePackNeedForFixture } from '../src/pack-apply.ts';
import { describeNeeds, linkNeedImplementation, unlinkNeedImplementation, retireNeed, NeedError } from '../src/needs.ts';
import { installAdapterPackage, previewAdapterPackage } from '../src/adapter-loader.ts';
import { installConnectorPackage, previewConnectorPackage, resetInstalledConnectors } from '../src/connector-loader.ts';
import { clearToolProviders } from '../src/adapter-tools.ts';
import { unregisterConnector } from '../src/connectors.ts';
import { putCredential } from '../src/agent-credentials.ts';
import { recordResourceReads } from '../src/resource-reads.ts';
import { proposeMetric, bindMetricSource, ratifyMetric, refreshOrgMetrics } from '../src/okr.ts';
import { queryAudit } from '../src/perms.ts';
import { startServer } from '../src/server.ts';
import { issueToken, generateTestKeyPair } from '../src/auth.ts';
import { seedOrg } from './adversarial/_helpers.ts';

const ORG = 'org:pack-needs', OTHER = 'org:pack-needs-other';
const RESIDENT = 'agent:needs-resident', RESIDENT2 = 'agent:needs-resident2', FOUNDER = 'user:founder', OP = 'operator:needs';
const KEK = Buffer.alloc(32, 5);
const DAY = 86_400_000;
let PDIR = '', ADIR = '', CDIR = '';
const ENVS = ['SEDEON_PACK_PLUGINS_DIR', 'SEDEON_ADAPTER_PLUGINS_DIR', 'SEDEON_CONNECTOR_PLUGINS_DIR', 'SEDEON_KEK', 'SEDEON_READ_LOG', 'SEDEON_API_REQUIRE_TOKEN'];
const saved: Record<string, string | undefined> = {};
const io = [{ method: 'GET', host: 'api.example.test', path: '/v1/x' }];

beforeAll(() => {
  for (const k of ENVS) saved[k] = process.env[k];
  PDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-needs-pack-'));
  ADIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-needs-ad-'));
  CDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-needs-co-'));
  process.env['SEDEON_PACK_PLUGINS_DIR'] = PDIR; process.env['SEDEON_ADAPTER_PLUGINS_DIR'] = ADIR; process.env['SEDEON_CONNECTOR_PLUGINS_DIR'] = CDIR;
  process.env['SEDEON_KEK'] = KEK.toString('base64');
  delete process.env['SEDEON_READ_LOG'];
  const pm = { manifest_version: 1, kind: 'pack', package_id: 'community/acme/needs_ops', name: 'needs_ops', version: '1.0.0', license: { spdx: 'CC-BY-4.0' }, title: '예시',
    metric_categories: [], metrics: [], kr_templates: [], role_patterns: [],
    needs: [
      { id: 'n1', statement: '외부 작업 추적 시스템에서 항목을 읽는다', rationale: '왜 필요한가', direction: 'acquired',
        examples: [{ kind: 'adapter', name: 'tracker', origin_tier: 'community', where: '발행자의 저장소' }, { kind: 'adapter', name: 'absent_one', origin_tier: 'official', where: '어딘가' }] },
      { id: 'n2', statement: '바깥 수치를 관측한다', direction: 'acquired', examples: [] },
    ] };
  fs.mkdirSync(path.join(PDIR, 'needs')); fs.writeFileSync(path.join(PDIR, 'needs', 'manifest.json'), JSON.stringify(pm));
  fs.mkdirSync(path.join(ADIR, 'tracker'));
  fs.writeFileSync(path.join(ADIR, 'tracker', 'manifest.json'), JSON.stringify({ manifest_version: 1, kind: 'adapter', host_api: 1, name: 'tracker', version: '1.0.0',
    license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [], tools: [{ name: 'tracker.get', effect: 'read', description: 'reads items', requests: io }],
    data_processing: { receives: ['items'], purpose: 'x', sends_to: [], retention: 'none', deletion: 'n/a' } }));
  fs.writeFileSync(path.join(ADIR, 'tracker', 'index.ts'), `export const toolProvider = { provider: () => 'tracker', version: () => '1.0.0', async toolsFor() { return []; } };\n`);
  // An adapter whose name contains '_' — with a LIKE pattern '_' becomes a wildcard and would also count records of 'axb.'
  fs.mkdirSync(path.join(ADIR, 'a_b'));
  fs.writeFileSync(path.join(ADIR, 'a_b', 'manifest.json'), JSON.stringify({ manifest_version: 1, kind: 'adapter', host_api: 1, name: 'a_b', version: '1.0.0',
    license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [], tools: [{ name: 'a_b.get', effect: 'read', description: 'reads items', requests: io }],
    data_processing: { receives: ['items'], purpose: 'x', sends_to: [], retention: 'none', deletion: 'n/a' } }));
  fs.writeFileSync(path.join(ADIR, 'a_b', 'index.ts'), `export const toolProvider = { provider: () => 'a_b', version: () => '1.0.0', async toolsFor() { return []; } };\n`);
  fs.mkdirSync(path.join(CDIR, 'obsn'));
  fs.writeFileSync(path.join(CDIR, 'obsn', 'manifest.json'), JSON.stringify({ manifest_version: 1, kind: 'connector', host_api: 1, name: 'obsn', version: '1.0.0', license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [] }));
  fs.writeFileSync(path.join(CDIR, 'obsn', 'index.ts'), `export const connector = { kind: 'obsn', version: () => '1.0.0', evaluate: async () => (globalThis.__obsnFail ? null : 3) };\n`);
});
afterAll(async () => {
  clearToolProviders(); unregisterConnector('obsn'); resetInstalledConnectors();
  for (const k of ENVS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  for (const d of [PDIR, ADIR, CDIR]) fs.rmSync(d, { recursive: true, force: true });
  await closeTestDb();
});
beforeEach(() => { clearToolProviders(); unregisterConnector('obsn'); resetInstalledConnectors(); delete process.env['SEDEON_READ_LOG']; });

const attest = { reason: '시험', authorized: true };
async function accepted(sql: DB): Promise<{ n1: string; n2: string }> {
  await seedOrg(sql, ORG, [RESIDENT, RESIDENT2, FOUNDER, OP]);
  await seedOrg(sql, OTHER, ['user:other']);
  const pv = await previewPack(sql, 'needs');
  await installPack(sql, { package: 'needs', expect_sha256: pv.install_request.expect_sha256, installed_by: 'operator:test' });
  await applyPack(sql, { org_id: ORG, name: 'needs_ops', path: 'adoption', applied_by: FOUNDER, applied_jti: 'jti-f' });
  for (const c of await sql<Array<{ id: string }>>`SELECT id FROM pack_candidates WHERE org_id = ${ORG} ORDER BY item_id`) {
    await decidePackNeedForFixture(sql, { candidate_id: c.id, decision: 'accept' });
  }
  const rows = await sql<Array<{ id: string; need_key: string }>>`SELECT id, need_key FROM org_needs WHERE org_id = ${ORG} ORDER BY need_key`;
  return { n1: rows.find(r => r.need_key.endsWith('#n1'))!.id, n2: rows.find(r => r.need_key.endsWith('#n2'))!.id };
}
async function installTracker(sql: DB) {
  const pv = await previewAdapterPackage(sql, 'tracker');
  return installAdapterPackage(sql, { package: 'tracker', expect_sha256: pv.install_request.expect_sha256, installed_by: 'op', attestation: attest });
}
async function installObsn(sql: DB) {
  const pv = await previewConnectorPackage(sql, 'obsn');
  return installConnectorPackage(sql, { package: 'obsn', expect_sha256: pv.install_request.expect_sha256, installed_by: 'op', attestation: attest });
}
const cred = (sql: DB, agent_id: string, adapter = 'tracker') =>
  putCredential(sql, { org_id: ORG, agent_id, adapter, kind: 'raw_token', secret: 's', expires_at: now() + DAY, actor: 'op' }, KEK);
const impl = async (sql: DB, need_id: string, view: 'resident' | 'governance' | 'operator' = 'operator', viewer: string | null = null) =>
  (await describeNeeds(sql, ORG, { view, viewer_agent_id: viewer })).find(n => n.need_id === need_id)!;

describe('adapter — three states', () => {
  test('accepted only → none_chosen · no link or credential → not_provisioned · credential → unverified · reads before the link are not counted · later reads → secured · a lookup does not change last_used_at', async () => {
    const sql = await openTestDb();
    const { n1 } = await accepted(sql);
    expect(await impl(sql, n1)).toMatchObject({ implementation: 'none_chosen', implementations: [] });
    const ins = await installTracker(sql);
    await recordResourceReads(sql, { agent_id: RESIDENT, org_id: ORG, entries: [{ resource_id: 'tracker:item:0', via: 'content' }], site: 'tracker.get', t: now() - 60_000, extension_install_id: ins.install_id });   // before the link
    const { link_id } = await linkNeedImplementation(sql, { org_id: ORG, need_id: n1, kind: 'adapter', name: 'tracker', linked_by: OP });
    const st = async () => (await impl(sql, n1)).implementations.map(i => [i.name, i.installed, i.secured]);
    expect(await st()).toEqual([['tracker', 'installed', 'not_provisioned']]);
    const c = await cred(sql, RESIDENT);
    expect(await st()).toEqual([['tracker', 'installed', 'unverified']]);
    // A read without lineage (a path outside the extension) is not counted
    await recordResourceReads(sql, { agent_id: RESIDENT, org_id: ORG, entries: [{ resource_id: 'tracker:item:9', via: 'content' }], site: 'tracker.get', t: now() + 500 });
    expect(await st()).toEqual([['tracker', 'installed', 'unverified']]);
    await recordResourceReads(sql, { agent_id: RESIDENT, org_id: ORG, entries: [{ resource_id: 'tracker:item:1', via: 'content' }], site: 'tracker.get', t: now() + 1000, extension_install_id: ins.install_id });
    const full = (await impl(sql, n1)).implementations[0]!;
    expect(full).toMatchObject({ link_id, secured: 'secured', basis: 'adapter_reported_acquisition', residents_provisioned: 1, residents_with_evidence: 1, provisioned_residents: [RESIDENT], evidence_residents: [RESIDENT] });
    const lu = async () => (await sql<Array<{ last_used_at: string | null }>>`SELECT last_used_at FROM agent_credentials WHERE id = ${c.id}`)[0]!.last_used_at;
    const before = await lu();
    await describeNeeds(sql, ORG, { view: 'resident', viewer_agent_id: RESIDENT });
    await describeNeeds(sql, ORG, { view: 'operator' });
    expect(await lu()).toBe(before);
    process.env['SEDEON_READ_LOG'] = 'off';
    expect(await st()).toEqual([['tracker', 'installed', 'unknown']]);
  });
});

describe('tool names are compared by prefix only', () => {
  test("securing the name a_b does not count the records of axb", async () => {
    const sql = await openTestDb();
    const { n1 } = await accepted(sql);
    const pv = await previewAdapterPackage(sql, 'a_b');
    const ins = await installAdapterPackage(sql, { package: 'a_b', expect_sha256: pv.install_request.expect_sha256, installed_by: 'op', attestation: attest });
    await linkNeedImplementation(sql, { org_id: ORG, need_id: n1, kind: 'adapter', name: 'a_b', linked_by: OP });
    await cred(sql, RESIDENT, 'a_b');
    const st = async () => (await impl(sql, n1)).implementations.map(i => [i.name, i.secured]);
    await recordResourceReads(sql, { agent_id: RESIDENT, org_id: ORG, entries: [{ resource_id: 'axb:item:1', via: 'content' }], site: 'axb.get', t: now() + 1000, extension_install_id: ins.install_id });
    expect(await st()).toEqual([['a_b', 'unverified']]);
    await recordResourceReads(sql, { agent_id: RESIDENT, org_id: ORG, entries: [{ resource_id: 'a_b:item:1', via: 'content' }], site: 'a_b.get', t: now() + 2000, extension_install_id: ins.install_id });
    expect(await st()).toEqual([['a_b', 'secured']]);
  });
});

describe('implementation link = the install version that was linked', () => {
  const trackerManifest = (version: string, tools: Array<Record<string, unknown>>) => JSON.stringify({ manifest_version: 1, kind: 'adapter', host_api: 1, name: 'tracker', version,
    license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [], tools, data_processing: { receives: ['items'], purpose: 'x', sends_to: [], retention: 'none', deletion: 'n/a' } });
  const putTracker = (version: string, tools: Array<Record<string, unknown>>) => {
    fs.writeFileSync(path.join(ADIR, 'tracker', 'manifest.json'), trackerManifest(version, tools));
    fs.writeFileSync(path.join(ADIR, 'tracker', 'index.ts'), `export const toolProvider = { provider: () => 'tracker', version: () => '${version}', async toolsFor() { return []; } };\n`);
  };
  const GET = { name: 'tracker.get', effect: 'read', description: 'reads items', requests: io };
  const reinstall = async (sql: DB) => {
    const pv = await previewAdapterPackage(sql, 'tracker');
    const r = await installAdapterPackage(sql, { package: 'tracker', expect_sha256: pv.install_request.expect_sha256, installed_by: 'op', attestation: attest, approve_credential_transfer: true });
    return { pv, r };
  };

  test('real reinstall — the same declared surface keeps the link (audited) · a different surface gives install_changed (closed side · difference · preview warning) · evidence from an old version is not securing', async () => {
    const sql = await openTestDb();
    const { n1 } = await accepted(sql);
    const v1 = await installTracker(sql);
    await cred(sql, RESIDENT);
    await linkNeedImplementation(sql, { org_id: ORG, need_id: n1, kind: 'adapter', name: 'tracker', linked_by: OP });
    const read = (install_id: string, t: number) => recordResourceReads(sql, { agent_id: RESIDENT, org_id: ORG, entries: [{ resource_id: `tracker:item:${t}`, via: 'content' }], site: 'tracker.get', t, extension_install_id: install_id });
    const one = async () => (await impl(sql, n1)).implementations[0]!;
    try {
      await read(v1.install_id, now() + 1000);
      expect((await one()).secured).toBe('secured');
      putTracker('1.0.1', [{ ...GET, description: 'reads items (v1.0.1)' }]);
      const a = await reinstall(sql);
      expect(a.pv.need_links_recheck).toBe(0);
      expect(await one()).toMatchObject({ installed: 'installed', secured: 'unverified', linked_install_id: a.r.install_id });
      expect((await queryAudit(sql, { op: 'NEED_IMPLEMENTATION_FOLLOWED' })).map(x => (x.meta_json as { from_install_id: string; to_install_id: string })))
        .toEqual([expect.objectContaining({ from_install_id: v1.install_id, to_install_id: a.r.install_id })]);
      await read(a.r.install_id, now() + 2000);
      expect((await one()).secured).toBe('secured');
      putTracker('1.1.0', [GET, { name: 'tracker.list', effect: 'read', description: 'lists items', requests: io }]);
      const b = await reinstall(sql);
      expect(b.pv.need_links_recheck).toBe(1);
      expect(await one()).toMatchObject({ installed: 'install_changed', secured: 'install_changed', install_diff: { added: ['tracker.list'], removed: [], changed: [] } });
      await read(b.r.install_id, now() + 3000);
      expect((await one()).secured).toBe('install_changed');
      // Confirming again = release, then link again — only evidence from the new version after that is counted
      await unlinkNeedImplementation(sql, { org_id: ORG, link_id: (await one()).link_id, reason: '새 판 확인', actor: OP });
      await linkNeedImplementation(sql, { org_id: ORG, need_id: n1, kind: 'adapter', name: 'tracker', linked_by: OP, ts: now() + 3500 });
      expect((await one()).secured).toBe('unverified');
      await read(v1.install_id, now() + 4000);
      expect((await one()).secured).toBe('unverified');
      await read(b.r.install_id, now() + 5000);
      expect((await one()).secured).toBe('secured');
    } finally { putTracker('1.0.0', [GET]); }
  });

  test('connector — declared surface = description (excluding descriptor and version): if the same it follows the new version · if different install_changed (closed side · difference) · the preview shows only the number of affected links', async () => {
    const sql = await openTestDb();
    const { n2 } = await accepted(sql);
    const v1 = await installObsn(sql);
    await linkNeedImplementation(sql, { org_id: ORG, need_id: n2, kind: 'connector', name: 'obsn', linked_by: OP });
    const one = async () => (await impl(sql, n2)).implementations[0]!;
    const putObsn = (version: string, extra = '') => {
      fs.writeFileSync(path.join(CDIR, 'obsn', 'manifest.json'), JSON.stringify({ manifest_version: 1, kind: 'connector', host_api: 1, name: 'obsn', version, license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [] }));
      fs.writeFileSync(path.join(CDIR, 'obsn', 'index.ts'), `export const connector = { kind: 'obsn', version: () => '${version}',${extra} evaluate: async () => (globalThis.__obsnFail ? null : 3) };\n`);
    };
    const reinstall = async () => {
      const pv = await previewConnectorPackage(sql, 'obsn');
      const r = await installConnectorPackage(sql, { package: 'obsn', expect_sha256: pv.install_request.expect_sha256, installed_by: 'op', attestation: attest });
      return { pv, r };
    };
    try {
      putObsn('1.0.1');
      const a = await reinstall();
      expect(a.pv).toMatchObject({ need_links_recheck: null, need_links_bound: 1 });
      expect(await one()).toMatchObject({ installed: 'installed', linked_install_id: a.r.install_id });
      expect((await queryAudit(sql, { op: 'NEED_IMPLEMENTATION_FOLLOWED' })).map(x => (x.meta_json as { from_install_id: string }).from_install_id)).toEqual([v1.install_id]);
      putObsn('1.1.0', ' freshnessMs: () => 60000,');
      const b = await reinstall();
      expect(await one()).toMatchObject({ installed: 'install_changed', secured: 'install_changed', linked_install_id: a.r.install_id, install_diff: { added: [], removed: [], changed: ['freshness_ms'] } });
      expect(b.r.install_id).not.toBe(a.r.install_id);
    } finally { putObsn('1.0.0'); }
  });

  test('connector — an observation failure is failing regardless of lineage · a failed-observation row also keeps its lineage · observations of another version are not counted', async () => {
    const sql = await openTestDb();
    const { n2 } = await accepted(sql);
    const ins = await installObsn(sql);
    await linkNeedImplementation(sql, { org_id: ORG, need_id: n2, kind: 'connector', name: 'obsn', linked_by: OP });
    const id = await proposeMetric(sql, { org_id: ORG, name: 'obsn_metric', unit: '', description: 'd', proposed_by: RESIDENT });
    await bindMetricSource(sql, { org_id: ORG, name: 'obsn_metric', source_kind: 'obsn' });
    await ratifyMetric(sql, id, FOUNDER);
    const st = async () => (await impl(sql, n2)).implementations.map(i => i.secured);
    await refreshOrgMetrics(sql, ORG, now() + 1000);
    expect(await st()).toEqual(['secured']);
    // A failed observation without lineage (a record from before this column · a path that does not know the version) is also failing — no lineage condition is applied to failures
    await sql`INSERT INTO metric_observations (id, metric_id, org_id, value, observed_at, source, status, extension_install_id)
              VALUES ('OBS-NULL-1', ${id}, ${ORG}, NULL, ${now() + 2000}, 'source:obsn', 'not_observed', NULL)`;
    expect(await st()).toEqual(['failing']);
    await sql`INSERT INTO metric_observations (id, metric_id, org_id, value, observed_at, source, status, extension_install_id)
              VALUES ('OBS-OTHER-1', ${id}, ${ORG}, 7, ${now() + 3000}, 'source:obsn', 'observed', 'SOME_OTHER_INSTALL')`;
    expect(await st()).toEqual(['failing']);
    (globalThis as { __obsnFail?: boolean }).__obsnFail = true;
    try { await refreshOrgMetrics(sql, ORG, now() + 3500); } finally { delete (globalThis as { __obsnFail?: boolean }).__obsnFail; }
    const [fail] = await sql<Array<{ status: string; extension_install_id: string | null }>>`SELECT status, extension_install_id FROM metric_observations WHERE metric_id = ${id} ORDER BY observed_at DESC LIMIT 1`;
    expect(fail).toEqual({ status: 'not_observed', extension_install_id: ins.install_id });
    expect(await st()).toEqual(['failing']);
    await refreshOrgMetrics(sql, ORG, now() + 4000);
    expect(await st()).toEqual(['secured']);
  });
});

describe('connector', () => {
  test('not_bound → awaiting_ratification → unverified → secured · not_observed is failing', async () => {
    const sql = await openTestDb();
    const { n2 } = await accepted(sql);
    await installObsn(sql);
    await linkNeedImplementation(sql, { org_id: ORG, need_id: n2, kind: 'connector', name: 'obsn', linked_by: OP });
    const st = async () => (await impl(sql, n2)).implementations.map(i => i.secured);
    expect(await st()).toEqual(['not_bound']);
    const id = await proposeMetric(sql, { org_id: ORG, name: 'obsn_metric', unit: '', description: 'd', proposed_by: RESIDENT });
    expect(await bindMetricSource(sql, { org_id: ORG, name: 'obsn_metric', source_kind: 'obsn' })).toBe(true);
    expect(await st()).toEqual(['awaiting_ratification']);
    expect(await ratifyMetric(sql, id, FOUNDER)).toBe(true);
    expect(await st()).toEqual(['unverified']);
    await refreshOrgMetrics(sql, ORG, now() + 1000);
    expect(await st()).toEqual(['secured']);
    (globalThis as { __obsnFail?: boolean }).__obsnFail = true;
    try { await refreshOrgMetrics(sql, ORG, now() + 2000); } finally { delete (globalThis as { __obsnFail?: boolean }).__obsnFail; }
    expect(await st()).toEqual(['failing']);
  });
});

describe('link rules · view', () => {
  test('installed ones only · organization boundary · duplicate link · release and retire reasons · audit (org) · install_changed when the linked version is not the current one', async () => {
    const sql = await openTestDb();
    const { n1 } = await accepted(sql);
    const reason = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return e instanceof NeedError ? e.reason : `error: ${(e as Error).message}`; } };
    expect(await reason(linkNeedImplementation(sql, { org_id: ORG, need_id: n1, kind: 'adapter', name: 'tracker', linked_by: OP }))).toBe('not_installed');
    await installTracker(sql);
    expect(await reason(linkNeedImplementation(sql, { org_id: OTHER, need_id: n1, kind: 'adapter', name: 'tracker', linked_by: OP }))).toBe('not_found');
    expect(await reason(linkNeedImplementation(sql, { org_id: ORG, need_id: n1, kind: 'plugin', name: 'tracker', linked_by: OP }))).toBe('invalid_kind');
    const { link_id } = await linkNeedImplementation(sql, { org_id: ORG, need_id: n1, kind: 'adapter', name: 'tracker', linked_by: OP });
    expect(await reason(linkNeedImplementation(sql, { org_id: ORG, need_id: n1, kind: 'adapter', name: 'tracker', linked_by: OP }))).toBe('already_linked');
    const aud = await sql<Array<{ org_id: string; target_id: string }>>`SELECT org_id, target_id FROM audit_log WHERE op = 'NEED_IMPLEMENTATION_LINKED'`;
    expect([...aud]).toEqual([{ org_id: ORG, target_id: n1 }]);
    await sql`UPDATE org_need_implementations SET install_id = 'NOT_THE_CURRENT_INSTALL' WHERE id = ${link_id}`;   // imitates the version changing after the link (a real reinstall is covered by the reinstall test)
    expect((await impl(sql, n1)).implementations[0]).toMatchObject({ installed: 'install_changed', secured: 'install_changed' });
    expect(await reason(unlinkNeedImplementation(sql, { org_id: ORG, link_id, reason: ' ', actor: OP }))).toBe('reason_required');
    expect(await unlinkNeedImplementation(sql, { org_id: ORG, link_id, reason: '다른 것으로', actor: OP })).toEqual({ need_id: n1, kind: 'adapter' });
    expect((await impl(sql, n1)).implementation).toBe('none_chosen');
    expect((await sql`SELECT count(*)::int AS n FROM org_need_implementations WHERE id = ${link_id}`)[0]!.n).toBe(1);
    expect(await reason(retireNeed(sql, { org_id: ORG, need_id: n1, reason: '', actor: FOUNDER }))).toBe('reason_required');
    expect(await retireNeed(sql, { org_id: ORG, need_id: n1, reason: '이 조직엔 필요 없다', actor: FOUNDER })).toBe(true);
    expect((await describeNeeds(sql, ORG)).map(n => n.need_id)).not.toContain(n1);
    expect((await queryAudit(sql, { op: 'NEED_RETIRED' })).length).toBe(1);
  });

  test('view — a resident gets no examples, rationale or other residents\' ids · governance gets examples (the pack\'s claim) and whether installed · the operator gets per-resident detail', async () => {
    const sql = await openTestDb();
    const { n1 } = await accepted(sql);
    await installTracker(sql);
    await linkNeedImplementation(sql, { org_id: ORG, need_id: n1, kind: 'adapter', name: 'tracker', linked_by: OP });
    await cred(sql, RESIDENT2);
    const resident = await impl(sql, n1, 'resident', RESIDENT);
    expect(Object.keys(resident).sort()).toEqual(['direction', 'implementation', 'implementations', 'need_id', 'origin', 'statement']);
    expect(resident.origin).toEqual({ package_id: 'community/acme/needs_ops', item_id: 'n1' });
    expect(Object.keys(resident.implementations[0]!).sort()).toEqual(['basis', 'installed', 'kind', 'last_evidence_at', 'link_id', 'linked_at', 'me_provisioned', 'name', 'residents_provisioned', 'residents_with_evidence', 'secured']);
    expect(resident.implementations[0]).toMatchObject({ me_provisioned: false, residents_provisioned: 1 });
    expect(JSON.stringify(resident)).not.toContain(RESIDENT2);
    const gov = await impl(sql, n1, 'governance');
    expect(gov.examples).toEqual([
      { claim: { kind: 'adapter', name: 'tracker', origin_tier: 'community', where: '발행자의 저장소' }, installed_here: true },
      { claim: { kind: 'adapter', name: 'absent_one', origin_tier: 'official', where: '어딘가' }, installed_here: false },
    ]);
    expect(gov).toMatchObject({ rationale: '왜 필요한가', accepted_by: 'system:fixture' });
    expect(JSON.stringify(gov)).not.toContain(RESIDENT2);
    expect((await impl(sql, n1, 'operator')).implementations[0]).toMatchObject({ provisioned_residents: [RESIDENT2], evidence_residents: [] });
  });

  test('REST — views by capability · a link needs the install capability of its kind · retire needs strict okr:write · organization from the token', async () => {
    const sql = await openTestDb();
    const { n1 } = await accepted(sql);
    await installTracker(sql);
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port: 0 });   // the OS picks a free port — a random one can collide with a port in use
    const port = handle.server.port;
    try {
      const tok = async (sub: string, caps: string[], org = ORG) => (await issueToken(sql, { sub, caps, privateKey, org })).token;
      const call = async (method: string, p: string, t: string, body?: unknown) => {
        const r = await fetch(`http://localhost:${port}${p}`, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: r.status, json: await r.json() as Record<string, any> };
      };
      const residentT = await tok(RESIDENT, ['memory:read']), founderT = await tok(FOUNDER, ['okr:write']), opT = await tok(OP, ['adapter:install']), connOpT = await tok(OP, ['connector:install']);
      const otherOpT = await tok('user:other', ['adapter:install'], OTHER);
      expect((await call('GET', '/api/needs', residentT)).json['view']).toBe('resident');
      expect((await call('GET', '/api/needs', founderT)).json['view']).toBe('governance');
      expect((await call('GET', '/api/needs', opT)).json['view']).toBe('operator');
      expect((await call('GET', '/api/needs?view=resident', opT)).json['view']).toBe('resident');
      expect((await call('POST', `/api/needs/${n1}/implementations`, residentT, { kind: 'adapter', name: 'tracker' })).status).toBe(403);
      expect((await call('POST', `/api/needs/${n1}/implementations`, founderT, { kind: 'adapter', name: 'tracker' })).status).toBe(403);
      expect((await call('POST', `/api/needs/${n1}/implementations`, connOpT, { kind: 'adapter', name: 'tracker' })).status).toBe(403);
      // D15: a missing or unknown kind is a 400 for every installer, not a 403 from falling back to adapter:install.
      expect((await call('POST', `/api/needs/${n1}/implementations`, connOpT, { name: 'tracker' })).status).toBe(400);
      expect((await call('POST', `/api/needs/${n1}/implementations`, opT, { kind: 'plugin', name: 'tracker' })).status).toBe(400);
      expect((await call('POST', `/api/needs/${n1}/implementations`, otherOpT, { kind: 'adapter', name: 'tracker' })).status).toBe(404);
      const ln = await call('POST', `/api/needs/${n1}/implementations`, opT, { kind: 'adapter', name: 'tracker' });
      expect(ln.status).toBe(200);
      expect((await call('POST', `/api/needs/${n1}/implementations`, opT, { kind: 'adapter', name: 'tracker' })).status).toBe(409);
      expect((await call('POST', `/api/needs/implementations/${ln.json['link_id']}/unlink`, connOpT, { reason: 'x' })).status).toBe(403);
      expect((await call('POST', `/api/needs/implementations/${ln.json['link_id']}/unlink`, opT, {})).status).toBe(400);
      expect((await call('POST', `/api/needs/implementations/${ln.json['link_id']}/unlink`, opT, { reason: '다른 것으로' })).status).toBe(200);
      expect((await call('POST', `/api/needs/${n1}/retire`, residentT, { reason: 'x' })).status).toBe(403);
      expect((await call('POST', `/api/needs/${n1}/retire`, await tok('operator:admin', ['admin:*']), { reason: 'x' })).status).toBe(403);
      const { buildMcpServer } = await import('../src/mcp-server.ts');
      const relink = await call('POST', `/api/needs/${n1}/implementations`, opT, { kind: 'adapter', name: 'tracker' });
      expect(relink.status).toBe(200);
      const tools = (s: unknown) => (s as { _registeredTools: Record<string, { handler?: Function; callback?: Function }> })._registeredTools;
      const run = async (s: unknown) => ((await ((tools(s)['org.needs']!.handler ?? tools(s)['org.needs']!.callback!) as Function)({}, {})) as { content: Array<{ text: string }> }).content[0]!.text;
      const direct = await run(await buildMcpServer({ sql, apiToken: residentT, userId: ORG, publicKey }));
      const viaApi = await run(await buildMcpServer({ apiUrl: `http://localhost:${port}`, apiToken: residentT, userId: ORG }));
      expect(JSON.parse(direct).length).toBe(2);
      expect(direct).toContain('"tracker"');
      expect(viaApi).toBe(direct);
      // An MCP started with an operator token also gives the resident view — it is lowered with ?view=resident so the server does not choose the operator view by capability
      await cred(sql, RESIDENT2);
      const opMcpT = await tok(OP, ['memory:read', 'adapter:install']);
      const asOp = await run(await buildMcpServer({ apiUrl: `http://localhost:${port}`, apiToken: opMcpT, userId: ORG }));
      expect(asOp).not.toContain('provisioned_residents');
      expect(asOp).not.toContain(RESIDENT2);
      expect((await call('POST', `/api/needs/${n1}/retire`, founderT, { reason: '필요 없다' })).status).toBe(200);
    } finally { await handle.stop(); }
  }, 30_000);
});

describe('PRE-1 · CLI', () => {
  test('preamble — with an accepted need there is a one-line pointer (no instruction) · without one there is no section (an organization without packs is unchanged) · it disappears on retire', async () => {
    const sql = await openTestDb();
    const { getOrgPreamble } = await import('../src/org.ts');
    await seedOrg(sql, OTHER, ['user:other']);
    expect(await getOrgPreamble(sql, OTHER)).not.toContain('## Accepted Needs');
    const { n1, n2 } = await accepted(sql);
    const pre = await getOrgPreamble(sql, ORG);
    const block = pre.slice(pre.indexOf('## Accepted Needs'), pre.indexOf('\n\n', pre.indexOf('## Accepted Needs')) + 1 || undefined).trim();
    expect(block).toBe('## Accepted Needs (2)\nThis organization has accepted 2 needed capabilities — accepting one is not having it. Choosing an implementation and actually getting it: org.needs');
    await retireNeed(sql, { org_id: ORG, need_id: n1, reason: 'x', actor: FOUNDER });
    expect(await getOrgPreamble(sql, ORG)).toContain('## Accepted Needs (1)');
    await retireNeed(sql, { org_id: ORG, need_id: n2, reason: 'x', actor: FOUNDER });
    expect(await getOrgPreamble(sql, ORG)).not.toContain('## Accepted Needs');
  });

  test('CLI — views · a link needs strictly the install capability of its kind (not admin:*) · retire needs strict okr:write', async () => {
    const sql = await openTestDb();
    const { n1 } = await accepted(sql);
    await installTracker(sql);
    const kp = await generateTestKeyPair();
    const run = async (caps: string[], args: string[]) => {
      const token = (await issueToken(sql, { sub: OP, caps, privateKey: kp.privateKey, org: ORG })).token;
      const p = Bun.spawnSync({ cmd: [process.execPath, 'run', 'src/cli.ts', 'pack', ...args],
        cwd: process.cwd(), env: { ...process.env, SEDEON_AGENT_TOKEN: token, SEDEON_AUTH_PRIVATE_KEY_PEM: kp.privatePem, SEDEON_AUTH_PUBLIC_KEY_PEM: kp.publicPem, SEDEON_ADAPTER_PLUGINS_DIR: ADIR } });
      return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
    };
    const a = await run(['admin:*'], ['link', '--need', n1, '--kind', 'adapter', '--name', 'tracker']);
    expect([a.code, a.err.includes('needs cap adapter:install (strict')]).toEqual([2, true]);
    const b = await run(['adapter:install'], ['link', '--need', n1, '--kind', 'adapter', '--name', 'tracker']);
    expect(b.code, b.err).toBe(0);
    const v = await run(['adapter:install'], ['needs', '--view', 'resident']);
    expect(v.code, v.err).toBe(0);
    expect(JSON.parse(v.out).find((n: { need_id: string }) => n.need_id === n1).implementation).toBe('chosen');
    const r1 = await run(['admin:*'], ['retire-need', '--need', n1, '--reason', 'x']);
    expect([r1.code, r1.err.includes('needs cap okr:write (strict')]).toEqual([2, true]);
    const r2 = await run(['okr:write'], ['retire-need', '--need', n1, '--reason', '필요 없다']);
    expect(r2.code, r2.err).toBe(0);
  }, 60_000);
});
