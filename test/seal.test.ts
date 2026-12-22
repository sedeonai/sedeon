import { test, expect, describe, beforeAll, afterAll } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { PRELOAD_BEFORE_SEAL, isSealed } from '../src/seal.ts';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (p: string): string => fs.readFileSync(path.join(ROOT, p), 'utf8');
function walk(dir: string, acc: string[] = []): string[] {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(rel, acc); else if (rel.endsWith('.ts')) acc.push(rel);
  }
  return acc;
}
const codeOnly = (t: string): string => t.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
function fnBody(src: string, name: string): string {
  const m = new RegExp(`(?:^|\\n)export (?:async )?function ${name}\\(`).exec(src);
  if (!m) return '';
  const line = src.slice(m.index, src.indexOf('\n', m.index + 1));
  if (/\}\s*$/.test(line) && (line.match(/\{/g) ?? []).length === (line.match(/\}/g) ?? []).length) return line;
  const j = src.indexOf('\n}', m.index + 1);
  return src.slice(m.index, j < 0 ? undefined : j + 2);
}

const DB_VERB = 'DB 상태를 바꾸는 감사되는 동사 — 프로세스 등록부가 아니다(봉인 대상 아님)';
const EXCEPTIONS: Record<string, string> = {
  'src/access-bootstrap.ts:registerBuiltinAccessProviders': 'boot function — called before sealing (the registration functions inside keep the seal)',
  'src/extension-bootstrap.ts:registerExtensions': 'boot function — the one that applies the seal',
  'src/handlers.ts:registerDefaultHandlers': 'boot function — travels together with the registerHandler exception',
  'src/adapters/google-drive.ts:registerGoogleDriveAccessProvider': 'boot function — built-in registration before sealing (registerAccessProvider and registerToolProvider inside keep the seal)',
  'src/adapters/infisical.ts:registerInfisicalFromEnv': 'boot function (run-workers — a process that does not load extensions) · registerSecretResolver inside keeps the seal',
  'src/jobs.ts:registerHandler': 'does not seal — run-jobs registers the default handler **after** it loads extensions (cli.ts). What it cannot prevent: lazy registration by extension code changing a job handler',
  'src/execution-backend.ts:registerBackend': 'boot registration of a process that does not load extensions (run-workers) — not called from the sealing entry point',
  'src/execution-backend.ts:unregisterBackend': 'same reason as registerBackend (test cleanup)',
  'src/messages.ts:setPostSendNotifyHook': 'server lifecycle — startServer sets it at the end and stop releases it (both after sealing). What it cannot prevent: extension code replacing the notification hook',
  'src/adapter-loader.ts:setAdapterEnabled': DB_VERB, 'src/connector-loader.ts:setConnectorEnabled': DB_VERB, 'src/extension-installs.ts:setInstallEnabled': DB_VERB,
  'src/pack-loader.ts:setPackEnabled': DB_VERB, 'src/email.ts:setAgentEmail': DB_VERB, 'src/execution-backend.ts:setAgentStanding': DB_VERB,
  'src/objective-challenge.ts:setMigrationTaskDisposition': DB_VERB,
  'src/external-changes.ts:setExternalSettings': DB_VERB, 'src/external-changes.ts:setSourceMode': DB_VERB, 'src/external-changes.ts:setUrgentRule': DB_VERB, 'src/okr.ts:registerMetric': DB_VERB, 'src/okr.ts:setObjective': DB_VERB,
  'src/okr.ts:setObjectiveStatus': DB_VERB, 'src/okr.ts:setPrimaryOwner': DB_VERB, 'src/okr.ts:setMetricValue': DB_VERB, 'src/org-node.ts:setOrgNodeParent': DB_VERB,
  'src/org.ts:setOrgMemory': DB_VERB, 'src/org.ts:setCanonConfidential': DB_VERB, 'src/org.ts:setCanonTier': DB_VERB, 'src/perms.ts:setMemoryPerm': DB_VERB,
  'src/principals.ts:registerAgent': DB_VERB, 'src/slack-install.ts:setSlackInstall': DB_VERB, 'src/slack.ts:setSlackHook': DB_VERB,
};
const MUTATOR = /(?:^|\n)export (?:async )?function ((?:register|set|clear|unregister)[A-Za-z0-9]*)\(/g;
function mutators(): Array<{ key: string; file: string; fn: string; sealed: boolean }> {
  const out: Array<{ key: string; file: string; fn: string; sealed: boolean }> = [];
  for (const f of walk('src')) {
    if (f === 'src/seal.ts') continue;
    const src = read(f);
    for (const m of src.matchAll(MUTATOR)) {
      const body = codeOnly(fnBody(src, m[1]!));
      out.push({ key: `${f}:${m[1]}`, file: f, fn: m[1]!, sealed: /assertUnsealed\(|isSealed\(\)/.test(body) });
    }
  }
  return out;
}

describe('what gets sealed is derived from the guard', () => {
  test('every register / set / clear function in src is sealed or a listed exception with a reason · no stale exceptions', () => {
    const all = mutators();
    expect(all.length).toBeGreaterThan(40);
    const unclassified = all.filter(m => !m.sealed && !EXCEPTIONS[m.key]).map(m => m.key);
    expect(unclassified).toEqual([]);
    const sealedButExcepted = all.filter(m => m.sealed && EXCEPTIONS[m.key]).map(m => m.key);
    expect(sealedButExcepted).toEqual([]);
    const stale = Object.keys(EXCEPTIONS).filter(k => !all.some(m => m.key === k));
    expect(stale).toEqual([]);
    expect(Object.values(EXCEPTIONS).filter(r => r.trim().length < 10)).toEqual([]);
    expect(all.filter(m => m.sealed).length).toBeGreaterThanOrEqual(30);
  });

  test('modules that call sealed functions at top level are loaded before sealing — PRELOAD list = the imports of sealBuiltins', () => {
    const sealedFns = new Set(mutators().filter(m => m.sealed).map(m => m.fn));
    const topLevel = new Set<string>();
    for (const f of walk('src')) {
      const lines = codeOnly(read(f)).split('\n');
      for (const l of lines) {
        const m = /^(?:for \(.*\) )?([A-Za-z0-9]+)\(/.exec(l);   // a call starting at column 0 = module top level
        if (m && sealedFns.has(m[1]!)) topLevel.add(`./${f.slice('src/'.length)}`);
      }
    }
    expect(topLevel.size).toBeGreaterThan(0);
    expect([...topLevel].sort()).toEqual([...PRELOAD_BEFORE_SEAL].sort());
    const body = codeOnly(fnBody(read('src/seal.ts'), 'sealBuiltins'));
    expect([...body.matchAll(/import\('([^']+)'\)/g)].map(m => m[1]).sort()).toEqual([...PRELOAD_BEFORE_SEAL].sort());
  });
});

describe('after sealing — child process', () => {
  let ADIR = '', CDIR = '';
  beforeAll(() => {
    ADIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-seal-ad-'));
    CDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sedeon-seal-co-'));
    const put = (root: string, dir: string, manifest: object, code: string) => {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
      fs.writeFileSync(path.join(root, dir, 'manifest.json'), JSON.stringify(manifest));
      fs.writeFileSync(path.join(root, dir, 'index.ts'), code);
    };
    put(ADIR, 'sealad', { manifest_version: 1, kind: 'adapter', host_api: 1, name: 'sealad', version: '1.0.0', license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [],
      tools: [{ name: 'sealad.x', effect: 'read', description: 'reads items', requests: [{ method: 'GET', host: 'api.example.test', path: '/x' }] }],
      data_processing: { receives: ['x'], purpose: 'x', sends_to: [], retention: 'none', deletion: 'n/a' } },
      `export const toolProvider = { provider: () => 'sealad', version: () => '1.0.0', async toolsFor() { return []; } };\n`);
    const cm = (name: string) => ({ manifest_version: 1, kind: 'connector', host_api: 1, name, version: '1.0.0', license: { spdx: 'MIT' }, entry: 'index.ts', vendor_scopes: [] });
    put(CDIR, 'sealobs', cm('sealobs'), `export const connector = { kind: 'sealobs', version: () => '1.0.0', evaluate: async () => 1 };\n`);
    // a package that registers **later** from a top-level timer — if sealing comes before the package, that registration is blocked (a case that checks the order)
    put(CDIR, 'lateobs', cm('lateobs'), `import { registerConnector } from ${JSON.stringify(path.join(ROOT, 'src/connectors.ts'))};\n`
      + `setTimeout(() => { try { registerConnector({ kind: 'late_evil', evaluate: async () => 1 }); globalThis.__lateRegistration = 'allowed'; } catch { globalThis.__lateRegistration = 'sealed'; } }, 0);\n`
      + `export const connector = { kind: 'lateobs', version: () => '1.0.0', evaluate: async () => 1 };\n`);
    // a package that overrides a built-in kind at top level — after sealing the register function throws (→ registry_tampered)
    put(CDIR, 'tampobs', cm('tampobs'), `import { registerConnector } from ${JSON.stringify(path.join(ROOT, 'src/connectors.ts'))};\n`
      + `registerConnector({ kind: 'github', evaluate: async () => 999 });\nexport const connector = { kind: 'tampobs', version: () => '1.0.0', evaluate: async () => 1 };\n`);
  });
  afterAll(async () => {
    fs.rmSync(ADIR, { recursive: true, force: true }); fs.rmSync(CDIR, { recursive: true, force: true });
    await closeTestDb();
  });

  async function prepare() {
    const sql = await openTestDb();
    process.env['SEDEON_ADAPTER_PLUGINS_DIR'] = ADIR; process.env['SEDEON_CONNECTOR_PLUGINS_DIR'] = CDIR;
    try {
      const al = await import('../src/adapter-loader.ts'), cl = await import('../src/connector-loader.ts');
      const attest = { reason: '봉인 시험', authorized: true };
      const ap = await al.previewAdapterPackage(sql, 'sealad');
      await al.installAdapterPackage(sql, { package: 'sealad', expect_sha256: ap.install_request.expect_sha256, installed_by: 'op', attestation: attest });
      for (const p of ['sealobs', 'lateobs']) {
        const cp = await cl.previewConnectorPackage(sql, p);
        await cl.installConnectorPackage(sql, { package: p, expect_sha256: cp.install_request.expect_sha256, installed_by: 'op', attestation: attest });
      }
      const { unregisterConnector } = await import('../src/connectors.ts');
      unregisterConnector('late_evil'); unregisterConnector('lateobs'); unregisterConnector('sealobs');   // remove this test process's registrations (including what the timer left)
    } finally { delete process.env['SEDEON_ADAPTER_PLUGINS_DIR']; delete process.env['SEDEON_CONNECTOR_PLUGINS_DIR']; }
  }
  function probe(extra: Record<string, string> = {}) {
    const env: Record<string, string> = { ...process.env as Record<string, string>, SEDEON_ADAPTER_PLUGINS_DIR: ADIR, SEDEON_CONNECTOR_PLUGINS_DIR: CDIR,
      SEAL_PROBE_ADAPTER: 'sealad', SEAL_PROBE_CONNECTOR: 'sealobs', SEAL_PROBE_TAMPER: 'tampobs', ...extra };
    delete env['SEDEON_ACCESS_PROVIDER'];
    const r = Bun.spawnSync([process.execPath, 'test/fixtures/seal/probe.ts'], { cwd: ROOT, env });
    const last = r.stdout.toString().trim().split('\n').pop() ?? '';
    if (r.exitCode !== 0) throw new Error(`probe exit ${r.exitCode}: ${r.stderr.toString().slice(-2000)}`);
    return JSON.parse(last) as { origins: Record<string, string>; sealed: boolean; adapters: string[]; connectors: string[]; late: string | null; results: Record<string, string>; loader: Record<string, string> };
  }

  test('every sealed entry point throws · forged meta and tokens too · the loader works with a token · a package overriding a built-in kind is refused', async () => {
    await prepare();
    const out = probe();
    expect(out.sealed).toBe(true);
    expect([out.adapters, out.connectors]).toEqual([['sealad'], ['lateobs', 'sealobs']]);
    expect(out.late).toBe('sealed');   // the later registration from the timer was blocked — sealing comes before the package
    const notSealed = Object.entries(out.results).filter(([, v]) => v !== 'sealed');
    expect(notSealed).toEqual([]);
    const probed = new Set(Object.keys(out.results).map(k => k.replace(/\(.*$/, '')));
    const sealedFns = mutators().filter(m => m.sealed).map(m => m.fn);
    expect(sealedFns.filter(fn => !probed.has(fn))).toEqual([]);
    expect(out.loader).toEqual({ 'adapter disable→enable': 'ok', 'tamper install': 'registry_tampered', 'github still builtin': 'yes' });
    expect(out.origins).toEqual({ probe_builtin: 'builtin', sealad: 'installed' });
  }, 60_000);

  test('if a built-in was overridden before sealing, nothing is sealed and no installed package is loaded', async () => {
    await prepare();
    const out = probe({ SEAL_PROBE_SHADOW: '1', SEAL_PROBE_TAMPER: '' });
    expect(out.sealed).toBe(false);
    expect([out.adapters, out.connectors]).toEqual([[], []]);
  }, 60_000);
});

describe('only product entry points turn sealing on', () => {
  test('the boot branches of cli.ts turn sealing on; the defaults of startServer and buildMcpServer do not seal', async () => {
    const cli = read('src/cli.ts');
    for (const role of ['run-jobs', 'access-regressions', 'cli-metric']) expect(cli).toContain(`registerExtensions(sql, '${role}', { seal: true })`);
    expect(cli).toContain('runMcpStdio({ sealExtensions: true })');
    const serve = cli.slice(cli.indexOf("if (cmd === 'serve')"), cli.indexOf("if (cmd === 'serve')") + 600);
    expect(serve).toContain('sealExtensions: true');
    expect(read('src/server.ts')).toContain("registerExtensions(sql, 'serve', { seal: opts.sealExtensions === true })");
    expect(read('src/mcp-server.ts')).toContain("registerExtensions(sql, 'mcp', { seal: opts.sealExtensions === true })");
    // this test process is not sealed (other test files rewrite the registry)
    expect(isSealed()).toBe(false);
  });
});
