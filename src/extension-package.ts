// This file does not import extension code — the verdict is made before import, from the files · hash · manifest · signature only.
// The verdict functions (verifySignature · admitExtension) do not read env — env is used only for the path (pluginsDirFor).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { compactVerify, EmbeddedJWK, calculateJwkThumbprint, type JWK } from 'jose';
import {
  parseManifest, writeToolsOf, riskRank, HOST_API_VERSIONS,
  type ExtensionKind, type ExtensionManifest, type OriginTier, type OriginBasis, type RefusalReason, type ManifestTool,
} from './extension-manifest.ts';
import { findReservedMarker, stringsIn } from './product-rules.ts';

/** RFC 7638 thumbprint of the official publishing key — the root of trust is a product constant (if it could be extended via DB · env, anyone who can write there could create an anchor). */
export const OFFICIAL_PUBLISHER_KEY_THUMBPRINTS: readonly string[] = Object.freeze([]);
// Content hashes of the official packs — an unnamed set: src does not name packs (name and version are inside the hashed manifest).
// Add-only — old official versions stay official.
export const OFFICIAL_PACK_HASHES: readonly string[] = Object.freeze([]);

const PACKAGE_DIR_RE = /^[a-z0-9][a-z0-9_.-]*$/;
const FILE_NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const LICENSE_RE = /^LICENSE(\.[A-Za-z0-9]+)?$/;
const MAX_FILES = 16, MAX_BYTES = 4 * 1024 * 1024;

export function pluginsDirFor(kind: ExtensionKind): string {
  const env = kind === 'adapter' ? 'SEDEON_ADAPTER_PLUGINS_DIR' : kind === 'connector' ? 'SEDEON_CONNECTOR_PLUGINS_DIR' : 'SEDEON_PACK_PLUGINS_DIR';
  return process.env[env] ?? path.resolve(process.cwd(), `plugins/${kind === 'adapter' ? 'adapters' : kind === 'connector' ? 'connectors' : 'packs'}`);
}

export interface PackageFile { path: string; sha256: string; bytes: number }
export interface PackageRead {
  kind: ExtensionKind;
  package_dir: string;
  files: PackageFile[];
  content_sha256: string;
  manifest_raw: string | null;
  manifest_sha256: string | null;
  signature_jws: string | null;
  path_problem: string | null;
}

const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

/** Canonical content hash — the operator can produce the same value from the package directory with a shell:
 *    find . -type f ! -name signature.jws | sed 's|^\./||' | LC_ALL=C sort | xargs sha256sum | sha256sum
 *  (on macOS, `shasum -a 256` instead of sha256sum). */
export function contentHash(files: PackageFile[]): string {
  return sha256(files.map(f => `${f.sha256}  ${f.path}\n`).join(''));
}

/** Does not throw on a problem but records it in path_problem — which refusal comes first is decided by the order of the policy table. */
export function readPackage(kind: ExtensionKind, pkg: string, root: string = pluginsDirFor(kind)): PackageRead {
  const out: PackageRead = { kind, package_dir: pkg, files: [], content_sha256: contentHash([]), manifest_raw: null, manifest_sha256: null, signature_jws: null, path_problem: null };
  const problem = (p: string): PackageRead => { out.path_problem ??= p; return out; };
  if (!PACKAGE_DIR_RE.test(pkg)) return problem(`package name '${pkg}' must match ${PACKAGE_DIR_RE}`);
  const rootReal = (() => { try { return fs.realpathSync(path.resolve(root)); } catch { return null; } })();
  if (!rootReal) return problem(`plugins dir '${root}' not found`);
  const dir = path.join(path.resolve(root), pkg);
  let st: fs.Stats;
  try { st = fs.lstatSync(dir); } catch { return problem(`package '${pkg}' not found in plugins dir`); }
  if (st.isSymbolicLink()) return problem(`package '${pkg}' is a symbolic link`);
  if (!st.isDirectory()) return problem(`package '${pkg}' is not a directory`);
  if (path.dirname(fs.realpathSync(dir)) !== rootReal) return problem(`package '${pkg}' resolves outside plugins dir`);
  const names = fs.readdirSync(dir).sort();                    // only ASCII is allowed, so string order = byte order
  if (names.length > MAX_FILES) return problem(`too many files (${names.length} > ${MAX_FILES})`);
  let total = 0;
  for (const name of names) {
    const p = path.join(dir, name);
    const s = fs.lstatSync(p);
    if (!FILE_NAME_RE.test(name)) problem(name.startsWith('.') ? `hidden file '${name}' — remove it (e.g. .DS_Store) and retry` : `file name '${name}' must be ASCII [A-Za-z0-9._-]`);
    if (s.isSymbolicLink()) problem(`'${name}' is a symbolic link`);
    else if (s.isDirectory()) problem(`'${name}' is a directory — packages are flat`);
    else if (!s.isFile()) problem(`'${name}' is not a regular file`);
    if (!s.isFile() || s.isSymbolicLink()) continue;
    const bytes = fs.readFileSync(p);
    total += bytes.length;
    if (total > MAX_BYTES) return problem(`package exceeds ${MAX_BYTES} bytes`);
    if (name === 'signature.jws') { out.signature_jws = bytes.toString('utf8').trim(); continue; }
    if (name === 'manifest.json') { out.manifest_raw = bytes.toString('utf8'); out.manifest_sha256 = sha256(bytes); }
    out.files.push({ path: name, sha256: sha256(bytes), bytes: bytes.length });
  }
  out.content_sha256 = contentHash(out.files);
  return out;
}

/** Outside the entry only this fixed list is allowed — there are no subdirectories either, so the entry has no way to reach other code or data by relative path. */
function allowedFile(name: string, kind: ExtensionKind, entry: string | null): boolean {
  return name === 'manifest.json' || name === 'README.md' || LICENSE_RE.test(name) || (kind !== 'pack' && entry !== null && name === entry);
}

export type SignatureCheck =
  | { status: 'none' }
  | { status: 'valid'; key_thumbprint: string; official: boolean }
  | { status: 'invalid'; detail: 'bad_signature' | 'hash_mismatch' | 'id_mismatch' | 'malformed' };

// compact JWS (EdDSA · jwk in the protected header) — payload = {typ: 'sedeon-ext-sig-v1', package_id, version, content_sha256}.
// 'valid' only means the bytes were signed with that key and not changed since — it confirms neither the key's owner nor the code's safety.
export async function verifySignature(
  jws: string | null,
  expect: { package_id: string | null; version: string; content_sha256: string },
  officialKeys: readonly string[] = OFFICIAL_PUBLISHER_KEY_THUMBPRINTS,
): Promise<SignatureCheck> {
  if (jws === null) return { status: 'none' };
  let payload: Uint8Array, jwk: JWK | undefined;
  try {
    const r = await compactVerify(jws, EmbeddedJWK, { algorithms: ['EdDSA'] });
    payload = r.payload; jwk = r.protectedHeader.jwk as JWK | undefined;
  } catch (e) {
    return { status: 'invalid', detail: (e as { code?: string }).code === 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED' ? 'bad_signature' : 'malformed' };
  }
  let body: { typ?: unknown; package_id?: unknown; version?: unknown; content_sha256?: unknown };
  try { body = JSON.parse(new TextDecoder().decode(payload)); } catch { return { status: 'invalid', detail: 'malformed' }; }
  if (body.typ !== 'sedeon-ext-sig-v1' || typeof body.package_id !== 'string' || typeof body.version !== 'string' || typeof body.content_sha256 !== 'string' || !jwk) {
    return { status: 'invalid', detail: 'malformed' };
  }
  // A signature attached to a manifest without package_id also fails here — a signed package must declare its own id.
  if (body.package_id !== expect.package_id || body.version !== expect.version) return { status: 'invalid', detail: 'id_mismatch' };
  if (body.content_sha256 !== expect.content_sha256) return { status: 'invalid', detail: 'hash_mismatch' };
  const key_thumbprint = await calculateJwkThumbprint(jwk);
  return { status: 'valid', key_thumbprint, official: officialKeys.includes(key_thumbprint) };
}

export interface Origin { tier: OriginTier; basis: OriginBasis; package_id: string; publisher: string | null; reason: string | null }

export interface AdmitCtx {
  reservedNames: ReadonlySet<string>;
  thirdPartySignatureSeen?: boolean;
  previous?: { package_id: string; content_sha256: string; tools: Array<Pick<ManifestTool, 'name' | 'effect' | 'risk'>> } | null;
  sameVersionHashes?: readonly string[];
  packageIdOwner?: { name: string; first_installed_at: number } | null;
  activeCredentials?: number;
  /** For test injection only — product callers do not pass it (a test guards this). */
  officialPackHashes?: readonly string[];
}
export interface InstallRequest {
  expect_sha256: string;
  approve_writes?: readonly string[];
  approve_downgrades?: readonly string[];
  replace_package?: string;
  approve_credential_transfer?: boolean;
  /** authorized is the caller's strict check of the install capability — not passed via admin:*, and false in open mode. */
  attestation?: { sub: string; jti: string | null; reason: string; authorized: boolean };
}
// A load re-judges the installed version under the current policy — approvals (write · downgrade · replace · attestation) were recorded against those bytes at install, so they are not asked again.
// Instead it also checks the byte comparison and facts that arose after install (a record of seeing a third-party signature).
export interface LoadRequest { load: { recorded_sha256: string } }
export type Admission =
  | { admitted: true; manifest: ExtensionManifest; origin: Origin; signature: SignatureCheck; writes: ManifestTool[]; downgrades: string[] }
  | { admitted: false; reason: RefusalReason; message: string };

const refuse = (reason: RefusalReason, message: string): Admission => ({ admitted: false, reason, message });

// Read from the top; the first refusal that applies ends it (the order decides the reason) — preview · install · boot · switch-on · reload all use this one table.
// A preview (no request) skips rows checked only for an install request — so local shows in a preview as 'accepted if attested'.
export function admitExtension(kind: ExtensionKind, read: PackageRead, sig: SignatureCheck, ctx: AdmitCtx, request?: InstallRequest | LoadRequest): Admission {
  // If the package could not be read at all, answer with a path problem — check it before manifest parsing, so it is not wrongly reported as 'no manifest'.
  if (read.manifest_raw === null && read.path_problem) return refuse('package_path', read.path_problem);
  // On load, report changed bytes first — errors in the changed manifest are only a consequence.
  if (request && 'load' in request && request.load.recorded_sha256 !== read.content_sha256) {
    return refuse('hash_mismatch', `the installed version is ${request.load.recorded_sha256}; the package directory is now ${read.content_sha256} — install the new bytes (preview → install)`);
  }
  const parsed = parseManifest(read.manifest_raw);
  if (!parsed.ok) return refuse('manifest_invalid', parsed.issues.join('; '));
  const m = parsed.manifest;
  if (read.path_problem) return refuse('package_path', read.path_problem);
  const entry = m.kind === 'pack' ? null : m.entry;
  const stray = read.files.map(f => f.path).filter(p => !allowedFile(p, kind, entry));
  if (stray.length) return refuse('package_path', `files outside the allowed set (manifest.json · entry · README.md · LICENSE*): ${stray.join(', ')}`);
  if (entry !== null && !read.files.some(f => f.path === entry)) return refuse('package_path', `entry '${entry}' not found`);
  if (m.kind !== kind) return refuse('kind_mismatch', `manifest declares kind '${m.kind}', endpoint is '${kind}'`);
  if (m.kind !== 'pack' && !(HOST_API_VERSIONS as readonly number[]).includes(m.host_api)) {
    return refuse('host_api_unsupported', `package targets host_api ${m.host_api}; this host provides ${HOST_API_VERSIONS.join(', ')}`);
  }
  // For an adapter only the tool descriptions are checked; for a pack all text is — residents read a pack's text at several layers.
  const marked = findReservedMarker(m.kind === 'adapter' ? m.tools.map((t, i) => ({ path: `tools.${i}.description`, text: t.description }))
    : m.kind === 'pack' ? stringsIn(m) : []);
  if (marked) return refuse('reserved_marker', `${marked.path} contains a host frame marker ('[sedeon:…]' is written only by the host): …${marked.excerpt}…`);
  if (sig.status === 'invalid') return refuse('signature_invalid', `signature invalid (${sig.detail})`);
  let origin: Origin;
  const id = m.package_id ?? null;
  if (id?.startsWith('official/')) {
    if (sig.status === 'valid' && sig.official) origin = { tier: 'official', basis: 'signature', package_id: id, publisher: 'official', reason: null };
    else if (kind === 'pack' && (ctx.officialPackHashes ?? OFFICIAL_PACK_HASHES).includes(read.content_sha256)) origin = { tier: 'official', basis: 'product_pinned_hash', package_id: id, publisher: 'official', reason: null };
    else return refuse('official_unverified', `'${id}' claims official but is neither signed by an official key nor a pinned official pack`);
  } else if (id?.startsWith('community/')) {
    if (kind !== 'pack') return refuse('community_code_requires_isolation', 'community code cannot be installed: extensions run without isolation — no option opens this');
    // Even with a signature, the publisher is an unverified claim — there is no publisher key index, so the key's owner is unknown.
    origin = { tier: 'community', basis: 'publisher_claimed', package_id: id, publisher: id.split('/')[1]!, reason: null };
  } else {
    // A manifest cannot claim local — it has neither package_id nor signature, and only what the operator attested is local.
    if (sig.status !== 'none') return refuse('signature_invalid', 'a signed package must declare its package_id — signed bytes are not local');
    origin = { tier: 'local', basis: 'operator_attested', package_id: `local/${m.name}`, publisher: null,
      reason: (request && 'attestation' in request ? request.attestation?.reason?.trim() : undefined) || null };   // a load request carries no attestation (it was recorded in the installed version)
  }
  // One package_id belongs to a single (kind, name) — claiming a provenance recorded by another name would split the install lineage.
  if (ctx.packageIdOwner) {
    return refuse('package_id_in_use', `'${origin.package_id}' is already recorded by ${kind} '${ctx.packageIdOwner.name}' (first installed ${new Date(ctx.packageIdOwner.first_installed_at).toISOString()}) — one package_id belongs to one name`);
  }
  if (ctx.reservedNames.has(m.name)) return refuse('reserved_name', `'${m.name}' is reserved for the platform`);
  const writes = writeToolsOf(m);
  const high = writes.filter(t => t.risk === 'high').map(t => t.name);
  if (high.length) return refuse('high_risk_write_unsupported', `high-risk write tools are not supported while extensions run without isolation: ${high.join(', ')}`);
  const prevTools = new Map((ctx.previous?.tools ?? []).map(t => [t.name, t]));
  const downgrades = m.kind === 'adapter'
    ? m.tools.filter(t => { const p = prevTools.get(t.name); return p !== undefined && riskRank(t) < riskRank(p); }).map(t => t.name).sort()
    : [];
  if (!request) return { admitted: true, manifest: m, origin, signature: sig, writes, downgrades };
  if ('load' in request) {
    // Same rule as the local attestation check on an install request — change both together.
    if (origin.tier === 'local' && ctx.thirdPartySignatureSeen) return refuse('third_party_signature_seen', 'these bytes were seen signed by a third party since they were installed — stripping the signature does not make them local');
    return { admitted: true, manifest: m, origin, signature: sig, writes, downgrades };
  }

  if (request.expect_sha256 !== read.content_sha256) return refuse('content_changed', `expected ${request.expect_sha256}, package is now ${read.content_sha256}`);
  if (origin.tier === 'local') {
    const a = request.attestation;
    if (!a || !a.authorized) return refuse('operator_not_authorized', 'local code is accepted only as an operator attestation by a caller holding the install cap (strict — no admin:* · no open mode)');
    if (!a.reason.trim()) return refuse('operator_not_authorized', 'operator attestation needs a reason');
    if (ctx.thirdPartySignatureSeen) return refuse('third_party_signature_seen', 'these bytes were seen signed by a third party — stripping the signature does not make them local');
  }
  if ((ctx.sameVersionHashes ?? []).some(h => h !== read.content_sha256)) return refuse('version_reused', `${origin.package_id}@${m.version} was installed with different bytes — bump the version`);
  const want = writes.map(t => t.name).sort(), got = [...(request.approve_writes ?? [])].sort();
  if (want.join('\n') !== got.join('\n')) return refuse('writes_not_approved', `approve exactly the declared write tools: [${want.join(', ')}]`);
  const gotDown = [...(request.approve_downgrades ?? [])].sort();
  if (downgrades.join('\n') !== gotDown.join('\n')) return refuse('downgrades_not_approved', `approve exactly the downgraded tools: [${downgrades.join(', ')}]`);
  if (ctx.previous && ctx.previous.package_id !== origin.package_id && request.replace_package !== ctx.previous.package_id) {
    return refuse('package_replace_not_approved', `'${m.name}' is currently ${ctx.previous.package_id} — pass replace_package to replace it`);
  }
  if (ctx.previous && ctx.previous.content_sha256 !== read.content_sha256 && (ctx.activeCredentials ?? 0) > 0 && !request.approve_credential_transfer) {
    return refuse('credential_transfer_not_approved', `${ctx.activeCredentials} active credential(s) for '${m.name}' would pass to new code — approve the transfer`);
  }
  return { admitted: true, manifest: m, origin, signature: sig, writes, downgrades };
}
