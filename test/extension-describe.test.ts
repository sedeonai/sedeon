import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import * as connectors from '../src/connectors.ts';
import { describeConnectors, installConnectorPackage, previewConnectorPackage, loadEnabledConnectorPackages, resetInstalledConnectors } from '../src/connector-loader.ts';
import { describeAdapters, installAdapterPackage, previewAdapterPackage, loadEnabledAdapterPackages } from '../src/adapter-loader.ts';
import { clearToolProviders } from '../src/adapter-tools.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { startServer } from '../src/server.ts';
import { issueToken, generateTestKeyPair } from '../src/auth.ts';
import { seedOrg } from './adversarial/_helpers.ts';

const ORG = 'org:ext-describe';
let CDIR = '', ADIR = '';
const ENVS = ['SEDEON_CONNECTOR_PLUGINS_DIR', 'SEDEON_ADAPTER_PLUGINS_DIR', 'SEDEON_API_REQUIRE_TOKEN'];
const saved: Record<string, string | undefined> = {};
const attest = { reason: '시험', authorized: true };
const putConn = (dir: string, kind: string, code: string): void => {
  fs.mkdirSync(path.join(CDIR, dir), { recursive: true });
  fs.writeFileSync(path.join(CDIR, dir, 'manifest.json'), JSON.stringify({ manifest_version: 1, kind: 'connector', host_api: 1, name: kind, version: '1.0.0',
    license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [] }));
  fs.writeFileSync(path.join(CDIR, dir, 'index.ts'), code);
};
async function installConn(sql: DB, dir: string) {
  const pv = await previewConnectorPackage(sql, dir);
  return installConnectorPackage(sql, { package: dir, expect_sha256: pv.install_request.expect_sha256, installed_by: 'op', attestation: attest });
}
/** The previous computation — kept only as the baseline for checking that the resident view is the same JSON. */
function legacyDescribe(packages: unknown[]) {
  const { listConnectorKinds, getConnector, connectorEvidenceCandidate, connectorCapability, evidenceCeiling, failedIndependenceAxes } = connectors;
  return {
    packages,
    registered: listConnectorKinds().map(kind => {
      const conn = getConnector(kind);
      return {
        kind, origin: 'builtin',
        version: conn?.version?.() ?? 'builtin', freshness_ms: conn?.freshnessMs?.() ?? null, config_keys: conn?.configKeys?.() ?? null,
        evidence: connectorEvidenceCandidate(kind, null),
        evidence_ceiling: evidenceCeiling(connectorCapability(kind, null)),
        committed_eligible: evidenceCeiling(connectorCapability(kind, null)) !== 'weak',
        independence_gaps: failedIndependenceAxes(connectorCapability(kind, null)),
      };
    }),
  };
}
const RESIDENT_ROW_KEYS = ['kind', 'origin', 'module', 'enabled', 'version', 'freshness_ms', 'config_keys', 'evidence', 'evidence_ceiling', 'committed_eligible', 'independence_gaps'];
const RESIDENT_PKG_KEYS = ['kind', 'module', 'version', 'enabled', 'installed_by', 'installed_at', 'updated_at'];

beforeAll(() => {
  for (const k of ENVS) saved[k] = process.env[k];
  CDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-describe-conn-'));
  ADIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-describe-adapt-'));
  process.env['SEDEON_CONNECTOR_PLUGINS_DIR'] = CDIR;
  process.env['SEDEON_ADAPTER_PLUGINS_DIR'] = ADIR;
  putConn('obs', 'obs_desc', `export const connector = { kind: 'obs_desc', version: () => '1.0.0', evaluate: async () => 1, freshnessMs: () => 60000, configKeys: () => ({ window_days: 'days' }) };\n`);
});
afterAll(async () => {
  connectors.unregisterConnector('obs_desc'); resetInstalledConnectors(); clearToolProviders();
  for (const k of ENVS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(CDIR, { recursive: true, force: true }); fs.rmSync(ADIR, { recursive: true, force: true });
  await closeTestDb();
});
beforeEach(() => { connectors.unregisterConnector('obs_desc'); resetInstalledConnectors(); clearToolProviders(); });

describe('connector description', () => {
  test('with no installed extension, the resident view = the previous computation (same JSON — down to field order)', async () => {
    const sql = await openTestDb();
    const resident = await describeConnectors(sql, { view: 'resident' });
    expect(resident.registered.length).toBeGreaterThan(5);           // the comparison is not vacuous
    expect(JSON.stringify(resident)).toBe(JSON.stringify(legacyDescribe([])));
    expect(JSON.stringify(await describeConnectors(sql))).toBe(JSON.stringify(resident));
  });

  test('installed connector — resident view fields are fixed · same shape even if this process did not load it (answered from the DB)', async () => {
    const sql = await openTestDb();
    const ins = await installConn(sql, 'obs');
    const loaded = await describeConnectors(sql, { view: 'resident' });
    const row = loaded.registered.find(r => r.kind === 'obs_desc')!;
    expect(Object.keys(row)).toEqual(RESIDENT_ROW_KEYS);
    expect(Object.keys(loaded.packages[0]!)).toEqual(RESIDENT_PKG_KEYS);
    expect(row).toMatchObject({ origin: 'installed', module: 'obs/index.ts', enabled: true, version: '1.0.0', freshness_ms: 60000, config_keys: { window_days: 'days' }, evidence_ceiling: 'weak' });
    connectors.unregisterConnector('obs_desc'); resetInstalledConnectors();
    expect(await describeConnectors(sql, { view: 'resident' })).toEqual(loaded);
    const op = await describeConnectors(sql, { view: 'operator' });
    expect(op.registered.find(r => r.kind === 'obs_desc')).toMatchObject({ load_state: 'not_loaded_here',
      install: { install_id: ins.install_id, package_id: 'local/obs_desc', version: '1.0.0', content_sha256: ins.content_sha256, origin_tier: 'local', origin_basis: 'operator_attested' } });
  });

  test('operator view — a boot refusal is refused + reason · every ledger row is legacy · a disabled one is not in the list', async () => {
    const sql = await openTestDb();
    await installConn(sql, 'obs');
    expect((await describeConnectors(sql, { view: 'operator' })).registered.find(r => r.kind === 'obs_desc')).toMatchObject({ load_state: 'loaded' });
    const code = fs.readFileSync(path.join(CDIR, 'obs', 'index.ts'), 'utf8');
    fs.writeFileSync(path.join(CDIR, 'obs', 'index.ts'), code.replace('async () => 1', 'async () => 2'));
    try {
      connectors.unregisterConnector('obs_desc'); resetInstalledConnectors();
      await loadEnabledConnectorPackages(sql, 'serve');
      expect((await describeConnectors(sql, { view: 'operator' })).registered.find(r => r.kind === 'obs_desc')).toMatchObject({ load_state: 'refused', refused_reason: 'hash_mismatch' });
    } finally { fs.writeFileSync(path.join(CDIR, 'obs', 'index.ts'), code); }
    const t = now();
    await sql`INSERT INTO connector_packages (kind, module, version, enabled, installed_by, installed_at, updated_at) VALUES ('old_desc', 'old.ts', NULL, TRUE, 'op', ${t}, ${t})`;
    const op = await describeConnectors(sql, { view: 'operator' });
    expect(op.packages.map(p => [p.kind, (p as { legacy?: boolean }).legacy])).toEqual([['obs_desc', false], ['old_desc', true]]);
    expect(op.registered.map(r => r.kind)).not.toContain('old_desc');   // a row without a ledger version comes up nowhere
    await sql`UPDATE connector_packages SET enabled = FALSE WHERE kind = 'obs_desc'`;
    expect((await describeConnectors(sql, { view: 'resident' })).registered.map(r => r.kind)).not.toContain('obs_desc');
  });
});

describe('adapter operator console', () => {
  test('installed version · legacy · load state in this process', async () => {
    const sql = await openTestDb();
    fs.mkdirSync(path.join(ADIR, 'ad'), { recursive: true });
    fs.writeFileSync(path.join(ADIR, 'ad', 'manifest.json'), JSON.stringify({ manifest_version: 1, kind: 'adapter', host_api: 1, name: 'ad_desc', version: '1.0.0',
      license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [], tools: [{ name: 'ad_desc.x', effect: 'read', description: 'reads items', requests: [{ method: 'GET', host: 'api.example.test', path: '/x' }] }],
      data_processing: { receives: ['x'], purpose: 'x', sends_to: [], retention: 'none', deletion: 'n/a' } }));
    const code = `export const toolProvider = { provider: () => 'ad_desc', version: () => '1.0.0', async toolsFor() { return []; } };\n`;
    fs.writeFileSync(path.join(ADIR, 'ad', 'index.ts'), code);
    const pv = await previewAdapterPackage(sql, 'ad');
    const ins = await installAdapterPackage(sql, { package: 'ad', expect_sha256: pv.install_request.expect_sha256, installed_by: 'op', attestation: attest });
    expect((await describeAdapters(sql)).packages).toMatchObject([{ provider: 'ad_desc', install_id: ins.install_id, legacy: false, load_state: 'loaded',
      install: { package_id: 'local/ad_desc', version: '1.0.0', content_sha256: ins.content_sha256, origin_tier: 'local', origin_basis: 'operator_attested' } }]);
    expect((await describeAdapters(sql)).registered).toEqual([{ provider: 'ad_desc', origin: 'installed', install_id: ins.install_id }]);
    fs.writeFileSync(path.join(ADIR, 'ad', 'index.ts'), `// changed\n${code}`);
    try {
      clearToolProviders();
      await loadEnabledAdapterPackages(sql, 'serve');
      expect((await describeAdapters(sql)).packages).toMatchObject([{ provider: 'ad_desc', load_state: 'refused', refused_reason: 'hash_mismatch' }]);
    } finally { fs.writeFileSync(path.join(ADIR, 'ad', 'index.ts'), code); }
    const t = now();
    await sql`INSERT INTO adapter_packages (provider, module, version, enabled, installed_by, installed_at, updated_at) VALUES ('old_ad', 'old.ts', NULL, TRUE, 'op', ${t}, ${t})`;
    expect((await describeAdapters(sql)).packages.find(p => p.provider === 'old_ad')).toMatchObject({ install_id: null, legacy: true, install: null });
    // A provider loaded without metadata in an unsealed process has unknown provenance — it is unknown, not builtin.
    const { registerToolProvider } = await import('../src/adapter-tools.ts');
    registerToolProvider({ provider: () => 'nometa_desc', async toolsFor() { return []; } });
    expect((await describeAdapters(sql)).registered.find(r => r.provider === 'nometa_desc')).toEqual({ provider: 'nometa_desc', origin: 'unknown' });
  });
});

describe('surfaces — REST only lowers the view · MCP is the resident view', () => {
  test('a resident token cannot get the operator view even with ?view=operator · an operator can lower to ?view=resident · direct MCP = resident view', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['agent:desc-resident', 'operator:desc']);
    await installConn(sql, 'obs');
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port: 0 });   // the OS picks a free port — a random one can collide with a port in use
    const port = handle.server.port;
    try {
      const tok = async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, privateKey, org: ORG })).token;
      const residentTok = await tok('agent:desc-resident', ['memory:read']), opTok = await tok('operator:desc', ['connector:install']);
      const get = async (q: string, t: string) => (await (await fetch(`http://localhost:${port}/api/connectors${q}`, { headers: { Authorization: `Bearer ${t}` } })).json()) as { registered: Array<Record<string, unknown>> };
      const has = (j: { registered: Array<Record<string, unknown>> }) => j.registered.some(r => 'install' in r || 'load_state' in r);
      expect(has(await get('', residentTok))).toBe(false);
      expect(has(await get('?view=operator', residentTok))).toBe(false);
      expect(has(await get('', opTok))).toBe(true);
      expect(has(await get('?view=resident', opTok))).toBe(false);
      const resident = await describeConnectors(sql, { view: 'resident' });
      expect(await get('?view=resident', residentTok)).toEqual(JSON.parse(JSON.stringify(resident)));
      const server = await buildMcpServer({ sql, apiToken: residentTok, userId: ORG, publicKey });
      const tool = (server as unknown as { _registeredTools: Record<string, { handler?: (a: unknown, e: unknown) => Promise<{ content: Array<{ text: string }> }>; callback?: (a: unknown, e: unknown) => Promise<{ content: Array<{ text: string }> }> }> })._registeredTools['okr.list_connectors']!;
      const call = tool.handler ?? tool.callback!;
      // MCP adds a readable time (*_iso) to every response, so the expectation gets the same addition.
      const { withIsoTimes } = await import('../src/readable-times.ts');
      const expected = withIsoTimes({ content: [{ type: 'text', text: JSON.stringify(resident) }] }).content[0]!.text;
      expect((await call({}, {})).content[0]!.text).toBe(expected);
    } finally { await handle.stop(); }
  }, 30_000);

  test('a read without the install capability has no process secret names or file list in its preview (with the install capability it does)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['operator:reader', 'operator:installer']);
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port: 0 });   // the OS picks a free port — a random one can collide with a port in use
    const port = handle.server.port;
    try {
      const tok = async (sub: string, caps: string[]) => (await issueToken(sql, { sub, caps, privateKey, org: ORG })).token;
      const reader = await tok('operator:reader', ['admin:read']), installer = await tok('operator:installer', ['connector:install']);
      const preview = async (t: string) => (await (await fetch(`http://localhost:${port}/api/connectors/preview`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ package: 'obs' }) })).json()) as { provenance: Record<string, unknown> };
      const r = await preview(reader), i = await preview(installer);
      expect('files' in r.provenance).toBe(false);
      expect('process_secrets' in (r.provenance['isolation'] as Record<string, unknown>)).toBe(false);
      expect(r.provenance['isolation']).toMatchObject({ status: 'not_applied' });
      expect(Array.isArray(i.provenance['files'])).toBe(true);
      expect(Array.isArray((i.provenance['isolation'] as Record<string, unknown>)['process_secrets'])).toBe(true);
      expect(r.provenance['content_sha256']).toBe(i.provenance['content_sha256']);
      fs.mkdirSync(path.join(ADIR, 'ad-e8'), { recursive: true });
      fs.writeFileSync(path.join(ADIR, 'ad-e8', 'manifest.json'), JSON.stringify({ manifest_version: 1, kind: 'adapter', host_api: 1, name: 'ad_e8', version: '1.0.0',
        license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [], tools: [{ name: 'ad_e8.x', effect: 'read', description: 'reads items', requests: [{ method: 'GET', host: 'api.example.test', path: '/x' }] }],
        data_processing: { receives: ['x'], purpose: 'x', sends_to: [], retention: 'none', deletion: 'n/a' } }));
      fs.writeFileSync(path.join(ADIR, 'ad-e8', 'index.ts'), `export const toolProvider = { provider: () => 'ad_e8', async toolsFor() { return []; } };\n`);
      const adInstaller = await tok('operator:installer', ['adapter:install']);
      const apreview = async (t: string) => (await (await fetch(`http://localhost:${port}/api/adapters/preview`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ package: 'ad-e8' }) })).json()) as { provenance: Record<string, unknown> };
      const ar = await apreview(reader), ai = await apreview(adInstaller);
      expect(['files' in ar.provenance, 'process_secrets' in (ar.provenance['isolation'] as Record<string, unknown>)]).toEqual([false, false]);
      expect(['files' in ai.provenance, 'process_secrets' in (ai.provenance['isolation'] as Record<string, unknown>)]).toEqual([true, true]);
    } finally { await handle.stop(); }
  }, 30_000);
});
