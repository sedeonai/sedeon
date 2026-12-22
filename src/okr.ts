import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { getConnector, observe, observationHealth, connectorFreshnessMs, connectorEvidenceCandidate, connectorVersion, connectorCapability, evidenceCeiling, failedIndependenceAxes, builtinConnectorKinds, type ObservationStatus, type Provenance, type EvidenceGrade } from './connectors.ts';
import { believe } from './memory.ts';
import { audit as auditLog } from './perms.ts';   // this file has a local variable audit (the KR audit result), so it is imported as auditLog
import { probeWindow, clipWithMarker, type ListWindow } from './list-window.ts';
import { assertUnsealed } from './seal.ts';
import { switchOn } from './switches.ts';

export type KRDirection = 'increase' | 'decrease' | 'maintain';
export type KRStatus = 'metric_backed' | 'unresolved';

export interface RegisterMetricOpts {
  org_id?: string;
  name: string;
  unit?: string;
  description?: string;
  proposed_by?: string;
  origin?: PackOrigin;
  ts?: number;
}
export interface PackOrigin { package_id: string; version: string; item_id: string; install_id: string; content_sha256: string; application_id: string }

export type MetricStatus = 'proposed' | 'active' | 'deprecated' | 'rejected';   // change together with metrics_status_check in the schema · rejected is a rejection before adoption, deprecated a retirement after adoption

interface MetricDefSnapshot {
  name: string; unit: string | null; description: string | null;
  source_kind: string | null; source_config: Record<string, unknown> | null; status: MetricStatus;
}

function metricGateOn(): boolean {
  return switchOn('SEDEON_METRIC_GATE');
}

async function createMetricAnchor(sql: DB, org: string, name: string, ts: number, origin?: PackOrigin): Promise<string> {
  const id = ulid(ts);
  await sql`
    INSERT INTO memories
      (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, confidence,
       topic_summary, compiled_truth, content_hash, source_event_ids, storage_tier,
       feedback_weight, importance_weight, created_at, valid_at, invalid_at, last_accessed, meta_json)
    VALUES
      (${id}, ${org}, ${org}, ${'agent:okr'}, 'semantic', 'persona', 'fact', NULL, NULL,
       ${'Metric anchor: ' + name}, NULL, ${id}, ${sql.json([] as never)}, 'db_only',
       0.5, 0.5, ${ts}, ${ts}, NULL, ${ts},
       ${sql.json({ okr: { layer: 'metric_anchor', metric_name: name, ...(origin ? { origin } : {}) } } as never)})
  `;
  return id;
}

async function writeMetricDefBelief(
  sql: DB, org: string, anchor_id: string, snap: MetricDefSnapshot,
  changed_by: string | null, change_kind: 'create' | 'update' | 'ratify' | 'deprecate', ts: number,
  prior_reject_reason: string | null = null, origin: PackOrigin | null = null,
): Promise<string> {
  return believe(sql, {
    user_id: org, org_id: org, holder: org, parent_id: anchor_id,
    agent_id: changed_by ?? 'agent:okr', belief_kind: 'OKR_MEASUREMENT',
    content: snap.description ? `${snap.name} — ${snap.description}` : snap.name,
    confidence: 0.7,
    meta: {
      okr: {
        layer: 'metric', unit: snap.unit, description: snap.description,
        source_kind: snap.source_kind, source_config: snap.source_config, status: snap.status,
        change_kind, changed_by: changed_by ?? null,
        ...(prior_reject_reason ? { prior_reject_reason } : {}),
        ...(origin ? { origin } : {}),
      },
    },
    ts,
  });
}
async function anchorOrigin(sql: DB, anchor_id: string | null): Promise<PackOrigin | null> {
  if (!anchor_id) return null;
  const [r] = await sql<Array<{ origin: PackOrigin | null }>>`SELECT meta_json->'okr'->'origin' AS origin FROM memories WHERE id = ${anchor_id}`;
  return r?.origin ?? null;
}
/** The definition of a metric awaiting a pack decision changes only through the founder's edit — if a resident overwrites it under the same name, what the founder ratifies as a pack item becomes the resident's definition. */
async function packPendingMetric(sql: DB, metric_id: string): Promise<boolean> {
  const [r] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pack_application_items i JOIN metrics m ON m.id = i.target_id
     WHERE i.target_kind = 'metric' AND i.target_id = ${metric_id} AND m.status = 'proposed'`;
  return (r?.n ?? 0) > 0;
}
/** The decision on a pack-item metric is recorded only by this audit — do not write to pack_decisions again (the status, the rejecter, the def belief and the audit already are that fact). */
async function auditPackMetricDecision(sql: DB, metric_id: string, actor: string, decision: 'ratify' | 'reject' | 'deprecate' | 'modify', ts: number, extra: Record<string, unknown> = {}): Promise<void> {
  const items = await sql<Array<{ application_id: string; item_id: string; item_hash: string; org_id: string }>>`
    SELECT application_id, item_id, item_hash, org_id FROM pack_application_items WHERE target_kind = 'metric' AND target_id = ${metric_id}`;
  for (const it of items) {
    await auditLog(sql, { actor, op: 'PACK_ITEM_DECIDED', target_kind: 'pack_application', target_id: it.application_id, org_id: it.org_id, ts,
      meta: { layer: 'metric', item_id: it.item_id, item_hash: it.item_hash, metric_id, decision, decided_via: actor.startsWith('system:') ? 'fixture' : 'product', ...extra } });
  }
}

/** Idempotent on (org_id, name): re-registering the same name updates unit/description only — id, value and status stay. */
export async function registerMetric(sql: DB, opts: RegisterMetricOpts): Promise<string> {
  if (!opts.name?.trim()) throw new Error('registerMetric: name required');
  const ts = opts.ts ?? now();
  const org = opts.org_id ?? null;
  const existing = await sql<Array<{ id: string; status: MetricStatus; def_anchor_id: string | null;
    source_kind: string | null; source_config: Record<string, unknown> | null }>>`
    SELECT id, status, def_anchor_id, source_kind, source_config FROM metrics
     WHERE name = ${opts.name} AND ${org === null ? sql`org_id IS NULL` : sql`org_id = ${org}`}
     LIMIT 1
  `;
  if (existing.length > 0) {
    const cur = existing[0]!;
    if (await packPendingMetric(sql, cur.id)) {
      throw new Error(`registerMetric: '${opts.name}' is a pack item awaiting the founder's decision — its definition changes only through the founder's modify, `
        + 'not by re-registering or re-proposing the same name');
    }
    let def_belief_id: string | null = null;
    if (org !== null) {
      const anchor = cur.def_anchor_id ?? await createMetricAnchor(sql, org, opts.name, ts);
      def_belief_id = await writeMetricDefBelief(sql, org, anchor, {
        name: opts.name, unit: opts.unit ?? null, description: opts.description ?? null,
        source_kind: cur.source_kind, source_config: cur.source_config, status: cur.status,
      }, opts.proposed_by ?? null, 'update', ts, null, await anchorOrigin(sql, anchor));
      await sql`UPDATE metrics SET unit = ${opts.unit ?? null}, description = ${opts.description ?? null},
                  def_belief_id = ${def_belief_id}, def_anchor_id = ${anchor}, updated_at = ${ts} WHERE id = ${cur.id}`;
    } else {
      await sql`UPDATE metrics SET unit = ${opts.unit ?? null}, description = ${opts.description ?? null}, updated_at = ${ts} WHERE id = ${cur.id}`;
    }
    return cur.id;
  }
  const id = ulid(ts);
  const status: MetricStatus = metricGateOn() ? 'proposed' : 'active';
  let anchor_id: string | null = null, def_belief_id: string | null = null;
  if (org !== null) {
    anchor_id = await createMetricAnchor(sql, org, opts.name, ts, opts.origin);
    def_belief_id = await writeMetricDefBelief(sql, org, anchor_id, {
      name: opts.name, unit: opts.unit ?? null, description: opts.description ?? null,
      source_kind: null, source_config: null, status,
    }, opts.proposed_by ?? null, 'create', ts, null, opts.origin ?? null);
  }
  await sql`
    INSERT INTO metrics (id, org_id, name, unit, description, current_value, observed_at, updated_by, status, def_belief_id, def_anchor_id, proposed_by, created_at, updated_at)
    VALUES (${id}, ${org}, ${opts.name}, ${opts.unit ?? null}, ${opts.description ?? null}, NULL, NULL, NULL, ${status}, ${def_belief_id}, ${anchor_id}, ${opts.proposed_by ?? null}, ${ts}, ${ts})
  `;
  return id;
}

export async function proposeMetric(sql: DB, opts: RegisterMetricOpts): Promise<string> {
  const ts = opts.ts ?? now();
  const org = opts.org_id ?? null;
  if (!opts.name?.trim()) return registerMetric(sql, opts);   // 'name required' is reported by registerMetric
  const [p] = await sql<Array<{ id: string; status: MetricStatus; reject_reason: string | null; unit: string | null; description: string | null }>>`
    SELECT id, status, reject_reason, unit, description FROM metrics
     WHERE name = ${opts.name} AND ${org === null ? sql`org_id IS NULL` : sql`org_id = ${org}`} LIMIT 1`;
  if (p?.status === 'deprecated') {
    throw new MetricProposeRefused('deprecated', `proposeMetric: '${opts.name}' is deprecated — reviving a retired measure is a deliberate decision, `
      + 'not a side effect of re-proposing the same name. Propose it under a new name, or have the Authority un-deprecate it.');
  }
  // Reject active too — if a proposal capability alone could demote a measurer the Authority ratified, observation (only active is measured) and the measurement of the KRs above it would break.
  if (p?.status === 'active') {
    throw new MetricProposeRefused('active', `proposeMetric: '${opts.name}' is already an active measuring instrument — re-proposing the same name `
      + 'would demote it and overwrite its definition. Propose a different definition under a new name; to retire this one, ask the Authority to deprecate it.');
  }
  if (!p) {
    // With the gate off, registerMetric makes it active — send back to proposed only the row just created (same created_at), so an active row another path made in between is not demoted.
    const id = await registerMetric(sql, { ...opts, ts });
    await sql`UPDATE metrics SET status = 'proposed', updated_at = ${ts} WHERE id = ${id} AND status = 'active' AND created_at = ${ts}`;
    await syncMetricDefBelief(sql, id, opts.proposed_by ?? null, 'create', ts, null);
    return id;
  }
  if (await packPendingMetric(sql, p.id)) {
    throw new MetricProposeRefused('pack_pending', `proposeMetric: '${opts.name}' is a pack item awaiting the founder's decision — its definition changes only through `
      + "the founder's modify, not by re-proposing the same name");
  }
  await PROPOSE_HOOK?.();
  // Change only if it is still as originally seen (CAS) — do not overwrite a row ratified or edited in between. The rejection reason being cleared is kept in the def belief.
  const res = await sql`
    UPDATE metrics SET unit = ${opts.unit ?? null}, description = ${opts.description ?? null}, status = 'proposed', updated_at = ${ts},
                       reject_reason = NULL, rejected_at = NULL, rejected_by = NULL
     WHERE id = ${p.id} AND status = ${p.status}
       AND unit IS NOT DISTINCT FROM ${p.unit} AND description IS NOT DISTINCT FROM ${p.description}`;
  if (res.count === 0) {
    throw new MetricProposeRefused('changed', `proposeMetric: '${opts.name}' changed while proposing (decided or edited meanwhile) — read it again before proposing`);
  }
  await syncMetricDefBelief(sql, p.id, opts.proposed_by ?? null, 'create', ts, p.reject_reason);
  return p.id;
}

/** REST turns this refusal into a 409 with the reason — converted to a plain Error it would go out as a 500 and lose the reason. */
export class MetricProposeRefused extends Error {
  readonly reason: 'deprecated' | 'active' | 'pack_pending' | 'changed';
  constructor(reason: MetricProposeRefused['reason'], message: string) { super(message); this.name = 'MetricProposeRefused'; this.reason = reason; }
}
/** Test only — slips another decision in after the state is read and before the conditional UPDATE, to create a race. null on product paths. */
let PROPOSE_HOOK: (() => Promise<void>) | null = null;
export function setProposeHookForTest(h: (() => Promise<void>) | null): void { assertUnsealed('setProposeHookForTest'); PROPOSE_HOOK = h; }

async function syncMetricDefBelief(sql: DB, metric_id: string, changed_by: string | null,
  change_kind: 'create' | 'update' | 'ratify' | 'deprecate', ts: number,
  prior_reject_reason: string | null = null): Promise<void> {
  const rows = await sql<Array<{ org_id: string | null; name: string; unit: string | null; description: string | null;
    source_kind: string | null; source_config: Record<string, unknown> | null; status: MetricStatus; def_anchor_id: string | null }>>`
    SELECT org_id, name, unit, description, source_kind, source_config, status, def_anchor_id FROM metrics WHERE id = ${metric_id} LIMIT 1`;
  const m = rows[0];
  if (!m || m.org_id === null) return;
  const anchor = m.def_anchor_id ?? await createMetricAnchor(sql, m.org_id, m.name, ts);
  const bid = await writeMetricDefBelief(sql, m.org_id, anchor, {
    name: m.name, unit: m.unit, description: m.description, source_kind: m.source_kind,
    source_config: m.source_config, status: m.status,
  }, changed_by, change_kind, ts, prior_reject_reason, await anchorOrigin(sql, anchor));
  await sql`UPDATE metrics SET def_belief_id = ${bid}, def_anchor_id = ${anchor} WHERE id = ${metric_id}`;
}

export interface SetMetricValueOpts {
  org_id?: string;
  name?: string;
  metric_id?: string;
  value: number;
  updated_by?: string;
  ts?: number;
  drift?: number | null;
  connector_version?: string | null;
  /** The install version of the code that produced the value — an install row id or 'builtin'; NULL means the source is unknown. */
  extension_install_id?: string | null;
}

/** There is deliberately no surface (REST · MCP · CLI) where a human enters values — the source of a value is its evidence grade. If reopened, block it with an explicit capability gate, not by the absence of an exposure. */
export async function setMetricValue(sql: DB, opts: SetMetricValueOpts): Promise<boolean> {
  const ts = opts.ts ?? now();
  let id = opts.metric_id ?? null;
  if (!id) {
    if (!opts.name) throw new Error('setMetricValue: name or metric_id required');
    const org = opts.org_id ?? null;
    const rows = await sql<Array<{ id: string }>>`
      SELECT id FROM metrics
       WHERE name = ${opts.name} AND ${org === null ? sql`org_id IS NULL` : sql`org_id = ${org}`}
       LIMIT 1
    `;
    if (rows.length === 0) return false;
    id = rows[0]!.id;
  }
  const res = await sql`
    UPDATE metrics
       SET current_value = ${opts.value}, observed_at = ${ts}, updated_by = ${opts.updated_by ?? null}, updated_at = ${ts}
     WHERE id = ${id}
  `;
  if (res.count === 0) return false;
  // metric_observations is append-only history — org_id is pulled from the metric row so the two cannot disagree.
  await sql`
    INSERT INTO metric_observations (id, metric_id, org_id, value, observed_at, source, status, drift, connector_version, extension_install_id)
    SELECT ${ulid(ts)}, ${id}, org_id, ${opts.value}, ${ts}, ${opts.updated_by ?? null}, 'observed', ${opts.drift ?? null}, ${opts.connector_version ?? null}, ${opts.extension_install_id ?? null}
      FROM metrics WHERE id = ${id}
  `;
  return true;
}

/** A failed observation is kept as a row with value NULL (distinct from 0) and current_value stays as is (the last value is kept as stale). The install version is kept too — so the failure does not vanish for consumers that filter by version. */
async function recordNotObserved(sql: DB, metric_id: string, ts: number, source: string | null, extension_install_id: string | null = null): Promise<void> {
  await sql`
    INSERT INTO metric_observations (id, metric_id, org_id, value, observed_at, source, status, drift, extension_install_id)
    SELECT ${ulid(ts)}, ${metric_id}, org_id, NULL, ${ts}, ${source}, 'not_observed', NULL, ${extension_install_id}
      FROM metrics WHERE id = ${metric_id}
  `;
}

export interface Metric {
  id: string; org_id: string | null; name: string; unit: string | null;
  description: string | null; current_value: number | null; observed_at: number | null;
  updated_by: string | null; status: MetricStatus;
  source_kind: string | null; source_class: SourceClass | null; evidence_grade: EvidenceGrade | null;
  evidence_ceiling: EvidenceGrade | null;
  reject_reason?: string;
  rejected_by?: string | null; rejected_at?: number | null;
  proposed_by: string | null;
  /** Source grade does not replace ratification — a community publisher (origin_basis 'publisher_claimed') is an unverified claim. */
  pack?: { package_id: string; version: string; item_id: string; origin_tier: string; origin_basis: string };
}

/** The resident view leaves out a pack's new metrics before the founder ratifies them (proposed · rejected) — pack text enters resident context, an injection surface. The default is resident so a forgotten call site does not leak. */
export type MetricView = 'resident' | 'authority';

export async function listMetrics(sql: DB, org_id: string, opts: { view?: MetricView } = {}): Promise<Metric[]> {
  const resident = (opts.view ?? 'resident') === 'resident';
  const rows = await sql<Array<{ id: string; org_id: string | null; name: string; unit: string | null; description: string | null; current_value: number | null; observed_at: string | null; updated_by: string | null; status: MetricStatus; source_kind: string | null; source_class: SourceClass | null; evidence_grade: EvidenceGrade | null; evidence_ceiling: EvidenceGrade | null; reject_reason: string | null; rejected_by: string | null; rejected_at: string | number | null; proposed_by: string | null;
    pack_package_id: string | null; pack_version: string | null; pack_item_id: string | null; pack_origin_tier: string | null; pack_origin_basis: string | null }>>`
    SELECT m.id, m.org_id, m.name, m.unit, m.description, m.current_value, m.observed_at, m.updated_by, m.status,
           m.source_kind, m.source_class, m.evidence_grade, m.evidence_ceiling, m.reject_reason, m.rejected_by, m.rejected_at, m.proposed_by,
           p.package_id AS pack_package_id, p.version AS pack_version, p.item_id AS pack_item_id, p.origin_tier AS pack_origin_tier, p.origin_basis AS pack_origin_basis
      FROM metrics m
      LEFT JOIN LATERAL (
        SELECT e.package_id, e.version, i.item_id, e.origin_tier, e.origin_basis
          FROM pack_application_items i
          JOIN pack_applications a ON a.id = i.application_id
          JOIN extension_installs e ON e.id = a.install_id
         WHERE i.target_kind = 'metric' AND i.target_id = m.id AND i.classified_as = 'new'
         ORDER BY i.created_at, i.id LIMIT 1) p ON TRUE
     WHERE m.org_id = ${org_id}
       ${resident ? sql`AND NOT (p.package_id IS NOT NULL AND m.status IN ('proposed', 'rejected'))` : sql``}
     ORDER BY m.name
  `;
  return rows.map(r => ({
    id: r.id, org_id: r.org_id, name: r.name, unit: r.unit, description: r.description,
    current_value: r.current_value == null ? null : Number(r.current_value),
    observed_at: r.observed_at == null ? null : Number(r.observed_at),
    updated_by: r.updated_by, status: r.status,
    source_kind: r.source_kind, source_class: r.source_class, evidence_grade: r.evidence_grade,
    evidence_ceiling: r.evidence_ceiling,
    rejected_by: r.rejected_by, rejected_at: r.rejected_at == null ? null : Number(r.rejected_at),
    proposed_by: r.proposed_by,
    ...(r.reject_reason ? { reject_reason: r.reject_reason } : {}),
    ...(r.pack_package_id ? { pack: { package_id: r.pack_package_id, version: r.pack_version!, item_id: r.pack_item_id!, origin_tier: r.pack_origin_tier!, origin_basis: r.pack_origin_basis! } } : {}),
  }));
}

/** Capabilities are checked by the calling surface — the lifecycle functions in this file only record the actor. */
export async function ratifyMetric(sql: DB, metric_id: string, actor: string, opts: { ts?: number } = {}): Promise<boolean> {
  const ts = opts.ts ?? now();
  const res = await sql`UPDATE metrics SET status = 'active', updated_at = ${ts} WHERE id = ${metric_id} AND status = 'proposed'`;
  if (res.count === 0) return false;
  await syncMetricDefBelief(sql, metric_id, actor, 'ratify', ts);
  await auditPackMetricDecision(sql, metric_id, actor, 'ratify', ts);
  return true;
}

/** Change only while still proposed and the definition is as originally seen (CAS) — so the content of a row ratified in between, or another edit, is not overwritten. The status stays and ratification is done separately. */
export async function modifyProposedMetric(
  sql: DB, metric_id: string, actor: string,
  opts: { before: { unit: string | null; description: string | null }; after: { unit: string | null; description: string | null }; reason: string; ts?: number },
): Promise<boolean> {
  if (!opts.reason?.trim()) throw new Error('modifyProposedMetric: reason required — what was changed and why is what the decision says');
  const ts = opts.ts ?? now();
  const res = await sql`
    UPDATE metrics SET unit = ${opts.after.unit}, description = ${opts.after.description}, updated_at = ${ts}
     WHERE id = ${metric_id} AND status = 'proposed'
       AND unit IS NOT DISTINCT FROM ${opts.before.unit} AND description IS NOT DISTINCT FROM ${opts.before.description}`;
  if (res.count === 0) return false;
  await syncMetricDefBelief(sql, metric_id, actor, 'update', ts);
  await auditPackMetricDecision(sql, metric_id, actor, 'modify', ts, { before: opts.before, after: opts.after, reason: opts.reason.trim() });
  return true;
}

export async function rejectMetric(
  sql: DB, metric_id: string, actor: string, opts: { reason: string; ts?: number; force?: boolean },
): Promise<boolean | { blocked: true; krs: Array<{ id: string; objective_ref: string; description: string }> }> {
  if (!opts.reason?.trim()) throw new Error('rejectMetric: reason required — sent back without a reason, the proposer does not know what to fix');
  const ts = opts.ts ?? now();
  if (!opts.force) {
    const krs = await sql<Array<{ id: string; objective_ref: string; description: string }>>`
      SELECT id, objective_ref, description FROM key_results
       WHERE metric_id = ${metric_id} AND review_status = 'active'`;
    if (krs.length > 0) return { blocked: true, krs };
  }
  const rows = await sql`
    UPDATE metrics SET status = 'rejected', reject_reason = ${opts.reason.trim()},
           rejected_at = ${ts}, rejected_by = ${actor}, updated_at = ${ts}
     WHERE id = ${metric_id} AND status = 'proposed' RETURNING id`;
  if (rows.length > 0) await auditPackMetricDecision(sql, metric_id, actor, 'reject', ts, { reason: opts.reason.trim() });
  return rows.length > 0;
}

export async function retireKR(
  sql: DB, kr_id: string, actor: string, opts: { reason: string; superseded_by?: string; ts?: number },
): Promise<boolean> {
  if (!opts.reason?.trim()) throw new Error('retireKR: reason required — why it is retired is what the record says');
  const ts = opts.ts ?? now();
  const rows = await sql`
    UPDATE key_results SET review_status = 'retired', retire_reason = ${opts.reason.trim()},
           retired_at = ${ts}, retired_by = ${actor}, superseded_by = ${opts.superseded_by ?? null}, updated_at = ${ts}
     WHERE id = ${kr_id} AND review_status = 'active' RETURNING id`;
  return rows.length > 0;
}

export async function deprecateMetric(
  sql: DB, metric_id: string, actor: string,
  opts: { ts?: number; force?: boolean } = {},
): Promise<boolean | { blocked: true; krs: Array<{ id: string; objective_ref: string; description: string }> }> {
  const ts = opts.ts ?? now();
  // If an active KR is linked, the default is to block and give the list (pass force to go ahead) — a KR on a deprecated metric quietly stops being measured.
  // Deprecation is kept only as a status; the row is not deleted.
  if (!opts.force) {
    const krs = await sql<Array<{ id: string; objective_ref: string; description: string }>>`
      SELECT id, objective_ref, description FROM key_results
       WHERE metric_id = ${metric_id} AND review_status = 'active'`;
    if (krs.length > 0) return { blocked: true, krs };
  }
  const res = await sql`UPDATE metrics SET status = 'deprecated', updated_at = ${ts} WHERE id = ${metric_id} AND status <> 'deprecated'`;
  if (res.count === 0) return false;
  await syncMetricDefBelief(sql, metric_id, actor, 'deprecate', ts);
  await auditPackMetricDecision(sql, metric_id, actor, 'deprecate', ts);
  return true;
}

export interface MetricDefRevision {
  belief_id: string; name: string; unit: string | null; description: string | null;
  source_kind: string | null; status: string; change_kind: string | null; changed_by: string | null;
  valid_at: number; invalid_at: number | null;
}

export async function getMetricDefHistory(sql: DB, metric_id: string): Promise<MetricDefRevision[]> {
  const m = await sql<Array<{ def_anchor_id: string | null }>>`SELECT def_anchor_id FROM metrics WHERE id = ${metric_id} LIMIT 1`;
  if (m.length === 0 || !m[0]!.def_anchor_id) return [];
  const rows = await sql<Array<{ id: string; topic_summary: string; meta_json: { okr?: Record<string, unknown> } | null; valid_at: string; invalid_at: string | null }>>`
    SELECT id, topic_summary, meta_json, valid_at, invalid_at FROM memories
     WHERE parent_id = ${m[0]!.def_anchor_id} AND kind = 'belief' ORDER BY valid_at ASC, created_at ASC, id ASC`;
  return rows.map(r => {
    const okr = (r.meta_json?.okr ?? {}) as Record<string, unknown>;
    return {
      belief_id: r.id, name: r.topic_summary,
      unit: (okr['unit'] as string | null) ?? null, description: (okr['description'] as string | null) ?? null,
      source_kind: (okr['source_kind'] as string | null) ?? null, status: (okr['status'] as string) ?? '',
      change_kind: (okr['change_kind'] as string | null) ?? null, changed_by: (okr['changed_by'] as string | null) ?? null,
      valid_at: Number(r.valid_at), invalid_at: r.invalid_at == null ? null : Number(r.invalid_at),
    };
  });
}

export type SourceClass = Provenance;
export type { EvidenceGrade };

const GRADE_ORDER: Record<EvidenceGrade, number> = { weak: 0, medium: 1, strong: 2 };
/** Grade comparison uses this one function — the ceiling gate and the downgrade must see the same order. */
export const gradeExceeds = (a: EvidenceGrade, b: EvidenceGrade): boolean => GRADE_ORDER[a] > GRADE_ORDER[b];

// source_class · ceiling are facts from the code's capability table, so they are always overwritten — called at bind and at every refresh so the stored values follow the table (no SQL backfill).
// evidence_grade is filled from the ceiling when empty; if present it is kept, but lowered when it exceeds the ceiling — so committed eligibility does not quietly remain after the cap is lowered.
export async function syncEvidenceClassification(
  sql: DB, metric_id: string, source_kind: string | null, source_config: Record<string, unknown> | null,
): Promise<void> {
  if (!source_kind) return;
  const cap = connectorCapability(source_kind, source_config);
  const ceiling = evidenceCeiling(cap);
  const [cur] = await sql<Array<{ evidence_grade: EvidenceGrade | null }>>`
    SELECT evidence_grade FROM metrics WHERE id = ${metric_id}`;
  const grade = cur?.evidence_grade == null || gradeExceeds(cur.evidence_grade, ceiling) ? ceiling : cur.evidence_grade;
  await sql`
    UPDATE metrics SET source_class = ${cap?.provenance ?? null}, evidence_ceiling = ${ceiling},
                       evidence_grade = ${grade}
     WHERE id = ${metric_id}`;
}

export interface BindMetricSourceOpts {
  org_id?: string;
  name?: string;
  metric_id?: string;
  source_kind: string;
  source_config?: Record<string, unknown>;
  changed_by?: string;
  ts?: number;
}

export async function bindMetricSource(sql: DB, opts: BindMetricSourceOpts): Promise<boolean> {
  if (!opts.source_kind?.trim()) throw new Error('bindMetricSource: source_kind required');
  // Check with the built-in registry and the DB (enabled install packages), not the connectors loaded in this process — the result must be the same in a process that loads no installed connectors (the CLI).
  if (!builtinConnectorKinds().has(opts.source_kind)) {
    const [pkg] = await sql<Array<{ kind: string }>>`SELECT kind FROM connector_packages WHERE kind = ${opts.source_kind} AND enabled = TRUE`;
    if (!pkg) throw new Error(`bindMetricSource: unknown connector '${opts.source_kind}'`);
  }
  const ts = opts.ts ?? now();
  let id = opts.metric_id ?? null;
  if (!id) {
    if (!opts.name) throw new Error('bindMetricSource: name or metric_id required');
    const org = opts.org_id ?? null;
    const rows = await sql<Array<{ id: string }>>`
      SELECT id FROM metrics
       WHERE name = ${opts.name} AND ${org === null ? sql`org_id IS NULL` : sql`org_id = ${org}`}
       LIMIT 1
    `;
    if (rows.length === 0) return false;
    id = rows[0]!.id;
  }
  // Only the evidence candidates of built-in connectors are fixed into the contract — an installed connector's evidence() is the package's own claim, so review decides.
  // An existing value (decided by review) is not overwritten by coalesce.
  const ev = builtinConnectorKinds().has(opts.source_kind) ? connectorEvidenceCandidate(opts.source_kind, opts.source_config ?? null) : null;
  const res = await sql`
    UPDATE metrics
       SET source_kind = ${opts.source_kind}, source_config = ${sql.json((opts.source_config ?? {}) as never)},
           producer_kind = coalesce(producer_kind, ${ev?.producer_kind ?? null}),
           verifier_kind = coalesce(verifier_kind, ${ev?.verifier_kind ?? null}),
           evidence_rationale = coalesce(evidence_rationale, ${ev?.rationale ?? null}),
           evidence_confidence = coalesce(evidence_confidence, ${ev ? 0.7 : null}),
           updated_at = ${ts}
     WHERE id = ${id}
  `;
  if (res.count === 0) return false;
  await syncEvidenceClassification(sql, id, opts.source_kind, opts.source_config ?? null);
  // Changing the observation source is a change of the measurement definition too, so it goes into the definition history.
  await syncMetricDefBelief(sql, id, opts.changed_by ?? null, 'update', ts);
  return true;
}

interface SourceBoundMetric {
  id: string; org_id: string | null; source_kind: string; source_config: Record<string, unknown>;
  current_value?: number | null;
}

// connector_unavailable = this process did not load that connector — no attempt was made, so no observation record is kept.
// If the installed observation source a metric is bound to cannot run now (disabled · load refused · version changed, etc.), it is recorded as an observation failure (not_observed) — so observation health does not look fine.
export type RefreshState = 'observed' | 'not_observed' | 'connector_unavailable';

export async function refreshMetric(sql: DB, m: SourceBoundMetric, ts?: number): Promise<number | null> {
  return (await refreshMetricDetailed(sql, m, ts)).value;
}

export async function refreshMetricDetailed(sql: DB, m: SourceBoundMetric, ts?: number): Promise<{ value: number | null; state: RefreshState }> {
  const tNow = ts ?? now();
  const { connectorAvailability } = await import('./connector-loader.ts');
  const avail = await connectorAvailability(sql, m.source_kind);
  if (avail.state === 'not_loaded_here') return { value: null, state: 'connector_unavailable' };
  if (avail.state === 'off') {
    await recordNotObserved(sql, m.id, tNow, `source:${m.source_kind}`, avail.install_id);
    return { value: null, state: 'not_observed' };
  }
  const conn = getConnector(m.source_kind);
  if (!conn) return { value: null, state: 'connector_unavailable' };
  const ob = await observe(conn, sql, { org_id: m.org_id ?? '', config: m.source_config ?? {}, nowTs: tNow }, {
    provenance: `source:${m.source_kind}`,
    prevValue: m.current_value ?? null,
    key: m.id,
  });
  if (ob.status === 'not_observed') {
    await recordNotObserved(sql, m.id, tNow, `source:${m.source_kind}`, avail.extension_install_id);
    return { value: null, state: 'not_observed' };
  }
  await setMetricValue(sql, { metric_id: m.id, value: ob.value as number, updated_by: `source:${m.source_kind}`, ts: tNow, drift: ob.drift,
    connector_version: avail.version ?? connectorVersion(m.source_kind), extension_install_id: avail.extension_install_id });
  return { value: ob.value, state: 'observed' };
}

export interface RefreshResult { name: string; metric_id: string; value: number | null; state: RefreshState }

export async function refreshOrgMetrics(sql: DB, org_id: string, ts?: number): Promise<RefreshResult[]> {
  const rows = await sql<Array<{ id: string; name: string; org_id: string | null; source_kind: string | null; source_config: Record<string, unknown> | null; current_value: number | null }>>`
    SELECT id, name, org_id, source_kind, source_config, current_value
      -- only active is measured — ratification means it is accepted as a measurer, so proposed is not yet measured and deprecated no longer is.
      FROM metrics WHERE org_id = ${org_id} AND source_kind IS NOT NULL AND status = 'active'
  `;
  const out: RefreshResult[] = [];
  for (const r of rows) {
    await syncEvidenceClassification(sql, r.id, r.source_kind, r.source_config ?? null);
    const { value, state } = await refreshMetricDetailed(sql, {
      id: r.id, org_id: r.org_id, source_kind: r.source_kind!, source_config: r.source_config ?? {},
      current_value: r.current_value,
    }, ts);
    out.push({ name: r.name, metric_id: r.id, value, state });
  }
  return out;
}

export interface MetricObservation { value: number; observed_at: number; source: string | null; drift?: number | null }

type ObsRow = { value: number; observed_at: string; source: string | null; drift: number | null };
const toObs = (r: ObsRow): MetricObservation => ({ value: Number(r.value), observed_at: Number(r.observed_at), source: r.source, drift: r.drift == null ? null : Number(r.drift) });

/** Value history — the newest limit observed rows, returned oldest→newest. */
export async function getMetricHistory(sql: DB, metric_id: string, limit = 100): Promise<MetricObservation[]> {
  return (await getMetricHistoryWindow(sql, metric_id, limit)).rows;
}

export async function getMetricHistoryWindow(sql: DB, metric_id: string, limit = 100): Promise<{ rows: MetricObservation[]; window: ListWindow }> {
  const rows = await sql<ObsRow[]>`
    SELECT value, observed_at, source, drift FROM metric_observations
     WHERE metric_id = ${metric_id} AND status = 'observed'
     ORDER BY observed_at DESC, id DESC LIMIT ${limit + 1}
  `;
  const { rows: newest, window } = probeWindow(rows.map(toObs), limit, `newest ${limit}, oldest first`);
  return { rows: newest.reverse(), window };
}

/** includeLatest also attaches the most recent observation — auditKR tells timed judgement (timed) by whether obs is empty, so with even one observation it must not be empty. */
export async function getMetricValuesAt(
  sql: DB, metric_id: string, timestamps: number[], opts: { includeLatest?: boolean } = {},
): Promise<MetricObservation[]> {
  const byId = new Map<string, MetricObservation & { id: string }>();
  const take = (rows: Array<ObsRow & { id: string }>) => { for (const r of rows) byId.set(r.id, { ...toObs(r), id: r.id }); };
  for (const ts of [...new Set(timestamps)]) {
    take(await sql<Array<ObsRow & { id: string }>>`
      SELECT id, value, observed_at, source, drift FROM metric_observations
       WHERE metric_id = ${metric_id} AND status = 'observed' AND observed_at <= ${ts}
       ORDER BY observed_at DESC, id DESC LIMIT 1`);
  }
  if (opts.includeLatest) {
    take(await sql<Array<ObsRow & { id: string }>>`
      SELECT id, value, observed_at, source, drift FROM metric_observations
       WHERE metric_id = ${metric_id} AND status = 'observed'
       ORDER BY observed_at DESC, id DESC LIMIT 1`);
  }
  return [...byId.values()]
    .sort((a, b) => a.observed_at - b.observed_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(({ id, ...o }) => { void id; return o; });
}

export interface LatestObservation {
  value: number | null; status: ObservationStatus; observed_at: number; drift: number | null; source: string | null;
}

/** Includes not_observed too — if the latest refresh failed, it is the input that shows current_value is stale. */
export async function getLatestObservation(sql: DB, metric_id: string): Promise<LatestObservation | null> {
  const rows = await sql<Array<{ value: number | null; status: ObservationStatus; observed_at: string; drift: number | null; source: string | null }>>`
    SELECT value, status, observed_at, drift, source FROM metric_observations
     WHERE metric_id = ${metric_id} ORDER BY observed_at DESC, id DESC LIMIT 1
  `;
  const r = rows[0];
  if (!r) return null;
  return { value: r.value == null ? null : Number(r.value), status: r.status, observed_at: Number(r.observed_at), drift: r.drift == null ? null : Number(r.drift), source: r.source };
}

export interface DefineKROpts {
  org_id?: string;
  objective_ref: string;
  description: string;
  metric?: string;
  metric_id?: string;
  target?: number;
  direction?: KRDirection;
  baseline?: number;
  deadline?: string;
  kr_type?: KRType;
  proposed_by?: string;
  as_proposal?: boolean;
  supersedes?: string;
  supersede_reason?: string;
  /** The proposer's declaration (counted separately from the OS's template_match) — 'none' is an explicit non-use, omission is undeclared. */
  template?: { install_id: string; template_id: string; use: 'used' | 'modified' } | { use: 'none' };
  ts?: number;
}

interface KRDefSnapshot {
  description: string; target: number | null; direction: KRDirection;
  baseline: number | null; deadline: string | null; metric_id: string | null; status: KRStatus;
}

async function createKRAnchor(sql: DB, org: string, objective_ref: string, ts: number): Promise<string> {
  const id = ulid(ts);
  await sql`
    INSERT INTO memories
      (id, user_id, org_id, agent_id, type, tmt_level, kind, holder, confidence,
       topic_summary, compiled_truth, content_hash, source_event_ids, storage_tier,
       feedback_weight, importance_weight, created_at, valid_at, invalid_at, last_accessed, meta_json)
    VALUES
      (${id}, ${org}, ${org}, ${'agent:okr'}, 'semantic', 'persona', 'fact', NULL, NULL,
       ${'KR anchor: ' + objective_ref}, NULL, ${id}, ${sql.json([] as never)}, 'db_only',
       0.5, 0.5, ${ts}, ${ts}, NULL, ${ts},
       ${sql.json({ okr: { layer: 'kr_anchor', objective_ref } } as never)})
  `;
  return id;
}

/** Fix the holder to the organization — only with the same (anchor, holder) does believe supersede the previous definition, so the definition history stays one chain. */
async function writeKRBelief(
  sql: DB, org: string, anchor_id: string, snap: KRDefSnapshot,
  changed_by: string | null, change_kind: 'create' | 'update', ts: number,
): Promise<string> {
  return believe(sql, {
    user_id: org, org_id: org, holder: org, parent_id: anchor_id,
    agent_id: changed_by ?? `agent:okr`, belief_kind: 'OKR_MEASUREMENT',
    content: snap.description,
    confidence: 0.7,
    meta: {
      okr: {
        layer: 'kr', target: snap.target, direction: snap.direction,
        baseline: snap.baseline, deadline: snap.deadline, metric_id: snap.metric_id,
        status: snap.status, change_kind, changed_by: changed_by ?? null,
      },
    },
    ts,
  });
}

/** A KR without a resolvable metric is kept as 'unresolved' rather than refused — it stays visible as an open item until a metric is bound. */
export async function defineKR(sql: DB, opts: DefineKROpts): Promise<string> {
  if (!opts.objective_ref?.trim()) throw new Error('defineKR: objective_ref required');
  if (!opts.description?.trim()) throw new Error('defineKR: description required');
  const ts = opts.ts ?? now();
  const org = opts.org_id ?? null;

  const metric_id = await resolveMetricId(sql, org, opts.metric_id, opts.metric);
  const status: KRStatus = metric_id ? 'metric_backed' : 'unresolved';
  const direction = opts.direction ?? 'increase';
  const id = ulid(ts);

  let anchor_id: string | null = null;
  let belief_id: string | null = null;
  let objective_id: string | null = null;
  if (org !== null) {
    anchor_id = await createKRAnchor(sql, org, opts.objective_ref, ts);
    belief_id = await writeKRBelief(sql, org, anchor_id, {
      description: opts.description, target: opts.target ?? null, direction,
      baseline: opts.baseline ?? null, deadline: opts.deadline ?? null, metric_id, status,
    }, opts.proposed_by ?? null, 'create', ts);
    objective_id = await ensureObjective(sql, org, opts.objective_ref, ts);
  }

  const kr_type: KRType = opts.kr_type ?? 'committed';
  const gateOn = krReviewGateOn() || opts.as_proposal === true;
  let review_status: 'active' | 'proposed' | 'rejected' = gateOn ? 'proposed' : 'active';
  let reject_reason: string | null = null;
  let review: KRReviewResult | null = null;
  if (gateOn) {
    review = await evaluateKRReview(sql, { description: opts.description, kr_type, direction, target: opts.target ?? null, metric_id });
    if (review.verdict === 'reject') review_status = 'rejected';
    if (review.verdict === 'reject') reject_reason = renderKRReviewReason(review);
  }

  await sql`
    INSERT INTO key_results
      (id, org_id, objective_ref, objective_id, description, metric_id, target, direction, baseline, deadline, status, kr_type, review_status, reject_reason, rejected_at, rejected_by, belief_id, anchor_id, proposed_by, supersedes, supersede_reason, template_install_id, template_id, template_use, created_at, updated_at)
    VALUES
      (${id}, ${org}, ${opts.objective_ref}, ${objective_id}, ${opts.description}, ${metric_id},
       ${opts.target ?? null}, ${direction}, ${opts.baseline ?? null},
       ${opts.deadline ?? null}, ${status}, ${kr_type}, ${review_status},
       ${reject_reason}, ${reject_reason === null ? null : ts}, ${reject_reason === null ? null : 'system:kr_review'},
       ${belief_id}, ${anchor_id},
       ${opts.proposed_by ?? null}, ${opts.supersedes ?? null}, ${opts.supersede_reason ?? null},
       ${opts.template && opts.template.use !== 'none' ? opts.template.install_id : null}, ${opts.template && opts.template.use !== 'none' ? opts.template.template_id : null}, ${opts.template?.use ?? null},
       ${ts}, ${ts})
  `;
  if (gateOn && review && org !== null) await auditKRReview(sql, org, id, opts.proposed_by ?? null, review, ts, kr_type);
  return id;
}

/** The wording of the gate's refusal reason to keep on the row — a resident cannot read audit_log (no admin:read), so if it is not on the row there is nothing left to fix from. */
export function renderKRReviewReason(review: KRReviewResult): string {
  const parts = [`automatic gate (kr_review) verdict: ${review.verdict}`];
  for (const r of review.rejects) parts.push(`rejected — ${r}`);
  for (const w of review.warnings) parts.push(`warning — ${w}`);
  return parts.join('\n');
}

export async function evaluateKRReview(
  sql: DB,
  input: { description: string; kr_type: KRType; direction: KRDirection; target: number | null; metric_id: string | null; at_ratify?: boolean },
): Promise<KRReviewResult> {
  let producer_kind: string | null = null, verifier_kind: string | null = null;
  let metric_status: MetricStatus | null = null, metric_source_kind: string | null = null;
  let metric_evidence_grade: EvidenceGrade | null = null;
  let metric_failed_axes: string[] = [];
  if (input.metric_id) {
    const m = await sql<Array<{ producer_kind: string | null; verifier_kind: string | null; status: MetricStatus; source_kind: string | null; source_config: Record<string, unknown> | null; evidence_grade: EvidenceGrade | null }>>`
      SELECT producer_kind, verifier_kind, status, source_kind, source_config, evidence_grade FROM metrics WHERE id = ${input.metric_id} LIMIT 1`;
    if (m.length > 0) {
      producer_kind = m[0]!.producer_kind; verifier_kind = m[0]!.verifier_kind;
      metric_status = m[0]!.status; metric_source_kind = m[0]!.source_kind;
      metric_evidence_grade = m[0]!.evidence_grade;
      if (m[0]!.source_kind) {
        metric_failed_axes = failedIndependenceAxes(connectorCapability(m[0]!.source_kind, m[0]!.source_config));
      }
    }
  }
  return reviewKR({
    description: input.description, kr_type: input.kr_type, direction: input.direction, target: input.target,
    producer_kind, verifier_kind,
    metric_id: input.metric_id, metric_status, metric_source_kind, metric_evidence_grade,
    ...(metric_failed_axes.length ? { metric_failed_axes } : {}),
    ...(input.at_ratify ? { at_ratify: true } : {}),
  });
}

// Keep kr_type too — the type decides Rule 1 · 4 and eligibility to convene a meeting, so the cheapest way around the gate must be visible in the record.
async function auditKRReview(sql: DB, org: string, kr_id: string, actor: string | null, review: KRReviewResult, ts: number, kr_type?: KRType): Promise<void> {
  await sql`
    INSERT INTO audit_log (id, ts, actor, op, target_kind, target_id, reason, meta_json, org_id)
    VALUES (${ulid(ts)}, ${ts}, ${actor ?? 'agent:okr'}, 'WRITE', 'key_result', ${kr_id},
            ${'kr_review:' + review.verdict},
            ${sql.json({ kr_review: { verdict: review.verdict, rejects: review.rejects, warnings: review.warnings },
              ...(kr_type ? { kr_type } : {}) } as never)}, ${org})`;
}

/** Run the adjudication again at activation — after the proposal the metric's status or grade may have changed. */
export async function ratifyKR(sql: DB, kr_id: string, opts: { actor?: string; org_id?: string; ts?: number } = {}): Promise<boolean> {
  return (await ratifyKRDetailed(sql, kr_id, opts)).active;
}

export async function ratifyKRDetailed(
  sql: DB, kr_id: string, opts: { actor?: string; org_id?: string; ts?: number } = {},
): Promise<{ active: boolean; reason: 'active' | 'not_found' | 'review_rejected' | 'pack_metric_pending'; detail: string;
  warning?: string }> {
  const ts = opts.ts ?? now();
  const rows = await sql<Array<{ org_id: string | null; description: string; kr_type: KRType; direction: KRDirection; target: number | null; metric_id: string | null; review_status: string; objective_ref: string; objective_status: string | null }>>`
    SELECT k.org_id, k.description, k.kr_type, k.direction, k.target, k.metric_id, k.review_status, k.objective_ref, o.status AS objective_status
      FROM key_results k LEFT JOIN objectives o ON o.id = k.objective_id
     WHERE k.id = ${kr_id} LIMIT 1`;
  if (rows.length === 0) return { active: false, reason: 'not_found', detail: `kr ${kr_id} not found` };
  const kr = rows[0]!;
  // If the pack metric is not yet decided, do not ratify whatever the KR kind — aspirational · learning are outside Rule 4, so this is the only place they are blocked.
  // This is a matter of order, not an adjudication refusal, so the KR status stays as is.
  if (kr.metric_id && await packPendingMetric(sql, kr.metric_id)) {
    return { active: false, reason: 'pack_metric_pending', detail: `kr ${kr_id}: its metric is a pack item still awaiting the founder's decision — decide the metric first` };
  }
  const review = await evaluateKRReview(sql, { description: kr.description, kr_type: kr.kr_type, direction: kr.direction, target: kr.target == null ? null : Number(kr.target), metric_id: kr.metric_id, at_ratify: true });
  const next = review.verdict === 'reject' ? 'rejected' : 'active';
  // Keep only the currently valid verdict on the row — once activated, the refusal trace is erased (the history is in audit_log).
  await sql`UPDATE key_results SET review_status = ${next}, updated_at = ${ts},
                   reject_reason = ${next === 'rejected' ? renderKRReviewReason(review) : null},
                   rejected_at = ${next === 'rejected' ? ts : null},
                   rejected_by = ${next === 'rejected' ? 'system:kr_review' : null}
             WHERE id = ${kr_id}`;
  if (kr.org_id !== null) await auditKRReview(sql, kr.org_id, kr_id, opts.actor ?? null, review, ts, kr.kr_type);
  const objInactive = kr.objective_status != null && kr.objective_status !== 'active';
  return next === 'active'
    ? { active: true, reason: 'active', detail: `kr ${kr_id} is active`,
      ...(objInactive ? { warning: `its objective ${kr.objective_ref} is ${kr.objective_status}, not active — this KR is in force but org.context's OKR Progress counts it without naming it until the objective is active` } : {}) }
    : { active: false, reason: 'review_rejected', detail: `kr ${kr_id} still rejected by the static review — ${renderKRReviewReason(review)}` };
}

export interface KRProposalResult { id: string; review_status: 'proposed' | 'rejected'; review: KRReviewResult;
  withdrew?: string;
  /** The reason when the new version was created but the old one could not be withdrawn — withdrew is empty then. */
  supersede_failed?: string }

/** The relation declaration is required even when there is no pending version — so the same call does not succeed or get refused depending on hidden state; it forces a decision, not a value. The truthfulness of 'new' is not checked. */
export type KRRelation = 'new' | { supersedes: string; reason: string };

export type KRProposeFailure =
  | 'relation_required'
  | 'supersede_not_found'
  | 'supersede_not_owner'
  | 'supersede_not_pending'
  | 'supersede_other_objective'
  | 'supersede_reason_required'
  | 'template_not_found'
  | 'proposer_required';

export class KRProposeError extends Error {
  constructor(readonly reason: KRProposeFailure, message: string,
    readonly detail?: { owner?: string | null; status?: string; objective_ref?: string; pending?: Array<{ id: string; description: string }> }) {
    super(message);
    this.name = 'KRProposeError';
  }
}

export async function myPendingKRs(
  sql: DB, opts: { org_id: string; objective_ref: string; proposed_by: string },
): Promise<Array<{ id: string; description: string }>> {
  const rows = await sql<Array<{ id: string; description: string }>>`
    SELECT id, description FROM key_results
     WHERE org_id = ${opts.org_id} AND objective_ref = ${opts.objective_ref}
       AND proposed_by = ${opts.proposed_by} AND review_status = 'proposed'
     ORDER BY created_at, id`;
  return rows.map(r => ({ id: r.id, description: clipWithMarker(r.description, 80, 'full text: planning.list_kr_proposals') }));
}

/** A proposal never sits as active whatever the gate setting (as_proposal) — the proposer holds only planning:propose, and endorsement (okr:write) belongs to ratifyKR. */
export async function proposeKR(
  sql: DB, opts: Omit<DefineKROpts, 'as_proposal' | 'supersedes' | 'supersede_reason' | 'template'> & { relation: KRRelation;
    template_ref?: { pack: string; version?: string; template_id: string; use: 'used' | 'modified' } | { use: 'none' } },
): Promise<KRProposalResult> {
  const ts = opts.ts ?? now();
  const org = opts.org_id ?? null;
  const { relation, template_ref, ...restBase } = opts;
  let template: DefineKROpts['template'];
  if (template_ref) {
    if (template_ref.use === 'none') template = { use: 'none' };
    else {
      const { resolveTemplateRef } = await import('./pack-templates.ts');
      const t = org ? await resolveTemplateRef(sql, org, template_ref) : null;
      if (!t) throw new KRProposeError('template_not_found', `template ${template_ref.pack}${template_ref.version ? `@${template_ref.version}` : ''}#${template_ref.template_id} is not available to this organisation — read okr.list_kr_templates`);
      template = { install_id: t.origin.install_id, template_id: t.template_id, use: template_ref.use };
    }
  }
  const rest = { ...restBase, ...(template ? { template } : {}) };

  if (relation !== 'new' && (typeof relation !== 'object' || !relation.supersedes?.trim())) {
    throw new KRProposeError('relation_required',
      "relation required — 'new' (a KR that stands alone) or { supersedes, reason } (replaces your own pending version)");
  }
  if (!rest.proposed_by?.trim()) {
    throw new KRProposeError('proposer_required',
      'proposed_by required — a proposal without a proposer can never be withdrawn by anyone but an Authority');
  }

  if (relation === 'new') {
    const id = await defineKR(sql, { ...rest, as_proposal: true, ts });
    return { ...(await proposalVerdict(sql, id)) };
  }

  if (!relation.reason?.trim()) {
    throw new KRProposeError('supersede_reason_required',
      'supersede_reason required — what did you change? Only the proposer knows how the versions differ (it is not used as the withdrawal reason of the old version)');
  }
  const [prior] = await sql<Array<{ id: string; proposed_by: string | null; review_status: string; objective_ref: string; org_id: string | null }>>`
    SELECT id, proposed_by, review_status, objective_ref, org_id FROM key_results WHERE id = ${relation.supersedes}`;
  // Answer a missing KR and another organization's KR with the same sentence — if they differ, the existence of another organization's KR is revealed.
  if (!prior || (org !== null && prior.org_id !== org)) {
    throw new KRProposeError('supersede_not_found', `no such KR in this organization: ${relation.supersedes}`);
  }
  // Another's proposal cannot be replaced — if allowed, a proposal capability alone would be a bypass of reject (okr:write), taking another's proposal off the review table.
  if (prior.proposed_by !== (rest.proposed_by ?? null)) {
    throw new KRProposeError('supersede_not_owner',
      `that proposal is ${prior.proposed_by ?? 'unowned'}'s, not yours — propose yours with relation:'new' and ask them to withdraw theirs`,
      { owner: prior.proposed_by });
  }
  if (prior.review_status !== 'proposed') {
    // Do not overwrite rejected — overwriting would erase the Authority's verdict record (a re-proposal is made as a new row).
    throw new KRProposeError('supersede_not_pending',
      `that KR is ${prior.review_status}, not awaiting a decision — only a proposed version can be superseded`
      + (prior.review_status === 'rejected' ? " (a rejected one is re-proposed as a new row, which is what keeps the rejection history)" : ''),
      { status: prior.review_status });
  }
  if (prior.objective_ref !== rest.objective_ref) {
    throw new KRProposeError('supersede_other_objective',
      `that KR is under ${prior.objective_ref}, not ${rest.objective_ref}`, { objective_ref: prior.objective_ref });
  }

  // This cannot be one transaction (believe inside defineKR uses sql.begin and nesting is not allowed), so order keeps it safe — create the new version first, so the state 'only the old version withdrawn and no new one' cannot arise.
  // The WHERE of the withdrawal repeats review_status so as not to overwrite an Authority verdict given in between.
  const newId = await defineKR(sql, { ...rest, as_proposal: true, ts,
    supersedes: relation.supersedes, supersede_reason: relation.reason.trim() });
  const moved = await sql<Array<{ id: string }>>`
    UPDATE key_results
       SET review_status = 'withdrawn', withdrawn_at = ${ts}, withdrawn_by = ${rest.proposed_by},
           superseded_by = ${newId}, updated_at = ${ts}
     WHERE id = ${relation.supersedes} AND review_status = 'proposed'
    RETURNING id`;
  if (moved.length > 0 && org !== null) {
    // Record an automatic withdrawal with the same op and tell it apart as automatic.
    // Leave the reason field empty — do not put a sentence no human wrote as the reason (superseded_by tells the cause).
    const { audit } = await import('./perms.ts');
    await audit(sql, { actor: rest.proposed_by!, op: 'PROPOSAL_WITHDRAWN', target_kind: 'kr',
      target_id: relation.supersedes, ts, org_id: org,
      meta: { proposal_kind: 'key_result', objective_ref: rest.objective_ref, superseded_by: newId,
        supersede_reason: relation.reason.trim(), prior_status: 'proposed', automatic: true } });
  }
  const verdict = await proposalVerdict(sql, newId);
  if (moved.length === 0) {
    const [nowState] = await sql<Array<{ review_status: string }>>`
      SELECT review_status FROM key_results WHERE id = ${relation.supersedes}`;
    return { ...verdict, supersede_failed:
      `your new version was filed [${newId}], but ${relation.supersedes} is now `
      + `${nowState?.review_status ?? 'gone'} — an Authority decided on it while you were filing. `
      + 'It was NOT withdrawn (a decision is not overwritten). Nothing else is needed from you.' };
  }
  return { ...verdict, withdrew: relation.supersedes };
}

async function proposalVerdict(sql: DB, id: string): Promise<KRProposalResult> {
  const rows = await sql<Array<{ description: string; kr_type: KRType; direction: KRDirection; target: number | null; metric_id: string | null; review_status: string }>>`
    SELECT description, kr_type, direction, target, metric_id, review_status FROM key_results WHERE id = ${id} LIMIT 1`;
  const kr = rows[0]!;
  const review = await evaluateKRReview(sql, { description: kr.description, kr_type: kr.kr_type, direction: kr.direction, target: kr.target == null ? null : Number(kr.target), metric_id: kr.metric_id });
  return { id, review_status: kr.review_status === 'rejected' ? 'rejected' : 'proposed', review };
}

// An attached review does not block withdrawal — blocking would turn the review into an implicit approval process. Notifying the reviewer is the caller's job.
// The row is not deleted — the withdrawal reason must remain so the same proposal is not created again.
export type WithdrawKRFailure = 'not_found' | 'not_pending' | 'not_owner';
export async function withdrawKR(
  sql: DB, opts: { kr_id: string; actor: string; reason: string; org_id?: string; ts?: number },
): Promise<{ ok: boolean; reason?: WithdrawKRFailure; owner?: string | null; status?: string; objective_ref?: string }> {
  if (!opts.reason?.trim()) throw new Error('withdrawKR: reason required — why it is withdrawn is what the record says');
  const ts = opts.ts ?? now();
  const [cur] = await sql<Array<{ proposed_by: string | null; review_status: string; objective_ref: string; org_id: string | null }>>`
    SELECT proposed_by, review_status, objective_ref, org_id FROM key_results WHERE id = ${opts.kr_id}`;
  if (!cur) return { ok: false, reason: 'not_found' };
  if (opts.org_id != null && cur.org_id !== opts.org_id) return { ok: false, reason: 'not_found' };
  // The proposer only — the capability to close another's proposal is already okr:write (reject), and the same door is not made twice.
  if (cur.proposed_by !== opts.actor) {
    return { ok: false, reason: 'not_owner', owner: cur.proposed_by };
  }
  if (cur.review_status !== 'proposed') {
    return { ok: false, reason: 'not_pending', status: cur.review_status, owner: cur.proposed_by };
  }
  const rows = await sql<Array<{ id: string }>>`
    UPDATE key_results
       SET review_status = 'withdrawn', withdraw_reason = ${opts.reason.trim()},
           withdrawn_at = ${ts}, withdrawn_by = ${opts.actor}, updated_at = ${ts}
     WHERE id = ${opts.kr_id} AND review_status = 'proposed'
    RETURNING id`;
  if (!rows[0]) return { ok: false, reason: 'not_pending', status: cur.review_status, owner: cur.proposed_by };
  // The audit is written here, not at the surface — the direct DB paths of MCP · CLI do not pass through REST, so at the surface the withdrawal count would differ by deployment mode.
  const { audit } = await import('./perms.ts');
  await audit(sql, { actor: opts.actor, op: 'PROPOSAL_WITHDRAWN', target_kind: 'kr', target_id: opts.kr_id, ts,
    ...(cur.org_id ? { org_id: cur.org_id } : {}),
    meta: { proposal_kind: 'key_result', objective_ref: cur.objective_ref, reason: opts.reason.trim(),
      prior_status: 'proposed', automatic: false } });
  return { ok: true, objective_ref: cur.objective_ref, owner: cur.proposed_by };
}

/** Includes rejected · withdrawn as well as proposed, with reasons — this is the place to read proposals that were not activated and why, not a decision queue. */
export async function getKRProposals(sql: DB, org_id: string): Promise<Array<{ id: string; objective_ref: string; description: string; kr_type: KRType; review_status: string; reject_reason: string | null; rejected_by: string | null; rejected_at: number | null; withdraw_reason: string | null; withdrawn_by: string | null; superseded_by: string | null; created_at: number; reviews: Array<{ id: string; author: string; severity: string; sections: unknown; self_review: boolean | null; reply_to: string | null; created_at: number }> }>> {
  const rows = await sql<Array<{ id: string; objective_ref: string; description: string; kr_type: KRType; review_status: string; reject_reason: string | null; rejected_by: string | null; rejected_at: string | number | null; withdraw_reason: string | null; withdrawn_by: string | null; superseded_by: string | null; created_at: string | number }>>`
    SELECT id, objective_ref, description, kr_type, review_status, reject_reason, rejected_by, rejected_at,
           withdraw_reason, withdrawn_by, superseded_by, created_at
      FROM key_results WHERE org_id = ${org_id} AND review_status IN ('proposed', 'rejected', 'withdrawn') ORDER BY created_at, id`;
  const ids = rows.map(r => r.id);
  const revRows = ids.length === 0 ? [] : await sql<Array<{ id: string; target_id: string; author: string; severity: string; sections: unknown; self_review: boolean | null; reply_to: string | null; created_at: string | number }>>`
    SELECT id, target_id, author, severity, sections, self_review, reply_to, created_at
      FROM planning_reviews WHERE org_id = ${org_id} AND target_id = ANY(${ids}) AND target_kind = 'kr'
      ORDER BY created_at DESC, id DESC`;
  const byTarget = new Map<string, Array<{ id: string; author: string; severity: string; sections: unknown; self_review: boolean | null; reply_to: string | null; created_at: number }>>();
  for (const r of revRows) {
    const list = byTarget.get(r.target_id) ?? [];
    list.push({ id: r.id, author: r.author, severity: r.severity, sections: r.sections, self_review: r.self_review, reply_to: r.reply_to, created_at: Number(r.created_at) });
    byTarget.set(r.target_id, list);
  }
  return rows.map(r => ({ id: r.id, objective_ref: r.objective_ref, description: r.description, kr_type: r.kr_type, review_status: r.review_status, reject_reason: r.reject_reason, rejected_by: r.rejected_by, rejected_at: r.rejected_at == null ? null : Number(r.rejected_at), withdraw_reason: r.withdraw_reason, withdrawn_by: r.withdrawn_by, superseded_by: r.superseded_by, created_at: Number(r.created_at), reviews: byTarget.get(r.id) ?? [] }));
}

/** Filter statuses by an explicit list — a negative filter (<> 'rejected') lets a newly added status value through without a decision. */
export async function listKRs(sql: DB, org_id: string, opts: { objective_ref?: string } = {}): Promise<Array<{
  id: string; objective_ref: string; description: string; kr_type: KRType; review_status: string;
  status: string; target: number | null; created_at: number; retire_reason: string | null; superseded_by: string | null;
  retired_by: string | null; retired_at: number | null;
  execution_state: KRExecutionState; outcome_state: KROutcomeState; outcome_basis: KROutcomeBasis | null;
  outcome_decided_by: string | null; outcome_decided_at: number | null; outcome_note: string | null;
  /** Claims since the last verdict — the same definition as listOpenKRClaims, so change them together. */
  open_claims: Array<{ id: string; value: string; evidence_kind: string | null; evidence_ref: string | null; demoted_from: string | null; note: string | null; actor: string; created_at: number }>;
}>> {
  const rows = await sql<Array<{ id: string; objective_ref: string; description: string; kr_type: KRType;
    review_status: string; status: string; target: number | null; created_at: string | number;
    retire_reason: string | null; superseded_by: string | null;
    retired_by: string | null; retired_at: string | number | null;
    execution_state: KRExecutionState; outcome_state: KROutcomeState; outcome_basis: KROutcomeBasis | null;
    outcome_decided_by: string | null; outcome_decided_at: string | number | null; outcome_note: string | null }>>`
    SELECT id, objective_ref, description, kr_type, review_status, status, target, created_at,
           retire_reason, superseded_by, retired_by, retired_at,
           execution_state, outcome_state, outcome_basis, outcome_decided_by, outcome_decided_at, outcome_note
      FROM key_results
     WHERE org_id = ${org_id} AND review_status IN ('active', 'proposed', 'retired')
       ${opts.objective_ref ? sql`AND objective_ref = ${opts.objective_ref}` : sql``}
     ORDER BY objective_ref, created_at, id`;
  const ids = rows.map(r => r.id);
  const claims = ids.length === 0 ? [] : await sql<Array<{ id: string; kr_id: string; value: string; basis: string | null; evidence_ref: string | null; demoted_from: string | null; note: string | null; actor: string; created_at: string | number }>>`
    SELECT e.id, e.kr_id, e.value, e.basis, e.evidence_ref, e.demoted_from, e.note, e.actor, e.created_at
      FROM kr_outcome_events e JOIN key_results k ON k.id = e.kr_id
     WHERE e.org_id = ${org_id} AND e.kr_id = ANY(${ids}) AND e.kind = 'claim'
       AND (k.outcome_decided_at IS NULL OR e.created_at > k.outcome_decided_at)
     ORDER BY e.created_at DESC, e.id DESC`;
  return rows.map(r => ({ ...r, target: r.target == null ? null : Number(r.target), created_at: Number(r.created_at),
    retired_at: r.retired_at == null ? null : Number(r.retired_at),
    outcome_decided_at: r.outcome_decided_at == null ? null : Number(r.outcome_decided_at),
    open_claims: claims.filter(c => c.kr_id === r.id).map(c => ({ id: c.id, value: c.value, evidence_kind: c.basis, evidence_ref: c.evidence_ref,
      demoted_from: c.demoted_from, note: c.note, actor: c.actor, created_at: Number(c.created_at) })) }));
}

export async function countKRsByReviewStatus(sql: DB, org_id: string, opts: { objective_ref?: string } = {}): Promise<Record<string, number>> {
  const rows = await sql<Array<{ review_status: string; n: number }>>`
    SELECT review_status, count(*)::int AS n FROM key_results
     WHERE org_id = ${org_id} ${opts.objective_ref ? sql`AND objective_ref = ${opts.objective_ref}` : sql``}
     GROUP BY review_status`;
  return Object.fromEntries(rows.map(r => [r.review_status, Number(r.n)]));
}

/** An open claim = one that came in after that KR's last verdict — the same definition as open_claims in listKRs, so change them together. It returns the whole organization, so the surface does the scope check. */
export interface OpenKRClaim {
  claim_id: string; kr_id: string; objective_ref: string;
  kr_head: string;
  /** Judge from this full text, not the truncated kr_head — the target value and conditions usually come late in the sentence. */
  kr_description: string;
  kr_review_status: string;
  value: string; evidence_kind: string | null; evidence_ref: string | null; note: string | null;
  actor: string; created_at: number;
  current_decision: { id: string; value: string; actor: string; created_at: number } | null;
}
export async function listOpenKRClaims(sql: DB, org_id: string): Promise<OpenKRClaim[]> {
  const rows = await sql<Array<{ id: string; kr_id: string; objective_ref: string; description: string; review_status: string;
    value: string; basis: string | null; evidence_ref: string | null; note: string | null; actor: string; created_at: string | number;
    d_id: string | null; d_value: string | null; d_actor: string | null; d_at: string | number | null }>>`
    SELECT e.id, e.kr_id, k.objective_ref, k.description, k.review_status, e.value, e.basis, e.evidence_ref, e.note, e.actor, e.created_at,
           d.id AS d_id, d.value AS d_value, d.actor AS d_actor, d.created_at AS d_at
      FROM kr_outcome_events e
      JOIN key_results k ON k.id = e.kr_id AND k.org_id = e.org_id
      LEFT JOIN LATERAL (
        SELECT id, value, actor, created_at FROM kr_outcome_events
         WHERE kr_id = e.kr_id AND org_id = e.org_id AND kind = 'decision'
         ORDER BY created_at DESC, id DESC LIMIT 1) d ON TRUE
     WHERE e.org_id = ${org_id} AND e.kind = 'claim'
       AND (k.outcome_decided_at IS NULL OR e.created_at > k.outcome_decided_at)
     ORDER BY e.created_at ASC, e.id ASC`;
  return rows.map(r => ({
    claim_id: r.id, kr_id: r.kr_id, objective_ref: r.objective_ref,
    kr_head: clipWithMarker(r.description.replace(/\s+/g, ' ').trim(), 160, 'full text in kr_description · okr.list_krs'),
    kr_description: r.description, kr_review_status: r.review_status,
    value: r.value, evidence_kind: r.basis, evidence_ref: r.evidence_ref, note: r.note, actor: r.actor, created_at: Number(r.created_at),
    current_decision: r.d_id ? { id: r.d_id, value: r.d_value!, actor: r.d_actor!, created_at: Number(r.d_at) } : null,
  }));
}

// Change the three statuses below together with key_results_execution_state_check · key_results_outcome_state_check · key_results_outcome_basis_check in the schema.

export type KRExecutionState = 'not_started' | 'in_progress' | 'completed';
export type KROutcomeState = 'unknown' | 'satisfied' | 'not_satisfied';
export type KROutcomeBasis = 'system_derived' | 'authority' | 'external_evidence' | 'self_report';
export type KREvidenceKind = 'self_report' | 'external_evidence';

async function krForOutcome(sql: DB, org_id: string, kr_id: string): Promise<{ id: string; review_status: string }> {
  const [kr] = await sql<Array<{ id: string; review_status: string }>>`
    SELECT id, review_status FROM key_results WHERE id = ${kr_id} AND org_id = ${org_id}`;
  if (!kr) throw new Error(`kr_not_found: ${kr_id}`);
  if (kr.review_status !== 'active' && kr.review_status !== 'retired') {
    throw new Error(`kr_not_in_force: ${kr_id} is ${kr.review_status} — only active (or normally retired) KRs carry execution/outcome`);
  }
  return kr;
}

/** An execution state does not mean fulfilment — even when completed, outcome_state stays as is. */
export async function reportKRExecution(sql: DB, opts: { org_id: string; kr_id: string; state: KRExecutionState; actor: string; note?: string | null; ts?: number }): Promise<void> {
  if (!['not_started', 'in_progress', 'completed'].includes(opts.state)) throw new Error('execution_state must be not_started | in_progress | completed');
  await krForOutcome(sql, opts.org_id, opts.kr_id);
  const ts = opts.ts ?? now();
  await sql`UPDATE key_results SET execution_state = ${opts.state}, updated_at = ${ts} WHERE id = ${opts.kr_id}`;
  await sql`INSERT INTO kr_outcome_events (id, org_id, kr_id, kind, value, note, actor, created_at)
            VALUES (${ulid(ts)}, ${opts.org_id}, ${opts.kr_id}, 'execution', ${opts.state}, ${opts.note?.trim() || null}, ${opts.actor}, ${ts})`;
}

/** It is only a claim and does not change outcome_state. If an organization-written resource is cited as external evidence it is demoted to self_report — having no record of writing is not proof of being external (only demotion, never promotion). */
export async function claimKROutcome(sql: DB, opts: { org_id: string; kr_id: string; outcome: 'satisfied' | 'not_satisfied'; evidence_kind: KREvidenceKind; evidence_ref?: string | null; note: string; actor: string; ts?: number }): Promise<{ claim_id: string; evidence_kind: KREvidenceKind; demoted: boolean }> {
  if (opts.outcome !== 'satisfied' && opts.outcome !== 'not_satisfied') throw new Error('claim outcome must be satisfied | not_satisfied');
  if (opts.evidence_kind !== 'self_report' && opts.evidence_kind !== 'external_evidence') throw new Error('evidence_kind must be self_report | external_evidence');
  const note = opts.note?.trim();
  if (!note) throw new Error('claim note required — say what the claim rests on');
  const ref = opts.evidence_ref?.trim() || null;
  if (opts.evidence_kind === 'external_evidence' && !ref) throw new Error('external_evidence requires evidence_ref — name the outside source');
  await krForOutcome(sql, opts.org_id, opts.kr_id);
  let kind: KREvidenceKind = opts.evidence_kind;
  let demoted = false;
  if (kind === 'external_evidence' && ref) {
    const { producedByOrg } = await import('./resource-writes.ts');
    if ((await producedByOrg(sql, ref, { org_id: opts.org_id })).produced) { kind = 'self_report'; demoted = true; }
  }
  const ts = opts.ts ?? now();
  const id = ulid(ts);
  await sql`INSERT INTO kr_outcome_events (id, org_id, kr_id, kind, value, basis, evidence_ref, demoted_from, note, actor, created_at)
            VALUES (${id}, ${opts.org_id}, ${opts.kr_id}, 'claim', ${opts.outcome}, ${kind}, ${ref}, ${demoted ? 'external_evidence' : null}, ${note}, ${opts.actor}, ${ts})`;
  return { claim_id: id, evidence_kind: kind, demoted };
}

const EVIDENCE_RANK: Record<KREvidenceKind, number> = { self_report: 0, external_evidence: 1 };

/** The message must start with 'decision_conflict' — the surface returns a 409 on this prefix and gives current back as is. */
export class KRDecisionConflict extends Error {
  constructor(public current: { id: string; value: string; actor: string; created_at: number } | null, why: string) {
    // Put the current verdict first — the api client cuts the error body at 200 characters, so if it came later the id to put in supersedes would be cut off.
    super(`decision_conflict: ${current ? `current decision ${current.id} (${current.value}, by ${current.actor} at ${new Date(current.created_at).toISOString()}) — ` : ''}${why}`);
  }
}

export async function decideKROutcome(sql: DB, opts: { org_id: string; kr_id: string; outcome: KROutcomeState; note: string; actor: string; claim_id?: string | null; basis?: KROutcomeBasis | null; evidence_ref?: string | null;
  supersedes?: string | null; ts?: number }): Promise<{ basis: KROutcomeBasis | null; decision_id: string; superseded: string | null }> {
  if (!['unknown', 'satisfied', 'not_satisfied'].includes(opts.outcome)) throw new Error('outcome must be unknown | satisfied | not_satisfied');
  const note = opts.note?.trim();
  if (!note) throw new Error('decision note required — say why');
  if (opts.basis === 'system_derived') throw new Error('system_derived is written by the OS, not by a decision');
  await krForOutcome(sql, opts.org_id, opts.kr_id);
  let basis: KROutcomeBasis | null = null;
  let ref = opts.evidence_ref?.trim() || null;
  if (opts.claim_id) {
    const [c] = await sql<Array<{ basis: KREvidenceKind; evidence_ref: string | null; actor: string }>>`
      SELECT basis, evidence_ref, actor FROM kr_outcome_events WHERE id = ${opts.claim_id} AND kr_id = ${opts.kr_id} AND org_id = ${opts.org_id} AND kind = 'claim'`;
    if (!c) throw new Error(`claim_not_found: ${opts.claim_id} is not a claim on this KR`);
    // One cannot judge one's own claim — the actor is the token's sub, so compare by the verified principal, not the display name.
    // Unlike task acceptance this is blocked, because if one confirms one's own report the basis scheme becomes meaningless.
    if (c.actor === opts.actor) throw new Error(`self_decision: ${opts.actor} made claim ${opts.claim_id} — the claimant cannot decide its own claim (proposal ⊥ decision)`);
    if (opts.outcome !== 'unknown') {
      const want = (opts.basis ?? c.basis) as KROutcomeBasis;
      if (want !== 'self_report' && want !== 'external_evidence') throw new Error(`basis_exceeds_claim: a decision citing a claim takes the claim's evidence level (${c.basis}) or lower`);
      if (EVIDENCE_RANK[want] > EVIDENCE_RANK[c.basis]) throw new Error(`basis_exceeds_claim: the cited claim is ${c.basis}; a decision cannot raise it to ${want}`);
      basis = want; ref = ref ?? c.evidence_ref;
    }
  } else if (opts.outcome !== 'unknown') {
    if (opts.basis === 'external_evidence') {
      if (!ref) throw new Error('external_evidence requires evidence_ref');
      const { producedByOrg } = await import('./resource-writes.ts');
      basis = (await producedByOrg(sql, ref, { org_id: opts.org_id })).produced ? 'self_report' : 'external_evidence';
    } else {
      basis = opts.basis ?? 'authority';
    }
  }
  const ts = opts.ts ?? now();
  const decisionId = ulid(ts);
  // Check and record in one transaction with the KR row locked — done separately, two callers could supersede the same previous verdict at once.
  const superseded = await sql.begin(async (tx) => {
    await tx`SELECT id FROM key_results WHERE id = ${opts.kr_id} FOR UPDATE`;
    const [cur] = await tx<Array<{ id: string; value: string; actor: string; created_at: string | number }>>`
      SELECT id, value, actor, created_at FROM kr_outcome_events
       WHERE kr_id = ${opts.kr_id} AND org_id = ${opts.org_id} AND kind = 'decision'
       ORDER BY created_at DESC, id DESC LIMIT 1`;
    const current = cur ? { id: cur.id, value: cur.value, actor: cur.actor, created_at: Number(cur.created_at) } : null;
    const want = opts.supersedes?.trim() || null;
    if (current && !want) throw new KRDecisionConflict(current, 'this KR already has a decision — pass supersedes with its id to correct it (the earlier decision stays in the history)');
    if (current && want !== current.id) throw new KRDecisionConflict(current, `supersedes=${want} is not the decision in force`);
    if (!current && want) throw new KRDecisionConflict(null, `supersedes=${want} but this KR has no decision yet`);
    await tx`UPDATE key_results SET outcome_state = ${opts.outcome}, outcome_basis = ${basis},
                    outcome_decided_by = ${opts.actor}, outcome_decided_at = ${ts}, outcome_note = ${note}, updated_at = ${ts}
              WHERE id = ${opts.kr_id}`;
    await tx`INSERT INTO kr_outcome_events (id, org_id, kr_id, kind, value, basis, evidence_ref, claim_id, note, actor, created_at, supersedes)
              VALUES (${decisionId}, ${opts.org_id}, ${opts.kr_id}, 'decision', ${opts.outcome}, ${basis}, ${ref}, ${opts.claim_id ?? null}, ${note}, ${opts.actor}, ${ts}, ${want})`;
    return want;
  });
  return { basis, decision_id: decisionId, superseded };
}

export interface KROutcomeEvent { id: string; kind: 'execution' | 'claim' | 'decision'; value: string; basis: string | null; evidence_ref: string | null; claim_id: string | null; demoted_from: string | null; note: string | null; actor: string; created_at: number; supersedes: string | null }
export async function getKROutcomeEvents(sql: DB, org_id: string, kr_id: string): Promise<KROutcomeEvent[]> {
  const rows = await sql<Array<Omit<KROutcomeEvent, 'created_at'> & { created_at: string | number }>>`
    SELECT id, kind, value, basis, evidence_ref, claim_id, demoted_from, note, actor, created_at, supersedes
      FROM kr_outcome_events WHERE org_id = ${org_id} AND kr_id = ${kr_id} ORDER BY created_at DESC, id DESC`;
  return rows.map(r => ({ ...r, created_at: Number(r.created_at) }));
}

export interface UpdateKROpts {
  description?: string;
  target?: number | null;
  direction?: KRDirection;
  baseline?: number | null;
  deadline?: string | null;
  changed_by?: string;
  kr_type?: KRType;
  reason?: string;
  ts?: number;
}

/** A display label (assumes a linear grade) — use leavesCommitted for permission checks. */
const RANK: Record<KRType, number> = { learning: 0, aspirational: 1, committed: 2 };
export const isTypeDowngrade = (from: KRType, to: KRType): boolean => RANK[to] < RANK[from];

/** For permission checks — the gates (Rule 1 · 4, OFF_TRACK meeting convening) apply only to committed, so only a transition out of it lifts the discipline (aspirational ↔ learning lifts nothing). */
export const leavesCommitted = (from: KRType, to: KRType): boolean => from === 'committed' && to !== 'committed';

/** Each time the definition changes, supersede by belief so the old definition remains — the goalpost and measurement-swap judgements read that history. */
export async function updateKR(sql: DB, kr_id: string, opts: UpdateKROpts): Promise<boolean> {
  const ts = opts.ts ?? now();
  const rows = await sql<Array<{
    org_id: string | null; objective_ref: string; description: string; metric_id: string | null;
    target: number | null; direction: KRDirection | null; baseline: number | null; deadline: string | null;
    status: KRStatus; anchor_id: string | null; kr_type: KRType;
  }>>`SELECT org_id, objective_ref, description, metric_id, target, direction, baseline, deadline, status, anchor_id, kr_type
        FROM key_results WHERE id = ${kr_id} LIMIT 1`;
  if (rows.length === 0) return false;
  const cur = rows[0]!;

  const next: KRDefSnapshot = {
    description: opts.description ?? cur.description,
    target: opts.target !== undefined ? opts.target : (cur.target == null ? null : Number(cur.target)),
    direction: opts.direction ?? (cur.direction ?? 'increase'),
    baseline: opts.baseline !== undefined ? opts.baseline : (cur.baseline == null ? null : Number(cur.baseline)),
    deadline: opts.deadline !== undefined ? opts.deadline : cur.deadline,
    metric_id: cur.metric_id,
    status: cur.status,
  };

  const nextType = opts.kr_type ?? cur.kr_type;
  // A transition into committed must pass Rule 1 · 4 again — otherwise 'strengthening' becomes a bypass that makes an unmeasurable KR committed.
  // This is a data invariant, so it is blocked here, not at the surface. A transition out is a permission matter, so the surface judges it (leavesCommitted).
  if (nextType === 'committed' && cur.kr_type !== 'committed') {
    const review = await evaluateKRReview(sql, {
      description: next.description, kr_type: 'committed', direction: next.direction,
      target: next.target, metric_id: next.metric_id, at_ratify: true,
    });
    if (review.verdict === 'reject') {
      throw new Error(`kr_type: cannot be raised to committed — ${renderKRReviewReason(review)}`);
    }
  }

  const org = cur.org_id;
  let anchor_id = cur.anchor_id;
  let belief_id: string | null = null;
  if (org !== null) {
    if (!anchor_id) anchor_id = await createKRAnchor(sql, org, cur.objective_ref, ts);  // legacy KR fix-up
    belief_id = await writeKRBelief(sql, org, anchor_id, next, opts.changed_by ?? null, 'update', ts);
  }

  await sql`
    UPDATE key_results
       SET description = ${next.description}, target = ${next.target}, direction = ${next.direction},
           baseline = ${next.baseline}, deadline = ${next.deadline}, kr_type = ${nextType},
           belief_id = coalesce(${belief_id}, belief_id), anchor_id = ${anchor_id}, updated_at = ${ts}
     WHERE id = ${kr_id}
  `;
  // A type change is recorded in the audit whatever its direction — a downgrade is a way around the gate so it must be visible, and an upgrade is material for judgement too.
  if (org !== null && nextType !== cur.kr_type) {
    await sql`
      INSERT INTO audit_log (id, ts, actor, op, target_kind, target_id, reason, meta_json, org_id)
      VALUES (${ulid(ts)}, ${ts}, ${opts.changed_by ?? 'agent:okr'}, 'WRITE', 'key_result', ${kr_id},
              ${'kr_type:' + cur.kr_type + '→' + nextType},
              ${sql.json({ kr_type_changed: {
                from: cur.kr_type, to: nextType,
                downgrade: isTypeDowngrade(cur.kr_type, nextType),
                leaves_committed: leavesCommitted(cur.kr_type, nextType),
                ...(opts.reason ? { reason: opts.reason } : {}),
              } } as never)},
              ${org})`;
  }
  return true;
}

export interface KRRevision {
  belief_id: string; description: string;
  target: number | null; direction: KRDirection; baseline: number | null; deadline: string | null;
  metric_id: string | null;
  status: string; change_kind: string | null; changed_by: string | null;
  valid_at: number; invalid_at: number | null; superseded_by: string | null;
}

export async function getKRHistory(sql: DB, kr_id: string): Promise<KRRevision[]> {
  const kr = await sql<Array<{ anchor_id: string | null }>>`SELECT anchor_id FROM key_results WHERE id = ${kr_id} LIMIT 1`;
  if (kr.length === 0 || !kr[0]!.anchor_id) return [];
  const anchor_id = kr[0]!.anchor_id;
  const rows = await sql<Array<{
    id: string; topic_summary: string; meta_json: { okr?: Record<string, unknown> } | null;
    valid_at: string; invalid_at: string | null; superseded_by: string | null;
  }>>`
    SELECT id, topic_summary, meta_json, valid_at, invalid_at, superseded_by
      FROM memories
     WHERE parent_id = ${anchor_id} AND kind = 'belief'
     ORDER BY valid_at ASC, created_at ASC, id ASC
  `;
  return rows.map(r => {
    const okr = (r.meta_json?.okr ?? {}) as Record<string, unknown>;
    const numOrNull = (v: unknown) => (typeof v === 'number' ? v : null);
    return {
      belief_id: r.id, description: r.topic_summary,
      target: numOrNull(okr['target']), direction: (okr['direction'] as KRDirection) ?? 'increase',
      baseline: numOrNull(okr['baseline']), deadline: (okr['deadline'] as string | null) ?? null,
      metric_id: (okr['metric_id'] as string | null) ?? null,
      status: (okr['status'] as string) ?? '', change_kind: (okr['change_kind'] as string | null) ?? null,
      changed_by: (okr['changed_by'] as string | null) ?? null,
      valid_at: Number(r.valid_at), invalid_at: r.invalid_at == null ? null : Number(r.invalid_at),
      superseded_by: r.superseded_by,
    };
  });
}

export async function resolveKR(
  sql: DB, kr_id: string,
  opts: { org_id?: string; metric?: string; metric_id?: string; target?: number; direction?: KRDirection; baseline?: number; ts?: number },
): Promise<boolean> {
  const ts = opts.ts ?? now();
  const org = opts.org_id ?? null;
  const metric_id = await resolveMetricId(sql, org, opts.metric_id, opts.metric);
  if (!metric_id) return false;
  const res = await sql`
    UPDATE key_results
       SET metric_id = ${metric_id}, status = 'metric_backed',
           target = coalesce(${opts.target ?? null}, target),
           direction = coalesce(${opts.direction ?? null}, direction),
           baseline = coalesce(${opts.baseline ?? null}, baseline),
           updated_at = ${ts}
     WHERE id = ${kr_id}
  `;
  if (res.count === 0) return false;
  // Swapping the metric is a definition change too, so it goes into the history — the measurement-swap judgement reads this history.
  const r2 = await sql<Array<{
    org_id: string | null; objective_ref: string; description: string; metric_id: string | null;
    target: number | null; direction: KRDirection | null; baseline: number | null; deadline: string | null;
    status: KRStatus; anchor_id: string | null;
  }>>`SELECT org_id, objective_ref, description, metric_id, target, direction, baseline, deadline, status, anchor_id
        FROM key_results WHERE id = ${kr_id} LIMIT 1`;
  const cur = r2[0]!;
  if (cur.org_id !== null) {
    const anchor = cur.anchor_id ?? await createKRAnchor(sql, cur.org_id, cur.objective_ref, ts);
    const bid = await writeKRBelief(sql, cur.org_id, anchor, {
      description: cur.description,
      target: cur.target == null ? null : Number(cur.target),
      direction: cur.direction ?? 'increase',
      baseline: cur.baseline == null ? null : Number(cur.baseline),
      deadline: cur.deadline, metric_id: cur.metric_id, status: cur.status,
    }, null, 'update', ts);
    await sql`UPDATE key_results SET belief_id = ${bid}, anchor_id = ${anchor} WHERE id = ${kr_id}`;
  }
  return true;
}

async function resolveMetricId(sql: DB, org: string | null, metric_id?: string, name?: string): Promise<string | null> {
  if (metric_id) {
    const rows = await sql<Array<{ id: string }>>`SELECT id FROM metrics WHERE id = ${metric_id} LIMIT 1`;
    return rows.length > 0 ? rows[0]!.id : null;
  }
  if (name) {
    const rows = await sql<Array<{ id: string }>>`
      SELECT id FROM metrics
       WHERE name = ${name} AND ${org === null ? sql`org_id IS NULL` : sql`org_id = ${org}`}
       LIMIT 1
    `;
    return rows.length > 0 ? rows[0]!.id : null;
  }
  return null;
}

const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));

export function computeProgress(direction: KRDirection, current: number | null, target: number | null, baseline: number | null): number | null {
  if (current == null || target == null) return null;
  const base = baseline ?? 0;
  if (direction === 'increase') {
    if (target === base) return current >= target ? 1 : 0;
    return clamp01((current - base) / (target - base));
  }
  if (direction === 'decrease') {
    if (base === target) return current <= target ? 1 : 0;
    return clamp01((base - current) / (base - target));
  }
  // maintain: at-or-better than target (e.g. runway ≥ 12mo)
  if (current >= target) return 1;
  return target === 0 ? 0 : clamp01(current / target);
}

export interface KRWithProgress {
  id: string; objective_ref: string; description: string; status: KRStatus;
  objective_id: string | null;
  objective_title: string | null;
  objective_status: ObjectiveStatus | null;
  objective_quarter: string | null;
  metric_id: string | null; metric_name: string | null; metric_unit: string | null;
  current_value: number | null; observed_at: number | null;
  source_kind: string | null; anchor_id: string | null; metric_status: MetricStatus | null;
  target: number | null; direction: KRDirection; baseline: number | null; deadline: string | null;
  kr_type: KRType;
  progress: number | null;  // 0..1
}

export async function getKRsWithProgress(sql: DB, org_id: string): Promise<KRWithProgress[]> {
  const rows = await sql<Array<{
    id: string; objective_ref: string; description: string; status: KRStatus; metric_id: string | null;
    objective_id: string | null; objective_title: string | null; objective_status: string | null; objective_quarter: string | null;
    target: number | null; direction: KRDirection | null; baseline: number | null; deadline: string | null;
    kr_type: KRType | null;
    metric_name: string | null; metric_unit: string | null; current_value: number | null; observed_at: string | null;
    source_kind: string | null; anchor_id: string | null; metric_status: MetricStatus | null;
  }>>`
    SELECT kr.id, kr.objective_ref, kr.description, kr.status, kr.metric_id,
           kr.objective_id, o.title AS objective_title, o.status AS objective_status, o.quarter AS objective_quarter,
           kr.target, kr.direction, kr.baseline, kr.deadline, kr.anchor_id, kr.kr_type,
           m.name AS metric_name, m.unit AS metric_unit, m.current_value, m.observed_at, m.source_kind, m.status AS metric_status
      FROM key_results kr
      LEFT JOIN metrics m ON m.id = kr.metric_id
      LEFT JOIN objectives o ON o.id = kr.objective_id
     WHERE kr.org_id = ${org_id} AND kr.review_status = 'active'
     ORDER BY kr.objective_ref, kr.created_at, kr.id
  `;
  return rows.map(r => {
    const direction = (r.direction ?? 'increase') as KRDirection;
    const current = r.current_value == null ? null : Number(r.current_value);
    const target = r.target == null ? null : Number(r.target);
    const baseline = r.baseline == null ? null : Number(r.baseline);
    return {
      id: r.id, objective_ref: r.objective_ref, description: r.description, status: r.status,
      objective_id: r.objective_id, objective_title: r.objective_title,
      objective_status: (r.objective_status as ObjectiveStatus | null), objective_quarter: r.objective_quarter,
      metric_id: r.metric_id, metric_name: r.metric_name, metric_unit: r.metric_unit,
      current_value: current, observed_at: r.observed_at == null ? null : Number(r.observed_at),
      source_kind: r.source_kind, anchor_id: r.anchor_id, metric_status: r.metric_status,
      target, direction, baseline, deadline: r.deadline,
      kr_type: (r.kr_type ?? 'committed') as KRType,
      progress: computeProgress(direction, current, target, baseline),
    };
  });
}

function freshness(observed_at: number | null, nowTs: number): string {
  if (observed_at == null) return '';
  const days = (nowTs - observed_at) / 86_400_000;
  if (days < 1) return 'today';
  if (days < 2) return '1d ago';
  return `${Math.floor(days)}d ago`;
}

function renderDrift(drift: number | null, unit: string): string {
  if (drift == null || drift === 0) return '';
  return ` Δ${drift > 0 ? '+' : ''}${drift}${unit}`;
}

function renderValueCell(k: KRWithProgress, nowTs: number, latest?: LatestObservation | null): string {
  const gov = k.metric_status === 'deprecated' ? ' ⚠ metric DEPRECATED'
    : k.metric_status === 'proposed' ? ' ⚠ metric not ratified (proposed)' : '';
  const unit = k.metric_unit ?? '';
  const health = observationHealth(
    { currentValue: k.current_value ?? null, lastObservedAt: latest?.observed_at ?? k.observed_at, latestStatus: latest?.status ?? null },
    nowTs, connectorFreshnessMs(k.source_kind),
  );
  const healthTag = health === 'stale'
    ? (latest?.status === 'not_observed' ? ' ⚠ last refresh NOT OBSERVED (stale)' : ' ⚠ STALE (past freshness)')
    : '';
  if (k.current_value != null) {
    const age = freshness(k.observed_at, nowTs);
    const via = k.source_kind ? `via ${k.source_kind}` : 'manual';
    // If the latest observation failed, do not attach drift — it would be the old change of a stale value.
    const drift = latest?.status === 'observed' ? renderDrift(latest.drift, unit) : '';
    return `${k.current_value}${unit} (${via}${age ? ', ' + age : ''})${drift}${healthTag}${gov}`;
  }
  // With no latest, it was never queried (only active is measured) — writing that the connector gave no value would send people to fix a connector that is fine.
  return (k.source_kind
    ? (latest
      ? `no value yet (source ${k.source_kind} returned none)`
      : `no value yet — never fetched (source ${k.source_kind} bound). Only ratified metrics update automatically`)
    : `no value — no source bound: there is no path for values to come in (no manual input; only okr:write holders can bind a source)`) + gov;
}

export const OFF_TRACK_PROGRESS = 0.5;
const OBJ_OVERLAP_FLOOR = 0.5;

export function isRelaxation(direction: KRDirection, oldTarget: number | null, newTarget: number | null): boolean {
  if (oldTarget == null || newTarget == null || oldTarget === newTarget) return false;
  if (direction === 'decrease') return newTarget > oldTarget;  // must go down but the target was raised = easier
  return newTarget < oldTarget;                                 // increase·maintain: target lowered = easier
}

export type KRChangeVerdict = 'unchanged' | 'tightened' | 'relaxed' | 'goalpost_suspected' | 'measurement_swapped';

export interface KRAudit {
  changeCount: number;
  relaxed: boolean;
  metricSwapped: boolean;
  offTrackRelaxations: number;
  timed: boolean;             // judged by the value at the time of the change? — if false, approximated with the current progress
  verdict: KRChangeVerdict;
  summary: string | null;
}

/** obs must be oldest first (stops at the first observation past ts). Observations in the same millisecond count as the value at that time (<=). */
function valueAsOf(obs: MetricObservation[], ts: number): number | null {
  let best: number | null = null;
  for (const o of obs) { if (o.observed_at <= ts) best = o.value; else break; }
  return best;
}

/** If there is a value history (metricObs), look at off-track by the progress at that time for each easing change; if not, approximate with the current progress. */
export function auditKR(
  hist: KRRevision[], currentProgress: number | null,
  opts: { metricObs?: MetricObservation[]; baseline?: number | null } = {},
): KRAudit {
  if (hist.length <= 1) return { changeCount: 0, relaxed: false, metricSwapped: false, offTrackRelaxations: 0, timed: false, verdict: 'unchanged', summary: null };
  const first = hist[0]!, last = hist[hist.length - 1]!;
  const changeCount = hist.length - 1;
  const relaxed = isRelaxation(last.direction, first.target, last.target);
  const metricSwapped = first.metric_id != null && last.metric_id != null && first.metric_id !== last.metric_id;

  const obs = opts.metricObs;
  const timed = !!(obs && obs.length > 0);
  let offTrackRelaxations = 0, goalpost: boolean;
  if (timed) {
    for (let i = 1; i < hist.length; i++) {
      const prev = hist[i - 1]!, cur = hist[i]!;
      if (!isRelaxation(cur.direction, prev.target, cur.target)) continue;
      const vBefore = valueAsOf(obs!, cur.valid_at);
      const pBefore = computeProgress(prev.direction, vBefore, prev.target, opts.baseline ?? prev.baseline);
      if (pBefore != null && pBefore < OFF_TRACK_PROGRESS) offTrackRelaxations++;
    }
    goalpost = offTrackRelaxations > 0;
  } else {
    goalpost = relaxed && currentProgress != null && currentProgress < OFF_TRACK_PROGRESS;
  }

  const parts: string[] = [];
  if (first.target !== last.target) parts.push(`target ${first.target ?? '?'}→${last.target ?? '?'}`);
  if (metricSwapped) parts.push('measurement swapped');
  else if (first.description !== last.description) parts.push('redefined');
  if (parts.length === 0) parts.push('definition changed');
  const by = last.changed_by ? `, last by ${last.changed_by}` : '';
  const tail = `(${changeCount} change${changeCount > 1 ? 's' : ''}${by})`;

  let verdict: KRChangeVerdict, label: string;
  if (goalpost) {
    verdict = 'goalpost_suspected';
    label = timed
      ? `⚠ goalpost suspected (off-track when changed${offTrackRelaxations > 1 ? ` ×${offTrackRelaxations}` : ''})`
      : '⚠ goalpost suspected (relaxed + off-track, approximate)';
  }
  else if (metricSwapped) { verdict = 'measurement_swapped'; label = '⚠ measurement swapped (Ship of Theseus signal)'; }
  else if (relaxed) { verdict = 'relaxed'; label = '⚠ criteria relaxed (review)'; }
  else { verdict = 'tightened'; label = '⚠ KR changed'; }       // tightened · neutral
  return { changeCount, relaxed, metricSwapped, offTrackRelaxations, timed, verdict, summary: `${label}: ${parts.join(', ')} ${tail}` };
}

export interface ObjectiveAudit {
  objective_ref: string;
  krCount: number;
  overlapRatio: number;       // share of the initial measurement kept (1 = identity kept, 0 = all replaced)
  totalChanges: number;
  reRatifyRecommended: boolean;
  summary: string | null;
}

export function auditObjective(objective_ref: string, krAudits: KRAudit[]): ObjectiveAudit {
  const krCount = krAudits.length;
  const totalChanges = krAudits.reduce((s, a) => s + a.changeCount, 0);
  const swapped = krAudits.filter(a => a.metricSwapped).length;
  const overlapRatio = krCount === 0 ? 1 : (krCount - swapped) / krCount;
  const reRatify = krCount >= 2 && overlapRatio < OBJ_OVERLAP_FLOOR;
  const summary = reRatify
    ? `⚠ Objective re-ratification recommended (KR overlap ${Math.round(overlapRatio * 100)}% < ${OBJ_OVERLAP_FLOOR * 100}%, ${totalChanges} cumulative changes)`
    : null;
  return { objective_ref, krCount, overlapRatio, totalChanges, reRatifyRecommended: reRatify, summary };
}

// Change together with objectives_status_check in the schema — a value added only here makes the write hit the CHECK.
export type ObjectiveStatus = 'draft' | 'proposed' | 'active' | 'closed' | 'archived' | 'rejected';
export interface Objective {
  id: string; org_id: string | null; objective_ref: string;
  title: string; description: string | null;
  quarter: string | null; start_date: string | null; end_date: string | null;
  status: ObjectiveStatus; created_at: number; updated_at: number;
  supersedes_objective_id: string | null;    // the retired objective this one replaced — it only points and inherits nothing
  supersedes_objective_ref: string | null;
}
export interface SetObjectiveOpts {
  org_id?: string | null; objective_ref: string; title: string;
  description?: string | null; quarter?: string | null;
  start_date?: string | null; end_date?: string | null;
  status?: ObjectiveStatus; supersedes_objective_id?: string | null; ts?: number;
}

/** For an ISO date-time, use the written date part as is (do not convert to UTC) — review debt (isReviewOverdue) judges only this form. */
export function parseEndDate(v: string | null | undefined): string | null {
  if (v == null) return null;
  const m = /^(\d{4})([-/])(\d{2})\2(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(v.trim());
  if (!m) return null;
  const d = `${m[1]}-${m[3]}-${m[4]}`;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d ? d : null;   // filters out nonexistent days (Feb 30, etc.)
}

/** Refuse anything that is not a date — a value like a quarter label in end_date would quietly drop out of the review-debt judgement. */
export function normalizeEndDate(v: string | null | undefined): string | null {
  if (v == null || !v.trim()) return null;
  const d = parseEndDate(v);
  if (!d) throw new Error(`end_date must be a calendar date YYYY-MM-DD (an ISO datetime keeps its date part); got "${v.trim().slice(0, 40)}" — a quarter label belongs in quarter`);
  return d;
}

/** status is set only at creation — later transitions go only through setObjectiveStatus, so a metadata update does not roll back the lifecycle. */
export async function setObjective(sql: DB, opts: SetObjectiveOpts): Promise<string> {
  if (!opts.objective_ref?.trim()) throw new Error('setObjective: objective_ref required');
  if (!opts.title?.trim()) throw new Error('setObjective: title required');
  const endDate = normalizeEndDate(opts.end_date);
  const ts = opts.ts ?? now();
  const org = opts.org_id ?? null;
  const rows = await sql<Array<{ id: string }>>`
    INSERT INTO objectives (id, org_id, objective_ref, title, description, quarter, start_date, end_date, status, supersedes_objective_id, created_at, updated_at)
    VALUES (${ulid(ts)}, ${org}, ${opts.objective_ref}, ${opts.title}, ${opts.description ?? null}, ${opts.quarter ?? null},
            ${opts.start_date ?? null}, ${endDate}, ${opts.status ?? 'active'}, ${opts.supersedes_objective_id ?? null}, ${ts}, ${ts})
    ON CONFLICT (org_id, objective_ref) DO UPDATE SET
      title = EXCLUDED.title, description = EXCLUDED.description, quarter = EXCLUDED.quarter,
      start_date = EXCLUDED.start_date, end_date = EXCLUDED.end_date,
      supersedes_objective_id = COALESCE(EXCLUDED.supersedes_objective_id, objectives.supersedes_objective_id), updated_at = ${ts}
    RETURNING id`;
  return rows[0]!.id;
}

/** If missing, create it with objective_ref as the title; if present, leave it — the self-assignment in DO UPDATE is so RETURNING also returns the id of an existing row. */
export async function ensureObjective(sql: DB, org_id: string, objective_ref: string, ts = now()): Promise<string> {
  const rows = await sql<Array<{ id: string }>>`
    INSERT INTO objectives (id, org_id, objective_ref, title, status, created_at, updated_at)
    VALUES (${ulid(ts)}, ${org_id}, ${objective_ref}, ${objective_ref}, 'active', ${ts}, ${ts})
    ON CONFLICT (org_id, objective_ref) DO UPDATE SET updated_at = objectives.updated_at
    RETURNING id`;
  return rows[0]!.id;
}

export interface DerivationDeclaration { source_objective_id: string; derivation_note: string }

// Checks shape only — whether the lineage is right is for review and endorsement. The source only needs to exist at declaration time, not at child creation (so a re-proposal can inherit an objective created after the rejection · same millisecond allowed).
// Cycles are checked only against each child's current revision set — rows of an old revision are not the current relation.
async function validateDerivations(sql: DB, org_id: string, child_id: string | null, decls: DerivationDeclaration[], ts: number): Promise<void> {
  if (decls.length === 0) return;   // [] = withdrawal — nothing to validate
  const ids = decls.map(d => d.source_objective_id);
  if (new Set(ids).size !== ids.length) throw new Error('derived_from: the same source objective is listed twice');
  for (const d of decls) {
    if (!d.source_objective_id?.trim()) throw new Error('derived_from: source_objective_id required');
    if (!d.derivation_note?.trim()) throw new Error(`derived_from: derivation_note required for ${d.source_objective_id} — say what this objective takes over from it`);
    if (child_id && d.source_objective_id === child_id) throw new Error('derived_from: an objective cannot derive from itself');
  }
  const found = await sql<Array<{ id: string; created_at: string | number }>>`
    SELECT id, created_at FROM objectives WHERE id = ANY(${ids}) AND org_id = ${org_id}`;
  const byId = new Map(found.map(r => [r.id, Number(r.created_at)]));
  for (const id of ids) {
    // Do not distinguish a missing one from another organization's — so the existence of another organization's objective is not revealed.
    if (!byId.has(id)) throw new Error(`derived_from: source objective not found: ${id}`);
    if (byId.get(id)! > ts) throw new Error(`derived_from: source ${id} was created after this declaration`);
  }
  if (!child_id) return;
  const cyc = await sql<Array<{ id: string }>>`
    WITH RECURSIVE cur AS (
      SELECT d.child_objective_id AS child, d.source_objective_id AS src
        FROM objective_derivations d
        JOIN objectives o ON o.id = d.child_objective_id AND o.derivation_revision = d.revision
       WHERE d.org_id = ${org_id}
    ), anc(id) AS (
      SELECT unnest(${ids}::text[])
      UNION
      SELECT cur.src FROM cur JOIN anc ON cur.child = anc.id
    ) SELECT id FROM anc WHERE id = ${child_id} LIMIT 1`;
  if (cyc.length > 0) throw new Error('derived_from: this would make a cycle — one of the sources already derives (directly or indirectly) from this objective');
}

/** Rows of an old revision are not deleted (append-only) — the current relation is the revision derivation_revision points to, and with [] only the pointer moves with no rows, which is a withdrawal. */
async function writeDerivationSet(sql: DB, org_id: string, child_id: string, revision: number, decls: DerivationDeclaration[], declared_by: string | null, ts: number): Promise<void> {
  for (const d of decls) {
    await sql`
      INSERT INTO objective_derivations (org_id, child_objective_id, source_objective_id, revision, derivation_note, declared_by, created_at)
      VALUES (${org_id}, ${child_id}, ${d.source_objective_id}, ${revision}, ${d.derivation_note.trim()}, ${declared_by}, ${ts})`;
  }
  await sql`UPDATE objectives SET derivation_revision = ${revision} WHERE id = ${child_id}`;
}

export async function getObjectiveDerivations(sql: DB, org_id: string, objective_id: string): Promise<{
  derived_from: Array<{ source_objective_id: string; derivation_note: string; declared_by: string | null; revision: number; declared_at: number }>;
  derivatives: Array<{ child_objective_id: string; derivation_note: string; declared_by: string | null }>;
}> {
  const from = await sql<Array<{ source_objective_id: string; derivation_note: string; declared_by: string | null; revision: number; created_at: string | number }>>`
    SELECT d.source_objective_id, d.derivation_note, d.declared_by, d.revision, d.created_at
      FROM objective_derivations d JOIN objectives o ON o.id = d.child_objective_id AND o.derivation_revision = d.revision
     WHERE d.org_id = ${org_id} AND d.child_objective_id = ${objective_id}
     ORDER BY d.source_objective_id`;
  const to = await sql<Array<{ child_objective_id: string; derivation_note: string; declared_by: string | null }>>`
    SELECT d.child_objective_id, d.derivation_note, d.declared_by
      FROM objective_derivations d JOIN objectives o ON o.id = d.child_objective_id AND o.derivation_revision = d.revision
     WHERE d.org_id = ${org_id} AND d.source_objective_id = ${objective_id}
     ORDER BY d.child_objective_id`;
  return {
    derived_from: from.map(r => ({ source_objective_id: r.source_objective_id, derivation_note: r.derivation_note, declared_by: r.declared_by, revision: r.revision, declared_at: Number(r.created_at) })),
    derivatives: to.map(r => ({ child_objective_id: r.child_objective_id, derivation_note: r.derivation_note, declared_by: r.declared_by })),
  };
}

/** A new proposal and an edited proposal sit as proposed (endorsement belongs to okr:write). An existing ref is edited only when proposed · rejected; other statuses are left alone. */
export async function proposeObjective(
  sql: DB,
  opts: {
    org_id: string; objective_ref: string; title: string; description?: string | null; quarter?: string | null; supersedes_objective_id?: string | null; proposed_by?: string | null; ts?: number;
    /** If omitted, the previous declaration is kept; [] is an explicit withdrawal. */
    derived_from?: DerivationDeclaration[];
    mission_rationale?: string;
  },
): Promise<{ id: string; status: ObjectiveStatus; created: boolean; revised: boolean; revision: number; previous_status: ObjectiveStatus | null; previous_title: string | null; previous_description: string | null; static_review: ObjectiveReviewResult;
  declarations: 'recorded' | 'unchanged' | 'frozen' }> {
  if (!opts.objective_ref?.trim()) throw new Error('proposeObjective: objective_ref required');
  if (!opts.title?.trim()) throw new Error('proposeObjective: title required');
  if (opts.mission_rationale !== undefined && !opts.mission_rationale.trim()) throw new Error('proposeObjective: mission_rationale must not be empty (omit it to keep the previous one)');
  const ts = opts.ts ?? now();
  const declaring = opts.derived_from !== undefined || opts.mission_rationale !== undefined;
  // It writes several rows without a transaction, so finish validation before writing.
  // A cycle shows only once the child id exists, so for an existing row it is checked once more below (a new row has not been inherited by anyone yet).
  if (opts.derived_from) await validateDerivations(sql, opts.org_id, null, opts.derived_from, ts);
  const static_review = reviewObjective({ title: opts.title, description: opts.description });
  const newId = ulid(ts);
  const rows = await sql<Array<{ id: string }>>`
    INSERT INTO objectives (id, org_id, objective_ref, title, description, quarter, status, supersedes_objective_id, proposed_by, mission_rationale, created_at, updated_at)
    VALUES (${newId}, ${opts.org_id}, ${opts.objective_ref}, ${opts.title}, ${opts.description ?? null}, ${opts.quarter ?? null}, 'proposed', ${opts.supersedes_objective_id ?? null}, ${opts.proposed_by ?? null}, ${opts.mission_rationale ?? null}, ${ts}, ${ts})
    ON CONFLICT (org_id, objective_ref) DO NOTHING
    RETURNING id`;
  const noPrev = { previous_status: null, previous_title: null, previous_description: null };
  if (rows[0]) {
    if (opts.derived_from) await writeDerivationSet(sql, opts.org_id, rows[0].id, 0, opts.derived_from, opts.proposed_by ?? null, ts);
    return { id: rows[0].id, status: 'proposed', created: true, revised: false, revision: 0, ...noPrev, static_review, declarations: declaring ? 'recorded' : 'unchanged' };
  }
  const cur = await sql<Array<{ id: string; status: ObjectiveStatus; title: string; description: string | null; revision: number; reject_reason: string | null; proposed_by: string | null; mission_rationale: string | null }>>`
    SELECT id, status, title, description, revision, reject_reason, proposed_by, mission_rationale FROM objectives
     WHERE org_id = ${opts.org_id} AND objective_ref = ${opts.objective_ref} LIMIT 1`;
  const row = cur[0]!;
  // proposed · rejected are edited in the same row and put back on the review table — only the same row keeps the attached review and audit, and the changed updated_at triggers a re-review.
  // Before overwriting, push the current body and the rejection reason of that time into the history — it is the material for a reviewer to judge whether the rejection reason was resolved.
  if (row.status === 'proposed' || row.status === 'rejected') {
    const revision = row.revision + 1;
    if (opts.derived_from) await validateDerivations(sql, opts.org_id, row.id, opts.derived_from, ts);
    await sql`
      INSERT INTO objective_revisions (id, org_id, objective_id, revision, title, description, status, reject_reason, proposed_by, mission_rationale, superseded_at)
      VALUES (${ulid(ts)}, ${opts.org_id}, ${row.id}, ${row.revision}, ${row.title}, ${row.description},
              ${row.status}, ${row.reject_reason}, ${row.proposed_by}, ${row.mission_rationale}, ${ts})`;
    await sql`UPDATE objectives SET title = ${opts.title}, description = ${opts.description ?? null},
                     status = 'proposed', revision = ${revision},
                     mission_rationale = COALESCE(${opts.mission_rationale ?? null}, mission_rationale),
                     reject_reason = NULL, rejected_at = NULL, rejected_by = NULL, updated_at = ${ts}
              WHERE id = ${row.id} AND status IN ('proposed','rejected')`;
    if (opts.derived_from) await writeDerivationSet(sql, opts.org_id, row.id, revision, opts.derived_from, opts.proposed_by ?? null, ts);
    return { id: row.id, status: 'proposed', created: false, revised: true, revision,
      previous_status: row.status, previous_title: row.title, previous_description: row.description, static_review,
      declarations: declaring ? 'recorded' : 'unchanged' };
  }
  // The lineage of an endorsed · ended objective is frozen — so today's reading does not enter as a past fact. A declaration that came with it is reported as discarded (frozen).
  return { id: row.id, status: row.status, created: false, revised: false, revision: row.revision, ...noPrev, static_review,
    declarations: declaring ? 'frozen' : 'unchanged' };
}

/** This function does not check the transition — permission · the rejection reason · the states that can be rejected are the calling surface's job. The rejection reason is kept on the row because a resident cannot read audit_log. */
export async function setObjectiveStatus(
  sql: DB, org_id: string, objective_ref: string, status: ObjectiveStatus,
  ts = now(), opts: { reason?: string | null; actor?: string | null } = {},
): Promise<boolean> {
  const res = status === 'rejected'
    ? await sql`UPDATE objectives SET status = ${status}, reject_reason = ${opts.reason ?? null},
                       rejected_at = ${ts}, rejected_by = ${opts.actor ?? null}, updated_at = ${ts}
                 WHERE org_id = ${org_id} AND objective_ref = ${objective_ref}`
    : await sql`UPDATE objectives SET status = ${status}, updated_at = ${ts}
                 WHERE org_id = ${org_id} AND objective_ref = ${objective_ref}`;
  return res.count > 0;
}

export interface ObjectiveRevision {
  revision: number; title: string; description: string | null;
  status: string; reject_reason: string | null; proposed_by: string | null; superseded_at: number;
  mission_rationale: string | null;
}
export async function getObjectiveRevisions(
  sql: DB, opts: { org_id: string; objective_ids: string[] },
): Promise<Map<string, ObjectiveRevision[]>> {
  const out = new Map<string, ObjectiveRevision[]>();
  if (opts.objective_ids.length === 0) return out;
  const rows = await sql<Array<{ objective_id: string; revision: number; title: string; description: string | null; status: string; reject_reason: string | null; proposed_by: string | null; superseded_at: string | number; mission_rationale: string | null }>>`
    SELECT objective_id, revision, title, description, status, reject_reason, proposed_by, superseded_at, mission_rationale
      FROM objective_revisions
     WHERE org_id = ${opts.org_id} AND objective_id = ANY(${opts.objective_ids})
     ORDER BY revision ASC`;
  for (const r of rows) {
    out.set(r.objective_id, [...(out.get(r.objective_id) ?? []), {
      revision: r.revision, title: r.title, description: r.description, status: r.status,
      reject_reason: r.reject_reason, proposed_by: r.proposed_by, superseded_at: Number(r.superseded_at),
      mission_rationale: r.mission_rationale ?? null,
    }]);
  }
  return out;
}

function mapObjective(r: { id: string; org_id: string | null; objective_ref: string; title: string; description: string | null; quarter: string | null; start_date: string | null; end_date: string | null; status: string; supersedes_objective_id?: string | null; supersedes_objective_ref?: string | null; created_at: string | number; updated_at: string | number }): Objective {
  return { id: r.id, org_id: r.org_id, objective_ref: r.objective_ref, title: r.title, description: r.description,
    quarter: r.quarter, start_date: r.start_date, end_date: r.end_date, status: r.status as ObjectiveStatus,
    supersedes_objective_id: r.supersedes_objective_id ?? null, supersedes_objective_ref: r.supersedes_objective_ref ?? null,
    created_at: Number(r.created_at), updated_at: Number(r.updated_at) };
}

export async function getObjectives(sql: DB, org_id: string, opts: { activeOnly?: boolean } = {}): Promise<Objective[]> {
  const rows = await sql<Array<Parameters<typeof mapObjective>[0]>>`
    SELECT o.id, o.org_id, o.objective_ref, o.title, o.description, o.quarter, o.start_date, o.end_date, o.status,
           o.supersedes_objective_id, p.objective_ref AS supersedes_objective_ref, o.created_at, o.updated_at
      FROM objectives o LEFT JOIN objectives p ON p.id = o.supersedes_objective_id
     WHERE o.org_id = ${org_id} ORDER BY o.quarter NULLS LAST, o.objective_ref`;
  const all = rows.map(mapObjective);
  return opts.activeOnly ? all.filter(o => o.status === 'active') : all;
}

/** 'Superseded' is a closed objective with an executed migration_plan — this tells it apart from a normal close. */
export async function getSupersededObjectives(sql: DB, org_id: string): Promise<Array<{ id: string; objective_ref: string; title: string; closed_at: number }>> {
  const rows = await sql<Array<{ id: string; objective_ref: string; title: string; updated_at: string | number }>>`
    SELECT o.id, o.objective_ref, o.title, o.updated_at
      FROM objectives o
     WHERE o.org_id = ${org_id} AND o.status = 'closed'
       AND EXISTS (SELECT 1 FROM migration_plans mp WHERE mp.objective_id = o.id AND mp.status = 'executed')
     ORDER BY o.updated_at DESC, o.id DESC`;
  return rows.map(r => ({ id: r.id, objective_ref: r.objective_ref, title: r.title, closed_at: Number(r.updated_at) }));
}

export async function getAlignmentAncestors(sql: DB, objective_id: string): Promise<string[]> {
  const rows = await sql<Array<{ id: string }>>`
    WITH RECURSIVE anc AS (
      SELECT parent_objective_id AS id, 1 AS depth FROM objective_aligns_to WHERE child_objective_id = ${objective_id}
      UNION            -- UNION dedupes (id, depth) — so rows do not multiply in a diamond with a shared ancestor (aggregation is not allowed in the recursive term).
      SELECT a.parent_objective_id, anc.depth + 1 FROM objective_aligns_to a JOIN anc ON a.child_objective_id = anc.id
    ) SELECT id FROM anc GROUP BY id ORDER BY MIN(depth), id`;
  return rows.map(r => r.id);
}

/** Adds an edge without changing the parent (idempotent) — to change the parent, delete the old edge first with unalignObjective. */
export async function alignObjective(sql: DB, child_objective_id: string, parent_objective_id: string, opts: { ts?: number } = {}): Promise<boolean> {
  const ts = opts.ts ?? now();
  if (child_objective_id === parent_objective_id) throw new Error('alignObjective: self_align');
  const rows = await sql<Array<{ id: string; org_id: string | null }>>`
    SELECT id, org_id FROM objectives WHERE id IN (${child_objective_id}, ${parent_objective_id})`;
  const child = rows.find(r => r.id === child_objective_id);
  const parent = rows.find(r => r.id === parent_objective_id);
  if (!child) throw new Error('alignObjective: child_not_found');
  if (!parent) throw new Error('alignObjective: parent_not_found');
  if (child.org_id !== parent.org_id) throw new Error('alignObjective: cross_org');
  // The cycle check is done only here — it is a condition across rows, so a CHECK cannot block it.
  const parentAnc = await getAlignmentAncestors(sql, parent_objective_id);
  if (parentAnc.includes(child_objective_id)) throw new Error('alignObjective: cycle');
  await sql`
    INSERT INTO objective_aligns_to (child_objective_id, parent_objective_id, created_at)
    VALUES (${child_objective_id}, ${parent_objective_id}, ${ts})
    ON CONFLICT (child_objective_id, parent_objective_id) DO UPDATE SET created_at = ${ts}`;
  return true;
}

/** If parent is omitted, deletes all parent edges of the child. */
export async function unalignObjective(sql: DB, child_objective_id: string, parent_objective_id?: string): Promise<boolean> {
  const res = parent_objective_id
    ? await sql`DELETE FROM objective_aligns_to WHERE child_objective_id = ${child_objective_id} AND parent_objective_id = ${parent_objective_id}`
    : await sql`DELETE FROM objective_aligns_to WHERE child_objective_id = ${child_objective_id}`;
  return res.count > 0;
}

/** In the order most recently aligned. */
export async function getObjectiveParents(sql: DB, child_objective_id: string): Promise<string[]> {
  const rows = await sql<Array<{ parent_objective_id: string }>>`
    SELECT parent_objective_id FROM objective_aligns_to WHERE child_objective_id = ${child_objective_id} ORDER BY created_at DESC, parent_objective_id`;
  return rows.map(r => r.parent_objective_id);
}

export async function getObjectiveChildren(sql: DB, parent_objective_id: string): Promise<string[]> {
  const rows = await sql<Array<{ child_objective_id: string }>>`
    SELECT child_objective_id FROM objective_aligns_to WHERE parent_objective_id = ${parent_objective_id} ORDER BY child_objective_id`;
  return rows.map(r => r.child_objective_id);
}

/** Another organization's objective is null, same as a missing one — so the id alone does not reveal another's plan structure. REST and MCP both use this one function. */
export async function getObjectiveAlignmentView(sql: DB, org_id: string, objective_id: string): Promise<{
  objective: { id: string; objective_ref: string; title: string; status: string; supersedes_objective_id: string | null; mission_rationale: string | null };
  parents: string[]; children: string[]; ancestors: string[];
  derived_from: Awaited<ReturnType<typeof getObjectiveDerivations>>['derived_from'];
  derivatives: Awaited<ReturnType<typeof getObjectiveDerivations>>['derivatives'];
  objectives: Record<string, { objective_ref: string; title: string; status: string }>;
} | null> {
  const [self] = await sql<Array<{ id: string; objective_ref: string; title: string; status: string; supersedes_objective_id: string | null; mission_rationale: string | null }>>`
    SELECT id, objective_ref, title, status, supersedes_objective_id, mission_rationale FROM objectives WHERE id = ${objective_id} AND org_id = ${org_id}`;
  if (!self) return null;
  const parents = await getObjectiveParents(sql, objective_id);
  const children = await getObjectiveChildren(sql, objective_id);
  const ancestors = await getAlignmentAncestors(sql, objective_id);
  // Lineage is a different relation from aligns_to, so give it in a different field — if given mixed, the reader mixes them too.
  const { derived_from, derivatives } = await getObjectiveDerivations(sql, org_id, objective_id);
  const ids = [...new Set([...parents, ...children, ...ancestors, ...(self.supersedes_objective_id ? [self.supersedes_objective_id] : []),
    ...derived_from.map(d => d.source_objective_id), ...derivatives.map(d => d.child_objective_id)])];
  const refs = ids.length === 0 ? [] : await sql<Array<{ id: string; objective_ref: string; title: string; status: string }>>`
    SELECT id, objective_ref, title, status FROM objectives WHERE id = ANY(${ids}) AND org_id = ${org_id}`;
  return {
    objective: self, parents, children, ancestors, derived_from, derivatives,
    objectives: Object.fromEntries(refs.map(r => [r.id, { objective_ref: r.objective_ref, title: r.title, status: r.status }])),
  };
}

export async function getObjectiveDescendants(sql: DB, objective_id: string): Promise<string[]> {
  const rows = await sql<Array<{ id: string }>>`
    WITH RECURSIVE dtree AS (
      SELECT child_objective_id AS id FROM objective_aligns_to WHERE parent_objective_id = ${objective_id}
      UNION            -- UNION dedupes — so rows do not grow exponentially on diamond paths.
      SELECT a.child_objective_id FROM objective_aligns_to a JOIN dtree ON a.parent_objective_id = dtree.id
    ) SELECT id FROM dtree`;
  return rows.map(r => r.id);
}

export async function getObjectiveAncestors(sql: DB, objective_id: string): Promise<string[]> {
  const rows = await sql<Array<{ id: string }>>`
    WITH RECURSIVE atree AS (
      SELECT parent_objective_id AS id FROM objective_aligns_to WHERE child_objective_id = ${objective_id}
      UNION
      SELECT a.parent_objective_id FROM objective_aligns_to a JOIN atree ON a.child_objective_id = atree.id
    ) SELECT id FROM atree`;
  return rows.map(r => r.id);
}

export interface ObjectiveReality {
  progress: number | null;
  /** The number of KRs whose progress was actually computed — a KR with no value yet counts only in metric_backed_kr_count. */
  kr_count: number;
  metric_backed_kr_count: number;
}

export async function getObjectiveReality(sql: DB, objective_id: string, opts: { rollup?: boolean } = {}): Promise<ObjectiveReality> {
  const ids = opts.rollup ? [objective_id, ...await getObjectiveDescendants(sql, objective_id)] : [objective_id];
  const rows = await sql<Array<{ direction: KRDirection | null; target: number | null; baseline: number | null; current_value: number | null }>>`
    SELECT kr.direction, kr.target, kr.baseline, m.current_value
      FROM key_results kr LEFT JOIN metrics m ON m.id = kr.metric_id
     WHERE kr.objective_id = ANY(${ids}) AND kr.status = 'metric_backed' AND kr.review_status = 'active'`;
  const ps: number[] = [];
  for (const r of rows) {
    const p = computeProgress((r.direction ?? 'increase') as KRDirection,
      r.current_value == null ? null : Number(r.current_value),
      r.target == null ? null : Number(r.target),
      r.baseline == null ? null : Number(r.baseline));
    if (p != null) ps.push(p);
  }
  if (ps.length === 0) return { progress: null, kr_count: 0, metric_backed_kr_count: rows.length };
  return { progress: ps.reduce((a, b) => a + b, 0) / ps.length, kr_count: ps.length, metric_backed_kr_count: rows.length };
}

export async function setPrimaryOwner(sql: DB, objective_id: string, node_id: string, ts = now()): Promise<boolean> {
  const endorsed = await sql<Array<{ one: number }>>`
    SELECT 1 AS one FROM organization_endorses_objective
     WHERE objective_id = ${objective_id} AND organization_node_id = ${node_id} LIMIT 1`;
  if (endorsed.length === 0) throw new Error('setPrimaryOwner: node must endorse the objective first');
  const res = await sql`UPDATE objectives SET primary_owner_node_id = ${node_id}, updated_at = ${ts} WHERE id = ${objective_id}`;
  return res.count > 0;
}

export async function getPrimaryOwner(sql: DB, objective_id: string): Promise<string | null> {
  const rows = await sql<Array<{ primary_owner_node_id: string | null }>>`
    SELECT primary_owner_node_id FROM objectives WHERE id = ${objective_id}`;
  return rows[0]?.primary_owner_node_id ?? null;
}

/** Picks primary owner → the node of the agent that did the work → root, in that order — putting root first would pile all cost there and lose attribution. It only picks, so it does not create a root. */
export async function resolveCommissioningNode(
  sql: DB, objective_id: string | null | undefined,
  opts: { actingAgent?: string | null; trustDomain?: string | null } = {},
): Promise<string | null> {
  if (objective_id) {
    const owner = await getPrimaryOwner(sql, objective_id);
    if (owner) return owner;
  }
  // Membership can be several (M:N), so pick deterministically the first node by id.
  if (opts.actingAgent) {
    const nodes = await sql<Array<{ organization_node_id: string }>>`
      SELECT organization_node_id FROM organization_node_members
       WHERE agent_id = ${opts.actingAgent} ORDER BY organization_node_id LIMIT 1`;
    if (nodes[0]) return nodes[0].organization_node_id;
  }
  if (opts.trustDomain) {
    const root = await sql<Array<{ id: string }>>`
      SELECT id FROM organization_nodes WHERE trust_domain_id = ${opts.trustDomain} AND is_root LIMIT 1`;
    if (root[0]) return root[0].id;
  }
  return null;
}

// Change KRType together with the key_results.kr_type CHECK in the schema.

export type KRType = 'committed' | 'aspirational' | 'learning';

export function krOffTrackFrame(kr_type: KRType): { label: string; note: string } {
  switch (kr_type) {
    case 'committed':
      // It only describes and does not predict — progress has no time term, so even a freshly ratified KR is caught here from day one.
      return { label: '⚠ Commitment at risk', note: 'a KR the organization committed to is below half of its target (progress without time adjustment) — judge it against the time remaining' };
    case 'aspirational':
      return { label: '↗ Stretch goal behind plan', note: 'a stretch goal is behind plan (not a failure) — look for ways to raise its chance of success' };
    case 'learning':
      return { label: '🔬 Experiment update', note: 'an experiment KR is slower than expected (not a success/failure verdict) — review the results and revise the hypothesis if needed' };
  }
}
export type KRReviewVerdict = 'ok' | 'warn' | 'reject';
export interface KRReviewResult { verdict: KRReviewVerdict; rejects: string[]; warnings: string[] }

// Activity verbs — a KR · objective should be an outcome, not an activity. This is a language-dependent heuristic, so it is used for warnings only.
const ACTIVITY_VERBS = ['consult', 'help', 'analyze', 'participate', 'launch', 'deliver', 'build', 'publish', 'assess', 'coordinate', 'support'];

/** Keep this a pure, deterministic function — the same input must give the same verdict so it can be reproduced in an audit. The classification (grade · producer/verifier) arrives already decided. */
export function reviewKR(input: {
  description: string; kr_type: KRType; direction: KRDirection; target: number | null;
  producer_kind: string | null; verifier_kind: string | null;
  metric_id?: string | null; metric_status?: MetricStatus | null; metric_source_kind?: string | null;
  metric_evidence_grade?: EvidenceGrade | null;
  metric_failed_axes?: string[];
  at_ratify?: boolean;
}): KRReviewResult {
  const rejects: string[] = [], warnings: string[] = [];
  const { producer_kind: p, verifier_kind: v } = input;

  // Rule 1 — committed needs an evidence grade of medium or higher. producer ≠ verifier alone is not enough — a value the server counts deterministically can also be pushed up by the organization's actions (deterministic ≠ independent).
  // aspirational · learning are not covered — not only what can be measured matters.
  if (input.kr_type === 'committed' && input.metric_id) {
    const grade = input.metric_evidence_grade ?? null;
    if (grade !== 'strong' && grade !== 'medium') {
      // The refusal wording says only what is lacking and what properties would make it eligible — it must be fixable but must not set the objective for them.
      const why = input.metric_failed_axes?.length ? input.metric_failed_axes.join(' · ') : 'grade not decided';
      rejects.push(`Evidence Eligibility: a committed KR needs an evidence grade of medium or higher (now ${grade ?? 'ungraded'}). `
        + `Failing axes — ${why}. `
        + 'To qualify, what is observed must be outside the organization\'s write access: it needs a source whose population the server fixes, or an external source. '
        + 'If what you are measuring is the organization\'s own activity, the KR should be aspirational or learning.');
    }
  } else if (p && v && p === v && input.kr_type !== 'committed') {
    warnings.push(`Producer==Verifier (${p}) — self-referential evidence. It passes because it is ${input.kr_type}, but it is not independent`);
  }

  const desc = input.description.toLowerCase();
  const hit = ACTIVITY_VERBS.find(w => new RegExp(`\\b${w}`).test(desc));
  if (hit) warnings.push(`looks like an activity ('${hit}...') — a KR is an outcome, not an activity`);

  if (input.direction === 'maintain' && input.target == null) warnings.push('maintain without a target');

  // Rule 4 — committed must be measurable by number (otherwise progress is null and the review becomes unmeasured).
  // A warning at proposal, a refusal at activation (at_ratify) — a proposal should be cheap and the metric may come separately, so the order is enforced at ratification.
  if (input.kr_type === 'committed') {
    const missing: string[] = [];
    if (!input.metric_id) missing.push('no metric linked');
    else if (input.metric_status !== 'active') missing.push(`the metric is ${input.metric_status ?? 'unknown'} (not active)`);
    if (input.metric_id && !input.metric_source_kind) missing.push('the metric has no source bound — the organization has no way to get values');
    if (input.target == null) missing.push('no target — progress cannot be computed');
    if (missing.length) {
      const msg = `Measurability: a committed KR must be measurable as a number — ${missing.join(' · ')}. `
        + 'Activated as it is, progress would be null and the retrospective outcome would come out unmeasured.';
      if (input.at_ratify) rejects.push(msg); else warnings.push(msg);
    }
  }

  const verdict: KRReviewVerdict = rejects.length ? 'reject' : warnings.length ? 'warn' : 'ok';
  return { verdict, rejects, warnings };
}

function krReviewGateOn(): boolean {
  return switchOn('SEDEON_KR_REVIEW');
}

export interface ObjectiveReviewResult { verdict: 'ok' | 'warn'; warnings: string[] }
/** Only warns — an objective is a chosen direction, so there is nothing to call 'wrong' deterministically, and judging nuance is the Steward's job. */
export function reviewObjective(input: { title: string; description?: string | null }): ObjectiveReviewResult {
  const warnings: string[] = [];
  const title = (input.title ?? '').trim();
  const hay = `${title} ${input.description ?? ''}`.toLowerCase();
  const hit = ACTIVITY_VERBS.find(w => new RegExp(`\\b${w}`).test(hay));
  if (hit) warnings.push(`looks like an activity ('${hit}...') — an Objective is an outcome or direction, not a task`);
  if (title.length < 8) warnings.push('the title is very short — the direction may be underspecified');
  return { verdict: warnings.length ? 'warn' : 'ok', warnings };
}

export async function renderOkrProgress(sql: DB, org_id: string, opts: { nowTs?: number; agent_id?: string } = {}): Promise<string> {
  let krs = await getKRsWithProgress(sql, org_id);
  // A resident that belongs to a node narrows to its own working set — this is not access control, it only narrows the always-loaded view (other OKRs can still be queried).
  // With no node, it is the whole organization.
  let workingSet: Set<string> | null = null;
  let outsideKRs = 0;   // counts only active KRs that would have shown without narrowing (an objective that is not active is not shown anyway)
  if (opts.agent_id) {
    const { getAgentWorkingSetObjectives } = await import('./routing.ts');
    workingSet = await getAgentWorkingSetObjectives(sql, opts.agent_id);
    if (workingSet !== null) {
      const ws = workingSet;
      const inScope = (k: KRWithProgress): boolean => k.objective_id == null || ws.has(k.objective_id);   // legacy (no FK) is kept
      outsideKRs = krs.filter(k => !inScope(k) && (k.objective_status == null || k.objective_status === 'active')).length;
      krs = krs.filter(inScope);
    }
  }
  const nowTs = opts.nowTs ?? now();
  // An endorsed objective shows even with no active KR — if KRs were the only entrance to this section, endorsed objectives would vanish entirely.
  // Objectives are narrowed by the same working set as KRs — otherwise a resident with only KRs narrowed reads the falsehood 'no active KR'.
  const activeObjectives = await sql<Array<{ id: string; objective_ref: string; title: string; quarter: string | null }>>`
    SELECT id, objective_ref, title, quarter FROM objectives
     WHERE org_id = ${org_id} AND status = 'active' ORDER BY objective_ref`;
  const visibleObjectives = workingSet === null ? activeObjectives : activeObjectives.filter(o => workingSet!.has(o.id));
  // When narrowed, state only the count and where to read — it must not drop out without a trace, but listing titles too defeats the narrowing.
  const outsideObjectives = activeObjectives.length - visibleObjectives.length;
  const narrowedLine = outsideObjectives > 0 || outsideKRs > 0
    ? `(+${outsideObjectives} active objective${outsideObjectives === 1 ? '' : 's'} · ${outsideKRs} active KR${outsideKRs === 1 ? '' : 's'} `
      + 'outside your org node\'s working set — not shown here; okr.list_objectives · okr.list_krs list them)'
    : '';
  if (krs.length === 0) {
    if (visibleObjectives.length === 0) return narrowedLine ? `## OKR Progress\n${narrowedLine}` : '';
    const out = ['## OKR Progress'];
    for (const o of visibleObjectives) {
      out.push(`### ${o.title}${o.quarter ? ` (${o.quarter})` : ''} [${o.objective_ref}]`);
      out.push('  ⚠ no active KR — the objective is adopted, but nothing says how to judge whether it is achieved'
        + ' (a proposed KR becomes active only when Authority ratifies it)');
    }
    if (narrowedLine) out.push(narrowedLine);
    return out.join('\n');
  }
  const byObj = new Map<string, KRWithProgress[]>();
  for (const k of krs) {
    const arr = byObj.get(k.objective_ref) ?? [];
    arr.push(k);
    byObj.set(k.objective_ref, arr);
  }
  const lines: string[] = [];
  // Active KRs left out because their objective is not active are counted — ratification does not look at the objective status, so an active KR can exist under a proposed objective.
  const skippedInactive: Array<{ ref: string; status: string; n: number }> = [];
  for (const [obj, list] of byObj) {
    const first = list[0]!;   // the same objective_ref group has the same objective metadata
    if (first.objective_status != null && first.objective_status !== 'active') {
      skippedInactive.push({ ref: obj, status: first.objective_status, n: list.length });
      continue;
    }
    const krLines: string[] = [];
    // If there is no committed, show it — if filled by learning alone, the gate is never hit. Do not block, just make it visible, leaving the judgement to the Authority.
    if (list.length > 0 && list.every(k => k.kr_type !== 'committed')) {
      const mix = (['committed', 'aspirational', 'learning'] as const)
        .map(t => `${t} ${list.filter(k => k.kr_type === t).length}`).join(' · ');
      krLines.push(`  ⚠ no committed KR (${mix}) — the organization has committed to nothing for this objective (the measurement gate does not apply)`);
    }
    const audits: KRAudit[] = [];      // metric-backed KRs only — the denominator of Objective overlap
    for (const k of list) {
      // Put the KR id on every line — it is the object the resident passes to its next action (progress report · verdict request · retirement proposal).
      if (k.status === 'unresolved' || k.metric_id == null) {
        krLines.push(`- [unresolved] ${k.description} — no metric bound yet · id=${k.id}`);
        continue;
      }
      const unit = k.metric_unit ?? '';
      const tgt = k.target == null ? '?' : `${k.target}${unit}`;
      const pct = k.progress == null ? '' : ` — ${Math.round(k.progress * 100)}%`;
      const latest = await getLatestObservation(sql, k.metric_id);
      krLines.push(`- ${k.description}: ${renderValueCell(k, nowTs, latest)} / ${tgt} (${k.metric_name})${pct} · id=${k.id}`);
      if (k.progress != null && k.progress < OFF_TRACK_PROGRESS) {
        const frame = krOffTrackFrame(k.kr_type);
        krLines.push(`  ${frame.label} — ${frame.note}`);
      }
      // Pick the observation at each change time — judging with a capped history would judge a change beyond the cap by the wrong value.
      const krHist = await getKRHistory(sql, k.id);
      const metricObs = krHist.length > 1   // with no change, auditKR does not look at values
        ? await getMetricValuesAt(sql, k.metric_id, krHist.map(h => h.valid_at), { includeLatest: true }) : [];
      const audit = auditKR(krHist, k.progress, { metricObs, baseline: k.baseline });
      audits.push(audit);
      if (audit.summary) krLines.push(`  ${audit.summary}`);
    }
    const objAudit = auditObjective(obj, audits);
    const header = first.objective_title
      ? `${first.objective_title}${first.objective_quarter ? ` (${first.objective_quarter})` : ''}`
      : obj;
    lines.push(`### ${header}${objAudit.summary ? `\n  ${objAudit.summary}` : ''}`);
    lines.push(...krLines);
  }
  // Also emit an endorsed objective that has no active KR — the loop above builds its keys from KRs, so such an objective would not get a single line.
  const shown = new Set(krs.map(k => k.objective_ref));
  for (const o of visibleObjectives) {
    if (shown.has(o.objective_ref)) continue;
    lines.push(`### ${o.title}${o.quarter ? ` (${o.quarter})` : ''} [${o.objective_ref}]`);
    lines.push('  ⚠ no active KR — the objective is adopted, but nothing says how to judge whether it is achieved'
      + ' (a proposed KR becomes active only when Authority ratifies it)');
  }
  const inactiveLine = renderSkippedInactive(skippedInactive);
  if (inactiveLine) lines.push(inactiveLine);
  if (narrowedLine) lines.push(narrowedLine);
  return lines.length === 0 ? '' : `## OKR Progress\n${lines.join('\n')}`;
}

/** Names only the first few objectives and gives the rest as a count — the preamble is always loaded. */
function renderSkippedInactive(groups: Array<{ ref: string; status: string; n: number }>): string {
  if (groups.length === 0) return '';
  const total = groups.reduce((a, g) => a + g.n, 0);
  // Active KRs under an objective not yet endorsed (proposed·draft·rejected) come first — they are the ones not to miss, ahead of those of ended objectives (closed·archived).
  const ended = (s: string): boolean => s === 'closed' || s === 'archived';
  const ordered = [...groups].sort((a, b) => Number(ended(a.status)) - Number(ended(b.status)));
  const MAX_NAMED = 6;
  const named = ordered.slice(0, MAX_NAMED).map(g => `${g.ref} [${g.status}] ×${g.n}`).join(', ');
  const rest = ordered.length > MAX_NAMED ? ` +${ordered.length - MAX_NAMED} more objectives` : '';
  return `(${total} active KR${total === 1 ? '' : 's'} under objectives that are not active — not shown here: ${named}${rest}; okr.list_krs lists them)`;
}
