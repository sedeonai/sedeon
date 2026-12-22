import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { previewPack, installPack, installPackForTest, setPackEnabled, listPacks, ExtensionRefused } from '../src/pack-loader.ts';
import { queryAudit } from '../src/perms.ts';
import { startServer } from '../src/server.ts';
import { issueToken, generateTestKeyPair } from '../src/auth.ts';
import { seedOrg } from './adversarial/_helpers.ts';

let ROOT = '';
const ORG = 'org:pack-install';
const saved: Record<string, string | undefined> = {};
const ENVS = ['SEDEON_PACK_PLUGINS_DIR', 'SEDEON_API_REQUIRE_TOKEN'];
const manifest = (over: Record<string, unknown> = {}) => ({
  manifest_version: 1, kind: 'pack', name: 'example_ops', version: '1.0.0', license: { spdx: 'CC-BY-4.0' }, title: '예시',
  metric_categories: [{ id: 'Outcome' }],
  metrics: [{ id: 'm1', name: 'decisions_closed', unit: ' decisions', category: 'Outcome', source_kind: 'meeting_count', source_config: { outcome: 'decided' } }],
  kr_templates: [{ id: 't1', description: '결정 마감을 늘린다', metric: 'm1', kr_type: 'aspirational' }],
  needs: [], role_patterns: [], ...over,
});
function put(dir: string, m: unknown): string {
  const d = path.join(ROOT, dir);
  fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify(m, null, 2));
  return dir;
}
const rows = async (sql: DB, t: string): Promise<number> => (await sql.unsafe(`SELECT count(*)::int AS n FROM ${t}`))[0]!['n'] as number;
const attest = { reason: '운영자가 직접 쓴 팩', authorized: true };
async function refusal(p: Promise<unknown>): Promise<string> {
  try { await p; return 'installed'; } catch (e) { return e instanceof ExtensionRefused ? `${e.reason}@${e.status}` : `error:${(e as Error).message}`; }
}

beforeAll(() => {
  for (const k of ENVS) saved[k] = process.env[k];
  ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-packs-'));
  process.env['SEDEON_PACK_PLUGINS_DIR'] = ROOT;
});
afterAll(async () => {
  for (const k of ENVS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(ROOT, { recursive: true, force: true });
  await closeTestDb();
});
beforeEach(async () => { await openTestDb(); });

describe('pack install', () => {
  test('the preview writes nothing · install request values and the fixed wording', async () => {
    const sql = await openTestDb();
    put('ops', manifest());
    const p = await previewPack(sql, 'ops');
    expect(p.admission).toEqual({ admitted: true });
    expect(p.identity).toEqual({ name: 'example_ops', package_id: 'local/example_ops', version: '1.0.0' });
    expect(p.provenance).toMatchObject({ origin_tier: 'local', origin_basis: 'operator_attested', publisher: null, signature: { status: 'none' } });
    expect(p.layers).toEqual({ metric_categories: 1, metrics: 1, kr_templates: 1, needs: 0, role_patterns: 0 });
    expect(p.install_request).toEqual({ expect_sha256: p.provenance!.content_sha256, needs_attestation: true });
    expect(p.meaning).toHaveLength(3);
    for (const t of ['extension_installs', 'pack_packages', 'audit_log']) expect(await rows(sql, t), t).toBe(0);
  });

  test('local only through an operator statement — no reason or no authorization is refused and an audit record remains', async () => {
    const sql = await openTestDb();
    put('ops', manifest());
    const { install_request } = await previewPack(sql, 'ops');
    const base = { package: 'ops', expect_sha256: install_request.expect_sha256, installed_by: 'operator:test', installed_jti: 'j-1' };
    expect(await refusal(installPack(sql, base))).toBe('operator_not_authorized@400');
    expect(await refusal(installPack(sql, { ...base, attestation: { ...attest, authorized: false } }))).toBe('operator_not_authorized@400');
    const ok = await installPack(sql, { ...base, attestation: attest });
    expect(ok).toMatchObject({ name: 'example_ops', version: '1.0.0', package_id: 'local/example_ops', origin_tier: 'local', origin_basis: 'operator_attested', unchanged: false });
    const [row] = await sql`SELECT reason, installed_by, installed_jti, conformance_status, isolation_status, entry FROM extension_installs WHERE id = ${ok.install_id}`;
    expect(row).toEqual({ reason: '운영자가 직접 쓴 팩', installed_by: 'operator:test', installed_jti: 'j-1', conformance_status: 'passed', isolation_status: null, entry: null });
    expect((await queryAudit(sql, { op: 'EXTENSION_INSTALL_REFUSED' })).map(a => (a.meta_json as { reason: string }).reason)).toEqual(['operator_not_authorized']);
    expect((await queryAudit(sql, { op: 'PACK_INSTALLED' })).map(a => a.target_id)).toEqual(['example_ops']);
  });

  test('byte binding — bytes that changed after the preview give 409', async () => {
    const sql = await openTestDb();
    put('ops', manifest());
    const { install_request } = await previewPack(sql, 'ops');
    put('ops', manifest({ title: '바뀐 제목' }));
    expect(await refusal(installPack(sql, { package: 'ops', expect_sha256: install_request.expect_sha256, installed_by: 'operator:test', attestation: attest }))).toBe('content_changed@409');
    const [a] = await queryAudit(sql, { op: 'EXTENSION_INSTALL_REFUSED' });
    expect(a!.meta_json).toMatchObject({ reason: 'content_changed', expected_sha256: install_request.expect_sha256 });
    expect((a!.meta_json as { observed_sha256: string }).observed_sha256).not.toBe(install_request.expect_sha256);
  });

  test('tier — community is publisher_claimed · official only when the pinned hash matches', async () => {
    const sql = await openTestDb();
    put('com', manifest({ package_id: 'community/acme/example_ops' }));
    const c = await previewPack(sql, 'com');
    expect(c.install_request.needs_attestation).toBe(false);
    expect(await installPack(sql, { package: 'com', expect_sha256: c.install_request.expect_sha256, installed_by: 'operator:test' }))
      .toMatchObject({ origin_tier: 'community', origin_basis: 'publisher_claimed', package_id: 'community/acme/example_ops' });
    put('off', manifest({ name: 'official_ops', package_id: 'official/official_ops' }));
    const o = await previewPack(sql, 'off');
    expect(o.admission).toMatchObject({ admitted: false, reason: 'official_unverified' });   // the product\'s pinned hash set is empty
    const req = { package: 'off', expect_sha256: o.install_request.expect_sha256, installed_by: 'operator:test' };
    expect(await refusal(installPack(sql, req))).toBe('official_unverified@400');
    expect(await installPackForTest(sql, req, [o.install_request.expect_sha256])).toMatchObject({ origin_tier: 'official', origin_basis: 'product_pinned_hash' });
  });

  test('a pack with forbidden keys is refused at the install judgement · the same refusal is audited once per hour', async () => {
    const sql = await openTestDb();
    put('bad', manifest({ role_patterns: [{ id: 'r1', title: 't', description: 'd', caps: ['okr:write'] }] }));
    const p = await previewPack(sql, 'bad');
    expect(p.admission).toMatchObject({ admitted: false, reason: 'manifest_invalid' });
    const req = { package: 'bad', expect_sha256: p.install_request.expect_sha256, installed_by: 'operator:test', attestation: attest };
    expect(await refusal(installPack(sql, req))).toBe('manifest_invalid@400');
    expect(await refusal(installPack(sql, req))).toBe('manifest_invalid@400');
    expect(await queryAudit(sql, { op: 'EXTENSION_INSTALL_REFUSED' })).toHaveLength(1);
    expect(await rows(sql, 'extension_installs')).toBe(0);
  });

  test('reinstall · version reuse · enable/disable · list', async () => {
    const sql = await openTestDb();
    put('ops', manifest());
    const h1 = (await previewPack(sql, 'ops')).install_request.expect_sha256;
    const a = await installPack(sql, { package: 'ops', expect_sha256: h1, installed_by: 'operator:test', attestation: attest });
    expect(await installPack(sql, { package: 'ops', expect_sha256: h1, installed_by: 'operator:test', attestation: attest })).toMatchObject({ install_id: a.install_id, unchanged: true });
    put('ops', manifest({ title: '같은 판, 다른 바이트' }));
    const h2 = (await previewPack(sql, 'ops')).install_request.expect_sha256;
    expect(await refusal(installPack(sql, { package: 'ops', expect_sha256: h2, installed_by: 'operator:test', attestation: attest }))).toBe('version_reused@400');
    expect(await setPackEnabled(sql, 'example_ops', false, 'operator:test')).toBe(true);
    expect((await listPacks(sql)).map(p => [p.name, p.enabled, p.install.id])).toEqual([['example_ops', false, a.install_id]]);
    expect(await setPackEnabled(sql, 'nope', true, 'operator:test')).toBe(false);
  });
});

describe('⑦ REST', () => {
  test('only pack:install installs and toggles · list and preview also work with a founder governance capability · a resident capability gets 403 · admin:* and open mode cannot make a local statement', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['agent:resident', 'user:founder', 'operator:pack', 'operator:admin']);
    put('ops', manifest());
    const { privateKey, publicKey } = await generateTestKeyPair();
    const tok = async (sub: string, caps: string[]): Promise<string> => (await issueToken(sql, { sub, caps, privateKey, org: ORG })).token;
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port: 0 });   // the OS picks a free port — a random one can collide with a port in use
    const port = handle.server.port;
    const call = async (method: string, p: string, token: string | null, body?: unknown, base = `http://localhost:${port}`): Promise<{ status: number; json: Record<string, unknown> }> => {
      const res = await fetch(`${base}${p}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, json: await res.json() as Record<string, unknown> };
    };
    try {
      const resident = await tok('agent:resident', ['memory:read', 'memory:write']);
      const founder = await tok('user:founder', ['mission:write', 'okr:write']);
      const op = await tok('operator:pack', ['pack:install']);
      const admin = await tok('operator:admin', ['admin:*']);
      expect((await call('GET', '/api/packs', resident)).status).toBe(403);
      expect((await call('POST', '/api/packs/preview', resident, { package: 'ops' })).status).toBe(403);
      expect((await call('GET', '/api/packs', founder)).status).toBe(200);
      const pv = await call('POST', '/api/packs/preview', founder, { package: 'ops' });
      expect(pv.status).toBe(200);
      const sha = (pv.json['install_request'] as { expect_sha256: string }).expect_sha256;
      const body = { package: 'ops', expect_sha256: sha, reason: '운영자가 직접 쓴 팩' };
      expect((await call('POST', '/api/packs', founder, body)).status).toBe(403);
      expect(await call('POST', '/api/packs', admin, body)).toEqual({ status: 400, json: expect.objectContaining({ reason: 'operator_not_authorized' }) });
      const ok = await call('POST', '/api/packs', op, body);
      expect(ok.status).toBe(200);
      expect(ok.json).toMatchObject({ name: 'example_ops', origin_tier: 'local', origin_basis: 'operator_attested' });
      const [row] = await sql`SELECT installed_by, installed_jti FROM extension_installs WHERE id = ${ok.json['install_id'] as string}`;
      expect(row!.installed_by).toBe('operator:pack');
      expect(typeof row!.installed_jti).toBe('string');
      expect((await call('POST', '/api/packs/example_ops/disable', founder)).status).toBe(403);
      expect(await call('POST', '/api/packs/example_ops/disable', op)).toEqual({ status: 200, json: { ok: true, name: 'example_ops', enabled: false } });
    } finally { await handle.stop(); }
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'off';
    const open = await startServer({ sql, publicKey, port: 0 });   // the OS picks a free port — a random one can collide with a port in use
    const port2 = open.server.port;
    try {
      put('ops2', manifest({ name: 'other_ops' }));
      const pv = await call('POST', '/api/packs/preview', null, { package: 'ops2' }, `http://localhost:${port2}`);
      const sha = (pv.json['install_request'] as { expect_sha256: string }).expect_sha256;
      expect(await call('POST', '/api/packs', null, { package: 'ops2', expect_sha256: sha, reason: 'x' }, `http://localhost:${port2}`))
        .toEqual({ status: 400, json: expect.objectContaining({ reason: 'operator_not_authorized' }) });
    } finally { await open.stop(); }
  }, 30_000);
});

describe('⑧ CLI', () => {
  test('strict capability — admin:* does not pass · pack:install installs', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['operator:admin', 'operator:pack']);
    put('ops', manifest());
    const sha = (await previewPack(sql, 'ops')).install_request.expect_sha256;
    const kp = await generateTestKeyPair();
    const run = async (caps: string[]) => {
      const token = (await issueToken(sql, { sub: caps.includes('admin:*') ? 'operator:admin' : 'operator:pack', caps, privateKey: kp.privateKey, org: ORG })).token;
      const p = Bun.spawnSync({ cmd: [process.execPath, 'run', 'src/cli.ts', 'pack', 'install', '--package', 'ops', '--sha256', sha, '--reason', '운영자가 직접 쓴 팩'],
        cwd: process.cwd(), env: { ...process.env, SEDEON_AGENT_TOKEN: token, SEDEON_AUTH_PRIVATE_KEY_PEM: kp.privatePem, SEDEON_AUTH_PUBLIC_KEY_PEM: kp.publicPem } });
      return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
    };
    const a = await run(['admin:*']);
    expect(a.code).toBe(2);
    expect(a.err).toContain('needs cap pack:install (strict');
    const b = await run(['pack:install']);
    expect(b.code, b.err).toBe(0);
    expect(JSON.parse(b.out.trim().split('\n').pop()!)).toMatchObject({ name: 'example_ops', origin_basis: 'operator_attested' });
  }, 30_000);
});
