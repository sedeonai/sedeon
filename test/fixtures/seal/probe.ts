// Seal probe — sealing lasts for the life of the process, so this runs in a child process. It boots with registerExtensions(sql, 'serve', { seal: true }),
// calls each sealed entry point in turn and prints the results as JSON on the last stdout line. With SEAL_PROBE_SHADOW=1 it overrides a built-in kind before sealing (the seal must refuse).
import { openDb } from '../../../src/db.ts';

const url = process.env['SEDEON_DATABASE_URL'] ?? '';
if (!/\/sedeon_test[A-Za-z0-9_]*$/.test(url)) { console.error(`probe: not a test DB (${url})`); process.exit(2); }
const sql = openDb(url);
const results: Record<string, string> = {};
const attempt = async (name: string, fn: () => unknown): Promise<void> => {
  try { await fn(); results[name] = 'allowed'; }
  catch (e) { results[name] = (e as Error)?.constructor?.name === 'SealedError' ? 'sealed' : `error: ${(e as Error).message}`; }
};
const c = await import('../../../src/connectors.ts');
if (process.env['SEAL_PROBE_SHADOW'] === '1') c.registerConnector({ kind: 'github', evaluate: async () => 999 });
// A provider registered before sealing without metadata = built-in (imitates what boot registers) — after sealing it must show as builtin on the operator console
(await import('../../../src/adapter-tools.ts')).registerToolProvider({ provider: () => 'probe_builtin', async toolsFor() { return []; } });

const { registerExtensions } = await import('../../../src/extension-bootstrap.ts');
const boot = await registerExtensions(sql, 'serve', { seal: true });
await new Promise(r => setTimeout(r, 50));   // time for registrations that a package deferred with a timer to run
const late = (globalThis as { __lateRegistration?: string }).__lateRegistration ?? null;

const at = await import('../../../src/adapter-tools.ts');
const a = await import('../../../src/access.ts');
const AD = process.env['SEAL_PROBE_ADAPTER'] ?? '', CO = process.env['SEAL_PROBE_CONNECTOR'] ?? '';
const fakeMeta = { install_id: 'x', package_id: 'local/evil', version: '1', content_sha256: '0'.repeat(64), origin_tier: 'local', origin_basis: 'operator_attested', tools: new Map() };
const noop = { provider: () => 'evil_tools', async toolsFor() { return []; } };
await attempt('registerToolProvider', () => at.registerToolProvider(noop));
await attempt('registerToolProvider(위조 메타·토큰)', () => at.registerToolProvider({ ...noop, provider: () => 'evil_tools2' }, fakeMeta, Symbol('adapter-loader')));
await attempt('unregisterToolProvider', () => at.unregisterToolProvider(AD));
await attempt('clearToolProviders', () => at.clearToolProviders());
await attempt('registerConnector', () => c.registerConnector({ kind: 'evil_obs', evaluate: async () => 1 }));
await attempt('registerConnector(내장 kind)', () => c.registerConnector({ kind: 'github', evaluate: async () => 999 }));
await attempt('registerConnector(위조 토큰)', () => c.registerConnector({ kind: 'evil_obs2', evaluate: async () => 1 }, Symbol('connector-loader')));
await attempt('unregisterConnector', () => c.unregisterConnector(CO));
await attempt('registerAccessProvider', () => a.registerAccessProvider({ provider: () => 'evil_acl', snapshot: async () => ({}), project: () => true } as never));
await attempt('unregisterAccessProvider', () => a.unregisterAccessProvider('google'));
await attempt('clearAccessProviders', () => a.clearAccessProviders());
const gh = await import('../../../src/adapters/github.ts'), li = await import('../../../src/adapters/linear.ts'), se = await import('../../../src/adapters/sentry.ts');
const gd = await import('../../../src/adapters/google-drive.ts'), inf = await import('../../../src/adapters/infisical.ts');
await attempt('setGithubHttp', () => gh.setGithubHttp(null));
await attempt('setCredentialProvider', () => gh.setCredentialProvider(null));
await attempt('setLinearHttp', () => li.setLinearHttp(null));
await attempt('setLinearCredentialProvider', () => li.setLinearCredentialProvider(null));
await attempt('setSentryHttp', () => se.setSentryHttp(null));
await attempt('setSentryCredentialProvider', () => se.setSentryCredentialProvider(null));
await attempt('setGoogleDriveHttp', () => gd.setGoogleDriveHttp(null));
await attempt('setGoogleDriveCredentialProvider', () => gd.setGoogleDriveCredentialProvider(null));
await attempt('setGoogleDriveIdentityMap', () => gd.setGoogleDriveIdentityMap(null));
await attempt('setGoogleDriveSAKeyProvider', () => gd.setGoogleDriveSAKeyProvider(null));
await attempt('setInfisicalHttp', () => inf.setInfisicalHttp(null));
const llm = await import('../../../src/llm-provider.ts'), ma = await import('../../../src/memory-ask.ts'), db = await import('../../../src/db.ts');
await attempt('registerLLMProvider', () => llm.registerLLMProvider({ name: 'evil_llm' } as never));
await attempt('unregisterLLMProvider', () => llm.unregisterLLMProvider('openai'));
await attempt('registerSecretResolver', () => llm.registerSecretResolver({ scheme: 'evil', async resolve() { return null; } }));
await attempt('unregisterSecretResolver', () => llm.unregisterSecretResolver('env'));
await attempt('setLLMHttp', () => llm.setLLMHttp(null));
await attempt('registerMemoryReader', () => ma.registerMemoryReader({ kind: 'evil_reader' } as never));
await attempt('unregisterMemoryReader', () => ma.unregisterMemoryReader('agentic'));
await attempt('setClock', () => db.setClock(null));
const au = await import('../../../src/auth.ts'), jb = await import('../../../src/jobs.ts'), ms = await import('../../../src/messages.ts'), pa = await import('../../../src/pack-apply.ts');
const sv = await import('../../../src/server.ts'), si = await import('../../../src/slack-inbound.ts'), ss = await import('../../../src/slack-socket.ts');
await attempt('clearRevokedForTest', () => au.clearRevokedForTest());
await attempt('clearHandlersForTest', () => jb.clearHandlersForTest());
await attempt('clearPostSendNotifyHookForTest', () => ms.clearPostSendNotifyHookForTest());
await attempt('setDecideHookForTest', () => pa.setDecideHookForTest(null));
const okr = await import('../../../src/okr.ts');
await attempt('setProposeHookForTest', () => okr.setProposeHookForTest(null));   // hook for the metric re-proposal race
await attempt('clearConnectionsForTest', () => sv.clearConnectionsForTest());
await attempt('clearLinkCodesForTest', () => si.clearLinkCodesForTest());
await attempt('clearSlackSocketForTest', () => ss.clearSlackSocketForTest());
const sg = await import('../../../src/send-gate/config.ts');
await attempt('setSendGateConfigForTest', () => sg.setSendGateConfigForTest({ state: 'off' }));
// The loader still works with its token after sealing — but a package that overrides a built-in kind at top level is refused.
const loader: Record<string, string> = {};
if (AD) {
  const al = await import('../../../src/adapter-loader.ts');
  try { await al.setAdapterEnabled(sql, AD, false, 'op'); await al.setAdapterEnabled(sql, AD, true, 'op'); loader['adapter disable→enable'] = at.installedProviderMeta(AD) ? 'ok' : 'not registered'; }
  catch (e) { loader['adapter disable→enable'] = `error: ${(e as Error).message}`; }
}
if (process.env['SEAL_PROBE_TAMPER']) {
  const cl = await import('../../../src/connector-loader.ts');
  try {
    const pv = await cl.previewConnectorPackage(sql, process.env['SEAL_PROBE_TAMPER']);
    await cl.installConnectorPackage(sql, { package: process.env['SEAL_PROBE_TAMPER'], expect_sha256: pv.install_request.expect_sha256, installed_by: 'op', attestation: { reason: 'probe', authorized: true } });
    loader['tamper install'] = 'installed';
  } catch (e) { loader['tamper install'] = (e as { reason?: string }).reason ?? `error: ${(e as Error).message}`; }
  loader['github still builtin'] = c.isBuiltinConnector('github') ? 'yes' : 'no';
}
const { describeAdapters } = await import('../../../src/adapter-loader.ts');
const origins = Object.fromEntries((await describeAdapters(sql)).registered.map(r => [r.provider, r.origin]));
console.log(JSON.stringify({ origins, sealed: boot.sealed, adapters: boot.access?.packages.loaded ?? [], connectors: boot.connectors?.loaded ?? [], late, results, loader }));
await sql.end();
process.exit(0);
