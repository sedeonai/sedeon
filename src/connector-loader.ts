import * as path from 'node:path';
import type { DB } from './db.ts';
import { now } from './db.ts';
import { registerConnector, unregisterConnector, reservedConnectorKinds, claimConnectorLoaderToken, type Connector } from './connectors.ts';
import { readPackage, verifySignature, admitExtension, type InstallRequest, type LoadRequest, type PackageRead, type SignatureCheck } from './extension-package.ts';
import { parseManifest, type ConnectorManifest, type RefusalReason } from './extension-manifest.ts';
import { admitContext, auditRefusal, recordInstall, currentInstall, setInstallEnabled, installHistory, livePointers, loadedFrom, ExtensionRefused, type InstallRow, type LoadedInstall } from './extension-installs.ts';
import { importAdmittedEntry, CodeLoadRefused } from './extension-code-load.ts';
import { canonicalJson } from './pack-manifest.ts';

/** The only root install code may be loaded from (allowlist) — paths and URLs outside it are refused on the import side. */
function pluginsDir(): string {
  return process.env['SEDEON_CONNECTOR_PLUGINS_DIR'] ?? path.resolve(process.cwd(), 'plugins/connectors');
}

/** kind is read once and used for both the reserved-name check and pinning — with a getter, the check and the registration could yield different names. */
function asConnector(mod: unknown): Connector {
  const m = mod as { connector?: unknown; default?: unknown };
  const c = (m?.connector ?? m?.default) as Connector | undefined;
  const kind = c?.kind;
  if (!c || typeof kind !== 'string' || typeof c.evaluate !== 'function') {
    throw new ExtensionRefused('identity_mismatch', `connector loader: module must export a Connector { kind: string, evaluate: fn }`);
  }
  if (reservedConnectorKinds().has(kind)) {
    throw new ExtensionRefused('reserved_name', `connector loader: kind '${kind}' is reserved for a built-in connector — an installed package cannot use it`);
  }
  return confine(c, kind);
}

/** A copy made from the checked kind and methods read once — so a swap after registration cannot yield something different from what was checked. */
function confine(c: Connector, kind: string): Connector {
  const { evaluate, freshnessMs, evidence, version, configKeys } = c;
  return {
    kind,
    evaluate: (rt) => evaluate.call(c, rt),
    ...(typeof freshnessMs === 'function' ? { freshnessMs: () => freshnessMs.call(c) } : {}),
    ...(typeof evidence === 'function' ? { evidence: (config: Record<string, unknown> | null) => evidence.call(c, config) } : {}),
    ...(typeof version === 'function' ? { version: () => version.call(c) } : {}),
    ...(typeof configKeys === 'function' ? { configKeys: () => configKeys.call(c) } : {}),
  };
}

const HOST_META = new Map<string, LoadedInstall>();
const LOADER = claimConnectorLoaderToken();
const REFUSED = new Map<string, { install_id: string | null; reason: string }>();

async function importChecked(read: PackageRead, m: ConnectorManifest): Promise<Connector> {
  let mod: unknown;
  try { mod = await importAdmittedEntry('connector', read, m.entry, pluginsDir()); }
  catch (e) { if (e instanceof CodeLoadRefused) throw new ExtensionRefused(e.reason, e.message); throw e; }
  const c = asConnector(mod);
  if (c.kind !== m.name) throw new ExtensionRefused('identity_mismatch', `code exports kind '${c.kind}', manifest says '${m.name}'`);
  const v = c.version?.();
  if (v !== undefined && v !== m.version) throw new ExtensionRefused('identity_mismatch', `code version() is ${JSON.stringify(v)}, manifest says '${m.version}'`);
  return c;
}

/** Kept in the install record so describe can answer from the DB alone, and re-derived at load to compare — the JSON round trip is to match the shape jsonb returns. */
function describeCode(c: Connector): Record<string, unknown> {
  return JSON.parse(JSON.stringify({ config_keys: c.configKeys?.() ?? null, freshness_ms: c.freshnessMs?.() ?? null, evidence: c.evidence?.(null) ?? null, version: c.version?.() ?? null })) as Record<string, unknown>;
}

// Load only when the bytes and the description equal the install record — describe shows the DB's description, so if they differ the screen would be false.
// Even if refused, leave the enabled flag as is — the refusal shows up as an observation failure (off) of this process.
async function loadInstalledConnector(sql: DB, kind: string, host_role: string, actor: string, ts: number = now()): Promise<LoadedInstall | null> {
  const cur = await currentInstall(sql, 'connector', kind);
  if (cur.enabled === null) return null;
  const ins = cur.install;
  const refuse = async (reason: RefusalReason, message: string, observed: string | null): Promise<never> => {
    REFUSED.set(kind, { install_id: ins?.id ?? null, reason });
    await auditRefusal(sql, 'EXTENSION_LOAD_REFUSED', { kind: 'connector', name: kind, reason, message, package_dir: ins?.package_dir ?? cur.module ?? kind,
      package_id: ins?.package_id ?? null, expected_sha256: ins?.content_sha256 ?? null, observed_sha256: observed, host_role, actor }, ts);
    throw new ExtensionRefused(reason, message);
  };
  if (!ins) return refuse('legacy_no_install_record', `'${kind}' was installed before the install ledger — reinstall it as a package (preview → install with its sha256)`, null);
  const { read, admission } = await judgeConnector(sql, ins.package_dir, { load: { recorded_sha256: ins.content_sha256 } });
  if (!admission.admitted) return refuse(admission.reason, admission.message, read.content_sha256);
  let c: Connector;
  try { c = await importChecked(read, admission.manifest as ConnectorManifest); }
  catch (e) { if (e instanceof ExtensionRefused) return refuse(e.reason as RefusalReason, e.message, read.content_sha256); throw e; }
  const was = (ins.descriptor ?? {}) as Record<string, unknown>, is = describeCode(c);
  const changed = [...new Set([...Object.keys(was), ...Object.keys(is)])].sort().filter(k => canonicalJson(was[k] ?? null) !== canonicalJson(is[k] ?? null));
  if (ins.descriptor === null || changed.length) {
    return refuse('descriptor_changed', `the installed bytes now describe themselves differently: ${(ins.descriptor === null ? ['descriptor'] : changed)
      .map(k => `${k} ${canonicalJson(was[k] ?? null)} → ${canonicalJson(is[k] ?? null)}`).join('; ')} — code that reads its environment cannot be described by its install record`, read.content_sha256);
  }
  registerConnector(c, LOADER);
  const meta = loadedFrom(ins);
  HOST_META.set(kind, meta);
  REFUSED.delete(kind);
  return meta;
}

/** off = an observer that should be on is absent now (recorded as an observation failure) · not_loaded_here = this process did not load it (it did not try, so nothing is recorded). */
export type ConnectorAvailability =
  | { state: 'loaded'; extension_install_id: string | null; version: string | null }
  | { state: 'off'; reason: 'disabled' | 'refused' | 'version_changed' | 'legacy'; detail?: string; install_id: string | null }
  | { state: 'not_loaded_here' };
export async function connectorAvailability(sql: DB, kind: string): Promise<ConnectorAvailability> {
  const { builtinConnectorKinds, isBuiltinConnector, getConnector, connectorVersion } = await import('./connectors.ts');
  if (builtinConnectorKinds().has(kind)) {
    // Lineage is 'builtin' only when it is the built-in instance itself — one overwritten outside the loader has an unknown source, so null.
    return getConnector(kind) ? { state: 'loaded', extension_install_id: isBuiltinConnector(kind) ? 'builtin' : null, version: connectorVersion(kind) } : { state: 'not_loaded_here' };
  }
  const ptr = (await livePointers(sql, 'connector', [kind])).get(kind);
  if (!ptr) return { state: 'not_loaded_here' };
  if (!ptr.enabled) return { state: 'off', reason: 'disabled', install_id: ptr.install_id };
  if (ptr.install_id === null) return { state: 'off', reason: 'legacy', install_id: null };
  const meta = HOST_META.get(kind);
  if (meta && meta.install_id !== ptr.install_id) return { state: 'off', reason: 'version_changed', install_id: ptr.install_id };
  if (meta && getConnector(kind)) return { state: 'loaded', extension_install_id: meta.install_id, version: meta.version };
  const refused = REFUSED.get(kind);
  if (refused && refused.install_id === ptr.install_id) return { state: 'off', reason: 'refused', detail: refused.reason, install_id: ptr.install_id };
  return { state: 'not_loaded_here' };
}

/** Preview, install, reload and load all go through this judgement — so policy does not split by entrance. */
async function judgeConnector(sql: DB, pkg: string, request?: InstallRequest | LoadRequest) {
  const read = readPackage('connector', pkg);
  const parsed = parseManifest(read.manifest_raw);
  const m = parsed.ok && parsed.manifest.kind === 'connector' ? parsed.manifest as ConnectorManifest : null;
  const name = m?.name ?? pkg;
  const sig = await verifySignature(read.signature_jws, { package_id: m?.package_id ?? null, version: m?.version ?? '', content_sha256: read.content_sha256 });
  // Block reserved names before import — so code that would be refused is not executed.
  const ctx = await admitContext(sql, 'connector', name, read, reservedConnectorKinds(), m ? (m.package_id ?? `local/${m.name}`) : null);
  return { read, sig, admission: admitExtension('connector', read, sig, ctx, request), name };
}

/** Imports and records nothing. The grade of an installed connector cannot be claimed by manifest, so it is always weak (only built-in instances get a grade). */
export async function previewConnectorPackage(sql: DB, pkg: string) {
  const { read, sig, admission } = await judgeConnector(sql, pkg);
  const ok = admission.admitted ? admission : null;
  const m = ok?.manifest as ConnectorManifest | undefined;
  // A connector's description only comes out by importing it, and preview does not import — so count only the connections it would catch, without a description (null).
  const { linksNeedingRecheck } = await import('./needs.ts');
  const lr = m ? await linksNeedingRecheck(sql, 'connector', m.name, null) : { recheck: 0, bound: 0 };
  return {
    kind: 'connector' as const, package: pkg, need_links_recheck: lr.recheck, need_links_bound: lr.bound,
    admission: ok ? { admitted: true as const } : { admitted: false as const, reason: (admission as { reason: string }).reason, message: (admission as { message: string }).message },
    identity: ok ? { name: ok.manifest.name, package_id: ok.origin.package_id, version: ok.manifest.version, entry: m!.entry } : null,
    provenance: ok ? { origin_tier: ok.origin.tier, origin_basis: ok.origin.basis, publisher: ok.origin.publisher, content_sha256: read.content_sha256,
      manifest_sha256: read.manifest_sha256, files: read.files, signature: sig, evidence_ceiling: 'weak',
      isolation: { status: 'not_applied', runs_in: ['serve', 'run-jobs', 'cli-metric'],
        process_secrets: ['SEDEON_DATABASE_URL', 'SEDEON_KEK', 'SEDEON_AUTH_PRIVATE_KEY_PEM'].filter(k => !!process.env[k]) } } : null,
    declarations: m ? { vendor_scopes: m.vendor_scopes, requests: m.requests, data_processing: m.data_processing ?? null, license: m.license } : null,
    install_request: { expect_sha256: read.content_sha256, needs_attestation: ok?.origin.tier === 'local' },
  };
}

export interface InstallConnectorOpts {
  package: string;
  expect_sha256: string;
  replace_package?: string;
  installed_by: string;
  installed_jti?: string | null;
  /** Required for a local source — authorized is whether connector:install is still in the token's capabilities as is (admin:* and open mode do not pass). */
  attestation?: { reason: string; authorized: boolean };
  ts?: number;
}

async function installWith(sql: DB, o: InstallConnectorOpts, reload: boolean) {
  const ts = o.ts ?? now();
  const request: InstallRequest = {
    expect_sha256: o.expect_sha256, ...(o.replace_package ? { replace_package: o.replace_package } : {}),
    ...(o.attestation ? { attestation: { sub: o.installed_by, jti: o.installed_jti ?? null, reason: o.attestation.reason, authorized: o.attestation.authorized } } : {}),
  };
  const { read, sig, admission, name } = await judgeConnector(sql, o.package, request);
  const refuse = async (reason: string, message: string): Promise<never> => {
    await auditRefusal(sql, 'EXTENSION_INSTALL_REFUSED', { kind: 'connector', name, reason: reason as never, message, package_dir: o.package, expected_sha256: o.expect_sha256,
      observed_sha256: read.content_sha256, signature_key: sig.status === 'valid' ? (sig as Extract<SignatureCheck, { status: 'valid' }>).key_thumbprint : null, host_role: 'install', actor: o.installed_by }, ts);
    throw new ExtensionRefused(reason, message);
  };
  if (!admission.admitted) return refuse(admission.reason, admission.message);
  const m = admission.manifest as ConnectorManifest;
  let c: Connector;
  try { c = await importChecked(read, m); } catch (e) { if (e instanceof ExtensionRefused) return refuse(e.reason, e.message); throw e; }
  const r = await recordInstall(sql, { kind: 'connector', read, admission, installed_by: o.installed_by, installed_jti: o.installed_jti ?? null, descriptor: describeCode(c), reload, ts });
  registerConnector(c, LOADER);
  HOST_META.set(m.name, { install_id: r.install_id, package_id: admission.origin.package_id, version: m.version, content_sha256: read.content_sha256,
    origin_tier: admission.origin.tier, origin_basis: admission.origin.basis });
  return { kind: m.name, version: m.version, install_id: r.install_id, content_sha256: read.content_sha256, origin_tier: admission.origin.tier, origin_basis: admission.origin.basis, unchanged: r.unchanged };
}

export async function installConnectorPackage(sql: DB, opts: InstallConnectorOpts | { module: string }) {
  if ('module' in opts) throw new ExtensionRefused('manifest_invalid', 'connector installs take a package directory now — put manifest.json + entry in plugins/connectors/<package>/, preview it, then install with its sha256');
  return installWith(sql, opts, false);
}

export async function reloadConnectorPackage(sql: DB, kind: string, actor: string, o: { expect_sha256: string; installed_jti?: string | null; attestation?: { reason: string; authorized: boolean }; ts?: number }) {
  const cur = await currentInstall(sql, 'connector', kind);
  if (cur.legacy) throw new ExtensionRefused('legacy_no_install_record', `'${kind}' was installed before the install ledger — there is no recorded package to reload; install it as a package (preview → install with its sha256)`);
  if (!cur.install) return false as const;
  return installWith(sql, { package: cur.install.package_dir, expect_sha256: o.expect_sha256, installed_by: actor,
    ...(o.installed_jti !== undefined ? { installed_jti: o.installed_jti } : {}), ...(o.attestation ? { attestation: o.attestation } : {}), ...(o.ts ? { ts: o.ts } : {}) }, true);
}

export async function connectorHistory(sql: DB, kind: string): Promise<InstallRow[]> {
  return installHistory(sql, 'connector', kind);
}

export interface ConnectorPackageRow {
  kind: string; module: string; version: string | null; enabled: boolean;
  installed_by: string | null; installed_at: number; updated_at: number;
}

/** Enabling loads first and records after — if the load is refused, no row is left enabled. Disabling always works. */
export async function setConnectorEnabled(
  sql: DB, kind: string, enabled: boolean, actor: string, ts: number = now(),
): Promise<boolean> {
  if (enabled) { if (!(await loadInstalledConnector(sql, kind, 'enable', actor, ts))) return false; }
  else {
    if ((await currentInstall(sql, 'connector', kind)).enabled === null) return false;
    unregisterConnector(kind, LOADER); HOST_META.delete(kind);
  }
  return setInstallEnabled(sql, 'connector', kind, enabled, actor, undefined, ts);
}

export async function listConnectorPackages(sql: DB): Promise<ConnectorPackageRow[]> {
  return sql<ConnectorPackageRow[]>`
    SELECT kind, module, version, enabled, installed_by, installed_at, updated_at
      FROM connector_packages ORDER BY kind`;
}

/** The resident view has fixed keys (a test guards it) — installed version, source and load state go only in the operator view. */
export type ConnectorView = 'resident' | 'operator';

/** Answers from the DB, not this process's registry — so the resident MCP, which does not load connector code, and api mode see the same list. */
export async function describeConnectors(sql: DB, opts: { view?: ConnectorView } = {}) {
  const view = opts.view ?? 'resident';
  const { builtinConnectorKinds, builtinConnector, getConnector, connectorCapability, evidenceCeiling, failedIndependenceAxes } = await import('./connectors.ts');
  const packages = await listConnectorPackages(sql);
  const byKind = new Map(packages.map(p => [p.kind, p]));
  const installs = await sql<Array<{ kind: string; install_id: string | null; version: string | null; package_id: string | null; content_sha256: string | null;
    origin_tier: string | null; origin_basis: string | null; descriptor: Record<string, unknown> | null }>>`
    SELECT p.kind, p.install_id, i.version, i.package_id, i.content_sha256, i.origin_tier, i.origin_basis, i.descriptor
      FROM connector_packages p LEFT JOIN extension_installs i ON i.id = p.install_id ORDER BY p.kind`;
  const grade = (kind: string) => {
    const cap = connectorCapability(kind, null);
    // the default grade seen without config — an approved config can raise it, or the connector's config can lower it
    return { evidence_ceiling: evidenceCeiling(cap), committed_eligible: evidenceCeiling(cap) !== 'weak', independence_gaps: failedIndependenceAxes(cap) };
  };
  const builtins = [...builtinConnectorKinds()].map(kind => {
    const conn = builtinConnector(kind)!;
    return { kind, origin: 'builtin' as const, version: conn.version?.() ?? 'builtin', freshness_ms: conn.freshnessMs?.() ?? null,
      config_keys: conn.configKeys?.() ?? null, evidence: conn.evidence?.(null) ?? null, ...grade(kind) };
  });
  const builtinKinds = builtinConnectorKinds();
  const installed = installs.filter(r => r.install_id && byKind.get(r.kind)?.enabled && !builtinKinds.has(r.kind)).map(r => {
    const pkg = byKind.get(r.kind)!, d = r.descriptor ?? {};
    const row = { kind: r.kind, origin: 'installed' as const, module: pkg.module, enabled: pkg.enabled,
      version: (d['version'] as string | null | undefined) ?? r.version ?? 'builtin', freshness_ms: (d['freshness_ms'] as number | null | undefined) ?? null,
      config_keys: (d['config_keys'] as Record<string, string> | null | undefined) ?? null, evidence: (d['evidence'] as unknown) ?? null, ...grade(r.kind) };
    if (view === 'resident') return row;
    const meta = HOST_META.get(r.kind), refused = REFUSED.get(r.kind);
    const load_state = meta?.install_id === r.install_id && getConnector(r.kind) ? 'loaded' as const
      : refused && refused.install_id === r.install_id ? 'refused' as const : 'not_loaded_here' as const;
    return { ...row, install: { install_id: r.install_id, package_id: r.package_id, version: r.version, content_sha256: r.content_sha256,
      origin_tier: r.origin_tier, origin_basis: r.origin_basis }, load_state, ...(load_state === 'refused' ? { refused_reason: refused!.reason } : {}) };
  });
  const pkgs = view === 'resident' ? packages
    : packages.map(p => { const i = installs.find(r => r.kind === p.kind); return { ...p, install_id: i?.install_id ?? null, legacy: !i?.install_id }; });
  return { packages: pkgs, registered: [...builtins, ...installed] };
}

/** best-effort — if one is refused, load the rest (the load already left the refusal audit) */
export async function loadEnabledConnectorPackages(sql: DB, host_role: string = 'boot'): Promise<{ loaded: string[]; failed: Array<{ kind: string; reason: string; error: string }> }> {
  const rows = await sql<Array<{ kind: string }>>`SELECT kind FROM connector_packages WHERE enabled = TRUE ORDER BY kind`;
  const loaded: string[] = []; const failed: Array<{ kind: string; reason: string; error: string }> = [];
  for (const r of rows) {
    try { if (await loadInstalledConnector(sql, r.kind, host_role, `system:${host_role}`)) loaded.push(r.kind); }
    catch (e) { failed.push({ kind: r.kind, reason: e instanceof ExtensionRefused ? e.reason : 'error', error: (e as Error).message }); }
  }
  return { loaded, failed };
}

/** for tests — leaves the registry as is (unregisterConnector empties it) */
export function resetInstalledConnectors(): void { HOST_META.clear(); REFUSED.clear(); }
