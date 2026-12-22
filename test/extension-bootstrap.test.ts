import { test, expect, describe, beforeAll, afterAll, beforeEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { registerExtensions } from '../src/extension-bootstrap.ts';
import { installConnectorPackage, previewConnectorPackage, setConnectorEnabled } from '../src/connector-loader.ts';
import { getConnector, unregisterConnector } from '../src/connectors.ts';
import { registerMetric, bindMetricSource, refreshOrgMetrics } from '../src/okr.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { issueToken, generateTestKeyPair } from '../src/auth.ts';
import { seedOrg } from './adversarial/_helpers.ts';

const ORG = 'org:ext-boot';
const FIX = path.resolve(process.cwd(), 'test/fixtures/connector-plugins');
const CLAIMS = 'claims-evidence';
let saved: string | undefined;
beforeAll(() => {
  saved = process.env['SEDEON_CONNECTOR_PLUGINS_DIR'];
  process.env['SEDEON_CONNECTOR_PLUGINS_DIR'] = FIX;
  // An installed connector that claims independence — that claim must not harden into the contract.
  fs.mkdirSync(path.join(FIX, CLAIMS), { recursive: true });
  fs.writeFileSync(path.join(FIX, CLAIMS, 'manifest.json'), JSON.stringify({ manifest_version: 1, kind: 'connector', host_api: 1, name: 'claims_obs', version: '1.0.0',
    license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [] }));
  fs.writeFileSync(path.join(FIX, CLAIMS, 'index.ts'), `export const connector = { kind: 'claims_obs', evaluate: async () => 5, evidence: () => ({ producer_kind: 'vendor', verifier_kind: 'external', rationale: '외부라고 주장' }) };\n`);
});
afterAll(async () => {
  for (const k of ['hello', 'claims_obs']) unregisterConnector(k);
  fs.rmSync(path.join(FIX, CLAIMS), { recursive: true, force: true });
  if (saved === undefined) delete process.env['SEDEON_CONNECTOR_PLUGINS_DIR']; else process.env['SEDEON_CONNECTOR_PLUGINS_DIR'] = saved;
  await closeTestDb();
});
beforeEach(async () => { await openTestDb(); for (const k of ['hello', 'claims_obs']) unregisterConnector(k); });

/** Keeps only the installed-package rows and clears this process's registrations — imitates "a process that did not load the code". */
async function installLocal(sql: DB, pkg: string) {
  const pv = await previewConnectorPackage(sql, pkg);
  return installConnectorPackage(sql, { package: pkg, expect_sha256: pv.install_request.expect_sha256, installed_by: 'op', attestation: { reason: '운영자가 직접 둔 커넥터', authorized: true } });
}
async function installedButNotLoaded(sql: DB, pkg: string, kind: string): Promise<void> {
  await installLocal(sql, pkg);
  unregisterConnector(kind);
  expect(getConnector(kind)).toBeUndefined();
}
const observations = async (sql: DB, metric_id: string): Promise<number> =>
  (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM metric_observations WHERE metric_id = ${metric_id}`)[0]!.n;

describe('boot registration is one function that takes a role', () => {
  test('a resident process (direct MCP) does not load installed connectors — serve does', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['agent:me']);
    await installedButNotLoaded(sql, 'hello', 'hello');
    const { privateKey, publicKey } = await generateTestKeyPair();
    const token = (await issueToken(sql, { sub: 'agent:me', caps: ['memory:read'], org: ORG, privateKey })).token;
    await buildMcpServer({ sql, apiToken: token, userId: ORG, publicKey });
    expect(getConnector('hello')).toBeUndefined();
    const r = await registerExtensions(sql, 'serve');
    expect(r.connectors?.loaded).toEqual(['hello']);
    expect(getConnector('hello')).toBeDefined();
  });

  test('CLI metric refresh observes through the installed connector (child process)', async () => {
    const sql = await openTestDb();
    await installLocal(sql, 'hello');
    await registerMetric(sql, { org_id: ORG, name: 'hello_metric', unit: '' });
    expect(await bindMetricSource(sql, { org_id: ORG, name: 'hello_metric', source_kind: 'hello' })).toBe(true);
    const r = Bun.spawnSync([process.execPath, 'src/cli.ts', 'metric', 'refresh', '--user', ORG, '--json'], {
      cwd: process.cwd(), env: { ...process.env, SEDEON_CONNECTOR_PLUGINS_DIR: FIX } });
    const out = r.stdout.toString().trim().split('\n').pop() ?? '';
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(JSON.parse(out)).toMatchObject([{ name: 'hello_metric', value: 42, state: 'observed' }]);
  }, 30_000);

  test('when this process has no connector it is a separate state — not an observation failure; no observation record is left', async () => {
    const sql = await openTestDb();
    await installedButNotLoaded(sql, 'hello', 'hello');
    const id = await registerMetric(sql, { org_id: ORG, name: 'hello_metric', unit: '' });
    expect(await bindMetricSource(sql, { org_id: ORG, name: 'hello_metric', source_kind: 'hello' })).toBe(true);
    expect(await refreshOrgMetrics(sql, ORG)).toMatchObject([{ name: 'hello_metric', value: null, state: 'connector_unavailable' }]);
    expect(await observations(sql, id)).toBe(0);
  });

  test('bind checks the kind against the DB — in a process that did not load the code, an enabled installed kind still binds · disabled or missing is refused', async () => {
    const sql = await openTestDb();
    await installedButNotLoaded(sql, 'hello', 'hello');
    await registerMetric(sql, { org_id: ORG, name: 'm1', unit: '' });
    await registerMetric(sql, { org_id: ORG, name: 'm2', unit: '' });
    await registerMetric(sql, { org_id: ORG, name: 'm3', unit: '' });
    expect(await bindMetricSource(sql, { org_id: ORG, name: 'm1', source_kind: 'hello' })).toBe(true);
    expect(await bindMetricSource(sql, { org_id: ORG, name: 'm2', source_kind: 'event_count' })).toBe(true);
    await expect(bindMetricSource(sql, { org_id: ORG, name: 'm3', source_kind: 'nope' })).rejects.toThrow(/unknown connector/);
    expect(await setConnectorEnabled(sql, 'hello', false, 'op')).toBe(true);
    await expect(bindMetricSource(sql, { org_id: ORG, name: 'm3', source_kind: 'hello' })).rejects.toThrow(/unknown connector/);
  });

  test('an installed connector\'s evidence() does not harden into the Evidence Contract — built-ins stay as they are', async () => {
    const sql = await openTestDb();
    await installLocal(sql, CLAIMS);
    expect(getConnector('claims_obs')?.evidence?.(null)).toMatchObject({ verifier_kind: 'external' });
    await registerMetric(sql, { org_id: ORG, name: 'claimed', unit: '' });
    await registerMetric(sql, { org_id: ORG, name: 'internal', unit: '' });
    expect(await bindMetricSource(sql, { org_id: ORG, name: 'claimed', source_kind: 'claims_obs' })).toBe(true);
    expect(await bindMetricSource(sql, { org_id: ORG, name: 'internal', source_kind: 'event_count' })).toBe(true);
    const rows = await sql<Array<{ name: string; producer_kind: string | null; verifier_kind: string | null; evidence_ceiling: string | null }>>`
      SELECT name, producer_kind, verifier_kind, evidence_ceiling FROM metrics WHERE org_id = ${ORG} ORDER BY name`;
    expect([...rows]).toEqual([
      { name: 'claimed', producer_kind: null, verifier_kind: null, evidence_ceiling: 'weak' },
      { name: 'internal', producer_kind: 'org', verifier_kind: 'org', evidence_ceiling: 'weak' },
    ]);
  });

  test('every boot point goes through registerExtensions — zero places call the loader directly · the role matches', () => {
    const SRC = path.resolve(process.cwd(), 'src');
    const direct: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { walk(p); continue; }
        if (!p.endsWith('.ts') || p.endsWith('extension-bootstrap.ts')) continue;
        const text = fs.readFileSync(p, 'utf8');
        for (const fn of ['loadEnabledConnectorPackages', 'registerBuiltinAccessProviders'])
          if (new RegExp(`(?<!function )\\b${fn}\\(`).test(text)) direct.push(`${path.relative(SRC, p)}:${fn}`);
      }
    };
    walk(SRC);
    expect(direct).toEqual([]);
    const read = (f: string): string => fs.readFileSync(path.join(SRC, f), 'utf8');
    // A seal option follows the role argument, so the comparison stops before the closing parenthesis.
    expect(read('server.ts')).toContain("registerExtensions(sql, 'serve',");
    expect(read('mcp-server.ts')).toContain("registerExtensions(sql, 'mcp',");
    for (const role of ['run-jobs', 'access-regressions', 'cli-metric']) expect(read('cli.ts')).toContain(`registerExtensions(sql, '${role}',`);
  });
});
