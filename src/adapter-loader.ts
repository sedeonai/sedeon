import * as path from 'node:path';
import type { DB } from './db.ts';
import { now } from './db.ts';
import { registerToolProvider, unregisterToolProvider, listToolProviders, installedProviderMeta, isSealedBuiltinToolProvider, claimToolProviderLoaderToken, type ToolProvider, type AdapterTool } from './adapter-tools.ts';
import { listAccessProviders } from './access.ts';
import { changeSourceMismatch } from './external-changes.ts';
import { readPackage, verifySignature, admitExtension, type InstallRequest, type LoadRequest, type PackageRead, type SignatureCheck } from './extension-package.ts';
import { parseManifest, type AdapterManifest, type RefusalReason } from './extension-manifest.ts';
import { admitContext, auditRefusal, recordInstall, currentInstall, setInstallEnabled, installHistory, loadedFrom, ExtensionRefused, type InstallRow, type LoadedInstall } from './extension-installs.ts';
import { importAdmittedEntry, CodeLoadRefused } from './extension-code-load.ts';

function pluginsDir(): string {
  return process.env['SEDEON_ADAPTER_PLUGINS_DIR'] ?? path.resolve(process.cwd(), 'plugins/adapters');
}

/** Blocks not only tool namespaces but also built-in credential names and access-observation names — a package's credential share is its provider() name, so an overlap would receive a built-in credential. Add any new core MCP tool namespace here (a test cross-checks). */
export const RESERVED_PROVIDER_NAMES: ReadonlySet<string> = new Set([
  'action', 'agent', 'audit', 'belief', 'beliefs', 'canon', 'dimension', 'isolation', 'meeting', 'memory', 'messages',
  'okr', 'org', 'planning', 'platform', 'resolution', 'result', 'stop', 'task', 'urgent',
  'files',
  'events',
  'external',
  'drive', 'google', 'google_drive',
]);

const PROVIDER_RE = /^[a-z][a-z0-9_]*$/;

function asToolProvider(mod: unknown): { tp: ToolProvider; name: string } {
  const m = mod as { toolProvider?: unknown; default?: unknown };
  const p = (m?.toolProvider ?? m?.default) as Partial<ToolProvider> | undefined;
  if (!p || typeof p.provider !== 'function' || typeof p.toolsFor !== 'function') {
    throw new ExtensionRefused('identity_mismatch', 'adapter loader: module must export a ToolProvider { provider(): string, toolsFor(host): Promise<AdapterTool[]> }');
  }
  const name = p.provider();
  if (typeof name !== 'string' || !PROVIDER_RE.test(name)) {
    throw new ExtensionRefused('identity_mismatch', `adapter loader: provider() must return a namespace — lowercase letters, digits, '_' (e.g. 'acme_crm'; got ${JSON.stringify(name)})`);
  }
  if (RESERVED_PROVIDER_NAMES.has(name)) {
    throw new ExtensionRefused('reserved_name', `adapter loader: provider '${name}' is reserved (core tool namespace or built-in provider)`);
  }
  if (p.credentialAdapter !== undefined) {
    if (typeof p.credentialAdapter !== 'function') throw new ExtensionRefused('identity_mismatch', 'adapter loader: credentialAdapter must be a function when present');
    const cred = p.credentialAdapter();
    if (cred !== name) {
      throw new ExtensionRefused('identity_mismatch', `adapter loader: an installed package reads only its own credentials — credentialAdapter() must be '${name}' or absent (got ${JSON.stringify(cred)})`);
    }
  }
  return { tp: p as ToolProvider, name };
}

/** The name and credential share are pinned to the package name, and the function and tool fields are captured at their current values — package code could later swap the object or return a different value on each call. */
function confine(tp: ToolProvider, name: string): ToolProvider {
  const wrap = (t: AdapterTool): AdapterTool => {
    const handler = t.handler;
    return { name: t.name, description: t.description, inputSchema: t.inputSchema, handler: (input, host) => handler.call(t, input, host) };
  };
  const v = (tp as { version?: () => unknown }).version?.();
  const cs = tp.changeSource;
  const pull = cs && typeof cs.pull === 'function' ? cs.pull : undefined;
  const parse = cs && typeof cs.parse === 'function' ? cs.parse : undefined;
  return {
    provider: () => name,
    credentialAdapter: () => name,
    async toolsFor(host) { return (await tp.toolsFor(host)).map(wrap); },
    ...(typeof v === 'string' ? { version: () => v } : {}),
    ...(pull || parse ? { changeSource: {
      ...(pull ? { pull: (input: Parameters<NonNullable<typeof pull>>[0], host: Parameters<NonNullable<typeof pull>>[1]) => pull.call(cs, input, host) } : {}),
      ...(parse ? { parse: (req: Parameters<NonNullable<typeof parse>>[0]) => parse.call(cs, req) } : {}),
    } } : {}),
  } as ToolProvider;
}

// Providers loaded from a package are told apart only by the registry's install meta — if the loader kept its own record, 'installed' and 'registered' would diverge.
// There are only two ways to load code, install and load — no import path bypasses the verdict and the ledger.
/** The token is handed out only once, so the module takes it when it loads — this module imports the package, so package code cannot take it first. */
const LOADER = claimToolProviderLoaderToken();
const REFUSED = new Map<string, { install_id: string | null; reason: string }>();

/** The verdict blocks reserved names before import — what is checked again here is a provider the platform registered between the verdict and registration (async). */
async function importChecked(read: PackageRead, m: AdapterManifest): Promise<ToolProvider> {
  let mod: unknown;
  try { mod = await importAdmittedEntry('adapter', read, m.entry, pluginsDir()); }
  catch (e) { if (e instanceof CodeLoadRefused) throw new ExtensionRefused(e.reason, e.message); throw e; }
  const { tp, name } = asToolProvider(mod);
  if (name !== m.name) throw new ExtensionRefused('identity_mismatch', `code exports provider '${name}', manifest says '${m.name}'`);
  const v = (tp as { version?: () => unknown }).version?.();
  if (v !== undefined && v !== m.version) throw new ExtensionRefused('identity_mismatch', `code version() is ${JSON.stringify(v)}, manifest says '${m.version}'`);
  if (listToolProviders().some(x => x.provider() === m.name) && !installedProviderMeta(m.name)) throw new ExtensionRefused('reserved_name', `provider '${m.name}' is already registered by the platform`);
  const credOwner = listToolProviders().find(x => !installedProviderMeta(x.provider()) && (x.credentialAdapter?.() ?? x.provider()) === m.name);
  if (credOwner) throw new ExtensionRefused('reserved_name', `'${m.name}' is the credential namespace of platform provider '${credOwner.provider()}' — an installed package cannot use it`);
  const mismatch = changeSourceMismatch(m.changes, tp.changeSource);
  if (mismatch) throw new ExtensionRefused('identity_mismatch', mismatch);
  return tp;
}
function registerInstalled(tp: ToolProvider, m: AdapterManifest, install: LoadedInstall): void {
  registerToolProvider(confine(tp, m.name), { ...install, ...(m.changes ? { changes: m.changes } : {}), tools: new Map(m.tools.map(t => [t.name, { effect: t.effect, description: t.description, ...(t.outbound !== undefined ? { outbound: t.outbound } : {}), ...(t.acts_on ? { acts_on: t.acts_on } : {}) }])) }, LOADER);
}

/** The enabled flag is left as is even on refusal — the system does not switch off the operator's intent (changed bytes arrive as a new install). */
async function loadInstalledAdapter(sql: DB, provider: string, host_role: string, actor: string, ts: number = now()): Promise<LoadedInstall | null> {
  const cur = await currentInstall(sql, 'adapter', provider);
  if (cur.enabled === null) return null;
  const ins = cur.install;
  const refuse = async (reason: RefusalReason, message: string, observed: string | null): Promise<never> => {
    REFUSED.set(provider, { install_id: ins?.id ?? null, reason });
    await auditRefusal(sql, 'EXTENSION_LOAD_REFUSED', { kind: 'adapter', name: provider, reason, message, package_dir: ins?.package_dir ?? cur.module ?? provider,
      package_id: ins?.package_id ?? null, expected_sha256: ins?.content_sha256 ?? null, observed_sha256: observed, host_role, actor }, ts);
    throw new ExtensionRefused(reason, message);
  };
  if (!ins) return refuse('legacy_no_install_record', `'${provider}' was installed before the install ledger — reinstall it as a package (preview → install with its sha256)`, null);
  const { read, admission } = await judgeAdapter(sql, ins.package_dir, { load: { recorded_sha256: ins.content_sha256 } });
  if (!admission.admitted) return refuse(admission.reason, admission.message, read.content_sha256);
  let tp: ToolProvider;
  try { tp = await importChecked(read, admission.manifest as AdapterManifest); }
  catch (e) { if (e instanceof ExtensionRefused) return refuse(e.reason as RefusalReason, e.message, read.content_sha256); throw e; }
  const meta = loadedFrom(ins);
  registerInstalled(tp, admission.manifest as AdapterManifest, meta);
  REFUSED.delete(provider);
  return meta;
}

export interface AdapterPackageRow {
  provider: string; module: string; version: string | null; enabled: boolean;
  installed_by: string | null; installed_at: number; updated_at: number;
}

/** Even if the static list is out of date, platform providers, credential names and access-observation names currently registered in this process are blocked before import. */
function reservedForAdmission(): ReadonlySet<string> {
  const s = new Set(RESERVED_PROVIDER_NAMES);
  for (const p of listToolProviders()) if (!installedProviderMeta(p.provider())) { s.add(p.provider()); s.add(p.credentialAdapter?.() ?? p.provider()); }
  for (const a of listAccessProviders()) s.add(a);
  return s;
}

async function judgeAdapter(sql: DB, pkg: string, request?: InstallRequest | LoadRequest) {
  const read = readPackage('adapter', pkg);
  const parsed = parseManifest(read.manifest_raw);
  const m = parsed.ok && parsed.manifest.kind === 'adapter' ? parsed.manifest as AdapterManifest : null;
  const name = m?.name ?? pkg;
  const sig = await verifySignature(read.signature_jws, { package_id: m?.package_id ?? null, version: m?.version ?? '', content_sha256: read.content_sha256 });
  const ctx = await admitContext(sql, 'adapter', name, read, reservedForAdmission(), m ? (m.package_id ?? `local/${m.name}`) : null);
  return { read, sig, admission: admitExtension('adapter', read, sig, ctx, request), name };
}

function changesOfRaw(raw: string | null | undefined): AdapterManifest['changes'] {
  const p = parseManifest(raw ?? null);
  return p.ok && p.manifest.kind === 'adapter' ? (p.manifest as AdapterManifest).changes : undefined;
}
async function changesDiffFor(sql: DB, m: AdapterManifest) {
  const cur = await currentInstall(sql, 'adapter', m.name);
  const { changesDiffWithConsumers } = await import('./external-changes.ts');
  return changesDiffWithConsumers(sql as never, m.name, cur.install ? changesOfRaw(cur.install.manifest_raw) : undefined, m.changes);
}

/** Imports nothing and writes nothing — package code is not run before approval. */
export async function previewAdapterPackage(sql: DB, pkg: string) {
  const { read, sig, admission } = await judgeAdapter(sql, pkg);
  const ok = admission.admitted ? admission : null;
  const m = ok?.manifest as AdapterManifest | undefined;
  const changes_diff = m ? await changesDiffFor(sql, m) : null;
  const { linksNeedingRecheck, adapterToolSurface } = await import('./needs.ts');
  const need_links_recheck = m ? (await linksNeedingRecheck(sql, 'adapter', m.name, adapterToolSurface(m.tools))).recheck : 0;
  return {
    need_links_recheck,
    kind: 'adapter' as const, package: pkg,
    admission: ok ? { admitted: true as const } : { admitted: false as const, reason: (admission as { reason: string }).reason, message: (admission as { message: string }).message },
    identity: ok ? { name: ok.manifest.name, package_id: ok.origin.package_id, version: ok.manifest.version, entry: m!.entry } : null,
    provenance: ok ? { origin_tier: ok.origin.tier, origin_basis: ok.origin.basis, publisher: ok.origin.publisher, content_sha256: read.content_sha256,
      manifest_sha256: read.manifest_sha256, files: read.files, signature: sig,
      // Shown to the person approving that there is no isolation — the package runs inside these processes with their authority (env, DB, files, network).
      isolation: { status: 'not_applied', runs_in: ['serve', 'run-jobs', 'mcp', 'access-regressions'],
        process_secrets: ['SEDEON_DATABASE_URL', 'SEDEON_KEK', 'SEDEON_AUTH_PRIVATE_KEY_PEM'].filter(k => !!process.env[k]) } } : null,
    // Tool descriptions are shown verbatim — the text the approver sees must be the text the resident receives.
    // requests is a declaration not yet enforced, so it is material for the approver to check against the code.
    declarations: m ? { tools: m.tools.map(t => ({ name: t.name, effect: t.effect, ...(t.risk ? { risk: t.risk } : {}), ...(t.action ? { action: t.action } : {}),
      ...(t.outbound !== undefined ? { outbound: t.outbound } : {}), requests: t.requests, description: t.description })),
      vendor_scopes: m.vendor_scopes, credential: m.credential ?? null, data_processing: m.data_processing, license: m.license,
      changes: m.changes ?? null } : null,
    changes_diff,
    install_request: { expect_sha256: read.content_sha256, approve_writes: ok ? ok.writes.map(t => t.name) : [], approve_downgrades: ok?.downgrades ?? [],
      needs_attestation: ok?.origin.tier === 'local', ...(changes_diff?.class === 'approval' ? { approve_changes: true } : {}) },
  };
}

export interface InstallAdapterOpts {
  package: string;
  expect_sha256: string;
  approve_writes?: readonly string[];
  approve_downgrades?: readonly string[];
  replace_package?: string;
  approve_credential_transfer?: boolean;
  approve_changes?: boolean;
  installed_by: string;
  installed_jti?: string | null;
  /** Required for a local source — authorized is whether the caller strictly holds adapter:install (no admin:* pass-through; false in open mode). */
  attestation?: { reason: string; authorized: boolean };
  ts?: number;
}

/** The old shape ({module}) is accepted and then refused — an install without a version identity would load code outside the ledger. */
export async function installAdapterPackage(sql: DB, opts: InstallAdapterOpts | { module: string }): Promise<{ provider: string; version: string | null; install_id: string; content_sha256: string; origin_tier: string; origin_basis: string; unchanged: boolean }> {
  if ('module' in opts) throw new ExtensionRefused('manifest_invalid', 'adapter installs take a package directory now — put manifest.json + entry in plugins/adapters/<package>/, preview it, then install with its sha256');
  const o = opts;
  const ts = o.ts ?? now();
  const request: InstallRequest = {
    expect_sha256: o.expect_sha256,
    ...(o.approve_writes ? { approve_writes: o.approve_writes } : {}), ...(o.approve_downgrades ? { approve_downgrades: o.approve_downgrades } : {}),
    ...(o.replace_package ? { replace_package: o.replace_package } : {}), ...(o.approve_credential_transfer ? { approve_credential_transfer: true } : {}),
    ...(o.attestation ? { attestation: { sub: o.installed_by, jti: o.installed_jti ?? null, reason: o.attestation.reason, authorized: o.attestation.authorized } } : {}),
  };
  const { read, sig, admission, name } = await judgeAdapter(sql, o.package, request);
  const refuse = async (reason: string, message: string): Promise<never> => {
    await auditRefusal(sql, 'EXTENSION_INSTALL_REFUSED', { kind: 'adapter', name, reason: reason as never, message, package_dir: o.package, expected_sha256: o.expect_sha256,
      observed_sha256: read.content_sha256, signature_key: sig.status === 'valid' ? (sig as Extract<SignatureCheck, { status: 'valid' }>).key_thumbprint : null, host_role: 'install', actor: o.installed_by }, ts);
    throw new ExtensionRefused(reason, message);
  };
  if (!admission.admitted) return refuse(admission.reason, admission.message);
  const m = admission.manifest as AdapterManifest;
  const diff = await changesDiffFor(sql, m);
  if (diff.class === 'breaking') return refuse('changes_breaking', `this version breaks the change source: ${diff.notes.filter(n => n.startsWith('[breaking]')).join(' · ')}`);
  if (diff.class === 'approval' && !o.approve_changes) {
    return refuse('changes_not_approved', `this version changes the change source and needs approve_changes: ${diff.notes.filter(n => n.startsWith('[approval]')).join(' · ')}${diff.consumers.length ? ` — affected: ${diff.consumers.join(' · ')}` : ''}`);
  }
  let tp: ToolProvider;
  try { tp = await importChecked(read, m); } catch (e) { if (e instanceof ExtensionRefused) return refuse(e.reason, e.message); throw e; }
  const r = await recordInstall(sql, { kind: 'adapter', read, admission, installed_by: o.installed_by, installed_jti: o.installed_jti ?? null,
    ...(o.approve_downgrades ? { approved_downgrades: o.approve_downgrades } : {}), ts });
  registerInstalled(tp, m, { install_id: r.install_id, package_id: admission.origin.package_id, version: m.version, content_sha256: read.content_sha256,
    origin_tier: admission.origin.tier, origin_basis: admission.origin.basis });
  return { provider: m.name, version: m.version, install_id: r.install_id, content_sha256: read.content_sha256, origin_tier: admission.origin.tier, origin_basis: admission.origin.basis, unchanged: r.unchanged };
}

export async function adapterHistory(sql: DB, provider: string): Promise<InstallRow[]> {
  return installHistory(sql, 'adapter', provider);
}

/** Enabling loads first and records after — a refused load leaves it off. Every call re-reads the record (invokeAdapterTool), so a disable from another process, such as the CLI, refuses the next call without a restart. */
export async function setAdapterEnabled(
  sql: DB, provider: string, enabled: boolean, actor: string, ts: number = now(),
): Promise<boolean> {
  if (enabled) { if (!(await loadInstalledAdapter(sql, provider, 'enable', actor, ts))) return false; }
  else {
    if ((await currentInstall(sql, 'adapter', provider)).enabled === null) return false;
    if (installedProviderMeta(provider)) unregisterToolProvider(provider, LOADER);
  }
  // Only the ledger's single writer records enablement and audit — writing here directly would diverge from the ledger.
  return setInstallEnabled(sql, 'adapter', provider, enabled, actor, undefined, ts);
}

export async function listAdapterPackages(sql: DB): Promise<AdapterPackageRow[]> {
  const rows = await sql<Array<Omit<AdapterPackageRow, 'installed_at' | 'updated_at'> & { installed_at: string | number; updated_at: string | number }>>`
    SELECT provider, module, version, enabled, installed_by, installed_at, updated_at FROM adapter_packages ORDER BY provider`;
  return rows.map(r => ({ ...r, installed_at: Number(r.installed_at), updated_at: Number(r.updated_at) }));
}

/** This is an operator surface — install versions and load state are not exposed to residents. */
export async function describeAdapters(sql: DB): Promise<{
  packages: Array<AdapterPackageRow & { install_id: string | null; legacy: boolean; load_state: 'loaded' | 'refused' | 'not_loaded_here'; refused_reason?: string;
    install: { package_id: string; version: string; content_sha256: string; origin_tier: string; origin_basis: string } | null }>;
  registered: Array<{ provider: string; origin: 'installed' | 'builtin' | 'unknown'; install_id?: string }>;
}> {
  const rows = await sql<Array<{ provider: string; install_id: string | null; package_id: string | null; version: string | null; content_sha256: string | null; origin_tier: string | null; origin_basis: string | null }>>`
    SELECT p.provider, p.install_id, i.package_id, i.version, i.content_sha256, i.origin_tier, i.origin_basis
      FROM adapter_packages p LEFT JOIN extension_installs i ON i.id = p.install_id`;
  const byName = new Map(rows.map(r => [r.provider, r]));
  return {
    packages: (await listAdapterPackages(sql)).map(p => {
      const r = byName.get(p.provider), meta = installedProviderMeta(p.provider), refused = REFUSED.get(p.provider);
      const load_state = meta && r?.install_id && meta.install_id === r.install_id ? 'loaded' as const
        : refused && refused.install_id === (r?.install_id ?? null) ? 'refused' as const : 'not_loaded_here' as const;
      return { ...p, install_id: r?.install_id ?? null, legacy: !r?.install_id,
        install: r?.install_id ? { package_id: r.package_id!, version: r.version!, content_sha256: r.content_sha256!, origin_tier: r.origin_tier!, origin_basis: r.origin_basis! } : null,
        load_state, ...(load_state === 'refused' ? { refused_reason: refused!.reason } : {}) };
    }),
    registered: listToolProviders().map(p => p.provider()).sort()
      // A provider without meta counts as builtin only if it existed at sealing — in a process that was not sealed we cannot know who loaded it, so it is left as the weakest, unknown.
      .map(provider => { const meta = installedProviderMeta(provider); return meta ? { provider, origin: 'installed' as const, install_id: meta.install_id }
        : { provider, origin: isSealedBuiltinToolProvider(provider) ? 'builtin' as const : 'unknown' as const }; }),
  };
}

/** Failure is returned with its reason instead of thrown — the caller logs it (the load already recorded the audit). */
export async function loadEnabledAdapterPackages(sql: DB, host_role: string = 'boot'): Promise<{ loaded: string[]; failed: Array<{ provider: string; reason: string; error: string }> }> {
  const rows = await sql<Array<{ provider: string }>>`SELECT provider FROM adapter_packages WHERE enabled = TRUE ORDER BY provider`;
  const loaded: string[] = []; const failed: Array<{ provider: string; reason: string; error: string }> = [];
  for (const r of rows) {
    try { if (await loadInstalledAdapter(sql, r.provider, host_role, `system:${host_role}`)) loaded.push(r.provider); }
    catch (e) { failed.push({ provider: r.provider, reason: e instanceof ExtensionRefused ? e.reason : 'error', error: (e as Error).message }); }
  }
  return { loaded, failed };
}
