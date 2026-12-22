import type { DB } from './db.ts';
import { now } from './db.ts';
import { readPackage, verifySignature, admitExtension, type Admission, type InstallRequest, type PackageRead, type SignatureCheck } from './extension-package.ts';
import { parseManifest, type PackManifest } from './extension-manifest.ts';
import { admitContext, auditRefusal, recordInstall, currentInstall, setInstallEnabled, installHistory, ExtensionRefused, type InstallRow } from './extension-installs.ts';

export { ExtensionRefused };

async function judge(sql: DB, pkg: string, request: InstallRequest | undefined, root: string | undefined, officialPackHashes: readonly string[] | undefined):
  Promise<{ read: PackageRead; sig: SignatureCheck; admission: Admission; name: string }> {
  const read = readPackage('pack', pkg, ...(root ? [root] : []));
  const parsed = parseManifest(read.manifest_raw);
  const m = parsed.ok ? parsed.manifest : null;
  const name = m?.name ?? pkg;
  const sig = await verifySignature(read.signature_jws, { package_id: m?.package_id ?? null, version: m?.version ?? '', content_sha256: read.content_sha256 });
  const ctx = await admitContext(sql, 'pack', name, read, new Set(), m ? (m.package_id ?? `local/${m.name}`) : null);
  const admission = admitExtension('pack', read, sig, { ...ctx, ...(officialPackHashes ? { officialPackHashes } : {}) }, request);
  return { read, sig, admission, name };
}

export interface PackPreview {
  package: string;
  admission: { admitted: true } | { admitted: false; reason: string; message: string };
  identity: { name: string; package_id: string; version: string } | null;
  provenance: { origin_tier: string; origin_basis: string; publisher: string | null; content_sha256: string; manifest_sha256: string | null;
    files: Array<{ path: string; sha256: string; bytes: number }>; signature: SignatureCheck } | null;
  layers: { metric_categories: number; metrics: number; kr_templates: number; needs: number; role_patterns: number } | null;
  meaning: string[];
  install_request: { expect_sha256: string; needs_attestation: boolean };
}

const MEANING = [
  'a pack\'s source tier and signature do not replace ratification — after applying it, the founder decides item by item',
  'a community publisher is an unverified claim (there is no index of publisher keys yet)',
  'local is the installing operator\'s attestation (the reason is recorded) — whether it comes from a third party cannot be determined yet',
];

/** Writes nothing — returns the expect_sha256 to put in the install request and whether a statement is required. */
export async function previewPack(sql: DB, pkg: string, opts: { root?: string } = {}): Promise<PackPreview> {
  const { read, sig, admission } = await judge(sql, pkg, undefined, opts.root, undefined);
  const ok = admission.admitted ? admission : null;
  const m = ok?.manifest as PackManifest | undefined;
  return {
    package: pkg,
    admission: ok ? { admitted: true } : { admitted: false, reason: (admission as { reason: string }).reason, message: (admission as { message: string }).message },
    identity: ok ? { name: ok.manifest.name, package_id: ok.origin.package_id, version: ok.manifest.version } : null,
    provenance: ok ? { origin_tier: ok.origin.tier, origin_basis: ok.origin.basis, publisher: ok.origin.publisher, content_sha256: read.content_sha256,
      manifest_sha256: read.manifest_sha256, files: read.files, signature: sig } : null,
    layers: m ? { metric_categories: m.metric_categories.length, metrics: m.metrics.length, kr_templates: m.kr_templates.length, needs: m.needs.length, role_patterns: m.role_patterns.length } : null,
    meaning: MEANING,
    install_request: { expect_sha256: read.content_sha256, needs_attestation: ok?.origin.tier === 'local' },
  };
}

export interface InstallPackOpts {
  package: string;
  expect_sha256: string;
  installed_by: string;
  installed_jti?: string | null;
  /** Required for a local pack — authorized is the result of the caller checking the capability strictly (not passed through by admin:*, and false in open mode). */
  attestation?: { reason: string; authorized: boolean };
  /** Approval for replacing the same name with a different package_id — give the package_id of the currently installed version (the lineage continues). */
  replace_package?: string;
  root?: string;
  ts?: number;
}

async function installWith(sql: DB, o: InstallPackOpts, officialPackHashes: readonly string[] | undefined) {
  const request: InstallRequest = {
    expect_sha256: o.expect_sha256,
    ...(o.replace_package ? { replace_package: o.replace_package } : {}),
    ...(o.attestation ? { attestation: { sub: o.installed_by, jti: o.installed_jti ?? null, reason: o.attestation.reason, authorized: o.attestation.authorized } } : {}),
  };
  const { read, sig, admission, name } = await judge(sql, o.package, request, o.root, officialPackHashes);
  if (!admission.admitted) {
    await auditRefusal(sql, 'EXTENSION_INSTALL_REFUSED', { kind: 'pack', name, reason: admission.reason, message: admission.message, package_dir: o.package,
      expected_sha256: o.expect_sha256, observed_sha256: read.content_sha256, signature_key: sig.status === 'valid' ? sig.key_thumbprint : null,
      host_role: 'install', actor: o.installed_by }, o.ts ?? now());
    throw new ExtensionRefused(admission.reason, admission.message);
  }
  const r = await recordInstall(sql, { kind: 'pack', read, admission, installed_by: o.installed_by, installed_jti: o.installed_jti ?? null, ...(o.ts ? { ts: o.ts } : {}) });
  return { name: admission.manifest.name, version: admission.manifest.version, package_id: admission.origin.package_id, origin_tier: admission.origin.tier,
    origin_basis: admission.origin.basis, content_sha256: read.content_sha256, install_id: r.install_id, unchanged: r.unchanged };
}

/** A pack is not code — it is never imported, only verdicts and the ledger are involved, and installing creates nothing in the organization. On refusal it leaves an audit record and throws ExtensionRefused. */
export async function installPack(sql: DB, o: InstallPackOpts) {
  return installWith(sql, o, undefined);
}
/** Test only — it swaps in the official hash set, so product code does not call it (a guard enforces this). */
export async function installPackForTest(sql: DB, o: InstallPackOpts, officialPackHashes: readonly string[]) {
  return installWith(sql, o, officialPackHashes);
}

export async function setPackEnabled(sql: DB, name: string, enabled: boolean, actor: string, reason?: string): Promise<boolean> {
  return setInstallEnabled(sql, 'pack', name, enabled, actor, reason);
}

export interface PackListRow { name: string; enabled: boolean; install: InstallRow }
export async function listPacks(sql: DB): Promise<PackListRow[]> {
  const rows = await sql<Array<{ name: string; enabled: boolean }>>`SELECT name, enabled FROM pack_packages ORDER BY name`;
  const out: PackListRow[] = [];
  for (const r of rows) {
    const cur = await currentInstall(sql, 'pack', r.name);
    if (cur.install) out.push({ name: r.name, enabled: r.enabled, install: cur.install });
  }
  return out;
}
export async function packHistory(sql: DB, name: string): Promise<InstallRow[]> {
  return installHistory(sql, 'pack', name);
}
