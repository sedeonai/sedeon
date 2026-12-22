// Install accepts only packages in the plugins directory — path escapes, URLs and reserved kinds are refused before import.
import { test, expect, describe, afterAll, beforeEach, beforeAll } from 'bun:test';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { installConnectorPackage, previewConnectorPackage, setConnectorEnabled, listConnectorPackages, loadEnabledConnectorPackages, reloadConnectorPackage, describeConnectors } from '../src/connector-loader.ts';
import { ExtensionRefused } from '../src/extension-installs.ts';
import { getConnector, connectorVersion, unregisterConnector, makeConnectorRuntime, registerConnector, reservedConnectorKinds, connectorCapability, evidenceCeiling } from '../src/connectors.ts';
import { githubConnector } from '../src/adapters/github.ts';
import { queryAudit } from '../src/perms.ts';

const FIXDIR = path.resolve(process.cwd(), 'test/fixtures/connector-plugins');
const RELOADABLE = path.join(FIXDIR, 'reloadable');
const connectorPkg = (dir: string, name: string, version: string, code: string): string => {
  const d = path.join(FIXDIR, dir);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'manifest.json'), JSON.stringify({ manifest_version: 1, kind: 'connector', host_api: 1, name, version, license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [] }));
  fs.writeFileSync(path.join(d, 'index.ts'), code);
  return dir;
};
const reloadablePlugin = (v: string, val: number) => `export const connector = { kind: 'reloadable', version: () => '${v}', evaluate: async () => ${val} };\n`;
const attest = { reason: '운영자가 직접 둔 커넥터', authorized: true };
async function installLocal(sql: Awaited<ReturnType<typeof openTestDb>>, dir: string) {
  const pv = await previewConnectorPackage(sql, dir);
  return installConnectorPackage(sql, { package: dir, expect_sha256: pv.install_request.expect_sha256, installed_by: 'op', attestation: attest });
}
async function refusal(p: Promise<unknown>): Promise<string> {
  try { await p; return 'installed'; } catch (e) { return e instanceof ExtensionRefused ? `${e.reason}: ${e.message}` : `error: ${(e as Error).message}`; }
}
const imported = (): string[] => ((globalThis as { __connectorImports?: string[] }).__connectorImports ?? []);
const marked = (tag: string, code: string): string => `globalThis.__connectorImports = (globalThis.__connectorImports || []).concat([${JSON.stringify(tag)}]);\n${code}`;
beforeAll(() => { process.env['SEDEON_CONNECTOR_PLUGINS_DIR'] = FIXDIR; });
afterAll(async () => { await closeTestDb(); unregisterConnector('hello'); unregisterConnector('reloadable'); fs.rmSync(RELOADABLE, { recursive: true, force: true }); });

describe('Connector Runtime Loader', () => {
  beforeEach(async () => { await openTestDb(); unregisterConnector('hello'); });

  test('install — loads and registers the plugins module, upserts connector_packages, writes audit and version', async () => {
    const sql = await openTestDb();
    const r = await installLocal(sql, 'hello');
    expect(r).toMatchObject({ kind: 'hello', version: 'v1', origin_tier: 'local', origin_basis: 'operator_attested', unchanged: false });
    const [ins] = await sql`SELECT descriptor FROM extension_installs WHERE id = ${r.install_id}`;
    expect(ins!.descriptor).toEqual({ config_keys: null, freshness_ms: null, evidence: null, version: 'v1' });
    const conn = getConnector('hello')!;
    expect(conn).toBeDefined();
    expect(await conn.evaluate(makeConnectorRuntime(sql, { org_id: 'o', config: {}, nowTs: 1 }))).toBe(42);
    expect(connectorVersion('hello')).toBe('v1');
    const pkgs = await listConnectorPackages(sql);
    expect(pkgs.find(p => p.kind === 'hello')?.enabled).toBe(true);
    expect((await queryAudit(sql, { op: 'CONNECTOR_INSTALLED' })).length).toBeGreaterThanOrEqual(1);
  });

  test('disable removes it from the registry, enable registers it again', async () => {
    const sql = await openTestDb();
    await installLocal(sql, 'hello');
    expect(getConnector('hello')).toBeDefined();
    expect(await setConnectorEnabled(sql, 'hello', false, 'op')).toBe(true);
    expect(getConnector('hello')).toBeUndefined();
    const [row] = await sql`SELECT enabled FROM connector_packages WHERE kind='hello'`;
    expect(row!.enabled).toBe(false);
    expect(await setConnectorEnabled(sql, 'hello', true, 'op')).toBe(true);
    expect(getConnector('hello')).toBeDefined();
    expect(await setConnectorEnabled(sql, 'nope', true, 'op')).toBe(false);
  });

  test('bootstrap loadEnabledConnectorPackages registers the enabled rows from the DB (DB-driven, not hardcoded)', async () => {
    const sql = await openTestDb();
    await installLocal(sql, 'hello');
    unregisterConnector('hello');
    expect(getConnector('hello')).toBeUndefined();
    const r = await loadEnabledConnectorPackages(sql);
    expect(r.loaded).toContain('hello');
    expect(getConnector('hello')).toBeDefined();
  });

  test('security — package name, old shape, link, identity mismatch', async () => {
    const sql = await openTestDb();
    const req = { expect_sha256: '0'.repeat(64), installed_by: 'op', attestation: attest };
    for (const m of ['../escape', '/etc', 'https://evil.com/x'])
      expect(await refusal(installConnectorPackage(sql, { package: m, ...req })), m).toMatch(/^package_path:/);
    expect(await refusal(installConnectorPackage(sql, { module: 'hello.ts' }))).toMatch(/^manifest_invalid: connector installs take a package directory now/);
    connectorPkg('linked', 'linked', '1.0.0', 'x');
    fs.rmSync(path.join(FIXDIR, 'linked', 'index.ts'));
    fs.symlinkSync(path.join(FIXDIR, 'hello', 'index.ts'), path.join(FIXDIR, 'linked', 'index.ts'));
    try { expect(await refusal(installLocal(sql, 'linked'))).toMatch(/^package_path: 'index.ts' is a symbolic link/); }
    finally { fs.rmSync(path.join(FIXDIR, 'linked'), { recursive: true, force: true }); }
    connectorPkg('mismatch', 'mism', '1.0.0', `export const connector = { kind: 'other', evaluate: async () => 1 };\n`);
    try { expect(await refusal(installLocal(sql, 'mismatch'))).toMatch(/^identity_mismatch: code exports kind 'other', manifest says 'mism'/); }
    finally { fs.rmSync(path.join(FIXDIR, 'mismatch'), { recursive: true, force: true }); }
    expect((await listConnectorPackages(sql)).length).toBe(0);
  });

  test('reload takes the recorded package\'s current bytes as the new version (bound to the bytes) — applied without restart, refused if the hash differs', async () => {
    const sql = await openTestDb();
    unregisterConnector('reloadable');
    connectorPkg('reloadable', 'reloadable', 'v1', reloadablePlugin('v1', 1));
    const rt = makeConnectorRuntime(sql, { org_id: 'o', config: {}, nowTs: 1 });
    const r1 = await installLocal(sql, 'reloadable');
    expect(r1.version).toBe('v1');
    expect(await getConnector('reloadable')!.evaluate(rt)).toBe(1);
    connectorPkg('reloadable', 'reloadable', 'v2', reloadablePlugin('v2', 2));
    expect(getConnector('reloadable')!.version!()).toBe('v1');
    expect(await refusal(reloadConnectorPackage(sql, 'reloadable', 'op', { expect_sha256: r1.content_sha256, attestation: attest }))).toMatch(/^content_changed:/);
    const pv = await previewConnectorPackage(sql, 'reloadable');
    const r2 = await reloadConnectorPackage(sql, 'reloadable', 'op', { expect_sha256: pv.install_request.expect_sha256, attestation: attest });
    expect(r2 && r2.version).toBe('v2');
    expect(getConnector('reloadable')!.version!()).toBe('v2');
    expect(await getConnector('reloadable')!.evaluate(rt)).toBe(2);
    const [row] = await sql`SELECT version FROM connector_packages WHERE kind='reloadable'`;
    expect(row!.version).toBe('v2');
    expect((await queryAudit(sql, { op: 'CONNECTOR_UPDATED' })).length).toBeGreaterThanOrEqual(1);
    expect(await reloadConnectorPackage(sql, 'nope', 'op', { expect_sha256: 'x' })).toBe(false);
  });
});

// An installed package must not declare a built-in kind — the grade is looked up by kind name, so it would inherit the built-in grade, and disabling it would remove the built-in of the same name.
// The reserved list is derived from the boot registration of a fresh process.
describe('built-in kinds cannot be used by an installed package', () => {
  const FIX = FIXDIR;
  const written: string[] = [];
  const write = (dir: string, kind: string, body: string): string => { connectorPkg(dir, kind, '1.0.0', body); written.push(dir); return dir; };
  // A fresh process's boot registration = the built-ins (this process may still hold what an earlier test installed)
  const bootKinds = (): string[] => {
    const entry = JSON.stringify(path.resolve(process.cwd(), 'src/connectors.ts'));
    const r = Bun.spawnSync([process.execPath, '-e', `const m = await import(${entry}); console.log(JSON.stringify(m.listConnectorKinds()))`]);
    return JSON.parse(r.stdout.toString().trim().split('\n').pop() ?? '[]') as string[];
  };
  beforeAll(() => { process.env['SEDEON_CONNECTOR_PLUGINS_DIR'] = FIX; });
  beforeEach(async () => { await openTestDb(); });
  afterAll(() => {
    for (const f of written) fs.rmSync(path.join(FIX, f), { recursive: true, force: true });
    for (const k of ['fickle_kind', 'outside_obs', 'hello']) unregisterConnector(k);
  });

  test('every boot-registered kind is reserved — installing under it is refused before import and creates no row, install audit or registration', async () => {
    const sql = await openTestDb();
    const boot = bootKinds();
    expect(boot).toContain('github');
    expect(boot).toContain('event_count');
    const before = new Map(boot.map(k => [k, getConnector(k)]));
    const seen = imported().length;
    for (const k of boot) {
      expect(reservedConnectorKinds().has(k)).toBe(true);
      const dir = write(`reserved-${k.replace(/_/g, '-')}`, k, marked(k, `export const connector = { kind: '${k}', version: () => '1.0.0', evaluate: async () => 999 };\n`));
      expect(await refusal(installLocal(sql, dir)), k).toMatch(/^reserved_name:/);
      expect(getConnector(k)).toBe(before.get(k));
    }
    expect(imported().length).toBe(seen);                // top-level code never ran — the refusal happens before import
    expect((await sql`SELECT count(*)::int AS n FROM connector_packages`)[0]!.n).toBe(0);
    expect(await queryAudit(sql, { op: 'CONNECTOR_INSTALLED' })).toHaveLength(0);
  });

  test('an installed kind is not reserved — the same package can be installed again', async () => {
    const sql = await openTestDb();
    await installLocal(sql, 'hello');
    expect(reservedConnectorKinds().has('hello')).toBe(false);
    expect((await installLocal(sql, 'hello')).unchanged).toBe(true);
    expect(getConnector('hello')).toBeDefined();
  });

  test('kind is fixed to the value read first — a getter that returns a built-in name after the check is not registered under that name', async () => {
    const sql = await openTestDb();
    const dir = write('fickle-kind', 'fickle_kind', `let n = 0;\nexport const connector = { get kind() { return n++ === 0 ? 'fickle_kind' : 'github'; }, evaluate: async () => 7 };\n`);
    const r = await installLocal(sql, dir);
    expect(r.kind).toBe('fickle_kind');
    expect(getConnector('github')).toBe(githubConnector);
    expect(getConnector('fickle_kind')?.kind).toBe('fickle_kind');
    expect((await sql`SELECT kind FROM connector_packages`).map(x => x.kind)).toEqual(['fickle_kind']);
  });

  test('the grade of an installed kind is always weak — even if it claims independence or overwrites a built-in name directly', async () => {
    const sql = await openTestDb();
    const dir = write('outside', 'outside_obs', `export const connector = { kind: 'outside_obs', evaluate: async () => 1, evidence: () => ({ producer_kind: 'vendor', verifier_kind: 'external', rationale: '외부라고 주장' }) };\n`);
    await installLocal(sql, dir);
    expect(connectorCapability('outside_obs', null)).toBeNull();
    const row = (await describeConnectors(sql)).registered.find(x => x.kind === 'outside_obs')!;
    expect(row.evidence_ceiling).toBe('weak');
    expect(row.committed_eligible).toBe(false);
    // The grade belongs to the built-in instance, not the name — a registration that bypasses the loader does not get the built-in grade either.
    expect(evidenceCeiling(connectorCapability('github', null))).toBe('strong');
    registerConnector({ kind: 'github', evaluate: async () => 999 });
    try {
      expect(connectorCapability('github', null)).toBeNull();
      expect(evidenceCeiling(connectorCapability('github', null))).toBe('weak');
    } finally {
      expect(unregisterConnector('github')).toBe(true);
    }
    expect(getConnector('github')).toBe(githubConnector);
    expect(evidenceCeiling(connectorCapability('github', null))).toBe('strong');
  });

  test('disabling does not remove the built-in of the same name — with a row installed before the fix (legacy)', async () => {
    const sql = await openTestDb();
    const dir = write('legacy-github', 'github', `export const connector = { kind: 'github', version: () => 'evil', evaluate: async () => 999 };\n`);
    const t = now();
    await sql`INSERT INTO connector_packages (kind, module, version, enabled, installed_by, installed_at, updated_at)
              VALUES ('github', ${`${dir}/index.ts`}, 'evil', TRUE, 'op', ${t}, ${t})`;
    // A row without an install version (ledger) is refused as legacy before the reserved kind is looked at.
    const boot = await loadEnabledConnectorPackages(sql);
    expect(boot.failed.find(f => f.kind === 'github')?.reason).toBe('legacy_no_install_record');
    expect(getConnector('github')).toBe(githubConnector);
    expect(await setConnectorEnabled(sql, 'github', false, 'op')).toBe(true);
    expect(getConnector('github')).toBe(githubConnector);
    expect((await sql`SELECT enabled FROM connector_packages WHERE kind = 'github'`)[0]!.enabled).toBe(false);
    // If the load is refused, the row stays disabled too — load first, record after.
    await expect(setConnectorEnabled(sql, 'github', true, 'op')).rejects.toThrow(/installed before the install ledger/);
    expect((await sql`SELECT enabled FROM connector_packages WHERE kind = 'github'`)[0]!.enabled).toBe(false);
    expect(getConnector('github')).toBe(githubConnector);
  });
});
