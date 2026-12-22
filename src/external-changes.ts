import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type postgres from 'postgres';
import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { audit } from './perms.ts';
import { recordAgentEvents, type AgentEventInput } from './agent-events.ts';
import type { ManifestChanges } from './extension-manifest.ts';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type SqlLike = postgres.ISql<{}>;

/** Not keyed by install id — so state carries over when the version is raised or the same package is reinstalled. */
export const sourceKeyOf = (provider: string, resident?: string | null): string => (resident ? `${provider}@${resident}` : provider);
export const intakePrincipal = (provider: string): string => `system:inbound:${provider}`;
/** A value from outside goes into a line the server builds, so the character set and length are restricted. */
export const ITEM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:#/@+-]{0,127}$/;
const CHANGE_KEY_RE = /^[\x21-\x7e]{1,200}$/;
const PERSON_RE = /^[\x21-\x7e]{1,200}$/;
export const MAX_PUSH_BODY = 256 * 1024;

export interface ExternalSettings {
  rediscovery_minutes: number;
  due_soon_lead_minutes: number;
  release_after_days: number;
  removed_retention_days: number;
  coalesce_minutes: number;
  unowned_hourly_cap: number;
  push_expected_delay_minutes: number;
  miss_rate_min_sample: number;
  miss_rate_window_hours: number;
  miss_rate_threshold: number;
  stale_after_failures: number;
  human_digest_minutes: number;
  human_hourly_cap: number;
  human_urgent_hourly_cap: number;
  human_urgent_merge_minutes: number;
}
export const DEFAULT_EXTERNAL_SETTINGS: Readonly<ExternalSettings> = {
  rediscovery_minutes: 60, due_soon_lead_minutes: 30, release_after_days: 7, removed_retention_days: 30,
  coalesce_minutes: 10, unowned_hourly_cap: 20, push_expected_delay_minutes: 5,
  miss_rate_min_sample: 20, miss_rate_window_hours: 24, miss_rate_threshold: 0.2, stale_after_failures: 5,
  human_digest_minutes: 10, human_hourly_cap: 12, human_urgent_hourly_cap: 6, human_urgent_merge_minutes: 10,
};
const SETTING_BOUNDS: Readonly<Record<keyof ExternalSettings, [number, number]>> = {
  rediscovery_minutes: [5, 7 * 24 * 60], due_soon_lead_minutes: [1, 7 * 24 * 60], release_after_days: [1, 365], removed_retention_days: [1, 365],
  coalesce_minutes: [1, 24 * 60], unowned_hourly_cap: [1, 1000], push_expected_delay_minutes: [1, 24 * 60],
  miss_rate_min_sample: [5, 10_000], miss_rate_window_hours: [1, 24 * 30], miss_rate_threshold: [0.01, 1], stale_after_failures: [1, 100],
  human_digest_minutes: [1, 24 * 60], human_hourly_cap: [1, 1000], human_urgent_hourly_cap: [1, 1000], human_urgent_merge_minutes: [1, 60],
};
export async function externalSettings(sql: SqlLike, org_id: string): Promise<ExternalSettings> {
  const [r] = await sql<Array<{ settings: Record<string, unknown> }>>`SELECT settings FROM external_org_settings WHERE org_id = ${org_id}`;
  const out: ExternalSettings = { ...DEFAULT_EXTERNAL_SETTINGS };
  for (const [k, v] of Object.entries(r?.settings ?? {})) {
    const b = SETTING_BOUNDS[k as keyof ExternalSettings];
    if (b && typeof v === 'number' && Number.isFinite(v) && v >= b[0] && v <= b[1]) out[k as keyof ExternalSettings] = v;
  }
  return out;
}
export class ExternalError extends Error {
  constructor(message: string, readonly status: number = 400, readonly detail?: Record<string, unknown>) { super(message); }
}
/** Does not check capability — the caller does. */
export async function setExternalSettings(sql: DB, o: { org_id: string; patch: Record<string, unknown>; actor: string; t?: number }): Promise<ExternalSettings> {
  const t = o.t ?? now();
  const clean: Record<string, number> = {};
  for (const [k, v] of Object.entries(o.patch)) {
    const b = SETTING_BOUNDS[k as keyof ExternalSettings];
    if (!b) throw new ExternalError(`unknown setting '${k}' — known: ${Object.keys(SETTING_BOUNDS).join(', ')}`);
    if (typeof v !== 'number' || !Number.isFinite(v) || v < b[0] || v > b[1]) throw new ExternalError(`setting '${k}' must be a number in [${b[0]}, ${b[1]}]`);
    clean[k] = v;
  }
  await sql`INSERT INTO external_org_settings (org_id, settings, updated_by, updated_at) VALUES (${o.org_id}, ${sql.json(clean)}, ${o.actor}, ${t})
            ON CONFLICT (org_id) DO UPDATE SET settings = external_org_settings.settings || EXCLUDED.settings, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`;
  await audit(sql, { actor: o.actor, op: 'EXTERNAL_ROUTING', target_kind: 'org', target_id: o.org_id, org_id: o.org_id, ts: t, meta: { action: 'settings', patch: clean } });
  return externalSettings(sql as unknown as SqlLike, o.org_id);
}

export interface RawChange { item_id?: unknown; kind?: unknown; occurred_at?: unknown; order_key?: unknown; change_key?: unknown; attributes?: unknown; [k: string]: unknown }
export interface ValidChange {
  item_id: string; kind: string; occurred_at: number | null; order_key: number; change_key: string;
  /** null means the field was cleared outside (erased); a missing field means unchanged (kept) — this is the adapter contract, and mixing them leaves a cleared field in place or erases an unchanged one. Deadline values are epoch ms. */
  attributes: Record<string, string | number | null>;
  /** Holds field names only, not values — so discarded external text does not leak through the audit or source checks. */
  dropped: string[];
}
const TOP_KEYS = new Set(['item_id', 'kind', 'occurred_at', 'order_key', 'change_key', 'attributes']);
function parseTimestamp(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string') {
    if (/^\d{10,16}$/.test(v)) return Number(v);
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}
export function parseOrderKey(type: 'integer' | 'timestamp', v: unknown): number | null {
  if (type === 'integer') {
    const n = typeof v === 'number' ? v : typeof v === 'string' && /^-?\d{1,18}$/.test(v) ? Number(v) : NaN;
    return Number.isSafeInteger(n) ? n : null;
  }
  return parseTimestamp(v);
}
/** Fields outside the declaration (title · body, etc.) are discarded — so external text does not end up in events or the ledger. */
export function validateChange(decl: ManifestChanges, raw: unknown): { ok: true; change: ValidChange } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'a change must be an object' };
  const r = raw as RawChange;
  const dropped: string[] = Object.keys(r).filter(k => !TOP_KEYS.has(k));
  if (typeof r.item_id !== 'string' || !ITEM_ID_RE.test(r.item_id)) return { ok: false, reason: 'item_id must be 1-128 characters of letters, digits and ._:#/@+- (no spaces)' };
  if (typeof r.kind !== 'string' || !decl.kinds.includes(r.kind)) return { ok: false, reason: `kind must be one of ${decl.kinds.join(', ')}` };
  const order_key = parseOrderKey(decl.order_key, r.order_key);
  if (order_key === null) return { ok: false, reason: `order_key must be ${decl.order_key === 'integer' ? 'an integer' : 'a timestamp (epoch ms or ISO 8601)'}` };
  const occurred_at = r.occurred_at === undefined || r.occurred_at === null ? (decl.order_key === 'timestamp' ? order_key : null) : parseTimestamp(r.occurred_at);
  if (r.occurred_at !== undefined && r.occurred_at !== null && occurred_at === null) dropped.push('occurred_at');
  let change_key: string;
  if (r.change_key !== undefined && r.change_key !== null) {
    if (typeof r.change_key !== 'string' || !CHANGE_KEY_RE.test(r.change_key)) return { ok: false, reason: 'change_key must be 1-200 printable characters' };
    change_key = r.change_key;
  } else change_key = createHash('sha256').update(`${r.item_id}\u0000${r.kind}\u0000${order_key}`).digest('hex');
  const attributes: Record<string, string | number | null> = {};
  if (r.attributes !== undefined && r.attributes !== null) {
    if (typeof r.attributes !== 'object' || Array.isArray(r.attributes)) dropped.push('attributes');
    else {
      for (const [k, v] of Object.entries(r.attributes as Record<string, unknown>)) {
        const a = decl.attributes[k];
        if (!a) { dropped.push(`attributes.${k}`); continue; }
        if (v === null) { attributes[k] = null; continue; }
        if ('enum' in a) { if (typeof v === 'string' && a.enum.includes(v)) attributes[k] = v; else dropped.push(`attributes.${k}`); continue; }
        if (a.type === 'deadline') { const d = parseTimestamp(v); if (d !== null) attributes[k] = d; else dropped.push(`attributes.${k}`); continue; }
        if (typeof v === 'string' && PERSON_RE.test(v)) attributes[k] = v; else dropped.push(`attributes.${k}`);
      }
    }
  }
  return { ok: true, change: { item_id: r.item_id, kind: r.kind, occurred_at, order_key, change_key, attributes, dropped } };
}

export interface SourceRow {
  org_id: string; source_key: string; provider: string; resident_agent_id: string | null; push_id: string;
  status: 'active' | 'disconnected' | 'removed'; status_reason: string | null; mode: 'observe' | 'live';
  binding_objective_id: string | null; binding_node_id: string | null; binding_state: 'none' | 'proposed' | 'confirmed';
  binding_proposed_by: string | null; binding_confirmed_by: string | null;
  urgent_rule: { attribute: string; values: string[] } | null;
  cursor: string | null; cursor_version: number; last_order_key: number | null;
  resync: { from: number | null; progress: string | null; started_at: number; pages: number; found: number } | null;
  health: SourceHealth; push_secret_count: number;
  next_pull_at: number | null; install_id: string | null; removed_at: number | null; created_at: number; updated_at: number;
}
export interface SourceHealth {
  last_ok_at?: number; last_error?: string; last_error_at?: number; failures?: number; last_push_at?: number;
  received?: number; duplicate?: number; rejected?: number; dropped_fields?: number; order_conflict?: number; stale?: number;
  last_reject_reason?: string;
}
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
function hydrateSource(r: Record<string, unknown>): SourceRow {
  const secrets = Array.isArray(r['push_secrets']) ? (r['push_secrets'] as unknown[]) : [];
  return {
    org_id: String(r['org_id']), source_key: String(r['source_key']), provider: String(r['provider']), resident_agent_id: (r['resident_agent_id'] as string | null) ?? null,
    push_id: String(r['push_id']), status: r['status'] as SourceRow['status'], status_reason: (r['status_reason'] as string | null) ?? null, mode: r['mode'] as SourceRow['mode'],
    binding_objective_id: (r['binding_objective_id'] as string | null) ?? null, binding_node_id: (r['binding_node_id'] as string | null) ?? null,
    binding_state: r['binding_state'] as SourceRow['binding_state'], binding_proposed_by: (r['binding_proposed_by'] as string | null) ?? null,
    binding_confirmed_by: (r['binding_confirmed_by'] as string | null) ?? null,
    urgent_rule: (r['urgent_rule'] as SourceRow['urgent_rule']) ?? null,
    cursor: (r['cursor'] as string | null) ?? null, cursor_version: Number(r['cursor_version'] ?? 1), last_order_key: num(r['last_order_key']),
    resync: (r['resync'] as SourceRow['resync']) ?? null, health: (r['health'] as SourceHealth) ?? {}, push_secret_count: secrets.length,
    next_pull_at: num(r['next_pull_at']), install_id: (r['install_id'] as string | null) ?? null, removed_at: num(r['removed_at']),
    created_at: Number(r['created_at']), updated_at: Number(r['updated_at']),
  };
}
export async function getSource(sql: SqlLike, org_id: string, source_key: string): Promise<SourceRow | null> {
  const [r] = await sql<Array<Record<string, unknown>>>`SELECT * FROM external_sources WHERE org_id = ${org_id} AND source_key = ${source_key}`;
  return r ? hydrateSource(r) : null;
}
export async function listSources(sql: SqlLike, org_id: string): Promise<SourceRow[]> {
  const rows = await sql<Array<Record<string, unknown>>>`SELECT * FROM external_sources WHERE org_id = ${org_id} ORDER BY source_key`;
  return rows.map(hydrateSource);
}
export async function ensureSource(sql: SqlLike, o: { org_id: string; provider: string; resident_agent_id?: string | null; install_id?: string | null; t?: number }): Promise<SourceRow> {
  const t = o.t ?? now();
  const key = sourceKeyOf(o.provider, o.resident_agent_id ?? null);
  const push_id = `xs_${randomBytes(18).toString('base64url')}`;
  await sql`INSERT INTO external_sources (org_id, source_key, provider, resident_agent_id, push_id, created_at, updated_at, install_id, next_pull_at)
            VALUES (${o.org_id}, ${key}, ${o.provider}, ${o.resident_agent_id ?? null}, ${push_id}, ${t}, ${t}, ${o.install_id ?? null}, ${t})
            ON CONFLICT (org_id, source_key) DO NOTHING`;
  if (o.install_id) await sql`UPDATE external_sources SET install_id = ${o.install_id} WHERE org_id = ${o.org_id} AND source_key = ${key} AND install_id IS DISTINCT FROM ${o.install_id}`;
  return (await getSource(sql, o.org_id, key))!;
}
async function sourceAudit(sql: SqlLike, s: { org_id: string; source_key: string }, actor: string, action: string, t: number, meta: Record<string, unknown> = {}): Promise<void> {
  await audit(sql as unknown as DB, { actor, op: 'EXTERNAL_ROUTING', target_kind: 'external_source', target_id: s.source_key, org_id: s.org_id, ts: t, meta: { action, ...meta } });
}
/** The caller checks the capability (adapter:install). */
export async function setSourceMode(sql: DB, o: { org_id: string; source_key: string; mode: 'observe' | 'live'; actor: string; t?: number }): Promise<SourceRow> {
  const t = o.t ?? now();
  const r = await sql`UPDATE external_sources SET mode = ${o.mode}, updated_at = ${t} WHERE org_id = ${o.org_id} AND source_key = ${o.source_key} RETURNING 1`;
  if (!r.length) throw new ExternalError(`no source '${o.source_key}' in this organization`, 404);
  await sourceAudit(sql as unknown as SqlLike, o, o.actor, 'mode', t, { mode: o.mode });
  return (await getSource(sql as unknown as SqlLike, o.org_id, o.source_key))!;
}
export async function setUrgentRule(sql: DB, o: { org_id: string; source_key: string; rule: { attribute: string; values: string[] } | null; decl: ManifestChanges | null; actor: string; t?: number }): Promise<SourceRow> {
  const t = o.t ?? now();
  if (o.rule) {
    const a = o.decl?.attributes[o.rule.attribute];
    if (!a || !('enum' in a)) throw new ExternalError(`'${o.rule.attribute}' is not an enum attribute of this source — urgent rules use declared enum attributes`);
    const bad = o.rule.values.filter(v => !a.enum.includes(v));
    if (bad.length || o.rule.values.length === 0) throw new ExternalError(`urgent values must be some of ${a.enum.join(', ')}${bad.length ? ` (not: ${bad.join(', ')})` : ''}`);
  }
  const r = await sql`UPDATE external_sources SET urgent_rule = ${o.rule ? sql.json(o.rule) : null}, updated_at = ${t} WHERE org_id = ${o.org_id} AND source_key = ${o.source_key} RETURNING 1`;
  if (!r.length) throw new ExternalError(`no source '${o.source_key}' in this organization`, 404);
  await sourceAudit(sql as unknown as SqlLike, o, o.actor, 'urgent_rule', t, { rule: o.rule });
  return (await getSource(sql as unknown as SqlLike, o.org_id, o.source_key))!;
}
export async function proposeBinding(sql: DB, o: { org_id: string; source_key: string; objective_id?: string | null; node_id?: string | null; actor: string; t?: number }): Promise<SourceRow> {
  const t = o.t ?? now();
  if (!!o.objective_id === !!o.node_id) throw new ExternalError('give exactly one of objective_id (default — its owner node routes) or node_id (only when there is no objective)');
  if (o.objective_id) {
    const [ob] = await sql<Array<{ id: string }>>`SELECT id FROM objectives WHERE id = ${o.objective_id} AND org_id = ${o.org_id}`;
    if (!ob) throw new ExternalError(`no objective '${o.objective_id}' in this organization`, 404);
  } else {
    const [n] = await sql<Array<{ id: string }>>`SELECT id FROM organization_nodes WHERE id = ${o.node_id!} AND trust_domain_id = ${o.org_id}`;
    if (!n) throw new ExternalError(`no organization node '${o.node_id}' in this organization`, 404);
  }
  const r = await sql`UPDATE external_sources SET binding_objective_id = ${o.objective_id ?? null}, binding_node_id = ${o.node_id ?? null},
                        binding_state = 'proposed', binding_proposed_by = ${o.actor}, binding_proposed_at = ${t},
                        binding_confirmed_by = NULL, binding_confirmed_at = NULL, updated_at = ${t}
                       WHERE org_id = ${o.org_id} AND source_key = ${o.source_key} RETURNING 1`;
  if (!r.length) throw new ExternalError(`no source '${o.source_key}' in this organization`, 404);
  await sourceAudit(sql as unknown as SqlLike, o, o.actor, 'binding_proposed', t, { objective_id: o.objective_id ?? null, node_id: o.node_id ?? null });
  return (await getSource(sql as unknown as SqlLike, o.org_id, o.source_key))!;
}
export async function confirmBinding(sql: DB, o: { org_id: string; source_key: string; actor: string; t?: number }): Promise<SourceRow> {
  const t = o.t ?? now();
  const r = await sql`UPDATE external_sources SET binding_state = 'confirmed', binding_confirmed_by = ${o.actor}, binding_confirmed_at = ${t}, updated_at = ${t}
                       WHERE org_id = ${o.org_id} AND source_key = ${o.source_key} AND binding_state = 'proposed' RETURNING 1`;
  if (!r.length) {
    const s = await getSource(sql as unknown as SqlLike, o.org_id, o.source_key);
    if (!s) throw new ExternalError(`no source '${o.source_key}' in this organization`, 404);
    throw new ExternalError(`there is no proposed binding to confirm (binding is ${s.binding_state}) — an operator proposes one first`, 409);
  }
  await sourceAudit(sql as unknown as SqlLike, o, o.actor, 'binding_confirmed', t);
  return (await getSource(sql as unknown as SqlLike, o.org_id, o.source_key))!;
}

export async function markDisconnected(sql: SqlLike, o: { org_id: string; source_key: string; reason: string; t?: number }): Promise<boolean> {
  const t = o.t ?? now();
  const r = await sql`UPDATE external_sources SET status = 'disconnected', status_reason = ${o.reason}, updated_at = ${t}
                       WHERE org_id = ${o.org_id} AND source_key = ${o.source_key} AND status = 'active' RETURNING 1`;
  if (r.length) await sourceAudit(sql, o, 'system:external', 'disconnected', t, { reason: o.reason });
  return r.length > 0;
}
export async function markReconnected(sql: SqlLike, o: { org_id: string; source_key: string; t?: number }): Promise<boolean> {
  const t = o.t ?? now();
  const r = await sql`UPDATE external_sources SET status = 'active', status_reason = NULL, updated_at = ${t},
                        resync = COALESCE(resync, jsonb_build_object('from', last_order_key, 'progress', NULL, 'started_at', ${t}::bigint, 'pages', 0, 'found', 0))
                       WHERE org_id = ${o.org_id} AND source_key = ${o.source_key} AND status = 'disconnected' RETURNING 1`;
  if (r.length) await sourceAudit(sql, o, 'system:external', 'reconnected', t);
  return r.length > 0;
}
export async function removeSource(sql: DB, o: { org_id: string; source_key: string; actor: string; t?: number }): Promise<void> {
  const t = o.t ?? now();
  await sql.begin(async (tx) => {
    const r = await tx`UPDATE external_sources SET status = 'removed', status_reason = 'removed by an operator', removed_at = ${t}, cursor = NULL, resync = NULL, updated_at = ${t}
                        WHERE org_id = ${o.org_id} AND source_key = ${o.source_key} AND status <> 'removed' RETURNING 1`;
    if (!r.length) throw new ExternalError(`no active or disconnected source '${o.source_key}' in this organization`, 404);
    await tx`UPDATE external_items SET archived_at = ${t}, next_check_at = CASE WHEN owner_agent_id IS NULL THEN NULL ELSE next_check_at END
              WHERE org_id = ${o.org_id} AND source_key = ${o.source_key} AND archived_at IS NULL`;
    await sourceAudit(tx as unknown as SqlLike, o, o.actor, 'removed', t);
  });
  const s = await externalSettings(sql as unknown as SqlLike, o.org_id);
  await sql`UPDATE external_items SET next_check_at = ${t + s.removed_retention_days * 86_400_000}
             WHERE org_id = ${o.org_id} AND source_key = ${o.source_key} AND owner_agent_id IS NOT NULL AND archived_at IS NOT NULL`;
}
/** Lock the source row first — if it overlaps a restore that clears owners after the retention period ends, whoever locks first wins (if that is the restore, the items come back without an owner). */
export async function restoreSource(sql: DB, o: { org_id: string; source_key: string; actor: string; t?: number }): Promise<{ restored: boolean; items: number }> {
  const t = o.t ?? now();
  return sql.begin(async (tx) => {
    const [s] = await tx<Array<{ status: string; removed_at: string | number | null }>>`
      SELECT status, removed_at FROM external_sources WHERE org_id = ${o.org_id} AND source_key = ${o.source_key} FOR UPDATE`;
    if (!s || s.status !== 'removed') return { restored: false, items: 0 };
    await tx`UPDATE external_sources SET status = 'active', status_reason = NULL, removed_at = NULL, updated_at = ${t},
               resync = jsonb_build_object('from', last_order_key, 'progress', NULL, 'started_at', ${t}::bigint, 'pages', 0, 'found', 0)
             WHERE org_id = ${o.org_id} AND source_key = ${o.source_key}`;
    const items = await tx`UPDATE external_items SET archived_at = NULL, next_check_at = ${t}
                            WHERE org_id = ${o.org_id} AND source_key = ${o.source_key} AND archived_at IS NOT NULL RETURNING 1`;
    await sourceAudit(tx as unknown as SqlLike, o, o.actor, 'restored', t, { items: items.length });
    return { restored: true, items: items.length };
  });
}

/** Eligibility is checked by this one function for routing · take · hand-off · delivery · sending · the console — being a node member does not grant the right to view items. A human's identity link is only the operator's claim, not proof of external permission. */
export async function memberEligible(sql: SqlLike, o: { org_id: string; agent_id: string; provider: string; adapter?: string; t?: number }): Promise<{ ok: true } | { ok: false; why: string }> {
  const t = o.t ?? now();
  const [m] = await sql<Array<{ status: string | null; kind: string | null }>>`
    SELECT a.status, a.kind FROM org_members m LEFT JOIN agents a ON a.agent_id = m.agent_id WHERE m.org_id = ${o.org_id} AND m.agent_id = ${o.agent_id}`;
  if (!m) return { ok: false, why: 'not_member' };
  if ((m.status ?? 'active') !== 'active') return { ok: false, why: 'suspended' };
  const { activeIsolationOf } = await import('./member-isolation.ts');
  if (await activeIsolationOf(sql, o.agent_id)) return { ok: false, why: 'isolated' };
  const adapter = o.adapter ?? await adapterOf(o.provider);
  if (m.kind === 'human') {
    const [b] = await sql<Array<{ id: string }>>`
      SELECT id FROM identity_bindings
       WHERE agent_id = ${o.agent_id} AND provider IN (${adapter}, ${o.provider}) AND purpose = 'resource_access' AND status = 'active'
         AND (org_id IS NULL OR org_id = ${o.org_id}) LIMIT 1`;
    return b ? { ok: true } : { ok: false, why: 'no_identity_binding' };
  }
  const [c] = await sql<Array<{ id: string }>>`
    SELECT id FROM agent_credentials WHERE org_id = ${o.org_id} AND agent_id = ${o.agent_id} AND adapter = ${adapter}
       AND status = 'active' AND expires_at > ${t} LIMIT 1`;
  if (!c) return { ok: false, why: 'no_credential' };
  const { findHold } = await import('./stop-cords.ts');
  if (await findHold(sql, { kind: 'credential', id: c.id, org_id: o.org_id, t })) return { ok: false, why: 'credential_held' };
  return { ok: true };
}
async function adapterOf(provider: string): Promise<string> {
  const { listToolProviders } = await import('./adapter-tools.ts');
  const p = listToolProviders().find(x => x.provider() === provider);
  return p?.credentialAdapter?.() ?? provider;
}
interface ItemRow {
  org_id: string; source_key: string; item_id: string; first_seen_at: number; last_order_key: number; last_change_key: string; last_kind: string;
  last_change_at: number; status: 'open' | 'closed' | 'gone'; status_at: number; archived_at: number | null; attributes: Record<string, string | number>; attr_keys: Record<string, number>;
  deadline_at: number | null; deadline_set_at: number | null; owner_agent_id: string | null; owner_since: number | null; owner_how: string | null; owner_rev: number;
  last_acted_by: string | null; last_acted_at: number | null; first_notified_at: number | null; last_notified_at: number | null;
  rediscovery_stage: number; rediscovery_at: number | null; deadline_alerts: Record<string, string[]>; next_check_at: number | null;
}
function hydrateItem(r: Record<string, unknown>): ItemRow {
  return {
    org_id: String(r['org_id']), source_key: String(r['source_key']), item_id: String(r['item_id']), first_seen_at: Number(r['first_seen_at']),
    last_order_key: Number(r['last_order_key']), last_change_key: String(r['last_change_key']), last_kind: String(r['last_kind']),
    last_change_at: Number(r['last_change_at']), status: r['status'] as ItemRow['status'], status_at: Number(r['status_at']), archived_at: num(r['archived_at']),
    attributes: (r['attributes'] as ItemRow['attributes']) ?? {}, attr_keys: (r['attr_keys'] as ItemRow['attr_keys']) ?? {}, deadline_at: num(r['deadline_at']), deadline_set_at: num(r['deadline_set_at']),
    owner_agent_id: (r['owner_agent_id'] as string | null) ?? null, owner_since: num(r['owner_since']), owner_how: (r['owner_how'] as string | null) ?? null,
    owner_rev: Number(r['owner_rev'] ?? 0), last_acted_by: (r['last_acted_by'] as string | null) ?? null, last_acted_at: num(r['last_acted_at']),
    first_notified_at: num(r['first_notified_at']), last_notified_at: num(r['last_notified_at']), rediscovery_stage: Number(r['rediscovery_stage'] ?? 0),
    rediscovery_at: num(r['rediscovery_at']), deadline_alerts: (r['deadline_alerts'] as ItemRow['deadline_alerts']) ?? {}, next_check_at: num(r['next_check_at']),
  };
}
/** Call after the caller has locked the item row in the same transaction — it adds 1 to the owner_rev it already read and writes it, so without the lock the CAS of take · release · hand-off breaks. */
async function setOwner(tx: SqlLike, item: ItemRow, to: string | null, how: string, actor: string, t: number): Promise<number> {
  const rev = item.owner_rev + 1;
  await tx`UPDATE external_items SET owner_agent_id = ${to}, owner_since = ${to ? t : null}, owner_how = ${to ? how : null}, owner_rev = ${rev},
             first_notified_at = NULL, rediscovery_stage = 0, rediscovery_at = NULL
           WHERE org_id = ${item.org_id} AND source_key = ${item.source_key} AND item_id = ${item.item_id}`;
  await tx`INSERT INTO external_owner_history (id, org_id, source_key, item_id, from_agent, to_agent, how, actor, rev, t)
           VALUES (${ulid(t)}, ${item.org_id}, ${item.source_key}, ${item.item_id}, ${item.owner_agent_id}, ${to}, ${how}, ${actor}, ${rev}, ${t})`;
  await audit(tx as unknown as DB, { actor, op: 'EXTERNAL_ROUTING', target_kind: 'external_item', target_id: `${item.source_key}/${item.item_id}`, org_id: item.org_id, ts: t,
    meta: { action: `owner_${how}`, from: item.owner_agent_id, to, rev } });
  item.owner_agent_id = to; item.owner_how = to ? how : null; item.owner_rev = rev; item.owner_since = to ? t : null;
  item.first_notified_at = null; item.rediscovery_stage = 0; item.rediscovery_at = null;
  return rev;
}
/** Being the owner does not guarantee eligibility — an owner who lost eligibility is cleared on the spot. */
async function effectiveOwner(tx: SqlLike, item: ItemRow, src: SourceRow, adapter: string, t: number): Promise<string | null> {
  if (!item.owner_agent_id) return null;
  const e = await memberEligible(tx, { org_id: item.org_id, agent_id: item.owner_agent_id, provider: src.provider, adapter, t });
  if (e.ok) return item.owner_agent_id;
  await setOwner(tx, item, null, `cleared_${e.why}`, 'system:external', t);
  return null;
}
async function lockItem(tx: SqlLike, org_id: string, source_key: string, item_id: string): Promise<ItemRow | null> {
  const [r] = await tx<Array<Record<string, unknown>>>`
    SELECT * FROM external_items WHERE org_id = ${org_id} AND source_key = ${source_key} AND item_id = ${item_id} FOR UPDATE`;
  return r ? hydrateItem(r) : null;
}
export interface OwnershipResult { item_id: string; source_key: string; owner: string | null; owner_rev: number }
/** Does not check a capability — taking is not a permission, so being a member with eligibility is enough. */
export async function takeItem(sql: DB, o: { org_id: string; source_key: string; item_id: string; agent_id: string; expected_rev?: number; t?: number }): Promise<OwnershipResult> {
  const t = o.t ?? now();
  const src = await getSource(sql as unknown as SqlLike, o.org_id, o.source_key);
  if (!src) throw new ExternalError(`no source '${o.source_key}' in this organization`, 404);
  if (src.mode === 'observe') throw new ExternalError(`source '${o.source_key}' is in observe mode — ownership does not change until an operator switches it to live`, 409);
  const adapter = await adapterOf(src.provider);
  return sql.begin(async (tx) => {
    const item = await lockItem(tx as unknown as SqlLike, o.org_id, o.source_key, o.item_id);
    if (!item) throw new ExternalError(`no item '${o.item_id}' in source '${o.source_key}'`, 404);
    if (item.archived_at) throw new ExternalError(`item '${o.item_id}' belongs to a removed source — it is read-only history`, 409);
    if (o.expected_rev !== undefined && o.expected_rev !== item.owner_rev) {
      throw new ExternalError(`ownership changed since you looked (owner_rev ${item.owner_rev}, you sent ${o.expected_rev}) — read it again`, 409, { owner: item.owner_agent_id, owner_rev: item.owner_rev });
    }
    const e = await memberEligible(tx as unknown as SqlLike, { org_id: o.org_id, agent_id: o.agent_id, provider: src.provider, adapter, t });
    if (!e.ok) throw new ExternalError(`you cannot take items of '${o.source_key}' (${e.why}) — taking needs a live credential for this source (a resident) or an identity binding to it (a person)`, 403);
    const cur = await effectiveOwner(tx as unknown as SqlLike, item, src, adapter, t);
    if (cur === o.agent_id) return { item_id: o.item_id, source_key: o.source_key, owner: cur, owner_rev: item.owner_rev };
    if (cur) throw new ExternalError(`item '${o.item_id}' is already taken by ${cur} — ask them to hand it off`, 409, { owner: cur, owner_rev: item.owner_rev });
    const rev = await setOwner(tx as unknown as SqlLike, item, o.agent_id, 'take', o.agent_id, t);
    await rescheduleItem(tx as unknown as SqlLike, item, src, await externalSettings(tx as unknown as SqlLike, o.org_id));
    return { item_id: o.item_id, source_key: o.source_key, owner: o.agent_id, owner_rev: rev };
  });
}
export async function releaseItem(sql: DB, o: { org_id: string; source_key: string; item_id: string; agent_id: string; expected_rev?: number; t?: number }): Promise<OwnershipResult> {
  const t = o.t ?? now();
  const src = await getSource(sql as unknown as SqlLike, o.org_id, o.source_key);
  if (!src) throw new ExternalError(`no source '${o.source_key}' in this organization`, 404);
  if (src.mode === 'observe') throw new ExternalError(`source '${o.source_key}' is in observe mode — ownership does not change`, 409);
  return sql.begin(async (tx) => {
    const item = await lockItem(tx as unknown as SqlLike, o.org_id, o.source_key, o.item_id);
    if (!item) throw new ExternalError(`no item '${o.item_id}' in source '${o.source_key}'`, 404);
    if (o.expected_rev !== undefined && o.expected_rev !== item.owner_rev) throw new ExternalError(`ownership changed since you looked (owner_rev ${item.owner_rev})`, 409, { owner: item.owner_agent_id, owner_rev: item.owner_rev });
    if (item.owner_agent_id !== o.agent_id) throw new ExternalError(`you do not own item '${o.item_id}'${item.owner_agent_id ? ` (owner: ${item.owner_agent_id})` : ''}`, 409, { owner: item.owner_agent_id, owner_rev: item.owner_rev });
    const rev = await setOwner(tx as unknown as SqlLike, item, null, 'release', o.agent_id, t);
    await rescheduleItem(tx as unknown as SqlLike, item, src, await externalSettings(tx as unknown as SqlLike, o.org_id));
    return { item_id: o.item_id, source_key: o.source_key, owner: null, owner_rev: rev };
  });
}
export async function handOffItem(sql: DB, o: { org_id: string; source_key: string; item_id: string; agent_id: string; to: string; expected_rev?: number; t?: number }): Promise<OwnershipResult> {
  const t = o.t ?? now();
  if (o.to === o.agent_id) throw new ExternalError('you cannot hand an item off to yourself');
  const src = await getSource(sql as unknown as SqlLike, o.org_id, o.source_key);
  if (!src) throw new ExternalError(`no source '${o.source_key}' in this organization`, 404);
  if (src.mode === 'observe') throw new ExternalError(`source '${o.source_key}' is in observe mode — ownership does not change`, 409);
  const adapter = await adapterOf(src.provider);
  return sql.begin(async (tx) => {
    const item = await lockItem(tx as unknown as SqlLike, o.org_id, o.source_key, o.item_id);
    if (!item) throw new ExternalError(`no item '${o.item_id}' in source '${o.source_key}'`, 404);
    if (o.expected_rev !== undefined && o.expected_rev !== item.owner_rev) throw new ExternalError(`ownership changed since you looked (owner_rev ${item.owner_rev})`, 409, { owner: item.owner_agent_id, owner_rev: item.owner_rev });
    if (item.owner_agent_id !== o.agent_id) throw new ExternalError(`you do not own item '${o.item_id}'`, 409, { owner: item.owner_agent_id, owner_rev: item.owner_rev });
    const e = await memberEligible(tx as unknown as SqlLike, { org_id: o.org_id, agent_id: o.to, provider: src.provider, adapter, t });
    if (!e.ok) throw new ExternalError(`${o.to} cannot receive items of '${o.source_key}' (${e.why})`, 409);
    const rev = await setOwner(tx as unknown as SqlLike, item, o.to, 'hand_off', o.agent_id, t);
    await rescheduleItem(tx as unknown as SqlLike, item, src, await externalSettings(tx as unknown as SqlLike, o.org_id));
    await recordAgentEvents(tx as unknown as SqlLike, [externalEvent({ agent_id: o.to, org_id: o.org_id, source: src, item_id: o.item_id, reason: 'handed_off', t, source_id: `${src.source_key}/${o.item_id}` })]);
    return { item_id: o.item_id, source_key: o.source_key, owner: o.to, owner_rev: rev };
  });
}

export function externalEventLine(o: { kind?: string; reason?: string; label: string; item_id?: string; attrs?: ReadonlyArray<[string, string]>; unassigned?: boolean; count?: number; oldest_min?: number | null }): string {
  const attrs = (o.attrs ?? []).map(([k, v]) => ` · ${k}=${v}`).join('');
  if (o.reason && o.count !== undefined && !o.item_id) {
    return `external reminder (${o.reason}) — ${o.label} · ${o.count} unassigned items untouched${o.oldest_min != null ? ` · oldest ${o.oldest_min} min` : ''}`;
  }
  if (o.reason) return `external reminder (${o.reason}) — ${o.label}${o.item_id ? ` ${o.item_id}` : ''}${o.count !== undefined ? ` · ${o.count} items` : ''}${attrs}`;
  return `external change (${o.kind}) — ${o.label} ${o.item_id}${attrs}${o.unassigned ? ' · unassigned item' : ''}`;
}
export const EXTERNAL_NOTICE_WHY: Readonly<Record<string, string>> = {
  owner: 'you own this item',
  external_assignment: 'it is assigned to you in the connected system',
  resident_source: 'it came from your own connection to this system',
  team: 'your team is responsible for this source and nobody has taken the item',
  unowned_reminder: 'nobody has taken it yet, and your team is responsible for this source',
  unowned_escalated: 'nobody has taken it, and you are accountable for the team responsible for this source',
  unowned_count: 'you are accountable for the team responsible for this source; you see only the count because you are not connected to this system',
  more_unowned_items: 'more unassigned items arrived for your team than the hourly notice limit',
  due_soon: 'its deadline is near',
  overdue: 'its deadline has passed',
  overdue_owner_unreachable: 'its deadline has passed and its owner has no Slack or email to be reached by',
  handed_off: 'it was handed off to you',
};
function externalEvent(o: { agent_id: string; org_id: string; source: SourceRow; item_id?: string; kind?: string; reason?: string; attrs?: ReadonlyArray<[string, string]>;
  unassigned?: boolean; urgent?: boolean; t: number; source_id: string; count?: number;
  why?: keyof typeof EXTERNAL_NOTICE_WHY;
  /** This event carries no item id or attributes — the delivery exception (eventDelivery) that lets someone who cannot read the source receive it relies on this. */
  count_only?: { n: number; oldest_min: number | null } }): AgentEventInput {
  const key = o.source.source_key;
  const why = o.why ?? (o.count_only ? 'unowned_count' : o.reason ?? (o.unassigned ? 'team' : 'owner'));
  const item = o.count_only ? undefined : o.item_id;
  return {
    agent_id: o.agent_id, org_id: o.org_id, kind: 'external', source_kind: o.reason ? 'external_item' : 'external_change', source_id: o.source_id,
    group_key: o.count_only ? `external_count:${key}` : o.reason === 'unowned_escalated' ? `external_escalation:${key}` : o.reason ? `external_reminder:${key}` : `external:${key}`,
    line: externalEventLine({ ...(o.kind ? { kind: o.kind } : {}), ...(o.reason ? { reason: o.reason } : {}), label: o.source.provider,
      ...(item ? { item_id: item } : {}), ...(o.attrs && !o.count_only ? { attrs: o.attrs } : {}), ...(o.unassigned ? { unassigned: true } : {}),
      ...(o.count_only ? { count: o.count_only.n, oldest_min: o.count_only.oldest_min } : o.count !== undefined ? { count: o.count } : {}) }),
    urgent: o.urgent === true, t: o.t,
    notice: { why: EXTERNAL_NOTICE_WHY[why] ?? why, path: `/?view=external&source=${encodeURIComponent(key)}${item ? `&item=${encodeURIComponent(item)}` : ''}` },
  };
}
const enumAttrs = (decl: ManifestChanges, attrs: Readonly<Record<string, string | number | null>>): Array<[string, string]> =>
  Object.entries(attrs).filter(([k, v]) => { const a = decl.attributes[k]; return !!a && 'enum' in a && typeof v === 'string'; }).map(([k, v]) => [k, String(v)] as [string, string]).slice(0, 4);
const isUrgent = (src: SourceRow, attrs: Readonly<Record<string, string | number | null>>): boolean =>
  !!src.urgent_rule && typeof attrs[src.urgent_rule.attribute] === 'string' && src.urgent_rule.values.includes(String(attrs[src.urgent_rule.attribute]));

export interface RouteResult {
  rule: 'item_owner' | 'resident_source' | 'binding' | 'node_direct' | 'unassigned' | 'none';
  recipients: string[]; withheld: Array<{ agent: string; why: string }>; coalesced: Array<{ agent?: string; why: string }>;
  objective_id?: string; node_id?: string; observe?: boolean;
}
async function nodeMemberIds(sql: SqlLike, node_id: string | null): Promise<string[]> {
  if (!node_id) return [];
  const rows = await sql<Array<{ agent_id: string }>>`SELECT agent_id FROM organization_node_members WHERE organization_node_id = ${node_id} ORDER BY agent_id`;
  return rows.map(r => r.agent_id);
}
async function sourceResponsible(sql: SqlLike, src: SourceRow): Promise<{ rule: 'binding' | 'node_direct' | 'unassigned'; node_id: string | null; objective_id: string | null; members: string[] }> {
  if (src.binding_state !== 'confirmed') return { rule: 'unassigned', node_id: null, objective_id: null, members: [] };
  if (src.binding_objective_id) {
    const [ob] = await sql<Array<{ primary_owner_node_id: string | null }>>`
      SELECT primary_owner_node_id FROM objectives WHERE id = ${src.binding_objective_id} AND org_id = ${src.org_id}`;
    const node = ob?.primary_owner_node_id ?? null;
    if (!node) return { rule: 'unassigned', node_id: null, objective_id: src.binding_objective_id, members: [] };
    return { rule: 'binding', node_id: node, objective_id: src.binding_objective_id, members: await nodeMemberIds(sql, node) };
  }
  if (src.binding_node_id) return { rule: 'node_direct', node_id: src.binding_node_id, objective_id: null, members: await nodeMemberIds(sql, src.binding_node_id) };
  return { rule: 'unassigned', node_id: null, objective_id: null, members: [] };
}
async function eligibleOf(sql: SqlLike, src: SourceRow, adapter: string, members: readonly string[], t: number): Promise<{ ok: string[]; withheld: Array<{ agent: string; why: string }> }> {
  const ok: string[] = [], withheld: Array<{ agent: string; why: string }> = [];
  for (const m of members) {
    const e = await memberEligible(sql, { org_id: src.org_id, agent_id: m, provider: src.provider, adapter, t });
    if (e.ok) ok.push(m); else withheld.push({ agent: m, why: e.why });
  }
  return { ok, withheld };
}
/** Take out the actor field — the person who caused the change touched the item; they were not assigned to it. */
const assignmentAttrs = (decl: ManifestChanges): string[] =>
  Object.entries(decl.attributes).filter(([k, a]) => 'type' in a && a.type === 'external_person' && k !== decl.actor_attribute).map(([k]) => k);
/** Rule shared by external assignment · keeping an assignment · finding the actor — without filtering by organization and purpose, another organization's link to the same external name, or a login link, would be picked. */
async function boundMember(sql: SqlLike, src: SourceRow, adapter: string, subjects: string[], agent_id: string | null = null): Promise<string | null> {
  if (subjects.length === 0) return null;
  const [b] = await sql<Array<{ agent_id: string }>>`
    SELECT b.agent_id FROM identity_bindings b JOIN org_members m ON m.agent_id = b.agent_id AND m.org_id = ${src.org_id}
     WHERE b.provider IN (${adapter}, ${src.provider}) AND b.subject = ANY(${subjects}) AND b.purpose = 'resource_access' AND b.status = 'active'
       AND (b.org_id IS NULL OR b.org_id = ${src.org_id}) AND (${agent_id}::text IS NULL OR b.agent_id = ${agent_id})
     ORDER BY b.bound_at DESC LIMIT 1`;
  return b?.agent_id ?? null;
}
async function mapExternalPerson(sql: SqlLike, src: SourceRow, decl: ManifestChanges, adapter: string, attrs: Readonly<Record<string, string | number | null>>): Promise<string | null> {
  for (const k of assignmentAttrs(decl)) {
    const v = attrs[k];
    if (typeof v !== 'string') continue;
    const m = await boundMember(sql, src, adapter, [v]);
    if (m) return m;
  }
  return null;
}
async function holdsExternalAssignment(sql: SqlLike, src: SourceRow, decl: ManifestChanges, adapter: string, attrs: Readonly<Record<string, string | number>>, agent_id: string): Promise<boolean> {
  const subjects = assignmentAttrs(decl).map(k => attrs[k]).filter((v): v is string => typeof v === 'string');
  return (await boundMember(sql, src, adapter, subjects, agent_id)) !== null;
}

export interface IngestSummary {
  received: number; applied: number; duplicate: number; stale: number; order_conflict: number; backfill: number; archived: number;
  events: number; found: number; rejected: number; dropped_fields: number; reject_reasons: string[];
}
const emptySummary = (): IngestSummary => ({ received: 0, applied: 0, duplicate: 0, stale: 0, order_conflict: 0, backfill: 0, archived: 0, events: 0, found: 0, rejected: 0, dropped_fields: 0, reject_reasons: [] });

export interface ItemState {
  status: 'open' | 'closed' | 'gone'; last_order_key: number; last_change_key: string; last_kind: string;
  attributes: Record<string, string | number>; attr_keys: Record<string, number>; deadline_at: number | null; archived: boolean;
}
export interface ChangeStep {
  disposition: 'applied' | 'stale' | 'order_conflict' | 'backfill' | 'archived';
  transition: 'new' | 'reopen' | 'closed' | 'gone' | 'update' | null;
  next: ItemState;
  attrs_only: boolean;
  deadline_changed: boolean;
}
/** Kept pure — receiving and the author test tool's convergence check use the same judgement. Attributes are merged per attribute by order key, and a cleared field (null) also keeps its key — so a late old value cannot overwrite a new value or a cleared field. */
export function applyChange(prev: ItemState | null, c: ValidChange, decl: ManifestChanges, via: 'pull' | 'push' | 'resync'): ChangeStep {
  const nextStatus: ItemState['status'] = decl.terminal_kinds.includes(c.kind) ? 'closed' : decl.gone_kinds.includes(c.kind) ? 'gone' : 'open';
  const deadlineAttr = Object.entries(decl.attributes).find(([, a]) => 'type' in a && a.type === 'deadline')?.[0];
  const deadlineOf = (attrs: Record<string, string | number>): number | null => deadlineAttr && typeof attrs[deadlineAttr] === 'number' ? Number(attrs[deadlineAttr]) : null;
  const merge = (itemWins: boolean): { attrs: Record<string, string | number>; keys: Record<string, number>; changed: boolean } => {
    const attrs = { ...(prev?.attributes ?? {}) }, keys = { ...(prev?.attr_keys ?? {}) };
    let changed = false;
    for (const [k, v] of Object.entries(c.attributes)) {
      const pk = keys[k];
      if (pk === undefined || c.order_key > pk || (c.order_key === pk && itemWins)) {
        if (keys[k] !== c.order_key || (v === null ? k in attrs : attrs[k] !== v)) changed = true;
        if (v === null) delete attrs[k]; else attrs[k] = v;
        keys[k] = c.order_key;
      }
    }
    return { attrs, keys, changed };
  };
  const base: ChangeStep['disposition'] = via === 'resync' ? 'backfill' : 'applied';
  if (!prev) {
    const m = merge(true);
    return { disposition: base, transition: nextStatus === 'open' ? 'new' : nextStatus, attrs_only: false, deadline_changed: deadlineOf(m.attrs) !== null,
      next: { status: nextStatus, last_order_key: c.order_key, last_change_key: c.change_key, last_kind: c.kind, attributes: m.attrs, attr_keys: m.keys, deadline_at: deadlineOf(m.attrs), archived: false } };
  }
  if (prev.archived) return { disposition: 'archived', transition: null, next: prev, attrs_only: false, deadline_changed: false };
  let disposition: ChangeStep['disposition'] = base, apply = true;
  if (c.order_key < prev.last_order_key) { disposition = 'stale'; apply = false; }
  else if (c.order_key === prev.last_order_key) {
    // Different changes under the same order key violate the adapter contract — pick and count by change-key byte order so the result converges to the same state regardless of arrival order.
    disposition = 'order_conflict';
    apply = Buffer.compare(Buffer.from(c.change_key), Buffer.from(prev.last_change_key)) > 0;
  }
  const m = merge(apply);
  const deadline = deadlineOf(m.attrs);
  const deadline_changed = deadline !== prev.deadline_at;
  if (apply) {
    return { disposition, transition: prev.status === nextStatus ? 'update' : nextStatus === 'open' ? 'reopen' : nextStatus, attrs_only: false, deadline_changed,
      next: { status: nextStatus, last_order_key: c.order_key, last_change_key: c.change_key, last_kind: c.kind, attributes: m.attrs, attr_keys: m.keys, deadline_at: deadline, archived: false } };
  }
  return { disposition, transition: null, attrs_only: m.changed, deadline_changed: m.changed && deadline_changed,
    next: m.changed ? { ...prev, attributes: m.attrs, attr_keys: m.keys, deadline_at: deadline } : prev };
}

/** Each change is received in one transaction that locks its item row — duplicates, reordering and races converge to the same state. Old changes arriving via resync are not announced; new items and reopenings are only counted as found (the caller announces them as one batch event). */
export async function ingestChanges(sql: DB, o: { src: SourceRow; decl: ManifestChanges; raw: readonly unknown[]; via: 'pull' | 'push' | 'resync'; install_id?: string | null; t?: number }): Promise<IngestSummary> {
  const t = o.t ?? now();
  const sum = emptySummary();
  const settings = await externalSettings(sql as unknown as SqlLike, o.src.org_id);
  const adapter = await adapterOf(o.src.provider);
  let maxApplied: number | null = null;
  for (const raw of o.raw) {
    sum.received++;
    const v = validateChange(o.decl, raw);
    if (!v.ok) { sum.rejected++; if (sum.reject_reasons.length < 5) sum.reject_reasons.push(v.reason); continue; }
    const c = v.change;
    if (c.dropped.length) sum.dropped_fields += c.dropped.length;
    await sql.begin(async (tx0) => {
      const tx = tx0 as unknown as SqlLike;
      const src = (await getSource(tx, o.src.org_id, o.src.source_key)) ?? o.src;   // mode and binding use the committed current value, not the one the caller passed
      const id = ulid(t);
      const urgent = isUrgent(src, c.attributes);
      const ins = await tx`INSERT INTO external_changes (id, org_id, source_key, item_id, kind, occurred_at, order_key, change_key, attributes, urgent, via, install_id, received_at, disposition)
                           VALUES (${id}, ${src.org_id}, ${src.source_key}, ${c.item_id}, ${c.kind}, ${c.occurred_at}, ${c.order_key}, ${c.change_key}, ${tx.json(c.attributes)},
                                   ${urgent}, ${o.via}, ${o.install_id ?? src.install_id}, ${t}, 'applied')
                           ON CONFLICT (org_id, source_key, change_key) DO NOTHING RETURNING id`;
      if (!ins.length) { sum.duplicate++; return; }
      const item = await lockItem(tx, src.org_id, src.source_key, c.item_id);
      const step = applyChange(item ? { status: item.status, last_order_key: item.last_order_key, last_change_key: item.last_change_key, last_kind: item.last_kind,
        attributes: item.attributes, attr_keys: item.attr_keys, deadline_at: item.deadline_at, archived: item.archived_at !== null } : null, c, o.decl, o.via);
      const disposition = step.disposition;
      const transition = step.transition;
      let cur: ItemRow;
      const n = step.next;
      if (!item) {
        await tx`INSERT INTO external_items (org_id, source_key, item_id, first_seen_at, last_order_key, last_change_key, last_kind, last_change_at, status, status_at, attributes, attr_keys, deadline_at, deadline_set_at)
                 VALUES (${src.org_id}, ${src.source_key}, ${c.item_id}, ${t}, ${n.last_order_key}, ${n.last_change_key}, ${n.last_kind}, ${t}, ${n.status}, ${t}, ${tx.json(n.attributes)}, ${tx.json(n.attr_keys)}, ${n.deadline_at}, ${n.deadline_at !== null ? t : null})`;
        cur = (await lockItem(tx, src.org_id, src.source_key, c.item_id))!;
      } else if (transition !== null) {
        await tx`UPDATE external_items SET last_order_key = ${n.last_order_key}, last_change_key = ${n.last_change_key}, last_kind = ${n.last_kind}, last_change_at = ${t},
                   status = ${n.status}, status_at = CASE WHEN status <> ${n.status} THEN ${t}::bigint ELSE status_at END,
                   attributes = ${tx.json(n.attributes)}, attr_keys = ${tx.json(n.attr_keys)},
                   deadline_at = ${n.deadline_at}, deadline_set_at = ${step.deadline_changed ? t : item.deadline_set_at}
                 WHERE org_id = ${src.org_id} AND source_key = ${src.source_key} AND item_id = ${c.item_id}`;
        if (n.status !== 'open') await tx`UPDATE external_items SET first_notified_at = NULL, rediscovery_stage = 0, rediscovery_at = NULL
                                           WHERE org_id = ${src.org_id} AND source_key = ${src.source_key} AND item_id = ${c.item_id}`;
        cur = (await lockItem(tx, src.org_id, src.source_key, c.item_id))!;
      } else {
        cur = item;
        if (step.attrs_only) {
          await tx`UPDATE external_items SET attributes = ${tx.json(n.attributes)}, attr_keys = ${tx.json(n.attr_keys)},
                     deadline_at = ${n.deadline_at}, deadline_set_at = ${step.deadline_changed ? t : item.deadline_set_at}
                   WHERE org_id = ${src.org_id} AND source_key = ${src.source_key} AND item_id = ${c.item_id}`;
          const fresh = (await lockItem(tx, src.org_id, src.source_key, c.item_id))!;
          await rescheduleItem(tx, fresh, src, settings);
        }
      }
      if (disposition === 'stale') sum.stale++;
      else if (disposition === 'order_conflict') sum.order_conflict++;
      else if (disposition === 'backfill') sum.backfill++;
      else if (disposition === 'archived') sum.archived++;
      else sum.applied++;
      let route: RouteResult | null = null;
      const applied = transition !== null;
      // An old change arriving via resync is not something happening now, so no actor is looked up.
      const actor = applied && o.via !== 'resync' ? await changeActor(tx, src, o.decl, adapter, c) : null;
      if (applied && o.via === 'resync') { if (transition === 'new' || transition === 'reopen') sum.found++; }
      else if (applied && src.status === 'active') {
        route = uniqWithheld(await routeChange(tx, { src, decl: o.decl, item: cur, change: c, adapter, urgent, transition: transition!, settings, t, change_id: id, actor }));
        sum.events += route.observe ? 0 : route.recipients.length;
      }
      if (actor) await recordAttributedAct(tx, src, c.item_id, actor, t);
      await tx`UPDATE external_changes SET disposition = ${disposition}, route = ${route ? tx.json(route as never) : null} WHERE id = ${id}`;
      if (applied) {
        if (maxApplied === null || c.order_key > maxApplied) maxApplied = c.order_key;
        const fresh = (await lockItem(tx, src.org_id, src.source_key, c.item_id))!;
        await rescheduleItem(tx, fresh, src, settings);
      }
    });
  }
  // Update the source row outside the item transaction — inside it, locks would go item → source and deadlock with reinstall · restore, which lock source → item.
  if (maxApplied !== null) await sql`UPDATE external_sources SET last_order_key = GREATEST(COALESCE(last_order_key, ${maxApplied}::bigint), ${maxApplied}::bigint)
                                      WHERE org_id = ${o.src.org_id} AND source_key = ${o.src.source_key}`;
  await bumpHealth(sql, o.src, { received: sum.received, duplicate: sum.duplicate, rejected: sum.rejected, dropped_fields: sum.dropped_fields,
    order_conflict: sum.order_conflict, stale: sum.stale }, sum.reject_reasons[0]);
  return sum;
}

function uniqWithheld(r: RouteResult): RouteResult {
  const seen = new Set<string>();
  r.withheld = r.withheld.filter(w => { const k = `${w.agent}|${w.why}`; if (seen.has(k)) return false; seen.add(k); return true; });
  return r;
}
async function routeChange(tx: SqlLike, o: { src: SourceRow; decl: ManifestChanges; item: ItemRow; change: ValidChange; adapter: string; urgent: boolean;
  transition: 'new' | 'reopen' | 'closed' | 'gone' | 'update'; settings: ExternalSettings; t: number; change_id: string;
  actor: string | null }): Promise<RouteResult> {
  const { src, item, change, t } = o;
  const observe = src.mode === 'observe';
  const withheld: RouteResult['withheld'] = [];
  const coalesced: RouteResult['coalesced'] = [];
  const attrs = enumAttrs(o.decl, change.attributes);
  const ownChange = (agent: string): boolean => {
    if (o.actor === null || agent !== o.actor) return false;
    coalesced.push({ agent, why: 'own_change' });
    return true;
  };
  let owner = item.owner_agent_id;
  if (owner) {
    const e = await memberEligible(tx, { org_id: src.org_id, agent_id: owner, provider: src.provider, adapter: o.adapter, t });
    if (!e.ok) {
      withheld.push({ agent: owner, why: e.why });
      if (!observe) await setOwner(tx, item, null, `cleared_${e.why}`, 'system:external', t);
      owner = null;
    }
  }
  if (src.resident_agent_id) {
    const e = await memberEligible(tx, { org_id: src.org_id, agent_id: src.resident_agent_id, provider: src.provider, adapter: o.adapter, t });
    if (!e.ok) { withheld.push({ agent: src.resident_agent_id, why: e.why }); return { rule: 'unassigned', recipients: [], withheld, coalesced, ...(observe ? { observe } : {}) }; }
    if (!observe && item.owner_agent_id !== src.resident_agent_id) await setOwner(tx, item, src.resident_agent_id, 'resident_source', 'system:external', t);
    if (ownChange(src.resident_agent_id)) return { rule: 'resident_source', recipients: [], withheld, coalesced, ...(observe ? { observe } : {}) };
    if (!observe) await recordAgentEvents(tx, [externalEvent({ agent_id: src.resident_agent_id, org_id: src.org_id, source: src, item_id: change.item_id, kind: change.kind, attrs, urgent: o.urgent, t, source_id: o.change_id, why: 'resident_source' })]);
    return { rule: 'resident_source', recipients: [src.resident_agent_id], withheld, coalesced, ...(observe ? { observe } : {}) };
  }
  if (!owner || item.owner_how === 'external_assignment') {
    const mapped = await mapExternalPerson(tx, src, o.decl, o.adapter, change.attributes);
    if (mapped && mapped !== owner) {
      const e = await memberEligible(tx, { org_id: src.org_id, agent_id: mapped, provider: src.provider, adapter: o.adapter, t });
      if (e.ok) { if (!observe) await setOwner(tx, item, mapped, 'external_assignment', 'system:external', t); owner = mapped; }
      else withheld.push({ agent: mapped, why: e.why });
    }
    // Release only an owner created by external assignment, and only on an open item — that owner must receive the done / gone notice (the automatic release does the releasing)
    // an owner set by take or hand-off is not changed by external assignment.
    if (owner && owner !== mapped && item.owner_how === 'external_assignment' && item.status === 'open'
        && !(await holdsExternalAssignment(tx, src, o.decl, o.adapter, item.attributes, owner))) {
      if (!observe) await setOwner(tx, item, null, 'external_unassigned', 'system:external', t);
      owner = null;
    }
  }
  if (owner) {
    const why = item.owner_how === 'external_assignment' ? 'external_assignment' : 'owner';
    if (ownChange(owner)) return { rule: 'item_owner', recipients: [], withheld, coalesced, ...(observe ? { observe } : {}) };
    if (!observe) await recordAgentEvents(tx, [externalEvent({ agent_id: owner, org_id: src.org_id, source: src, item_id: change.item_id, kind: change.kind, attrs, urgent: o.urgent, t, source_id: o.change_id, why })]);
    return { rule: 'item_owner', recipients: [owner], withheld, coalesced, ...(observe ? { observe } : {}) };
  }
  const resp = await sourceResponsible(tx, src);
  const base = { ...(resp.objective_id ? { objective_id: resp.objective_id } : {}), ...(resp.node_id ? { node_id: resp.node_id } : {}), ...(observe ? { observe } : {}) };
  if (resp.rule === 'unassigned') return { rule: 'unassigned', recipients: [], withheld, coalesced, ...base };
  const { ok: eligible, withheld: w2 } = await eligibleOf(tx, src, o.adapter, resp.members, t);
  withheld.push(...w2);
  if (o.transition === 'closed') { coalesced.push({ why: 'closed_without_owner' }); return { rule: resp.rule, recipients: [], withheld, coalesced, ...base }; }
  const ok = eligible.filter(m => !ownChange(m));
  if (o.transition === 'gone') {
    if (!observe) await recordAgentEvents(tx, ok.map(m => externalEvent({ agent_id: m, org_id: src.org_id, source: src, item_id: change.item_id, kind: change.kind, attrs, unassigned: true, t, source_id: o.change_id })));
    return { rule: resp.rule, recipients: ok, withheld, coalesced, ...base };
  }
  if (!o.urgent && o.transition !== 'reopen' && item.last_notified_at !== null && t - item.last_notified_at < o.settings.coalesce_minutes * 60_000) {
    coalesced.push({ why: 'window' });
    return { rule: resp.rule, recipients: [], withheld, coalesced, ...base };
  }
  const recipients: string[] = [];
  const events: AgentEventInput[] = [];
  for (const m of ok) {
    if (!o.urgent) {
      const [n] = await tx<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM agent_events WHERE agent_id = ${m} AND group_key = ${`external:${src.source_key}`} AND created_at > ${t - 3_600_000}`;
      if (Number(n?.n ?? 0) >= o.settings.unowned_hourly_cap) {
        coalesced.push({ agent: m, why: 'hourly_cap' });
        const [s] = await tx<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM agent_events WHERE agent_id = ${m} AND group_key = ${`external_reminder:${src.source_key}`} AND source_id = ${`${src.source_key}/more`} AND created_at > ${t - 3_600_000}`;
        if (!observe && Number(s?.n ?? 0) === 0) events.push(externalEvent({ agent_id: m, org_id: src.org_id, source: src, reason: 'more_unowned_items', t, source_id: `${src.source_key}/more` }));
        continue;
      }
    }
    recipients.push(m);
    events.push(externalEvent({ agent_id: m, org_id: src.org_id, source: src, item_id: change.item_id, kind: change.kind, attrs, unassigned: true, urgent: o.urgent, t, source_id: o.change_id }));
  }
  if (!observe) {
    await recordAgentEvents(tx, events);
    if (recipients.length) {
      await tx`UPDATE external_items SET last_notified_at = ${t}, first_notified_at = COALESCE(first_notified_at, ${t})
               WHERE org_id = ${src.org_id} AND source_key = ${src.source_key} AND item_id = ${item.item_id}`;
    }
  }
  return { rule: resp.rule, recipients, withheld, coalesced, ...base };
}

function nextCheckAt(item: ItemRow, s: ExternalSettings): number | null {
  const c: number[] = [];
  if (item.archived_at) { if (item.owner_agent_id) c.push(item.archived_at + s.removed_retention_days * 86_400_000); return c.length ? Math.min(...c) : null; }
  if (item.status === 'open') {
    const acted = (since: number | null): boolean => since !== null && item.last_acted_at !== null && item.last_acted_at >= since;
    if (!item.owner_agent_id && item.first_notified_at !== null && item.rediscovery_stage < 2 && !acted(item.first_notified_at)) {
      c.push((item.rediscovery_at ?? item.first_notified_at) + s.rediscovery_minutes * 60_000);
    }
    if (item.deadline_at !== null && !acted(item.deadline_set_at)) {
      const done = item.deadline_alerts[String(item.deadline_at)] ?? [];
      if (!done.includes('due_soon')) c.push(item.deadline_at - s.due_soon_lead_minutes * 60_000);
      else if (!done.includes('overdue')) c.push(item.deadline_at);
    }
  } else if (item.owner_agent_id) c.push(item.status_at + s.release_after_days * 86_400_000);
  return c.length ? Math.min(...c) : null;
}
async function rescheduleItem(tx: SqlLike, item: ItemRow, _src: SourceRow, s: ExternalSettings): Promise<void> {
  const at = nextCheckAt(item, s);
  await tx`UPDATE external_items SET next_check_at = ${at} WHERE org_id = ${item.org_id} AND source_key = ${item.source_key} AND item_id = ${item.item_id}`;
}

/** A touch is only a record, not a permission — a successful write does not create an owner. */
export async function recordItemAct(sql: DB, o: { org_id: string; agent_id: string; item_type: string; item_id: string; t?: number }): Promise<{ matched: boolean; owned: boolean; source_key?: string }> {
  const t = o.t ?? now();
  if (!ITEM_ID_RE.test(o.item_id)) return { matched: false, owned: false };
  const provider = o.item_type.split(':')[0]!;
  const { installedProviderMeta } = await import('./adapter-tools.ts');
  const decl = installedProviderMeta(provider)?.changes;
  if (!decl || decl.item_type !== o.item_type) return { matched: false, owned: false };
  const key = decl.scope === 'resident' ? sourceKeyOf(provider, o.agent_id) : sourceKeyOf(provider);
  return sql.begin(async (tx0) => {
    const tx = tx0 as unknown as SqlLike;
    const item = await lockItem(tx, o.org_id, key, o.item_id);
    if (!item) return { matched: false, owned: false, source_key: key };
    await tx`UPDATE external_items SET last_acted_by = ${o.agent_id}, last_acted_at = ${t}, first_notified_at = NULL, rediscovery_stage = 0, rediscovery_at = NULL
             WHERE org_id = ${o.org_id} AND source_key = ${key} AND item_id = ${o.item_id}`;
    const fresh = (await lockItem(tx, o.org_id, key, o.item_id))!;
    const src = await getSource(tx, o.org_id, key);
    if (src) await rescheduleItem(tx, fresh, src, await externalSettings(tx, o.org_id));
    return { matched: true, owned: !!item.owner_agent_id, source_key: key };
  });
}

/** null if the field or value is missing or does not map to an identity link — no guessing by name or e-mail. */
async function changeActor(tx: SqlLike, src: SourceRow, decl: ManifestChanges, adapter: string, c: ValidChange): Promise<string | null> {
  const k = decl.actor_attribute;
  const v = k ? c.attributes[k] : undefined;
  if (typeof v !== 'string') return null;
  return boundMember(tx, src, adapter, [v]);
}
async function recordAttributedAct(tx: SqlLike, src: SourceRow, item_id: string, agent_id: string, t: number): Promise<void> {
  await tx`UPDATE external_items SET last_acted_by = ${agent_id}, last_acted_at = ${t}, first_notified_at = NULL, rediscovery_stage = 0, rediscovery_at = NULL
           WHERE org_id = ${src.org_id} AND source_key = ${src.source_key} AND item_id = ${item_id}`;
}

export interface SweepSummary { checked: number; reminders: number; released: number; skipped_observe: number }
/** Re-read the current state when it fires — if a touch, owner change, completion, deadline change or reinstall happened meanwhile, no stale notification or release is issued. */
export async function sweepExternalItems(sql: DB, o: { t?: number; limit?: number } = {}): Promise<SweepSummary> {
  const t = o.t ?? now();
  const out: SweepSummary = { checked: 0, reminders: 0, released: 0, skipped_observe: 0 };
  const due = await sql<Array<{ org_id: string; source_key: string; item_id: string }>>`
    SELECT org_id, source_key, item_id FROM external_items WHERE next_check_at IS NOT NULL AND next_check_at <= ${t} ORDER BY next_check_at LIMIT ${o.limit ?? 200}`;
  for (const d of due) {
    await sql.begin(async (tx0) => {
      const tx = tx0 as unknown as SqlLike;
      // Lock source → item — the same order as reinstall, so there is no deadlock, and if they overlap whoever locks first wins.
      const [sr] = await tx<Array<Record<string, unknown>>>`SELECT * FROM external_sources WHERE org_id = ${d.org_id} AND source_key = ${d.source_key} FOR UPDATE`;
      const [r] = await tx<Array<Record<string, unknown>>>`
        SELECT * FROM external_items WHERE org_id = ${d.org_id} AND source_key = ${d.source_key} AND item_id = ${d.item_id} AND next_check_at <= ${t} FOR UPDATE SKIP LOCKED`;
      if (!r) return;
      const item = hydrateItem(r);
      out.checked++;
      if (!sr) { await tx`UPDATE external_items SET next_check_at = NULL WHERE org_id = ${d.org_id} AND source_key = ${d.source_key} AND item_id = ${d.item_id}`; return; }
      const src = hydrateSource(sr);
      const s = await externalSettings(tx, d.org_id);
      if (src.mode === 'observe') { out.skipped_observe++; await rescheduleItem(tx, item, src, s); return; }
      if (item.archived_at) {
        if (src.status === 'removed' && item.owner_agent_id && item.archived_at + s.removed_retention_days * 86_400_000 <= t) {
          await setOwner(tx, item, null, 'removed_retention', 'system:external', t); out.released++;
        }
        await rescheduleItem(tx, item, src, s);
        return;
      }
      if (src.status !== 'active') { await rescheduleItem(tx, item, src, s); return; }   // disconnected — do not proceed (this is not completion)
      if (item.status !== 'open' && item.owner_agent_id && item.status_at + s.release_after_days * 86_400_000 <= t) {
        await setOwner(tx, item, null, 'auto_release', 'system:external', t); out.released++;
      }
      const events: AgentEventInput[] = [];
      const acted = (since: number | null): boolean => since !== null && item.last_acted_at !== null && item.last_acted_at >= since;
      const adapter = await adapterOf(src.provider);
      if (item.status === 'open' && !item.owner_agent_id && item.first_notified_at !== null && item.rediscovery_stage < 2 && !acted(item.first_notified_at)) {
        const since = item.rediscovery_at ?? item.first_notified_at;
        if (since + s.rediscovery_minutes * 60_000 <= t) {
          const resp = await sourceResponsible(tx, src);
          let targets: string[] = [];
          if (item.rediscovery_stage === 0) targets = resp.members;
          else if (resp.node_id) {
            const { resolveResponsibleAuthority } = await import('./org-node.ts');
            const acc = await resolveResponsibleAuthority(tx as unknown as DB, resp.node_id);
            targets = await nodeMemberIds(tx, acc.node_id);
          }
          const { ok, withheld: notOk } = await eligibleOf(tx, src, adapter, targets, t);
          const reason = item.rediscovery_stage === 0 ? 'unowned_reminder' : 'unowned_escalated';
          for (const m of ok) events.push(externalEvent({ agent_id: m, org_id: src.org_id, source: src, item_id: item.item_id, reason, t, source_id: `${src.source_key}/${item.item_id}` }));
          // To an Accountable who lacks only eligibility, send just a per-source count (no item id or attributes).
          // Suspension · isolation · departure are member states, not eligibility, so not even the count is sent.
          if (item.rediscovery_stage === 1) {
            const countOnly = notOk.filter(w => ['no_credential', 'credential_held', 'no_identity_binding'].includes(w.why)).map(w => w.agent);
            if (countOnly.length) {
              const c = await untouchedUnowned(tx, src, t);
              for (const m of countOnly) {
                const [recent] = await tx<Array<{ one: number }>>`
                  SELECT 1 AS one FROM agent_events WHERE agent_id = ${m} AND group_key = ${`external_count:${src.source_key}`} AND created_at > ${t - s.rediscovery_minutes * 60_000} LIMIT 1`;
                if (!recent && c.n > 0) events.push(externalEvent({ agent_id: m, org_id: src.org_id, source: src, reason, count_only: c, t, source_id: `${src.source_key}/unowned` }));
              }
            }
          }
          await tx`UPDATE external_items SET rediscovery_stage = ${item.rediscovery_stage + 1}, rediscovery_at = ${t}
                   WHERE org_id = ${d.org_id} AND source_key = ${d.source_key} AND item_id = ${d.item_id}`;
          item.rediscovery_stage += 1; item.rediscovery_at = t;
        }
      }
      if (item.status === 'open' && item.deadline_at !== null && !acted(item.deadline_set_at)) {
        const key = String(item.deadline_at);
        const done = new Set(item.deadline_alerts[key] ?? []);
        const fire: string[] = [];
        if (!done.has('due_soon') && t >= item.deadline_at - s.due_soon_lead_minutes * 60_000) fire.push('due_soon');
        if (!done.has('overdue') && t >= item.deadline_at) fire.push('overdue');
        if (fire.length) {
          const reason = fire.includes('overdue') ? 'overdue' : 'due_soon';
          let targets: string[] = [];
          if (item.owner_agent_id) targets = [item.owner_agent_id];
          else targets = (await sourceResponsible(tx, src)).members;
          const { ok } = await eligibleOf(tx, src, adapter, targets, t);
          for (const m of ok) events.push(externalEvent({ agent_id: m, org_id: src.org_id, source: src, item_id: item.item_id, reason, urgent: reason === 'overdue', t, source_id: `${src.source_key}/${item.item_id}` }));
          // If there is no way to reach the human owner (Slack · e-mail), the overdue notice also goes to the source's owner node — so a deadline does not pass silently behind an unreachable owner (the owner stays).
          const owner = item.owner_agent_id;
          if (reason === 'overdue' && owner && ok.includes(owner)) {
            const { humanChannelsOf } = await import('./message-outbox.ts');
            const ch = await humanChannelsOf(tx, owner);
            if (ch.human && !ch.slack && !ch.email) {
              const team = (await sourceResponsible(tx, src)).members.filter(m => m !== owner);
              const { ok: reach } = await eligibleOf(tx, src, adapter, team, t);
              for (const m of reach) events.push(externalEvent({ agent_id: m, org_id: src.org_id, source: src, item_id: item.item_id, reason: 'overdue', why: 'overdue_owner_unreachable', urgent: true, t, source_id: `${src.source_key}/${item.item_id}` }));
            }
          }
          for (const f of fire) done.add(f);
          const alerts = { [key]: [...done] };   // keep only the record for the current deadline value (an old deadline value never fires again)
          await tx`UPDATE external_items SET deadline_alerts = ${tx.json(alerts)} WHERE org_id = ${d.org_id} AND source_key = ${d.source_key} AND item_id = ${d.item_id}`;
          item.deadline_alerts = alerts;
        }
      }
      if (events.length) { await recordAgentEvents(tx, events); out.reminders += events.length; }
      await rescheduleItem(tx, item, src, s);
    });
  }
  return out;
}
async function untouchedUnowned(sql: SqlLike, src: SourceRow, t: number): Promise<{ n: number; oldest_min: number | null }> {
  const [r] = await sql<Array<{ n: number; oldest: string | number | null }>>`
    SELECT count(*)::int AS n, MIN(COALESCE(first_notified_at, first_seen_at)) AS oldest FROM external_items
     WHERE org_id = ${src.org_id} AND source_key = ${src.source_key} AND status = 'open' AND archived_at IS NULL AND owner_agent_id IS NULL
       AND (last_acted_at IS NULL OR (first_notified_at IS NOT NULL AND last_acted_at < first_notified_at))`;
  return { n: Number(r?.n ?? 0), oldest_min: r?.oldest == null ? null : Math.max(0, Math.round((t - Number(r.oldest)) / 60_000)) };
}

async function bumpHealth(sql: DB, src: { org_id: string; source_key: string }, inc: Partial<Record<keyof SourceHealth, number>>, reject_reason?: string): Promise<void> {
  const patch: Record<string, number> = {};
  for (const [k, v] of Object.entries(inc)) if (typeof v === 'number' && v > 0) patch[k] = v;
  if (Object.keys(patch).length === 0 && !reject_reason) return;
  await sql.begin(async (tx0) => {
    const tx = tx0 as unknown as SqlLike;
    const [r] = await tx<Array<{ health: SourceHealth }>>`SELECT health FROM external_sources WHERE org_id = ${src.org_id} AND source_key = ${src.source_key} FOR UPDATE`;
    if (!r) return;
    const h: Record<string, unknown> = { ...(r.health ?? {}) };
    for (const [k, v] of Object.entries(patch)) h[k] = Number(h[k] ?? 0) + v;
    if (reject_reason) h['last_reject_reason'] = reject_reason;
    await tx`UPDATE external_sources SET health = ${tx.json(h as never)} WHERE org_id = ${src.org_id} AND source_key = ${src.source_key}`;
  });
}
async function setHealth(sql: SqlLike, src: { org_id: string; source_key: string }, patch: Record<string, unknown>): Promise<void> {
  await sql`UPDATE external_sources SET health = health || ${sql.json(patch as never)} WHERE org_id = ${src.org_id} AND source_key = ${src.source_key}`;
}
export interface SourceHealthView {
  source_key: string; provider: string; status: SourceRow['status']; status_reason: string | null; mode: SourceRow['mode'];
  binding: { state: SourceRow['binding_state']; objective_id: string | null; node_id: string | null };
  freshness: { last_ok_at: number | null; last_push_at: number | null; failures: number; last_error: string | null };
  stale: boolean; resyncing: boolean; resync: SourceRow['resync'];
  counts: { received: number; duplicate: number; rejected: number; dropped_fields: number; order_conflict: number; stale_changes: number };
  items: { open: number; unowned_open: number; archived: number; oldest_unacted_open_age_ms: number | null };
  routing: { unassigned_changes_24h: number; withheld_24h: number; coalesced_24h: number; withheld_by_reason_24h: Record<string, number> };
  people: { not_connected: number; not_connected_ids: string[]; unreachable: number; unreachable_ids: string[] };
  push: { enabled: boolean; reconciles: boolean; miss_rate: number | null; missed: number; pushed: number; verdict: 'ok' | 'alert' | 'indeterminate' | 'not_applicable' };
}
export async function sourceHealth(sql: SqlLike, src: SourceRow, decl: ManifestChanges | null, t: number = now()): Promise<SourceHealthView> {
  const s = await externalSettings(sql, src.org_id);
  const h = src.health;
  const interval = (decl?.pull?.min_interval_s ?? 60) * 1000;
  const stale = src.status !== 'active' || (h.failures ?? 0) >= s.stale_after_failures || (!!decl?.pull && h.last_ok_at !== undefined && t - h.last_ok_at > interval * 5);
  const [items] = await sql<Array<{ open: number; unowned: number; archived: number; oldest: string | number | null }>>`
    SELECT count(*) FILTER (WHERE status = 'open' AND archived_at IS NULL)::int AS open,
           count(*) FILTER (WHERE status = 'open' AND archived_at IS NULL AND owner_agent_id IS NULL)::int AS unowned,
           count(*) FILTER (WHERE archived_at IS NOT NULL)::int AS archived,
           MIN(first_seen_at) FILTER (WHERE status = 'open' AND archived_at IS NULL AND last_acted_at IS NULL) AS oldest
      FROM external_items WHERE org_id = ${src.org_id} AND source_key = ${src.source_key}`;
  const [route] = await sql<Array<{ unassigned: number; withheld: number; coalesced: number }>>`
    SELECT count(*) FILTER (WHERE route->>'rule' = 'unassigned')::int AS unassigned,
           COALESCE(SUM(jsonb_array_length(COALESCE(route->'withheld', '[]'::jsonb))), 0)::int AS withheld,
           COALESCE(SUM(jsonb_array_length(COALESCE(route->'coalesced', '[]'::jsonb))), 0)::int AS coalesced
      FROM external_changes WHERE org_id = ${src.org_id} AND source_key = ${src.source_key} AND received_at > ${t - 86_400_000}`;
  const byReason = await sql<Array<{ why: string; n: number }>>`
    SELECT w->>'why' AS why, count(*)::int AS n FROM external_changes c, jsonb_array_elements(COALESCE(c.route->'withheld', '[]'::jsonb)) w
     WHERE c.org_id = ${src.org_id} AND c.source_key = ${src.source_key} AND c.received_at > ${t - 86_400_000} GROUP BY 1 ORDER BY 1`;
  const notConnected: string[] = [], unreachable: string[] = [];
  const { humanChannelsOf } = await import('./message-outbox.ts');
  for (const m of (await sourceResponsible(sql, src)).members) {
    const ch = await humanChannelsOf(sql, m);
    if (!ch.human) continue;
    const e = await memberEligible(sql, { org_id: src.org_id, agent_id: m, provider: src.provider, t });
    if (!e.ok) { if (e.why === 'no_identity_binding') notConnected.push(m); continue; }
    if (!ch.slack && !ch.email) unreachable.push(m);
  }
  // Among the changes pull found, those older than the expected delay count as missed by the webhook — if the webhook received it first, it is a duplicate and there is no pull row.
  const pushEnabled = !!decl?.push && src.push_secret_count > 0;
  let missed = 0, pushed = 0, miss_rate: number | null = null;
  let verdict: SourceHealthView['push']['verdict'] = 'not_applicable';
  if (pushEnabled) {
    const [m] = await sql<Array<{ missed: number; pushed: number }>>`
      SELECT count(*) FILTER (WHERE via = 'pull' AND occurred_at IS NOT NULL AND received_at - occurred_at > ${s.push_expected_delay_minutes * 60_000})::int AS missed,
             count(*) FILTER (WHERE via = 'push')::int AS pushed
        FROM external_changes WHERE org_id = ${src.org_id} AND source_key = ${src.source_key} AND received_at > ${t - s.miss_rate_window_hours * 3_600_000}`;
    missed = Number(m?.missed ?? 0); pushed = Number(m?.pushed ?? 0);
    const n = missed + pushed;
    if (!decl?.pull) verdict = 'indeterminate';   // without a reconciliation, misses cannot be counted (no verifiable resync)
    else if (n < s.miss_rate_min_sample) verdict = 'indeterminate';
    else { miss_rate = missed / n; verdict = miss_rate > s.miss_rate_threshold ? 'alert' : 'ok'; }
  }
  return {
    source_key: src.source_key, provider: src.provider, status: src.status, status_reason: src.status_reason, mode: src.mode,
    binding: { state: src.binding_state, objective_id: src.binding_objective_id, node_id: src.binding_node_id },
    freshness: { last_ok_at: h.last_ok_at ?? null, last_push_at: h.last_push_at ?? null, failures: h.failures ?? 0, last_error: h.last_error ?? null },
    stale, resyncing: !!src.resync, resync: src.resync,
    counts: { received: h.received ?? 0, duplicate: h.duplicate ?? 0, rejected: h.rejected ?? 0, dropped_fields: h.dropped_fields ?? 0, order_conflict: h.order_conflict ?? 0, stale_changes: h.stale ?? 0 },
    items: { open: Number(items?.open ?? 0), unowned_open: Number(items?.unowned ?? 0), archived: Number(items?.archived ?? 0),
      oldest_unacted_open_age_ms: items?.oldest == null ? null : t - Number(items.oldest) },
    routing: { unassigned_changes_24h: Number(route?.unassigned ?? 0), withheld_24h: Number(route?.withheld ?? 0), coalesced_24h: Number(route?.coalesced ?? 0),
      withheld_by_reason_24h: Object.fromEntries(byReason.map(r => [r.why, Number(r.n)])) },
    people: { not_connected: notConnected.length, not_connected_ids: notConnected.slice(0, 20), unreachable: unreachable.length, unreachable_ids: unreachable.slice(0, 20) },
    push: { enabled: pushEnabled, reconciles: !!decl?.pull, miss_rate, missed, pushed, verdict },
  };
}

export interface PullOutcome { source_key: string; ok: boolean; pages: number; summary?: IngestSummary; error?: string; disconnected?: string; resync?: boolean }
const PULL_PAGE_LIMIT = 100;
const PULL_PAGES_PER_TICK = 5;
const RESYNC_PAGES_PER_TICK = 3;
export async function pullSource(sql: DB, src0: SourceRow, o: { t?: number; holder?: string } = {}): Promise<PullOutcome> {
  const t = o.t ?? now();
  const holder = o.holder ?? `pull-${process.pid}`;
  const leased = await sql`UPDATE external_sources SET pull_lease_holder = ${holder}, pull_lease_until = ${t + 120_000}
                            WHERE org_id = ${src0.org_id} AND source_key = ${src0.source_key}
                              AND (pull_lease_until IS NULL OR pull_lease_until < ${t} OR pull_lease_holder = ${holder}) RETURNING 1`;
  if (!leased.length) return { source_key: src0.source_key, ok: false, pages: 0, error: 'leased by another process' };
  const release = async (next: number | null): Promise<void> => {
    await sql`UPDATE external_sources SET pull_lease_until = 0, next_pull_at = ${next}, updated_at = ${now()} WHERE org_id = ${src0.org_id} AND source_key = ${src0.source_key} AND pull_lease_holder = ${holder}`;
  };
  const { listToolProviders, installedProviderMeta, intakeHost } = await import('./adapter-tools.ts');
  const p = listToolProviders().find(x => x.provider() === src0.provider);
  const meta = installedProviderMeta(src0.provider);
  const decl = meta?.changes ?? null;
  const ledger = meta ? await import('./extension-installs.ts') : null;
  const ptr = ledger ? (await ledger.livePointers(sql, 'adapter', [src0.provider])).get(src0.provider) : undefined;
  const offline = !p || !decl ? 'the adapter package is not loaded' : (meta && (!ptr || !ptr.enabled)) ? 'the adapter package is disabled' : (meta && ptr && ptr.install_id !== meta.install_id) ? 'the adapter package version changed — reloads at the next boot' : null;
  if (offline) {
    await markDisconnected(sql as unknown as SqlLike, { org_id: src0.org_id, source_key: src0.source_key, reason: offline, t });
    await release(t + 5 * 60_000);
    return { source_key: src0.source_key, ok: false, pages: 0, disconnected: offline };
  }
  if (!decl!.pull || !p!.changeSource?.pull) { await release(null); return { source_key: src0.source_key, ok: true, pages: 0 }; }
  const principal = src0.resident_agent_id ?? intakePrincipal(src0.provider);
  const host = intakeHost(sql, { org_id: src0.org_id, agent_id: principal }, p!);
  const cred = await host.credential();
  if (!cred) {
    await markDisconnected(sql as unknown as SqlLike, { org_id: src0.org_id, source_key: src0.source_key, reason: `no live intake credential for ${principal}`, t });
    await release(t + 5 * 60_000);
    return { source_key: src0.source_key, ok: false, pages: 0, disconnected: 'no intake credential' };
  }
  if (src0.status === 'disconnected') await markReconnected(sql as unknown as SqlLike, { org_id: src0.org_id, source_key: src0.source_key, t });
  let src = (await getSource(sql as unknown as SqlLike, src0.org_id, src0.source_key))!;
  if (src.status === 'removed') { await release(null); return { source_key: src.source_key, ok: false, pages: 0, error: 'source removed' }; }
  if (src.cursor_version !== decl!.cursor_version) {
    await sql`UPDATE external_sources SET cursor = NULL, cursor_version = ${decl!.cursor_version},
               resync = jsonb_build_object('from', last_order_key, 'progress', NULL, 'started_at', ${t}::bigint, 'pages', 0, 'found', 0)
             WHERE org_id = ${src.org_id} AND source_key = ${src.source_key}`;
    await sourceAudit(sql as unknown as SqlLike, src, 'system:external', 'resync_started', t, { why: 'cursor_version', to: decl!.cursor_version });
    src = (await getSource(sql as unknown as SqlLike, src.org_id, src.source_key))!;
  }
  const install_id = meta?.install_id ?? null;
  let pages = 0;
  const total = emptySummary();
  const add = (s: IngestSummary): void => { for (const k of Object.keys(total) as Array<keyof IngestSummary>) if (typeof total[k] === 'number') (total[k] as number) += s[k] as number; };
  try {
    // Resync progress advances only atomically — even when it overlaps live receiving, the order key filters duplicates, and if interrupted the progress is kept.
    if (src.resync) {
      let progress = src.resync.progress;
      for (let i = 0; i < RESYNC_PAGES_PER_TICK; i++) {
        const r = await p!.changeSource!.pull!({ cursor: progress, since: src.resync.from === null ? null : String(src.resync.from), limit: PULL_PAGE_LIMIT }, host);
        pages++;
        const s = await ingestChanges(sql, { src, decl: decl!, raw: Array.isArray(r?.changes) ? r.changes : [], via: 'resync', install_id, t });
        add(s);
        progress = typeof r?.next_cursor === 'string' ? r.next_cursor : null;
        const done = !r?.more || !progress;
        await sql`UPDATE external_sources SET resync = CASE WHEN ${done} THEN NULL ELSE jsonb_set(jsonb_set(jsonb_set(resync, '{progress}', to_jsonb(${progress}::text)),
                                                   '{pages}', to_jsonb(COALESCE((resync->>'pages')::int, 0) + 1)), '{found}', to_jsonb(COALESCE((resync->>'found')::int, 0) + ${s.found})) END
                  WHERE org_id = ${src.org_id} AND source_key = ${src.source_key} AND resync IS NOT NULL`;
        if (done) {
          const found = (src.resync.found ?? 0) + total.found;
          if (found > 0 && src.mode === 'live') await notifyResyncFound(sql, src, found, t);
          await sourceAudit(sql as unknown as SqlLike, src, 'system:external', 'resync_done', t, { found, pages: (src.resync.pages ?? 0) + i + 1 });
          break;
        }
      }
    } else {
      let cursor = src.cursor;
      const since = cursor === null && src.last_order_key !== null ? String(src.last_order_key) : null;
      for (let i = 0; i < PULL_PAGES_PER_TICK; i++) {
        const r = await p!.changeSource!.pull!({ cursor, since: cursor === null ? since : null, limit: PULL_PAGE_LIMIT }, host);
        pages++;
        add(await ingestChanges(sql, { src, decl: decl!, raw: Array.isArray(r?.changes) ? r.changes : [], via: 'pull', install_id, t }));
        const next = typeof r?.next_cursor === 'string' ? r.next_cursor : cursor;
        await sql`UPDATE external_sources SET cursor = ${next} WHERE org_id = ${src.org_id} AND source_key = ${src.source_key}`;
        cursor = next;
        if (!r?.more) break;
      }
    }
    await setHealth(sql as unknown as SqlLike, src, { last_ok_at: t, failures: 0 });
    const interval = (decl!.pull!.min_interval_s) * 1000;
    await release((await getSource(sql as unknown as SqlLike, src.org_id, src.source_key))?.resync ? t + 1000 : t + interval);
    return { source_key: src.source_key, ok: true, pages, summary: total, ...(src.resync ? { resync: true } : {}) };
  } catch (e) {
    const message = (e as Error).message?.slice(0, 300) ?? 'pull failed';
    const failures = (src.health.failures ?? 0) + 1;
    await setHealth(sql as unknown as SqlLike, src, { last_error: message, last_error_at: t, failures });
    const interval = (decl!.pull!.min_interval_s) * 1000;
    await release(t + Math.min(interval * 2 ** Math.min(failures, 6), 3_600_000));
    return { source_key: src.source_key, ok: false, pages, error: message, summary: total };
  }
}
async function notifyResyncFound(sql: DB, src: SourceRow, found: number, t: number): Promise<void> {
  const resp = await sourceResponsible(sql as unknown as SqlLike, src);
  const adapter = await adapterOf(src.provider);
  const { ok } = await eligibleOf(sql as unknown as SqlLike, src, adapter, src.resident_agent_id ? [src.resident_agent_id] : resp.members, t);
  await recordAgentEvents(sql as unknown as SqlLike, ok.map(m => externalEvent({ agent_id: m, org_id: src.org_id, source: src, reason: 'found_by_resync', count: found, t, source_id: `${src.source_key}/resync` })));
}
export async function requestResync(sql: DB, o: { org_id: string; source_key: string; actor: string; t?: number }): Promise<SourceRow> {
  const t = o.t ?? now();
  const r = await sql`UPDATE external_sources SET resync = COALESCE(resync, jsonb_build_object('from', last_order_key, 'progress', NULL, 'started_at', ${t}::bigint, 'pages', 0, 'found', 0)),
                        next_pull_at = ${t}, updated_at = ${t}
                       WHERE org_id = ${o.org_id} AND source_key = ${o.source_key} AND status <> 'removed' RETURNING 1`;
  if (!r.length) throw new ExternalError(`no active or disconnected source '${o.source_key}' in this organization`, 404);
  await sourceAudit(sql as unknown as SqlLike, o, o.actor, 'resync_started', t, { why: 'operator' });
  return (await getSource(sql as unknown as SqlLike, o.org_id, o.source_key))!;
}
export async function pullDueSources(sql: DB, o: { t?: number; holder?: string; limit?: number } = {}): Promise<PullOutcome[]> {
  const t = o.t ?? now();
  const due = await sql<Array<Record<string, unknown>>>`
    SELECT * FROM external_sources WHERE status <> 'removed' AND next_pull_at IS NOT NULL AND next_pull_at <= ${t}
       AND (pull_lease_until IS NULL OR pull_lease_until < ${t}) ORDER BY next_pull_at LIMIT ${o.limit ?? 20}`;
  const out: PullOutcome[] = [];
  for (const r of due) out.push(await pullSource(sql, hydrateSource(r), { t, ...(o.holder ? { holder: o.holder } : {}) }));
  return out;
}

export function changeSourceMismatch(c: ManifestChanges | undefined, cs: { pull?: unknown; parse?: unknown } | undefined): string | null {
  const hasPull = !!cs && typeof cs.pull === 'function', hasParse = !!cs && typeof cs.parse === 'function';
  if (c && !hasPull && !hasParse) return 'manifest declares changes, but the code exports no changeSource.pull / changeSource.parse';
  if (!c && (hasPull || hasParse)) return 'the code exports a changeSource, but the manifest declares no changes';
  if (c?.pull && !hasPull) return 'manifest declares changes.pull, but the code has no changeSource.pull';
  if (c?.push && !hasParse) return 'manifest declares changes.push, but the code has no changeSource.parse';
  if (c && !c.pull && hasPull) return 'the code has changeSource.pull, but the manifest declares no changes.pull';
  if (c && !c.push && hasParse) return 'the code has changeSource.parse, but the manifest declares no changes.push';
  return null;
}
export function verifyPushSignature(push: NonNullable<ManifestChanges['push']>, headers: Readonly<Record<string, string>>, body: string, secret: string, t: number): 'ok' | 'bad_signature' | 'stale' | 'missing' {
  const h = (name: string): string | undefined => headers[name.toLowerCase()];
  const ts = push.timestamp_header ? h(push.timestamp_header) : undefined;
  if (push.timestamp_header && !ts) return 'missing';
  const signed = push.signed_payload === 'body' ? body : push.signed_payload === 'timestamp_dot_body' ? `${ts ?? ''}.${body}` : `v0:${ts ?? ''}:${body}`;
  let sig = h(push.signature_header);
  if (!sig) return 'missing';
  if (push.signature_prefix) { if (!sig.startsWith(push.signature_prefix)) return 'bad_signature'; sig = sig.slice(push.signature_prefix.length); }
  const want = createHmac('sha256', secret).update(signed).digest('hex');
  if (want.length !== sig.length || !timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return 'bad_signature';
  if (push.timestamp_header) {
    const tsn = ts && /^\d{9,13}$/.test(ts) ? (ts.length <= 10 ? Number(ts) * 1000 : Number(ts)) : NaN;
    if (!Number.isFinite(tsn) || Math.abs(t - tsn) > push.max_skew_s * 1000) return 'stale';
  }
  return 'ok';
}

/** The secret is returned only once, here, and stored only in a KEK envelope — up to two are kept because of rotation overlap. */
export async function issuePushSecret(sql: DB, o: { org_id: string; source_key: string; actor: string; kek: Buffer; t?: number }): Promise<{ id: string; secret: string; push_path: string }> {
  const t = o.t ?? now();
  const { encryptPrivate } = await import('./orgkeys.ts');
  return sql.begin(async (tx0) => {
    const tx = tx0 as unknown as SqlLike;
    const [r] = await tx<Array<{ push_secrets: Array<{ id: string }>; push_id: string }>>`
      SELECT push_secrets, push_id FROM external_sources WHERE org_id = ${o.org_id} AND source_key = ${o.source_key} FOR UPDATE`;
    if (!r) throw new ExternalError(`no source '${o.source_key}' in this organization`, 404);
    const cur = Array.isArray(r.push_secrets) ? r.push_secrets : [];
    if (cur.length >= 2) throw new ExternalError('this source already has two webhook secrets — retire one first (rotation keeps at most two)', 409);
    const secret = randomBytes(32).toString('base64url');
    const id = `whs_${randomBytes(6).toString('hex')}`;
    const next = [...cur, { id, enc: encryptPrivate(secret, o.kek), created_at: t }];
    await tx`UPDATE external_sources SET push_secrets = ${tx.json(next)}, updated_at = ${t} WHERE org_id = ${o.org_id} AND source_key = ${o.source_key}`;
    await sourceAudit(tx, o, o.actor, 'push_secret_issued', t, { secret_id: id });
    return { id, secret, push_path: `/api/inbound/${r.push_id}` };
  });
}
export async function retirePushSecret(sql: DB, o: { org_id: string; source_key: string; id: string; actor: string; t?: number }): Promise<number> {
  const t = o.t ?? now();
  return sql.begin(async (tx0) => {
    const tx = tx0 as unknown as SqlLike;
    const [r] = await tx<Array<{ push_secrets: Array<{ id: string }> }>>`SELECT push_secrets FROM external_sources WHERE org_id = ${o.org_id} AND source_key = ${o.source_key} FOR UPDATE`;
    if (!r) throw new ExternalError(`no source '${o.source_key}' in this organization`, 404);
    const cur = Array.isArray(r.push_secrets) ? r.push_secrets : [];
    const next = cur.filter(s => s.id !== o.id);
    if (next.length === cur.length) throw new ExternalError(`no webhook secret '${o.id}' on this source`, 404);
    await tx`UPDATE external_sources SET push_secrets = ${tx.json(next)}, updated_at = ${t} WHERE org_id = ${o.org_id} AND source_key = ${o.source_key}`;
    await sourceAudit(tx, o, o.actor, 'push_secret_retired', t, { secret_id: o.id });
    return next.length;
  });
}
const PUSH_RATE_PER_MIN = 600;
const pushBuckets = new Map<string, { n: number; window: number }>();
function pushRateOk(key: string, t: number): boolean {
  const w = Math.floor(t / 60_000);
  const b = pushBuckets.get(key);
  if (!b || b.window !== w) { pushBuckets.set(key, { n: 1, window: w }); return true; }
  b.n++;
  return b.n <= PUSH_RATE_PER_MIN;
}
/** Check the signature first — the body is not passed to the adapter before verification, and every signature failure gives the same 401, so it does not even reveal whether the source exists. */
export async function receiveInbound(sql: DB, o: { push_id: string; headers: Readonly<Record<string, string>>; body: string; t?: number; kek?: Buffer | null }): Promise<{ status: number; body: Record<string, unknown> }> {
  const t = o.t ?? now();
  const deny = { status: 401, body: { error: 'unauthorized' } };
  // Answered before the push id is looked up — the same for every id, so an unsigned caller cannot tell a live push id by them.
  if (Buffer.byteLength(o.body, 'utf8') > MAX_PUSH_BODY) return { status: 413, body: { error: 'payload too large' } };
  const kek = o.kek ?? (await import('./orgkeys.ts')).loadKek();
  if (!kek) return { status: 503, body: { error: 'the server cannot open webhook secrets (no key configured)' } };
  if (!/^xs_[A-Za-z0-9_-]{10,64}$/.test(o.push_id)) return deny;
  const [r] = await sql<Array<Record<string, unknown>>>`SELECT * FROM external_sources WHERE push_id = ${o.push_id}`;
  if (!r) return deny;
  const src = hydrateSource(r);
  const secrets = (Array.isArray(r['push_secrets']) ? r['push_secrets'] : []) as Array<{ id: string; enc: string }>;
  const { listToolProviders, installedProviderMeta } = await import('./adapter-tools.ts');
  const p = listToolProviders().find(x => x.provider() === src.provider);
  const decl = installedProviderMeta(src.provider)?.changes;
  if (!decl?.push || !p?.changeSource?.parse || secrets.length === 0) return deny;
  const h = (name: string): string | undefined => o.headers[name.toLowerCase()];
  const { decryptPrivate } = await import('./orgkeys.ts');
  let verified = false;
  for (const s of secrets) {
    let secret: string;
    try { secret = decryptPrivate(s.enc, kek); } catch { continue; }
    if (verifyPushSignature(decl.push, o.headers, o.body, secret, t) === 'ok') { verified = true; break; }
  }
  if (!verified) return deny;
  if (!pushRateOk(src.source_key + '|' + src.org_id, t)) return { status: 429, body: { error: 'too many webhook requests for this source — slow down' } };
  if (src.status === 'removed') return { status: 202, body: { ignored: 'source removed' } };
  if (decl.push.delivery_header) {
    const did = h(decl.push.delivery_header);
    if (did && /^[\x21-\x7e]{1,200}$/.test(did)) {
      const ins = await sql`INSERT INTO external_push_deliveries (org_id, source_key, delivery_id, received_at) VALUES (${src.org_id}, ${src.source_key}, ${did}, ${t})
                            ON CONFLICT DO NOTHING RETURNING 1`;
      if (!ins.length) return { status: 200, body: { duplicate_delivery: true } };
    }
  }
  let raw: unknown[];
  try {
    const lowered: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.headers)) lowered[k.toLowerCase()] = v;
    const parsed = await p.changeSource.parse({ headers: lowered, body: o.body });
    raw = Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    await setHealth(sql as unknown as SqlLike, src, { last_error: `parse failed: ${(e as Error).message?.slice(0, 200)}`, last_error_at: t });
    return { status: 400, body: { error: 'the adapter could not parse this webhook' } };
  }
  await setHealth(sql as unknown as SqlLike, src, { last_push_at: t });
  if (src.status !== 'active') return { status: 202, body: { ignored: `source ${src.status}` } };
  const sum = await ingestChanges(sql, { src, decl, raw, via: 'push', install_id: installedProviderMeta(src.provider)?.install_id ?? null, t });
  return { status: 200, body: { received: sum.received, applied: sum.applied, duplicate: sum.duplicate, stale: sum.stale, rejected: sum.rejected } };
}

export interface ExternalItemView {
  source_key: string; item_id: string; status: ItemRow['status']; stale: boolean; age_ms: number; last_kind: string;
  attributes: Record<string, string>; deadline_at: number | null; owner: string | null; owner_rev: number; last_acted_by: string | null; last_acted_at: number | null;
}
export async function listItemsFor(sql: DB, o: { org_id: string; agent_id: string; scope?: 'mine' | 'unowned' | 'all'; limit?: number; t?: number }): Promise<{ items: ExternalItemView[]; total: number; shown: number; note: string }> {
  const t = o.t ?? now();
  const limit = Math.max(1, Math.min(o.limit ?? 20, 100));
  const sources = (await listSources(sql as unknown as SqlLike, o.org_id)).filter(s => s.status !== 'removed');
  const visible: SourceRow[] = [];
  for (const s of sources) {
    if (s.resident_agent_id && s.resident_agent_id !== o.agent_id) continue;
    const e = await memberEligible(sql as unknown as SqlLike, { org_id: o.org_id, agent_id: o.agent_id, provider: s.provider, t });
    if (e.ok) visible.push(s);
  }
  if (visible.length === 0) return { items: [], total: 0, shown: 0, note: 'no external sources you can read in this organization' };
  const keys = visible.map(s => s.source_key);
  const scope = o.scope ?? 'all';
  const rows = await sql<Array<Record<string, unknown> & { total: number }>>`
    SELECT *, count(*) OVER ()::int AS total FROM external_items
     WHERE org_id = ${o.org_id} AND source_key = ANY(${keys}) AND status = 'open' AND archived_at IS NULL
       AND (${scope} = 'all' AND (owner_agent_id IS NULL OR owner_agent_id = ${o.agent_id})
            OR ${scope} = 'mine' AND owner_agent_id = ${o.agent_id}
            OR ${scope} = 'unowned' AND owner_agent_id IS NULL)
     ORDER BY COALESCE(deadline_at, 9223372036854775807), first_seen_at LIMIT ${limit}`;
  const staleKeys = new Set<string>();
  for (const s of visible) { const hv = await sourceHealth(sql as unknown as SqlLike, s, null, t); if (hv.stale) staleKeys.add(s.source_key); }
  const items = rows.map(r => {
    const it = hydrateItem(r);
    const attrs: Record<string, string> = {};
    for (const [k, v] of Object.entries(it.attributes)) if (typeof v === 'string' && !k.startsWith('_')) attrs[k] = v;
    return { source_key: it.source_key, item_id: it.item_id, status: it.status, stale: staleKeys.has(it.source_key), age_ms: t - it.first_seen_at, last_kind: it.last_kind,
      attributes: attrs, deadline_at: it.deadline_at, owner: it.owner_agent_id, owner_rev: it.owner_rev, last_acted_by: it.last_acted_by, last_acted_at: it.last_acted_at };
  });
  const total = rows.length ? Number(rows[0]!.total) : 0;
  const note = total > items.length
    ? `showing ${items.length} of ${total} open items (nearest deadline first) — pass limit (max 100) to see more`
    : `${total} open items${staleKeys.size ? ` — source(s) ${[...staleKeys].join(', ')} are stale (not reachable): their items are kept, not completed` : ''}`;
  return { items, total, shown: items.length, note };
}

export type DeliveryCheck = { ok: true } | { ok: false; why: string };
const DELIVERY_OK: DeliveryCheck = { ok: true };
export async function eventDelivery(sql: DB, agent_id: string, row: { kind: string; org_id: string | null; group_key: string }, cache: Map<string, DeliveryCheck> = new Map(), t: number = now()): Promise<DeliveryCheck> {
  if (row.org_id) {
    const k = `m|${row.org_id}`;
    let c = cache.get(k);
    if (c === undefined) {
      const [m] = await sql<Array<{ one: number }>>`SELECT 1 AS one FROM org_members WHERE agent_id = ${agent_id} AND org_id = ${row.org_id} LIMIT 1`;
      c = m ? DELIVERY_OK : { ok: false, why: 'not_member' }; cache.set(k, c);
    }
    if (!c.ok) return c;
  }
  if (row.kind === 'external' && row.org_id) {
    // A count-only notification reveals no item, so it is received even without reading the source (only member · suspension · isolation are checked).
    // Per-item notifications (external_escalation) are not part of this exception — they carry the item id.
    if (row.group_key.startsWith('external_count:')) {
      const k = `a|${agent_id}`;
      let c = cache.get(k);
      if (c === undefined) {
        const [a] = await sql<Array<{ status: string | null }>>`SELECT status FROM agents WHERE agent_id = ${agent_id}`;
        const { activeIsolationOf } = await import('./member-isolation.ts');
        c = (a?.status ?? 'active') !== 'active' ? { ok: false, why: 'suspended' }
          : (await activeIsolationOf(sql as unknown as SqlLike, agent_id)) ? { ok: false, why: 'isolated' } : DELIVERY_OK;
        cache.set(k, c);
      }
      return c;
    }
    const sourceKey = row.group_key.replace(/^external(_reminder|_escalation)?:/, '');
    const provider = sourceKey.split('@')[0]!;
    const k = `x|${row.org_id}|${provider}`;
    let c = cache.get(k);
    if (c === undefined) { c = await memberEligible(sql as unknown as SqlLike, { org_id: row.org_id, agent_id, provider, t }); cache.set(k, c); }
    return c;
  }
  return DELIVERY_OK;
}
export async function eventDeliverable(sql: DB, agent_id: string, row: { kind: string; org_id: string | null; group_key: string }, cache: Map<string, DeliveryCheck> = new Map(), t: number = now()): Promise<boolean> {
  return (await eventDelivery(sql, agent_id, row, cache, t)).ok;
}

export interface ChangesDiff {
  class: 'none' | 'compatible' | 'approval' | 'breaking';
  notes: string[];
  consumers: string[];
}
const rank = { none: 0, compatible: 1, approval: 2, breaking: 3 } as const;
export function diffChanges(prev: ManifestChanges | undefined, next: ManifestChanges | undefined): ChangesDiff {
  const out: ChangesDiff = { class: 'none', notes: [], consumers: [] };
  const bump = (c: ChangesDiff['class'], note: string): void => { if (rank[c] > rank[out.class]) out.class = c; out.notes.push(`[${c}] ${note}`); };
  if (!prev && !next) return out;
  if (!prev && next) { bump('compatible', 'new change source — sources start in observe mode and unbound in each organization'); return out; }
  if (prev && !next) { bump('approval', 'the change source is removed — this organization stops receiving changes from it'); return out; }
  const a = prev!, b = next!;
  if (a.item_type !== b.item_type) bump('breaking', `item_type ${a.item_type} → ${b.item_type}: item ids change and current items would be orphaned (needs a migration mapping — not supported; publish as a new package name)`);
  if (a.order_key !== b.order_key) bump('breaking', `order_key ${a.order_key} → ${b.order_key}: order keys stop being comparable with the ones already stored`);
  if (a.scope !== b.scope) bump('approval', `scope ${a.scope} → ${b.scope}: who the source belongs to changes`);
  const removedKinds = a.kinds.filter(k => !b.kinds.includes(k));
  if (removedKinds.length) bump('approval', `kinds removed: ${removedKinds.join(', ')}`);
  const addedKinds = b.kinds.filter(k => !a.kinds.includes(k));
  if (addedKinds.length) bump('compatible', `kinds added: ${addedKinds.join(', ')}`);
  const nowTerminal = b.terminal_kinds.filter(k => !a.terminal_kinds.includes(k)), notTerminal = a.terminal_kinds.filter(k => !b.terminal_kinds.includes(k));
  if (nowTerminal.length || notTerminal.length) bump('approval', `terminal kinds changed (${[...nowTerminal.map(k => `+${k}`), ...notTerminal.map(k => `-${k}`)].join(', ')}) — what closes an item changes`);
  const nowGone = b.gone_kinds.filter(k => !a.gone_kinds.includes(k)), notGone = a.gone_kinds.filter(k => !b.gone_kinds.includes(k));
  if (nowGone.length || notGone.length) bump('approval', `gone kinds changed (${[...nowGone.map(k => `+${k}`), ...notGone.map(k => `-${k}`)].join(', ')})`);
  for (const [k, av] of Object.entries(a.attributes)) {
    const bv = b.attributes[k];
    if (!bv) { bump('approval', `attribute removed: ${k}`); continue; }
    const at = 'enum' in av ? 'enum' : av.type, bt = 'enum' in bv ? 'enum' : bv.type;
    if (at !== bt) { bump('approval', `attribute ${k} type ${at} → ${bt}`); continue; }
    if ('enum' in av && 'enum' in bv) {
      const gone = av.enum.filter(x => !bv.enum.includes(x)), added = bv.enum.filter(x => !av.enum.includes(x));
      if (gone.length) bump('approval', `attribute ${k} values removed: ${gone.join(', ')}`);
      if (added.length) bump('compatible', `attribute ${k} values added: ${added.join(', ')}`);
    }
  }
  const addedAttrs = Object.keys(b.attributes).filter(k => !a.attributes[k]);
  if (addedAttrs.length) bump('compatible', `attributes added: ${addedAttrs.join(', ')}`);
  if (a.pull && !b.pull) bump('approval', 'pull removed — the source can no longer reconcile (push only: no verifiable resync)');
  if (!a.pull && b.pull) bump('compatible', 'pull added — the source can reconcile');
  if (a.push && !b.push) bump('approval', 'push removed — existing webhook secrets stop working');
  if (!a.push && b.push) bump('compatible', 'push added');
  if (a.cursor_version !== b.cursor_version) bump('compatible', `cursor_version ${a.cursor_version} → ${b.cursor_version}: each source resyncs from its last order key (bounded · resumable)`);
  if (b.changes_migration && b.changes_migration !== a.changes_migration) bump('approval', `the package declares a meaning change: ${b.changes_migration.slice(0, 300)}`);
  return out;
}
export async function changesDiffWithConsumers(sql: SqlLike, provider: string, prev: ManifestChanges | undefined, next: ManifestChanges | undefined): Promise<ChangesDiff> {
  const d = diffChanges(prev, next);
  if (!prev) return d;
  const rows = await sql<Array<{ org_id: string; source_key: string; urgent_rule: { attribute: string; values: string[] } | null; binding_state: string; status: string }>>`
    SELECT org_id, source_key, urgent_rule, binding_state, status FROM external_sources WHERE provider = ${provider} AND status <> 'removed'`;
  for (const r of rows) {
    if (r.binding_state === 'confirmed') d.consumers.push(`${r.org_id}/${r.source_key}: confirmed binding`);
    const u = r.urgent_rule;
    if (u && next) {
      const a = next.attributes[u.attribute];
      const missing = !a || !('enum' in a) ? u.values : u.values.filter(v => !a.enum.includes(v));
      if (missing.length) {
        d.consumers.push(`${r.org_id}/${r.source_key}: urgent rule uses ${u.attribute} ∈ {${missing.join(', ')}} which the new version removes`);
        if (rank.approval > rank[d.class]) d.class = 'approval';
        d.notes.push(`[approval] an organization's urgent rule on ${r.source_key} uses values the new version removes`);
      }
    }
  }
  if (!next && rows.length && rank.approval > rank[d.class]) d.class = 'approval';
  return d;
}
