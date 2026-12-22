// Only this file writes to the ledger (extension_installs) and the pointer tables (adapter_packages · connector_packages · pack_packages) — so the two cannot diverge (a test guards this).
import type { DB } from './db.ts';
import { now, ulid } from './db.ts';
import { audit } from './perms.ts';
import type { Admission, AdmitCtx, PackageRead } from './extension-package.ts';
import { writeToolsOf, type ExtensionKind, type ManifestTool, type RefusalReason } from './extension-manifest.ts';

export class ExtensionRefused extends Error {
  constructor(public readonly reason: string, message: string, public readonly status: 400 | 409 = reason === 'content_changed' ? 409 : 400) { super(message); }
}

export type LedgerKind = ExtensionKind;

export interface InstallRow {
  id: string; kind: ExtensionKind; name: string; package_id: string; version: string; package_dir: string; entry: string | null;
  content_sha256: string; manifest_sha256: string; manifest_raw: string; origin_tier: string; origin_basis: string; reason: string | null;
  publisher: string | null; signature_status: string; signature_key: string | null; conformance_status: string; security_status: string;
  isolation_status: string | null; replaces_install_id: string | null; installed_by: string; installed_jti: string | null; installed_at: number;
  /** Description the connector code gave at install — the console shows it, so each load re-reads it and refuses if it differs. */
  descriptor: Record<string, unknown> | null;
}

export interface LoadedInstall { install_id: string; package_id: string; version: string; content_sha256: string; origin_tier: string; origin_basis: string }
export const loadedFrom = (r: InstallRow): LoadedInstall =>
  ({ install_id: r.id, package_id: r.package_id, version: r.version, content_sha256: r.content_sha256, origin_tier: r.origin_tier, origin_basis: r.origin_basis });

/** The pack pointer table has no compatibility copy (module · version) — packs are new, so there is no old loader to fall back to. */
function pointer(kind: LedgerKind): { table: 'adapter_packages' | 'connector_packages' | 'pack_packages'; key: 'provider' | 'kind' | 'name' } {
  return kind === 'adapter' ? { table: 'adapter_packages', key: 'provider' }
    : kind === 'connector' ? { table: 'connector_packages', key: 'kind' }
    : { table: 'pack_packages', key: 'name' };
}
const OPS = {
  adapter:   { installed: 'ADAPTER_INSTALLED', enabled: 'ADAPTER_ENABLED', disabled: 'ADAPTER_DISABLED' },
  connector: { installed: 'CONNECTOR_INSTALLED', enabled: 'CONNECTOR_ENABLED', disabled: 'CONNECTOR_DISABLED' },
  pack:      { installed: 'PACK_INSTALLED', enabled: 'PACK_ENABLED', disabled: 'PACK_DISABLED' },
} as const;

const asRow = (r: Record<string, unknown>): InstallRow => ({ ...(r as unknown as InstallRow), installed_at: Number(r['installed_at']) });

export async function currentInstall(sql: DB, kind: LedgerKind, name: string): Promise<{ install: InstallRow | null; enabled: boolean | null; legacy: boolean; module: string | null }> {
  const p = pointer(kind);
  const [ptr] = kind === 'pack'
    ? await sql<Array<{ install_id: string | null; enabled: boolean; module: string | null }>>`
        SELECT install_id, enabled, NULL::text AS module FROM pack_packages WHERE name = ${name}`
    : await sql<Array<{ install_id: string | null; enabled: boolean; module: string | null }>>`
        SELECT install_id, enabled, module FROM ${sql(p.table)} WHERE ${sql(p.key)} = ${name}`;
  if (!ptr) return { install: null, enabled: null, legacy: false, module: null };
  if (!ptr.install_id) return { install: null, enabled: ptr.enabled, legacy: true, module: ptr.module };
  const [row] = await sql<Array<Record<string, unknown>>>`SELECT * FROM extension_installs WHERE id = ${ptr.install_id}`;
  return { install: row ? asRow(row) : null, enabled: ptr.enabled, legacy: false, module: ptr.module };
}

export async function installHistory(sql: DB, kind: LedgerKind, name: string): Promise<InstallRow[]> {
  const rows = await sql<Array<Record<string, unknown>>>`
    SELECT * FROM extension_installs WHERE kind = ${kind} AND name = ${name} ORDER BY installed_at DESC, id DESC`;
  return rows.map(asRow);
}

export async function admitContext(sql: DB, kind: LedgerKind, name: string, read: PackageRead, reservedNames: ReadonlySet<string>, package_id: string | null): Promise<AdmitCtx> {
  const cur = await currentInstall(sql, kind, name);
  const prev = cur.install;
  const previous = prev ? {
    package_id: prev.package_id, content_sha256: prev.content_sha256,
    tools: ((JSON.parse(prev.manifest_raw) as { tools?: ManifestTool[] }).tools ?? []).map(t => ({ name: t.name, effect: t.effect, ...(t.risk ? { risk: t.risk } : {}) })),
  } : null;
  // The kind condition is required — without it, local adapter x and local pack x trip each other's version-reuse check.
  const sameVersion = package_id
    ? (await sql<Array<{ content_sha256: string }>>`
        SELECT DISTINCT content_sha256 FROM extension_installs
         WHERE kind = ${kind} AND package_id = ${package_id} AND version = ${versionOf(read)}`).map(r => r.content_sha256)
    : [];
  const [owner] = package_id
    ? await sql<Array<{ name: string; first: string | number }>>`
        SELECT name, min(installed_at) AS first FROM extension_installs
         WHERE kind = ${kind} AND package_id = ${package_id} AND name <> ${name} GROUP BY name ORDER BY min(installed_at) LIMIT 1`
    : [];
  // A pack has no credentials (it has no executable code)
  const [cred] = kind === 'pack' ? [{ n: 0 }] : await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM agent_credentials WHERE adapter = ${name} AND status = 'active' AND expires_at > ${now()}`;
  // Narrow by target_kind · target_id so the query uses the index — it runs on every boot. The same bytes mean the same manifest and name, so no row is missed.
  const [seen] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM audit_log
     WHERE target_kind IN ('adapter', 'connector', 'pack') AND target_id = ${name}
       AND op = 'EXTENSION_INSTALL_REFUSED' AND meta_json->>'observed_sha256' = ${read.content_sha256}
       AND meta_json->>'signature_key' IS NOT NULL`;
  return { reservedNames, previous, sameVersionHashes: sameVersion, activeCredentials: cred?.n ?? 0, thirdPartySignatureSeen: (seen?.n ?? 0) > 0,
    packageIdOwner: owner ? { name: owner.name, first_installed_at: Number(owner.first) } : null };
}
function versionOf(read: PackageRead): string {
  try { return String((JSON.parse(read.manifest_raw ?? '{}') as { version?: unknown }).version ?? ''); } catch { return ''; }
}

export interface RecordInstallOpts {
  kind: LedgerKind;
  read: PackageRead;
  admission: Extract<Admission, { admitted: true }>;
  installed_by: string;
  installed_jti?: string | null;
  approved_downgrades?: readonly string[];
  descriptor?: Record<string, unknown> | null;
  reload?: boolean;
  ts?: number;
}

/** Writes the ledger row, pointer and audit record in one transaction — if the bytes equal the current version, it only switches it on, with no new row (idempotent). */
export async function recordInstall(sql: DB, o: RecordInstallOpts): Promise<{ install_id: string; unchanged: boolean }> {
  const ts = o.ts ?? now();
  const m = o.admission.manifest, origin = o.admission.origin, sig = o.admission.signature;
  const p = pointer(o.kind);
  const entry = m.kind === 'pack' ? null : m.entry;
  return sql.begin(async (tx) => {
    const [ptr] = await tx<Array<{ install_id: string | null; enabled: boolean }>>`
      SELECT install_id, enabled FROM ${tx(p.table)} WHERE ${tx(p.key)} = ${m.name} FOR UPDATE`;
    const [prev] = ptr?.install_id
      ? await tx<Array<{ id: string; package_id: string; version: string; content_sha256: string }>>`
          SELECT id, package_id, version, content_sha256 FROM extension_installs WHERE id = ${ptr.install_id}`
      : [];
    if (prev && prev.package_id === origin.package_id && prev.content_sha256 === o.read.content_sha256) {
      if (!ptr!.enabled) {
        await tx`UPDATE ${tx(p.table)} SET enabled = TRUE, updated_at = ${ts} WHERE ${tx(p.key)} = ${m.name}`;
        await audit(tx as unknown as DB, { actor: o.installed_by, op: OPS[o.kind].enabled, target_kind: o.kind, target_id: m.name, ts, meta: { install_id: prev.id, reason: 'reinstall of the same bytes' } });
      }
      return { install_id: prev.id, unchanged: true };
    }
    const id = ulid(ts);
    await tx`
      INSERT INTO extension_installs ${tx({
        id, kind: o.kind, name: m.name, package_id: origin.package_id, version: m.version, package_dir: o.read.package_dir, entry,
        content_sha256: o.read.content_sha256, manifest_sha256: o.read.manifest_sha256!, manifest_raw: o.read.manifest_raw!,
        files: tx.json(o.read.files as never), origin_tier: origin.tier, origin_basis: origin.basis, reason: origin.reason, publisher: origin.publisher,
        signature_status: sig.status, signature_key: sig.status === 'valid' ? sig.key_thumbprint : null,
        // A pack's conformance is a schema verdict (it must pass to get here) and it has no executable code, so no isolation field either — code extensions have no conformance test or isolation yet.
        conformance_status: o.kind === 'pack' ? 'passed' : 'not_run', isolation_status: o.kind === 'pack' ? null : 'not_applied',
        descriptor: o.descriptor ? tx.json(o.descriptor as never) : null,
        approved_writes: tx.json(writeToolsOf(m).map(t => ({ name: t.name, risk: t.risk ?? null, action: t.action ?? null })) as never),
        approved_downgrades: tx.json([...(o.approved_downgrades ?? [])] as never),
        replaces_install_id: prev?.id ?? null, installed_by: o.installed_by, installed_jti: o.installed_jti ?? null, installed_at: ts,
      } as never)}`;
    if (o.kind === 'pack') {
      await tx`
        INSERT INTO pack_packages (name, install_id, enabled, installed_by, installed_at, updated_at)
        VALUES (${m.name}, ${id}, TRUE, ${o.installed_by}, ${ts}, ${ts})
        ON CONFLICT (name) DO UPDATE SET install_id = EXCLUDED.install_id, enabled = TRUE, updated_at = EXCLUDED.updated_at`;
    } else {
      const module = entry ? `${o.read.package_dir}/${entry}` : o.read.package_dir;   // compatibility copy — so the entry can still be imported if rolled back to the old loader
      await tx`
        INSERT INTO ${tx(p.table)} (${tx(p.key)}, module, version, enabled, installed_by, installed_at, updated_at, install_id)
        VALUES (${m.name}, ${module}, ${m.version}, TRUE, ${o.installed_by}, ${ts}, ${ts}, ${id})
        ON CONFLICT (${tx(p.key)}) DO UPDATE SET module = EXCLUDED.module, version = EXCLUDED.version, enabled = TRUE,
          updated_at = EXCLUDED.updated_at, install_id = EXCLUDED.install_id`;
    }
    await audit(tx as unknown as DB, {
      actor: o.installed_by, op: o.reload && o.kind === 'connector' ? 'CONNECTOR_UPDATED' : OPS[o.kind].installed, target_kind: o.kind, target_id: m.name, ts,
      meta: { install_id: id, package_id: origin.package_id, version: m.version, content_sha256: o.read.content_sha256, origin_tier: origin.tier,
        origin_basis: origin.basis, signature_status: sig.status, approved_writes: writeToolsOf(m).map(t => t.name), approved_downgrades: [...(o.approved_downgrades ?? [])],
        previous: prev ? { install_id: prev.id, version: prev.version, content_sha256: prev.content_sha256 } : null },
    });
    // The implementation link is tied to the installed version — it follows only a new version with the same tool table; otherwise it goes back to awaiting confirmation (same transaction).
    if (prev && o.kind !== 'pack') {
      const { followInstallChange } = await import('./needs.ts');
      await followInstallChange(tx as unknown as DB, { kind: o.kind, name: m.name, from_install_id: prev.id, to_install_id: id, actor: o.installed_by, ts });
    }
    return { install_id: id, unchanged: false };
  });
}

/** Changes only the DB and the audit record (the caller handles the registry) — the DB is the source of truth for switching off, so other processes follow from their next call. */
export async function setInstallEnabled(sql: DB, kind: LedgerKind, name: string, enabled: boolean, actor: string, reason?: string, ts: number = now()): Promise<boolean> {
  const p = pointer(kind);
  const res = await sql`UPDATE ${sql(p.table)} SET enabled = ${enabled}, updated_at = ${ts} WHERE ${sql(p.key)} = ${name} RETURNING install_id`;
  if (res.count === 0) return false;
  const op = enabled ? OPS[kind].enabled : OPS[kind].disabled;
  await audit(sql, { actor, op, target_kind: kind, target_id: name, ts, meta: { install_id: (res[0] as { install_id: string | null }).install_id, ...(reason ? { reason } : {}) } });
  return true;
}

export async function livePointers(sql: DB, kind: LedgerKind, names: readonly string[]): Promise<Map<string, { install_id: string | null; enabled: boolean }>> {
  if (names.length === 0) return new Map();
  const p = pointer(kind);
  const rows = await sql<Array<{ name: string; install_id: string | null; enabled: boolean }>>`
    SELECT ${sql(p.key)} AS name, install_id, enabled FROM ${sql(p.table)} WHERE ${sql(p.key)} IN ${sql([...names])}`;
  return new Map(rows.map(r => [r.name, { install_id: r.install_id, enabled: r.enabled }]));
}

export interface RefusalAudit {
  kind: LedgerKind; name: string; reason: RefusalReason; message: string; package_dir: string; package_id?: string | null;
  expected_sha256?: string | null; observed_sha256: string | null; signature_key?: string | null; host_role: string; actor: string;
}
// The same refusal is audited once per hour — so the audit table does not overflow when a resident's MCP restarts often (after that, stderr only).
// Compare observed_sha256 with IS NOT DISTINCT FROM — with =, NULLs are not equal, so one row piles up per boot.
export async function auditRefusal(sql: DB, op: 'EXTENSION_INSTALL_REFUSED' | 'EXTENSION_LOAD_REFUSED', a: RefusalAudit, ts: number = now()): Promise<boolean> {
  const [dup] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM audit_log
     WHERE target_kind = ${a.kind} AND target_id = ${a.name} AND op = ${op} AND meta_json->>'reason' = ${a.reason}
       AND meta_json->>'observed_sha256' IS NOT DISTINCT FROM ${a.observed_sha256} AND ts > ${ts - 3_600_000}`;
  if ((dup?.n ?? 0) > 0) { console.error(`[extensions] ${op} ${a.kind} '${a.name}': ${a.reason} (audited once per hour)`); return false; }
  await audit(sql, { actor: a.actor, op, target_kind: a.kind, target_id: a.name, ts,
    meta: { reason: a.reason, message: a.message, package_dir: a.package_dir, package_id: a.package_id ?? null, expected_sha256: a.expected_sha256 ?? null,
      observed_sha256: a.observed_sha256, signature_key: a.signature_key ?? null, host_role: a.host_role } });
  return true;
}

/** write_without_production only warns and does not block — a write tool that reports nothing produced may mean a hidden write or may mean nothing really changed, so the operator decides. */
export type DeclarationRule = 'undeclared_tool' | 'produced_on_read_tool' | 'foreign_namespace_report' | 'write_without_production'
  | 'reserved_marker_in_schema' | 'reserved_marker_in_result';
export interface DeclarationViolation {
  kind: 'adapter'; name: string; rule: DeclarationRule; tool: string; install_id: string;
  org_id?: string | null; agent_id?: string | null;
  detail?: Record<string, unknown>;
}
// The actor is the host, not the resident — the violation is the package's doing (the resident is the agent_id in meta).
// The same name · rule · tool is recorded once per hour — residents fetch the tool list often.
export async function auditDeclarationViolation(sql: DB, v: DeclarationViolation, ts: number = now()): Promise<boolean> {
  const [dup] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM audit_log
     WHERE target_kind = ${v.kind} AND target_id = ${v.name} AND op = 'EXTENSION_DECLARATION_VIOLATED'
       AND meta_json->>'rule' = ${v.rule} AND meta_json->>'tool' = ${v.tool} AND ts > ${ts - 3_600_000}`;
  if ((dup?.n ?? 0) > 0) return false;
  await audit(sql, { actor: 'system:adapter-host', op: 'EXTENSION_DECLARATION_VIOLATED', target_kind: v.kind, target_id: v.name, ts,
    ...(v.org_id ? { org_id: v.org_id } : {}),
    meta: { rule: v.rule, tool: v.tool, install_id: v.install_id, agent_id: v.agent_id ?? null, ...(v.detail ?? {}) } });
  return true;
}
