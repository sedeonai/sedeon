// The extension_installs CHECK in schema.sql is a copy of these constants — change them together (a test compares them).
import { z } from 'zod';
import { CREDENTIAL_KINDS } from './agent-credentials.ts';
import { OUTBOUND_POINTER_RE, OUTBOUND_RESOURCE_RE } from './send-gate/outbound.ts';

export const EXTENSION_KINDS = ['adapter', 'connector', 'pack'] as const;
export type ExtensionKind = typeof EXTENSION_KINDS[number];

export const ORIGIN_TIERS = ['official', 'community', 'local'] as const;
export type OriginTier = typeof ORIGIN_TIERS[number];

// The origin tier states a fact about the origin, not a quality or safety score — verification status is given separately by the signature, conformance, security and isolation fields.
// If the grounds are operator_attested · publisher_claimed, it is a claim, not a verified fact.
export const ORIGIN_BASES = ['signature', 'product_pinned_hash', 'operator_attested', 'publisher_claimed'] as const;
export type OriginBasis = typeof ORIGIN_BASES[number];

export const SIGNATURE_STATUSES = ['valid', 'invalid', 'none'] as const;
export type SignatureStatus = typeof SIGNATURE_STATUSES[number];

/** passed does not mean there is no malicious code. */
export const CONFORMANCE_STATUSES = ['passed', 'failed', 'not_run'] as const;
export type ConformanceStatus = typeof CONFORMANCE_STATUSES[number];

/** Not used anywhere yet — this is the only field of an install row that may change later. */
export const SECURITY_STATUSES = ['normal', 'warning', 'revoked'] as const;
export type SecurityStatus = typeof SECURITY_STATUSES[number];

export const ISOLATION_STATUSES = ['applied', 'not_applied'] as const;
export type IsolationStatus = typeof ISOLATION_STATUSES[number];

// The host contract version an extension relies on — extensions grow in other repositories and core tests cannot catch a broken contract, so an unknown version is refused.
// A different axis from manifest_version (the version of the manifest schema); a pack has no such field because its schema is the contract.
export const HOST_API_VERSIONS = [1] as const;

/** Written only to the audit meta, so there is no SQL CHECK copy. */
export const REFUSAL_REASONS = [
  'manifest_invalid', 'package_path', 'kind_mismatch', 'signature_invalid', 'official_unverified',
  'community_code_requires_isolation', 'reserved_name', 'high_risk_write_unsupported',
  'content_changed', 'writes_not_approved', 'downgrades_not_approved', 'package_replace_not_approved',
  'identity_mismatch', 'registry_tampered', 'hash_mismatch', 'legacy_no_install_record',
  'operator_not_authorized',
  'third_party_signature_seen',
  'credential_transfer_not_approved',
  'version_reused',
  'host_api_unsupported',
  'package_id_in_use',
  'reserved_marker',
  'descriptor_changed',
  'changes_breaking',
  'changes_not_approved',
] as const;
export type RefusalReason = typeof REFUSAL_REASONS[number];

// All schemas are strict — unknown keys must be refused so a manifest has no place to claim an evidence tier or capability.

/** Same shape as PROVIDER_RE in adapter-loader — change them together. */
export const EXTENSION_NAME_RE = /^[a-z][a-z0-9_]*$/;
const SEG = '[a-z0-9][a-z0-9_-]{0,63}';
export const PACKAGE_ID_RE = new RegExp(`^(official/${SEG}|community/${SEG}/${SEG})$`);
const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
export const ENTRY_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*\.(ts|js|mjs)$/;

// Destinations are declared as literals, not config values — it must be a non-secret declaration field so a proxy can enforce it later.
// Omitting port means the scheme's standard port.
const RequestRule = z.strictObject({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  scheme: z.enum(['https', 'http']).default('https'),
  host: z.string().regex(HOST_RE, 'host must be a hostname literal'),
  port: z.number().int().min(1).max(65535).optional(),
  path: z.string().regex(/^\/[A-Za-z0-9._~/{}%-]*$/, "path must start with '/'"),
});
const DataProcessing = z.strictObject({
  receives: z.array(z.string().min(1)),
  purpose: z.string().min(1),
  sends_to: z.array(z.string().min(1)),
  retention: z.string().min(1),
  deletion: z.string().min(1),
});
const header = {
  manifest_version: z.literal(1),
  package_id: z.string().regex(PACKAGE_ID_RE, "package_id must be 'official/<name>' or 'community/<publisher>/<name>' (local is set by the installer)").optional(),
  name: z.string().regex(EXTENSION_NAME_RE),
  version: z.string().min(1).max(64),
  license: z.strictObject({ spdx: z.string().min(1), terms: z.string().min(1).optional() }),
  dependencies: z.array(z.strictObject({ name: z.string().min(1), range: z.string().min(1), provided_by: z.enum(['host', 'bundled']) })).default([]),
  support: z.string().min(1).optional(),
};
// The input field (JSON pointer) holding text that goes to an external party, or false — the core does not know what a tool does, so the package says which field is the text.
// target is the field naming the work target; target_resource is the resource template of that target.
const OutboundPointer = z.string().regex(OUTBOUND_POINTER_RE, "a JSON pointer into the tool input, e.g. '/body'");
const Outbound = z.union([
  z.literal(false),
  z.strictObject({
    text: z.array(OutboundPointer).min(1),
    target: OutboundPointer.optional(),
    target_resource: z.string().regex(OUTBOUND_RESOURCE_RE, "'<namespace>:<type>:{<pointer>}', e.g. 'acme:thread:{/thread_id}'").optional(),
  }),
]);
export const ITEM_TYPE_RE = /^[a-z][a-z0-9_]*:[a-z][a-z0-9_]{0,63}$/;
/** The external item a write tool touches — material for the 'touched' record, not a permission. It may be an item kind of another package (the receiving and writing packages can differ). */
const ActsOn = z.strictObject({
  item_type: z.string().regex(ITEM_TYPE_RE, "'<namespace>:<type>', e.g. 'acme_crm:case'"),
  id_input: OutboundPointer,
});
const Tool = z.strictObject({
  name: z.string().min(1),
  effect: z.enum(['read', 'write']),
  risk: z.enum(['low', 'high']).optional(),
  action: z.string().min(1).optional(),
  requests: z.array(RequestRule).min(1),
  // The tool description a resident receives is this field, hashed at install — a description produced by running code never reaches the resident.
  description: z.string().min(1).max(4000),
  // A write tool must state it — so an undeclared write cannot quietly bypass the send gate (false is also an explicit declaration).
  outbound: Outbound.optional(),
  acts_on: ActsOn.optional(),
});
export type ManifestTool = z.infer<typeof Tool>;

// A change source's attributes are typed fields only (enum · deadline · external person) — a free-string field would let external text leak in as input that wakes events and residents.
// Policy (urgent rules · deadline notice margin, etc.) is organization config and is not here — it is strict, so writing it is refused.
const CHANGE_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
const ChangeAttr = z.union([
  z.strictObject({ enum: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/)).min(1).max(32) }),
  z.strictObject({ type: z.literal('deadline') }),
  z.strictObject({ type: z.literal('external_person') }),
]);
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
/** Push-receive signature — a single HMAC-SHA256 (hex). Only the form of the signed bytes is chosen: body · timestamp_dot_body('<ts>.<body>') · v0_timestamp_body('v0:<ts>:<body>'). */
export const PUSH_SIGNED_PAYLOADS = ['body', 'timestamp_dot_body', 'v0_timestamp_body'] as const;
const ChangePush = z.strictObject({
  verify: z.literal('hmac-sha256'),
  signature_header: z.string().regex(HEADER_NAME_RE),
  signature_prefix: z.string().max(32).optional(),
  signed_payload: z.enum(PUSH_SIGNED_PAYLOADS).default('body'),
  timestamp_header: z.string().regex(HEADER_NAME_RE).optional(),
  delivery_header: z.string().regex(HEADER_NAME_RE).optional(),   // delivery id (filters redelivery)
  max_skew_s: z.number().int().min(30).max(3600).default(300),
});
const ChangesSchema = z.strictObject({
  item_type: z.string().regex(ITEM_TYPE_RE, "'<namespace>:<type>', e.g. 'acme_crm:case'"),
  kinds: z.array(z.string().regex(CHANGE_NAME_RE)).min(1).max(16),
  terminal_kinds: z.array(z.string().regex(CHANGE_NAME_RE)).max(16).default([]),
  gone_kinds: z.array(z.string().regex(CHANGE_NAME_RE)).max(16).default([]),
  order_key: z.enum(['integer', 'timestamp']),
  scope: z.enum(['org', 'resident']).default('org'),
  cursor_version: z.number().int().min(1).default(1),
  attributes: z.record(z.string().regex(CHANGE_NAME_RE), ChangeAttr).default({}),
  // Field for the external person who caused the change — counts as that member's touch only when mapped to a member by an identity link the operator wrote (not inferred · not an assignment).
  actor_attribute: z.string().regex(CHANGE_NAME_RE).optional(),
  pull: z.strictObject({ requests: z.array(RequestRule).min(1), min_interval_s: z.number().int().min(10).max(86_400).default(60) }).optional(),
  push: ChangePush.optional(),
  changes_migration: z.string().min(1).max(2000).optional(),
}).superRefine((c, ctx) => {
  if (!c.pull && !c.push) ctx.addIssue({ code: 'custom', path: [], message: 'a change source needs pull and/or push' });
  const kinds = new Set(c.kinds);
  if (kinds.size !== c.kinds.length) ctx.addIssue({ code: 'custom', path: ['kinds'], message: 'duplicate kind' });
  for (const k of c.terminal_kinds) if (!kinds.has(k)) ctx.addIssue({ code: 'custom', path: ['terminal_kinds'], message: `'${k}' is not in kinds` });
  for (const k of c.gone_kinds) if (!kinds.has(k)) ctx.addIssue({ code: 'custom', path: ['gone_kinds'], message: `'${k}' is not in kinds` });
  for (const k of c.terminal_kinds) if (c.gone_kinds.includes(k)) ctx.addIssue({ code: 'custom', path: ['gone_kinds'], message: `'${k}' cannot be both terminal and gone` });
  if (Object.keys(c.attributes).length > 16) ctx.addIssue({ code: 'custom', path: ['attributes'], message: 'at most 16 attributes' });
  if (Object.values(c.attributes).filter(a => 'type' in a && a.type === 'deadline').length > 1) ctx.addIssue({ code: 'custom', path: ['attributes'], message: 'at most one deadline attribute' });
  if (c.actor_attribute !== undefined) {
    const a = c.attributes[c.actor_attribute];
    if (!a || !('type' in a) || a.type !== 'external_person') ctx.addIssue({ code: 'custom', path: ['actor_attribute'], message: `actor_attribute must name an attribute of type external_person ('${c.actor_attribute}' is not one)` });
  }
  if (c.push && c.push.signed_payload !== 'body' && !c.push.timestamp_header) ctx.addIssue({ code: 'custom', path: ['push', 'timestamp_header'], message: `signed_payload '${c.push.signed_payload}' needs timestamp_header` });
});
export type ManifestChanges = z.infer<typeof ChangesSchema>;
export type ManifestActsOn = z.infer<typeof ActsOn>;

export const AdapterManifestSchema = z.strictObject({
  ...header,
  kind: z.literal('adapter'),
  host_api: z.number().int().positive(),
  entry: z.string().regex(ENTRY_RE),
  credential: z.strictObject({ kind: z.enum(CREDENTIAL_KINDS) }).optional(),
  vendor_scopes: z.array(z.string().min(1)),
  tools: z.array(Tool).min(1),
  data_processing: DataProcessing,
  changes: ChangesSchema.optional(),
}).superRefine((m, ctx) => {
  if (m.changes && !m.changes.item_type.startsWith(`${m.name}:`)) ctx.addIssue({ code: 'custom', path: ['changes', 'item_type'], message: `item_type must be in this adapter's namespace ('${m.name}:…')` });
  const seen = new Set<string>();
  m.tools.forEach((t, i) => {
    if (!t.name.startsWith(`${m.name}.`)) ctx.addIssue({ code: 'custom', path: ['tools', i, 'name'], message: `tool name must start with '${m.name}.'` });
    if (seen.has(t.name)) ctx.addIssue({ code: 'custom', path: ['tools', i, 'name'], message: `duplicate tool '${t.name}'` });
    seen.add(t.name);
    if (t.effect === 'write' && (!t.risk || !t.action)) ctx.addIssue({ code: 'custom', path: ['tools', i], message: 'a write tool needs risk and action' });
    if (t.effect === 'read' && t.risk) ctx.addIssue({ code: 'custom', path: ['tools', i, 'risk'], message: 'risk is for write tools' });
    if (t.effect === 'write' && t.outbound === undefined) ctx.addIssue({ code: 'custom', path: ['tools', i, 'outbound'],
      message: "a write tool must declare outbound — the input fields that carry text to an outside party ({ text: ['/body'], target?, target_resource? }), or false if none" });
    if (t.effect === 'read' && t.outbound !== undefined) ctx.addIssue({ code: 'custom', path: ['tools', i, 'outbound'], message: 'outbound is for write tools' });
    if (t.effect === 'read' && t.acts_on !== undefined) ctx.addIssue({ code: 'custom', path: ['tools', i, 'acts_on'], message: 'acts_on is for write tools (it records that a resident acted on an item)' });
    const tr = t.outbound ? t.outbound.target_resource : undefined;
    if (tr && !tr.startsWith(`${m.name}:`)) ctx.addIssue({ code: 'custom', path: ['tools', i, 'outbound', 'target_resource'], message: `target_resource must be in this adapter's namespace ('${m.name}:…')` });
  });
});
export const ConnectorManifestSchema = z.strictObject({
  ...header,
  kind: z.literal('connector'),
  host_api: z.number().int().positive(),
  entry: z.string().regex(ENTRY_RE),
  vendor_scopes: z.array(z.string().min(1)),
  requests: z.array(RequestRule).default([]),
  data_processing: DataProcessing.optional(),
}).superRefine((m, ctx) => {
  if (m.requests.length > 0 && !m.data_processing) ctx.addIssue({ code: 'custom', path: ['data_processing'], message: 'data_processing is required when requests are declared' });
});
const PACK_ITEM_ID = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);   // item id within the pack — categories use capitals, like 'Outcome'
const PACK_TEXT = (max: number) => z.string().min(1).max(max);
const PackConfigValue = z.union([z.string().max(256), z.number(), z.boolean(), z.array(z.string().max(256)).max(32)]);
export const PackNeedSchema = z.strictObject({
  id: PACK_ITEM_ID, statement: PACK_TEXT(500), rationale: PACK_TEXT(2000).optional(),
  direction: z.enum(['acquired', 'produced']),       // acquired = received from outside · produced = sent outside — acquisition is counted per direction
  examples: z.array(z.strictObject({
    kind: z.enum(['adapter', 'connector']),
    name: z.string().regex(EXTENSION_NAME_RE),
    package: z.string().regex(PACKAGE_ID_RE).optional(),
    origin_tier: z.enum(ORIGIN_TIERS),               // only a claim written by the pack — the console also shows it as a claim
    where: PACK_TEXT(300),
    vendor_specific: z.strictObject({ reason: PACK_TEXT(500), scope: PACK_TEXT(300) }).optional(),
    note: PACK_TEXT(2000).optional(),
  })).max(20).default([]),
});
export const PackManifestSchema = z.strictObject({
  ...header,
  kind: z.literal('pack'),
  title: PACK_TEXT(120),
  description: PACK_TEXT(2000).optional(),
  contact: PACK_TEXT(200).optional(),
  metric_categories: z.array(z.strictObject({ id: PACK_ITEM_ID, label: PACK_TEXT(80).optional(), description: PACK_TEXT(500).optional() })).max(20).default([]),
  metrics: z.array(z.strictObject({
    id: PACK_ITEM_ID,
    name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    unit: z.string().max(32).optional(),              // kept exactly as written, including leading and trailing spaces (e.g. ' msgs')
    category: PACK_ITEM_ID,
    description: PACK_TEXT(500).optional(),
    source_kind: z.string().regex(EXTENSION_NAME_RE).optional(),   // only a suggestion for the observation source — the binding is done by the application rules and Authority
    source_config: z.record(z.string().regex(/^[a-z_][a-z0-9_]*$/), PackConfigValue).optional(),
    note: PACK_TEXT(2000).optional(),
  })).max(100).default([]),
  kr_templates: z.array(z.strictObject({
    id: PACK_ITEM_ID, description: PACK_TEXT(500), metric: PACK_ITEM_ID,
    direction: z.enum(['increase', 'decrease', 'maintain']).optional(),
    example_target: z.number().optional(), baseline: z.number().optional(),
    kr_type: z.enum(['committed', 'aspirational', 'learning']).optional(),
    note: PACK_TEXT(2000).optional(),
  })).max(100).default([]),
  needs: z.array(PackNeedSchema).max(50).default([]),
  role_patterns: z.array(z.strictObject({ id: PACK_ITEM_ID, title: PACK_TEXT(80), description: PACK_TEXT(1000) })).max(20).default([]),
});
export type PackManifest = z.infer<typeof PackManifestSchema>;

/** The only key set blocked even inside source_config — connector parameters stay opaque, but evidence keys must not pre-empt the coalesce in bindMetricSource. */
const PACK_EVIDENCE_KEY_LIST = ['producer_kind', 'verifier_kind', 'evidence_grade', 'evidence_ceiling', 'source_class', 'evidence_confidence', 'evidence_rationale'] as const;
/** Forbidden keys are blocked at any depth — this is not something to refuse at ratification; it makes the pack invalid. */
const R_F: Array<[string, readonly string[]]> = [
  ['a pack cannot grant caps or permissions', ['caps', 'cap', 'capabilities', 'permissions', 'permission', 'grants', 'grant']],
  ['a pack cannot set or ratify the Authority structure', ['authority', 'authorities', 'endorse', 'endorsement', 'endorsed_by', 'ratify', 'ratified', 'ratified_by', 'approver']],
  ['a pack cannot create residents or organization structure', ['residents', 'resident', 'agents', 'agent_id', 'members', 'org_nodes', 'nodes', 'directory_role', 'execution_profile', 'persona', 'system_prompt']],
  ['a pack cannot add canon or beliefs', ['canon', 'canons', 'belief', 'beliefs', 'holder', 'confidence', 'stakes', 'canon_type', 'authority_level', 'falsification_condition']],
  ['a pack cannot order installing, enabling or accepting (ratification decides)', ['status', 'active', 'enabled', 'install', 'installed', 'available', 'required', 'mandatory', 'accepted', 'auto_accept']],
  ['a pack cannot claim evidence grades or source classes (connectors and the OS decide)', PACK_EVIDENCE_KEY_LIST],
  ['a pack cannot create a Mission, Objectives, KRs, budgets or owners', ['mission', 'objective', 'objectives', 'objective_ref', 'okr', 'okrs', 'krs', 'key_results', 'budget', 'owner']],
  ['a pack cannot contain secrets', ['credential', 'credentials', 'secret', 'secrets', 'token', 'tokens', 'api_key', 'password']],
];
export const PACK_FORBIDDEN_KEYS: ReadonlyMap<string, string> = new Map(R_F.flatMap(([why, keys]) => keys.map(k => [k, why] as [string, string])));
const PACK_EVIDENCE_KEYS: ReadonlySet<string> = new Set(PACK_EVIDENCE_KEY_LIST);
export const PACK_UNSUPPORTED_LAYERS = ['policies', 'governance_defaults'] as const;
const PACK_MAX_BYTES = 512 * 1024;

export type PackIssueCode = 'too_large' | 'not_json' | 'forbidden_key' | 'unsupported_layer' | 'unknown_key' | 'invalid_value' | 'duplicate_id' | 'dangling_reference';
export interface PackIssue { path: string; code: PackIssueCode; message: string }

function forbiddenKeys(v: unknown, at: string[], out: PackIssue[], inConfig = false): void {
  if (Array.isArray(v)) { v.forEach((x, i) => forbiddenKeys(x, [...at, String(i)], out, inConfig)); return; }
  if (!v || typeof v !== 'object') return;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const p = [...at, k];
    const why = inConfig ? (PACK_EVIDENCE_KEYS.has(k) ? PACK_FORBIDDEN_KEYS.get(k) : undefined) : PACK_FORBIDDEN_KEYS.get(k);
    if (why) out.push({ path: p.join('.'), code: 'forbidden_key', message: `${p.join('.')} — ${why}` });
    else if (!inConfig) forbiddenKeys(x, p, out, k === 'source_config');
  }
}

/** Collects all problems instead of stopping at the first — it ends immediately only for oversize or not-JSON. */
export function parsePackManifestDetailed(raw: string): { ok: true; manifest: PackManifest } | { ok: false; issues: PackIssue[] } {
  if (Buffer.byteLength(raw, 'utf8') > PACK_MAX_BYTES) return { ok: false, issues: [{ path: '(root)', code: 'too_large', message: `manifest exceeds ${PACK_MAX_BYTES} bytes` }] };
  let json: unknown;
  try { json = JSON.parse(raw); } catch (e) { return { ok: false, issues: [{ path: '(root)', code: 'not_json', message: (e as Error).message }] }; }
  const issues: PackIssue[] = [];
  forbiddenKeys(json, [], issues);
  const top = (json && typeof json === 'object' && !Array.isArray(json)) ? json as Record<string, unknown> : {};
  for (const layer of PACK_UNSUPPORTED_LAYERS) {
    if (layer in top) issues.push({ path: layer, code: 'unsupported_layer', message: `${layer} — not a layer of v1 packs (operating policy cannot be changed by a pack)` });
  }
  // The schema sees a copy without forbidden keys and missing layers — so the same problem is not counted twice as unknown_key
  const clean = structuredClone(top);
  for (const layer of PACK_UNSUPPORTED_LAYERS) delete clean[layer];
  const strip = (v: unknown, inConfig = false): void => {
    if (Array.isArray(v)) { v.forEach(x => strip(x, inConfig)); return; }
    if (!v || typeof v !== 'object') return;
    for (const k of Object.keys(v)) {
      const forbidden = inConfig ? PACK_EVIDENCE_KEYS.has(k) : PACK_FORBIDDEN_KEYS.has(k);
      if (forbidden) delete (v as Record<string, unknown>)[k];
      else if (!inConfig) strip((v as Record<string, unknown>)[k], k === 'source_config');
    }
  };
  strip(clean);
  const r = PackManifestSchema.safeParse(clean);
  if (!r.success) {
    for (const i of r.error.issues) {
      const path = i.path.join('.') || '(root)';
      if (i.code === 'unrecognized_keys') for (const k of (i as { keys: string[] }).keys) issues.push({ path: path === '(root)' ? k : `${path}.${k}`, code: 'unknown_key', message: `unknown key '${k}'` });
      else issues.push({ path, code: 'invalid_value', message: i.message });
    }
  }
  if (r.success) {
    const m = r.data;
    const dup = (layer: string, ids: string[]): void => {
      const seen = new Set<string>();
      ids.forEach((id, i) => { if (seen.has(id)) issues.push({ path: `${layer}.${i}`, code: 'duplicate_id', message: `duplicate '${id}' in ${layer}` }); seen.add(id); });
    };
    dup('metric_categories', m.metric_categories.map(x => x.id));
    dup('metrics', m.metrics.map(x => x.id));
    dup('metrics(name)', m.metrics.map(x => x.name));
    dup('kr_templates', m.kr_templates.map(x => x.id));
    dup('needs', m.needs.map(x => x.id));
    dup('role_patterns', m.role_patterns.map(x => x.id));
    const cats = new Set(m.metric_categories.map(x => x.id)), mets = new Set(m.metrics.map(x => x.id));
    m.metrics.forEach((x, i) => { if (!cats.has(x.category)) issues.push({ path: `metrics.${i}.category`, code: 'dangling_reference', message: `category '${x.category}' is not in metric_categories` }); });
    m.kr_templates.forEach((x, i) => { if (!mets.has(x.metric)) issues.push({ path: `kr_templates.${i}.metric`, code: 'dangling_reference', message: `metric '${x.metric}' is not in metrics` }); });
    if (issues.length === 0) return { ok: true, manifest: m };
  }
  return { ok: false, issues };
}

export type AdapterManifest = z.infer<typeof AdapterManifestSchema>;
export type ConnectorManifest = z.infer<typeof ConnectorManifestSchema>;
export type ExtensionManifest = AdapterManifest | ConnectorManifest | PackManifest;

export function parseManifest(raw: string | null): { ok: true; manifest: ExtensionManifest } | { ok: false; issues: string[] } {
  if (raw === null) return { ok: false, issues: ['manifest.json not found'] };
  let json: unknown;
  try { json = JSON.parse(raw); } catch (e) { return { ok: false, issues: [`manifest.json is not JSON: ${(e as Error).message}`] }; }
  const kind = (json as { kind?: unknown } | null)?.kind;
  if (kind === 'pack') {
    const p = parsePackManifestDetailed(raw);
    return p.ok ? { ok: true, manifest: p.manifest } : { ok: false, issues: p.issues.map(i => `${i.path}: [${i.code}] ${i.message}`) };
  }
  const schema = kind === 'adapter' ? AdapterManifestSchema : kind === 'connector' ? ConnectorManifestSchema : null;
  if (!schema) return { ok: false, issues: [`kind must be one of ${EXTENSION_KINDS.join(', ')}`] };
  const r = schema.safeParse(json);
  return r.success ? { ok: true, manifest: r.data as ExtensionManifest } : { ok: false, issues: r.error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`) };
}

export function writeToolsOf(m: ExtensionManifest): ManifestTool[] {
  return m.kind === 'adapter' ? m.tools.filter(t => t.effect === 'write') : [];
}
export function riskRank(t: Pick<ManifestTool, 'effect' | 'risk'>): number {
  return t.effect === 'read' ? 0 : t.risk === 'high' ? 2 : 1;
}
