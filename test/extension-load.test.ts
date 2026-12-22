import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { installAdapterPackage, previewAdapterPackage, setAdapterEnabled, loadEnabledAdapterPackages } from '../src/adapter-loader.ts';
import { installConnectorPackage, previewConnectorPackage, setConnectorEnabled, loadEnabledConnectorPackages, reloadConnectorPackage, resetInstalledConnectors } from '../src/connector-loader.ts';
import { ExtensionRefused, recordInstall } from '../src/extension-installs.ts';
import { readPackage, verifySignature, admitExtension } from '../src/extension-package.ts';
import { registerToolProvider, clearToolProviders, listToolProviders } from '../src/adapter-tools.ts';
import { getConnector, unregisterConnector } from '../src/connectors.ts';
import { githubConnector } from '../src/adapters/github.ts';

let ADAPTERS = '', CONNECTORS = '';
const ENVS = ['SEDEON_ADAPTER_PLUGINS_DIR', 'SEDEON_CONNECTOR_PLUGINS_DIR'];
const saved: Record<string, string | undefined> = {};
const io = [{ method: 'GET', host: 'api.example.test', path: '/v1/x' }];
const adapterManifest = (name: string, version = '1.0.0'): string => JSON.stringify({
  manifest_version: 1, kind: 'adapter', host_api: 1, name, version, license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [],
  tools: [{ name: `${name}.noop`, effect: 'read', description: 'reads items', requests: io }],
  data_processing: { receives: ['records'], purpose: 'test', sends_to: [], retention: 'none', deletion: 'n/a' },
});
const connectorManifest = (name: string, version = '1.0.0'): string => JSON.stringify({
  manifest_version: 1, kind: 'connector', host_api: 1, name, version, license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [],
});
// A marker that records whether top-level code ran — if the load refuses before import, that byte has no marker
const marked = (tag: string, code: string): string => `globalThis.__loadImports = (globalThis.__loadImports || []).concat([${JSON.stringify(tag)}]);\n${code}`;
const imported = (): string[] => ((globalThis as { __loadImports?: string[] }).__loadImports ?? []);
const provider = (name: string): string => `export const toolProvider = { provider: () => ${JSON.stringify(name)}, version: () => '1.0.0', async toolsFor() { return []; } };\n`;
const connectorCode = (kind: string, extra = ''): string => `export const connector = { kind: ${JSON.stringify(kind)}, version: () => '1.0.0', evaluate: async () => 7,${extra} };\n`;
const put = (root: string, dir: string, manifest: string, code: string): void => {
  fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, dir, 'manifest.json'), manifest);
  fs.writeFileSync(path.join(root, dir, 'index.ts'), code);
};
const attest = { reason: '운영자가 직접 둔 패키지', authorized: true };
async function installAdapter(sql: DB, dir: string) {
  const pv = await previewAdapterPackage(sql, dir);
  return installAdapterPackage(sql, { package: dir, expect_sha256: pv.install_request.expect_sha256, installed_by: 'op', attestation: attest });
}
async function installConnector(sql: DB, dir: string) {
  const pv = await previewConnectorPackage(sql, dir);
  return installConnectorPackage(sql, { package: dir, expect_sha256: pv.install_request.expect_sha256, installed_by: 'op', attestation: attest });
}
async function refusal(p: Promise<unknown>): Promise<string> {
  try { await p; return 'ok'; } catch (e) { return e instanceof ExtensionRefused ? e.reason : `error: ${(e as Error).message}`; }
}
const loadRefusals = async (sql: DB) =>
  (await sql<Array<{ target_id: string; actor: string; meta_json: Record<string, unknown> }>>`
    SELECT target_id, actor, meta_json FROM audit_log WHERE op = 'EXTENSION_LOAD_REFUSED' ORDER BY ts, id`)
    .map(r => ({ name: r.target_id, actor: r.actor, reason: r.meta_json['reason'], host_role: r.meta_json['host_role'],
      expected_sha256: r.meta_json['expected_sha256'], observed_sha256: r.meta_json['observed_sha256'] }));
const enabledOf = async (sql: DB, table: 'adapter_packages' | 'connector_packages', key: 'provider' | 'kind', name: string): Promise<boolean> =>
  (await sql<Array<{ enabled: boolean }>>`SELECT enabled FROM ${sql(table)} WHERE ${sql(key)} = ${name}`)[0]!.enabled;
function restart(): void {
  clearToolProviders();
  for (const k of ['alpha_obs', 'fresh_obs', 'github']) unregisterConnector(k);
  resetInstalledConnectors();
}

beforeAll(() => {
  for (const k of ENVS) saved[k] = process.env[k];
  ADAPTERS = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-load-adapters-'));
  CONNECTORS = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-load-connectors-'));
  process.env['SEDEON_ADAPTER_PLUGINS_DIR'] = ADAPTERS;
  process.env['SEDEON_CONNECTOR_PLUGINS_DIR'] = CONNECTORS;
});
afterAll(async () => {
  restart();
  for (const k of ENVS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(ADAPTERS, { recursive: true, force: true });
  fs.rmSync(CONNECTORS, { recursive: true, force: true });
  await closeTestDb();
});
beforeEach(() => restart());

describe('adapter — boot · enable', () => {
  test('bytes changed after install are not imported · audit once per hour · enabling loads first · rolling back brings that version up', async () => {
    const sql = await openTestDb();
    const v1 = marked('alpha-v1', provider('alpha'));
    put(ADAPTERS, 'alpha', adapterManifest('alpha'), v1);
    const ins = await installAdapter(sql, 'alpha');
    expect(imported()).toContain('alpha-v1');
    fs.writeFileSync(path.join(ADAPTERS, 'alpha', 'index.ts'), marked('alpha-v2', provider('alpha')));
    const v2sha = readPackage('adapter', 'alpha').content_sha256;
    restart();
    const boot = await loadEnabledAdapterPackages(sql, 'serve');
    expect(boot.loaded).toEqual([]);
    expect(boot.failed.map(f => [f.provider, f.reason])).toEqual([['alpha', 'hash_mismatch']]);
    expect(imported()).not.toContain('alpha-v2');
    expect(listToolProviders().map(p => p.provider())).toEqual([]);
    expect(await enabledOf(sql, 'adapter_packages', 'provider', 'alpha')).toBe(true);   // the system does not turn off the operator's intent
    const expected = [{ name: 'alpha', actor: 'system:serve', reason: 'hash_mismatch', host_role: 'serve', expected_sha256: ins.content_sha256, observed_sha256: v2sha }];
    expect(await loadRefusals(sql)).toEqual(expected);
    // The audit stays at one even if a boot of another role refuses again — the same reason and bytes are left once per hour.
    expect((await loadEnabledAdapterPackages(sql, 'mcp')).failed.map(f => f.reason)).toEqual(['hash_mismatch']);
    expect(await loadRefusals(sql)).toEqual(expected);
    expect(await setAdapterEnabled(sql, 'alpha', false, 'op')).toBe(true);
    expect(await refusal(setAdapterEnabled(sql, 'alpha', true, 'op'))).toBe('hash_mismatch');
    expect(await enabledOf(sql, 'adapter_packages', 'provider', 'alpha')).toBe(false);
    fs.writeFileSync(path.join(ADAPTERS, 'alpha', 'index.ts'), v1);
    expect(await setAdapterEnabled(sql, 'alpha', true, 'op')).toBe(true);
    expect(listToolProviders().map(p => p.provider())).toEqual(['alpha']);
    expect(imported()).not.toContain('alpha-v2');
  });

  test('a row installed before the ledger — no import · stays enabled · enabling is also refused · disabling works', async () => {
    const sql = await openTestDb();
    fs.writeFileSync(path.join(ADAPTERS, 'old_crm.ts'), marked('legacy-old', provider('old_crm')));
    const t = now();
    await sql`INSERT INTO adapter_packages (provider, module, version, enabled, installed_by, installed_at, updated_at)
              VALUES ('old_crm', 'old_crm.ts', NULL, TRUE, 'op', ${t}, ${t})`;
    const boot = await loadEnabledAdapterPackages(sql, 'serve');
    expect(boot.failed.map(f => [f.provider, f.reason])).toEqual([['old_crm', 'legacy_no_install_record']]);
    expect(boot.failed[0]!.error).toMatch(/reinstall it as a package/);
    expect(imported()).not.toContain('legacy-old');
    expect(await enabledOf(sql, 'adapter_packages', 'provider', 'old_crm')).toBe(true);
    expect(await loadRefusals(sql)).toEqual([{ name: 'old_crm', actor: 'system:serve', reason: 'legacy_no_install_record', host_role: 'serve', expected_sha256: null, observed_sha256: null }]);
    await loadEnabledAdapterPackages(sql, 'serve');
    expect((await loadRefusals(sql)).length).toBe(1);
    expect(await refusal(setAdapterEnabled(sql, 'old_crm', true, 'op'))).toBe('legacy_no_install_record');
    expect(await setAdapterEnabled(sql, 'old_crm', false, 'op')).toBe(true);
    expect(await enabledOf(sql, 'adapter_packages', 'provider', 'old_crm')).toBe(false);
  });

  test('if the name becomes a platform\'s after install, boot refuses — the platform provider stays', async () => {
    const sql = await openTestDb();
    put(ADAPTERS, 'zeta', adapterManifest('zeta'), marked('zeta', provider('zeta')));
    await installAdapter(sql, 'zeta');
    restart();
    const platform = { provider: () => 'zeta', async toolsFor() { return []; } };
    registerToolProvider(platform);
    const boot = await loadEnabledAdapterPackages(sql, 'serve');
    expect(boot.failed.map(f => [f.provider, f.reason])).toEqual([['zeta', 'reserved_name']]);
    expect(listToolProviders()).toHaveLength(1);
    expect(listToolProviders()[0]).toBe(platform);
  });
});

describe('connector — boot · enable · reload', () => {
  test('bytes changed after install are not imported · enabling is the same · role in the audit', async () => {
    const sql = await openTestDb();
    put(CONNECTORS, 'alpha', connectorManifest('alpha_obs'), marked('obs-v1', connectorCode('alpha_obs')));
    const ins = await installConnector(sql, 'alpha');
    // Different bytes under the same version number is version_reused — new bytes are accepted only as a new version.
    put(CONNECTORS, 'alpha', connectorManifest('alpha_obs', '1.0.1'), marked('obs-v2', connectorCode('alpha_obs').replace("'1.0.0'", "'1.0.1'")));
    restart();
    const boot = await loadEnabledConnectorPackages(sql, 'run-jobs');
    expect(boot.failed.map(f => [f.kind, f.reason])).toEqual([['alpha_obs', 'hash_mismatch']]);
    expect(getConnector('alpha_obs')).toBeUndefined();
    expect(imported()).not.toContain('obs-v2');
    expect(await enabledOf(sql, 'connector_packages', 'kind', 'alpha_obs')).toBe(true);
    expect((await loadRefusals(sql)).map(r => [r.name, r.reason, r.host_role, r.expected_sha256])).toEqual([['alpha_obs', 'hash_mismatch', 'run-jobs', ins.content_sha256]]);
    expect(await setConnectorEnabled(sql, 'alpha_obs', false, 'op')).toBe(true);
    expect(await refusal(setConnectorEnabled(sql, 'alpha_obs', true, 'op'))).toBe('hash_mismatch');
    expect(await enabledOf(sql, 'connector_packages', 'kind', 'alpha_obs')).toBe(false);
    const pv = await previewConnectorPackage(sql, 'alpha');
    expect(await reloadConnectorPackage(sql, 'alpha_obs', 'op', { expect_sha256: pv.install_request.expect_sha256, attestation: attest })).toMatchObject({ kind: 'alpha_obs', unchanged: false });
    expect(getConnector('alpha_obs')).toBeDefined();
    expect(imported()).toContain('obs-v2');
  });

  test('if the description left at install differs from the one that comes up again, it is not loaded — even for the same bytes', async () => {
    const sql = await openTestDb();
    const g = globalThis as { __freshMs?: number };
    put(CONNECTORS, 'fresh', connectorManifest('fresh_obs'), connectorCode('fresh_obs', ' freshnessMs: () => globalThis.__freshMs ?? 60000,'));
    const ins = await installConnector(sql, 'fresh');
    expect((await sql`SELECT descriptor FROM extension_installs WHERE id = ${ins.install_id}`)[0]!.descriptor)
      .toEqual({ config_keys: null, freshness_ms: 60000, evidence: null, version: '1.0.0' });
    restart();
    g.__freshMs = 1000;                                            // the same bytes yield a different description (code that depends on the environment)
    try {
      const boot = await loadEnabledConnectorPackages(sql, 'serve');
      expect(boot.failed.map(f => [f.kind, f.reason])).toEqual([['fresh_obs', 'descriptor_changed']]);
      expect(boot.failed[0]!.error).toMatch(/freshness_ms/);
      expect(getConnector('fresh_obs')).toBeUndefined();
    } finally { delete g.__freshMs; }
    expect((await loadEnabledConnectorPackages(sql, 'serve')).loaded).toEqual(['fresh_obs']);
  });

  test('if the kind becomes a built-in after install, boot refuses — no import · the built-in stays', async () => {
    const sql = await openTestDb();
    put(CONNECTORS, 'gh-shadow', connectorManifest('github'), marked('gh-shadow', connectorCode('github')));
    // "a version installed before the name was reserved" — put straight into the ledger with the verdict of that time (no reservation)
    const read = readPackage('connector', 'gh-shadow');
    const sig = await verifySignature(read.signature_jws, { package_id: null, version: '1.0.0', content_sha256: read.content_sha256 });
    const admission = admitExtension('connector', read, sig, { reservedNames: new Set(), previous: null },
      { expect_sha256: read.content_sha256, attestation: { sub: 'op', jti: null, reason: '예약 전 설치', authorized: true } });
    if (!admission.admitted) throw new Error(`fixture admission failed: ${admission.reason}`);
    await recordInstall(sql, { kind: 'connector', read, admission, installed_by: 'op', descriptor: { config_keys: null, freshness_ms: null, evidence: null, version: '1.0.0' } });
    const boot = await loadEnabledConnectorPackages(sql, 'serve');
    expect(boot.failed.map(f => [f.kind, f.reason])).toEqual([['github', 'reserved_name']]);
    expect(imported()).not.toContain('gh-shadow');
    expect(getConnector('github')).toBe(githubConnector);
  });

  test('a connector installed before the ledger cannot reload either — a message to install anew as a package', async () => {
    const sql = await openTestDb();
    const t = now();
    await sql`INSERT INTO connector_packages (kind, module, version, enabled, installed_by, installed_at, updated_at)
              VALUES ('old_obs', 'old_obs.ts', NULL, TRUE, 'op', ${t}, ${t})`;
    let msg = '';
    try { await reloadConnectorPackage(sql, 'old_obs', 'op', { expect_sha256: '0'.repeat(64) }); } catch (e) { msg = e instanceof ExtensionRefused ? `${e.reason}: ${e.message}` : `error: ${(e as Error).message}`; }
    expect(msg).toMatch(/^legacy_no_install_record: .*install it as a package/);
    expect((await loadEnabledConnectorPackages(sql, 'serve')).failed.map(f => [f.kind, f.reason])).toEqual([['old_obs', 'legacy_no_install_record']]);
  });
});
