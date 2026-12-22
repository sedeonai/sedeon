import { isSealed, onSeal, SealedError } from './seal.ts';
import type { DB } from './db.ts';
import { githubConnector } from './adapters/github.ts';
import { linearConnector } from './adapters/linear.ts';
import { sentryConnector } from './adapters/sentry.ts';

export interface ConnectorCtx {
  org_id: string;
  config: Record<string, unknown>;
  nowTs: number;
}

export interface EvidenceCandidate { producer_kind: string; verifier_kind: string; rationale: string }

export type Provenance = 'external' | 'system_derived' | 'self_report';
export type EvidenceGrade = 'strong' | 'medium' | 'weak';
export interface EvidenceCapability {
  provenance: Provenance;
  outcome_selectable_by_producer: boolean;
  population_selectable_by_producer: boolean;
  rationale: string;
}

/** The grade is decided only in this table in code — if an agent could change it or a metric proposer could declare it, the whole independence judgement would be meaningless. */
const CAPABILITY: Record<string, EvidenceCapability> = {
  event_count:            { provenance: 'system_derived', outcome_selectable_by_producer: false, population_selectable_by_producer: true,  rationale: 'the org emits the events, so the organization makes the population' },
  meeting_count:          { provenance: 'system_derived', outcome_selectable_by_producer: false, population_selectable_by_producer: true,  rationale: 'it rises when meetings are held — the population is up to the organization' },
  message_volume:         { provenance: 'system_derived', outcome_selectable_by_producer: false, population_selectable_by_producer: true,  rationale: 'it rises when messages are sent' },
  canon_count:            { provenance: 'system_derived', outcome_selectable_by_producer: false, population_selectable_by_producer: true,  rationale: 'the organization does the canon promotion' },
  allocator_telemetry:    { provenance: 'system_derived', outcome_selectable_by_producer: false, population_selectable_by_producer: true,  rationale: 'the organization\'s task mix is the telemetry population' },
  action_completion_rate: { provenance: 'system_derived', outcome_selectable_by_producer: true,  population_selectable_by_producer: true,  rationale: 'the owner self-declares action completion, and the organization creates the actions too' },
  job_success_rate:       { provenance: 'system_derived', outcome_selectable_by_producer: false, population_selectable_by_producer: true,  rationale: 'the runtime decides job success, but the organization\'s activity decides which jobs are in the denominator' },
  planning_review_pairs:  { provenance: 'system_derived', outcome_selectable_by_producer: false, population_selectable_by_producer: true,  rationale: 'the server fixes the author (no impersonation), but the organization makes both the proposals and the reviews — the population is up to the organization' },
  github:                 { provenance: 'external', outcome_selectable_by_producer: false, population_selectable_by_producer: false, rationale: 'an observation of a system outside the organization' },
  linear:                 { provenance: 'external', outcome_selectable_by_producer: false, population_selectable_by_producer: false, rationale: 'an observation of a system outside the organization' },
  sentry:                 { provenance: 'external', outcome_selectable_by_producer: false, population_selectable_by_producer: false, rationale: 'an observation of a system outside the organization' },
};

/** A grade above the default is given only for the config combinations listed here — an unknown config is not computed upward. */
interface ApprovedVariant { match: Record<string, string>; capability: EvidenceCapability }
const APPROVED_CONFIGS: Record<string, ApprovedVariant[]> = {
  // Do not widen to every job cron made — the child jobs heartbeat emits vary in composition with organization activity, so the population would be tied to the organization again.
  job_success_rate: [{
    match: { kind: 'org_heartbeat' },
    capability: { provenance: 'system_derived', outcome_selectable_by_producer: false, population_selectable_by_producer: false,
      rationale: 'org_heartbeat is written only by cron — the population is fixed outside the organization and the runtime decides success' },
  }],
};

/** An unknown kind or a non-built-in instance is null — treated as ineligible (weak). */
export function connectorCapability(kind: string, config: Record<string, unknown> | null): EvidenceCapability | null {
  if (!isBuiltinConnector(kind)) return null;
  const base = CAPABILITY[kind];
  if (!base) return null;
  let cap = base;
  for (const v of APPROVED_CONFIGS[kind] ?? []) {
    if (Object.entries(v.match).every(([k, val]) => String((config ?? {})[k] ?? '') === val)) { cap = v.capability; break; }
  }
  // A connector's own evidence is used only to lower the grade — an external connector can also count the organization's own state depending on config.
  const ev = connectorEvidenceCandidate(kind, config);
  if (ev && (ev.verifier_kind === 'org' || ev.producer_kind === ev.verifier_kind)) {
    return {
      provenance: cap.provenance === 'external' ? 'system_derived' : cap.provenance,
      outcome_selectable_by_producer: cap.outcome_selectable_by_producer,
      population_selectable_by_producer: true,
      rationale: `this ${kind} config counts the organization's own state (${ev.rationale}) — the population is up to the organization`,
    };
  }
  return cap;
}

export function evidenceCeiling(cap: EvidenceCapability | null): EvidenceGrade {
  if (!cap) return 'weak';
  if (cap.provenance === 'self_report') return 'weak';
  if (cap.outcome_selectable_by_producer) return 'weak';
  if (cap.population_selectable_by_producer) return 'weak';
  return cap.provenance === 'external' ? 'strong' : 'medium';
}

export function failedIndependenceAxes(cap: EvidenceCapability | null): string[] {
  if (!cap) return ['A/B/C unknown (unregistered source)'];
  const out: string[] = [];
  if (cap.provenance === 'self_report') out.push('A(provenance): the value is the organization\'s own account');
  if (cap.outcome_selectable_by_producer) out.push('B(outcome): the organization declares achievement itself');
  if (cap.population_selectable_by_producer) out.push('C(population): the organization\'s activity makes the evaluated population');
  return out;
}

// A connector receives only a read-only capability bound to an org, not raw sql — to prevent reading or deleting another org by mistake; it is not a sandbox (it runs in the same process).
export interface CountFilter { col: string; value: string | string[] }   // string=eq / array=IN
export interface CountOpts { since?: number; where?: CountFilter[] }
export interface ConnectorRuntime {
  readonly org_id: string;
  readonly config: Record<string, unknown>;
  now(): number;
  /** A read-only COUNT bound to an org — source and filter columns are chosen only from an allowlist set by code, and values are bound. */
  count(source: string, opts?: CountOpts): Promise<number>;
  /** Answers only names defined by code — an unknown name is null. */
  osSignal(name: string, args?: Record<string, unknown>): Promise<number | null>;
}

/** If evaluate cannot produce a value it returns null, not 0 — so it is recorded as an observation failure and the previous value is preserved. */
export interface Connector {
  kind: string;
  evaluate(rt: ConnectorRuntime): Promise<number | null>;
  /** Maximum age allowed (ms) — if null or absent, staleness is not considered. */
  freshnessMs?(): number | null;
  evidence?(config: Record<string, unknown> | null): EvidenceCandidate | null;
  /** For an installed package it must equal the manifest's version — if different, install and load are refused. */
  version?(): string;
  /** Accepted config key → description for people — value formats are not enforced, so validation is up to evaluate. */
  configKeys?(): Record<string, string>;
}

const REGISTRY = new Map<string, Connector>();
/** After sealing, registration and release go only through this token — an ordinary argument can be forged, so a module-internal value handed out once proves the caller is the loader. */
const LOADER_TOKEN: unique symbol = Symbol('connector-loader');
let loaderTokenClaimed = false;
export function claimConnectorLoaderToken(): symbol {
  if (loaderTokenClaimed) throw new Error('connector loader token already claimed');
  loaderTokenClaimed = true;
  return LOADER_TOKEN;
}
export function registerConnector(c: Connector, token?: symbol): void {
  if (isSealed()) {
    if (token !== LOADER_TOKEN) throw new SealedError('registerConnector', `kind '${c.kind}'`);
    if (reservedConnectorKinds().has(c.kind)) throw new SealedError('registerConnector', `kind '${c.kind}' is reserved for a built-in`);
  }
  REGISTRY.set(c.kind, c);
}
/** A built-in is restored, not deleted — when releasing a registration that overwrote the same kind, the built-in must not disappear with it. */
export function unregisterConnector(kind: string, token?: symbol): boolean {
  if (isSealed() && token !== LOADER_TOKEN) throw new SealedError('unregisterConnector', `kind '${kind}'`);
  const b = BUILTIN_CONNECTORS.get(kind);
  if (!b) return REGISTRY.delete(kind);
  const shadowed = REGISTRY.get(kind) !== b;
  REGISTRY.set(kind, b);
  return shadowed;
}
export function getConnector(kind: string): Connector | undefined { return REGISTRY.get(kind); }
export function listConnectorKinds(): string[] { return [...REGISTRY.keys()]; }
export function connectorVersion(kind: string | null | undefined): string | null {
  return kind ? (REGISTRY.get(kind)?.version?.() ?? null) : null;
}
export function connectorFreshnessMs(kind: string | null): number | null {
  return kind ? (REGISTRY.get(kind)?.freshnessMs?.() ?? null) : null;
}
export function connectorEvidenceCandidate(
  source_kind: string | null | undefined,
  config?: Record<string, unknown> | null,
): EvidenceCandidate | null {
  return source_kind ? (REGISTRY.get(source_kind)?.evidence?.(config ?? null) ?? null) : null;
}

interface CountableSource { table: string; timeCol: string; filterCols: readonly string[]; base?: string }
const COUNTABLE: Record<string, CountableSource> = {
  events:        { table: 'events',       timeCol: 'ts',         filterCols: ['kind'] },
  meetings:      { table: 'meetings',     timeCol: 'created_at', filterCols: ['state', 'outcome'] },
  messages:      { table: 'messages',     timeCol: 'ts',         filterCols: ['speech_act'] },
  jobs:          { table: 'jobs',         timeCol: 'created_at', filterCols: ['kind', 'state'] },
  action_items:  { table: 'action_items', timeCol: 'created_at', filterCols: ['status'] },
  canon_beliefs: { table: 'memories',     timeCol: 'valid_at',   filterCols: [], base: `kind = 'belief' AND invalid_at IS NULL AND meta_json->>'canon' = 'true'` },
};

export function makeConnectorRuntime(sql: DB, ctx: ConnectorCtx): ConnectorRuntime {
  return {
    org_id: ctx.org_id,
    config: ctx.config,
    now: () => ctx.nowTs,
    async count(source, opts = {}) {
      const s = COUNTABLE[source];
      if (!s) throw new Error(`connector runtime: unknown countable source '${source}'`);
      const clauses = [sql`org_id = ${ctx.org_id}`];
      if (s.base) clauses.push(sql.unsafe(s.base));                        // base is a code constant, so attaching it with unsafe is fine — no outside value goes in
      if (opts.since != null && opts.since > 0) clauses.push(sql`${sql(s.timeCol)} >= ${opts.since}`);
      for (const f of opts.where ?? []) {
        if (!s.filterCols.includes(f.col)) throw new Error(`connector runtime: filter col '${f.col}' not allowed on '${source}'`);
        clauses.push(Array.isArray(f.value) ? sql`${sql(f.col)} = ANY(${f.value})` : sql`${sql(f.col)} = ${f.value}`);
      }
      const where = clauses.reduce((acc, c) => sql`${acc} AND ${c}`);
      const rows = await sql<Array<{ n: string }>>`SELECT count(*)::text AS n FROM ${sql(s.table)} WHERE ${where}`;
      return Number(rows[0]?.n ?? 0);
    },
    async osSignal(name, args = {}) {
      if (name === 'allocator_telemetry') {
        const requested = typeof args['field'] === 'string' ? (args['field'] as string) : 'explore_exploit_ratio';
        const field = (ALLOCATOR_FIELDS as readonly string[]).includes(requested) ? requested : 'explore_exploit_ratio';
        const { allocateExploration, computeAllocatorTelemetry } = await import('./allocator.ts');
        const plan = await allocateExploration(sql, { org_id: ctx.org_id });
        const tele = await computeAllocatorTelemetry(sql, plan, { org_id: ctx.org_id }) as unknown as Record<string, number>;
        const v = tele[field];
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
      }
      // The number of cycles in which a non-proposer resident reviewed and the proposer replied — count() cannot express a join or correlated condition, so it is a code-defined signal (raw sql is not opened to connectors).
      if (name === 'planning_review_pairs') {
        const tk = typeof args['target_kind'] === 'string' ? (args['target_kind'] as string) : null;
        const since = typeof args['since'] === 'number' ? (args['since'] as number) : 0;
        const kindFilter = tk === 'objective' || tk === 'kr' ? sql`AND r.target_kind = ${tk}` : sql``;
        const [row] = await sql<Array<{ c: number }>>`
          SELECT count(*)::int AS c
            FROM planning_reviews r
            LEFT JOIN objectives  o ON r.target_kind = 'objective' AND o.id = r.target_id AND o.org_id = r.org_id
            LEFT JOIN key_results k ON r.target_kind = 'kr'        AND k.id = r.target_id AND k.org_id = r.org_id
           WHERE r.org_id = ${ctx.org_id} AND r.reply_to IS NULL AND r.created_at >= ${since} ${kindFilter}
             AND coalesce(o.proposed_by, k.proposed_by) IS NOT NULL
             AND coalesce(o.proposed_by, k.proposed_by) <> r.author
             AND EXISTS (
               SELECT 1 FROM planning_reviews rr
                WHERE rr.org_id = r.org_id AND rr.reply_to = r.id
                  AND rr.author = coalesce(o.proposed_by, k.proposed_by))`;
        return row ? Number(row.c) : null;
      }
      return null;
    },
  };
}

const cfgStr = (c: Record<string, unknown>, k: string): string | null =>
  typeof c[k] === 'string' ? (c[k] as string) : null;
const cfgNum = (c: Record<string, unknown>, k: string): number | null =>
  typeof c[k] === 'number' && Number.isFinite(c[k] as number) ? (c[k] as number) : null;

const ALLOCATOR_FIELDS = ['explore_exploit_ratio', 'exploit_gini', 'shannon_entropy', 'new_dimension_ratio', 'suppressed_count'] as const;

const INTERNAL_EVIDENCE: Record<string, EvidenceCandidate> = {
  canon_count:            { producer_kind: 'org', verifier_kind: 'org', rationale: 'the org creates canon · the org DB counts it (self-referential)' },
  meeting_count:          { producer_kind: 'org', verifier_kind: 'org', rationale: 'the org holds meetings · the org DB counts them (self-referential)' },
  message_volume:         { producer_kind: 'org', verifier_kind: 'org', rationale: 'the org sends messages · the org DB counts them (self-referential)' },
  event_count:            { producer_kind: 'org', verifier_kind: 'org', rationale: 'the org emits events · the org DB counts them (self-referential)' },
  allocator_telemetry:    { producer_kind: 'org', verifier_kind: 'org', rationale: 'the org allocator\'s output · its own telemetry (self-referential)' },
  action_completion_rate: { producer_kind: 'org', verifier_kind: 'org', rationale: 'the owner self-declares action completion (self-referential — reclassify once external verification is attached)' },
  job_success_rate:       { producer_kind: 'org', verifier_kind: 'system', rationale: 'job success = a machine verdict by the runtime (not a narrative)' },
  planning_review_pairs:  { producer_kind: 'org', verifier_kind: 'org', rationale: 'reviewers are residents of the same organization — author impersonation is blocked, but the verifier is not outside the organization' },
};

const BUILTIN_CONFIG_KEYS: Record<string, Record<string, string>> = {
  event_count:            { window_days: 'aggregation window (days). Omit for all time', event_kind: "limit to events.kind (e.g. 'observation')" },
  meeting_count:          { window_days: 'aggregation window (days). Omit for all time', state: "limit to meeting.state (e.g. 'closed')", outcome: "limit by outcome — 'decided' counts actual decisions" },
  message_volume:         { window_days: 'aggregation window (days). Omit for all time', speech_act: "limit to speech_act (e.g. 'DECIDE')" },
  job_success_rate:       { window_days: 'aggregation window (days). Omit for all time', kind: 'limit to a job kind' },
  allocator_telemetry:    { field: `which telemetry field — ${ALLOCATOR_FIELDS.join(' | ')} (default explore_exploit_ratio)` },
  canon_count:            { window_days: 'aggregation window (days). Omit for all time' },
  action_completion_rate: { window_days: 'aggregation window (days). Omit for all time' },
  planning_review_pairs:  { window_days: 'aggregation window (days). Omit for all time', target_kind: "limit to 'objective' | 'kr'. Omit for both" },
};

function builtin(kind: string, evaluate: Connector['evaluate']): Connector {
  return {
    kind, evaluate,
    evidence: () => INTERNAL_EVIDENCE[kind] ?? null,
    ...(BUILTIN_CONFIG_KEYS[kind] ? { configKeys: () => BUILTIN_CONFIG_KEYS[kind]! } : {}),
  };
}

const sinceFrom = (config: Record<string, unknown>, nowTs: number): number => {
  const windowDays = cfgNum(config, 'window_days');
  return windowDays != null ? nowTs - windowDays * 86_400_000 : 0;
};

registerConnector(builtin('event_count', async (rt) => {
  const kind = cfgStr(rt.config, 'event_kind');
  return rt.count('events', { since: sinceFrom(rt.config, rt.now()), ...(kind ? { where: [{ col: 'kind', value: kind }] } : {}) });
}));

registerConnector(builtin('meeting_count', async (rt) => {
  const where: CountFilter[] = [];
  const state = cfgStr(rt.config, 'state'); if (state) where.push({ col: 'state', value: state });
  const outcome = cfgStr(rt.config, 'outcome'); if (outcome) where.push({ col: 'outcome', value: outcome });
  return rt.count('meetings', { since: sinceFrom(rt.config, rt.now()), where });
}));

registerConnector(builtin('message_volume', async (rt) => {
  const act = cfgStr(rt.config, 'speech_act');
  return rt.count('messages', { since: sinceFrom(rt.config, rt.now()), ...(act ? { where: [{ col: 'speech_act', value: act }] } : {}) });
}));

registerConnector(builtin('job_success_rate', async (rt) => {
  const since = sinceFrom(rt.config, rt.now());
  const kf: CountFilter[] = cfgStr(rt.config, 'kind') ? [{ col: 'kind', value: cfgStr(rt.config, 'kind')! }] : [];
  const terminal = await rt.count('jobs', { since, where: [...kf, { col: 'state', value: ['done', 'failed'] }] });
  if (terminal === 0) return null;
  const done = await rt.count('jobs', { since, where: [...kf, { col: 'state', value: 'done' }] });
  return done / terminal;
}));

registerConnector(builtin('allocator_telemetry', async (rt) =>
  rt.osSignal('allocator_telemetry', { field: cfgStr(rt.config, 'field') ?? 'explore_exploit_ratio' }),
));

registerConnector(builtin('canon_count', async (rt) =>
  rt.count('canon_beliefs', { since: sinceFrom(rt.config, rt.now()) }),
));

registerConnector(builtin('planning_review_pairs', async (rt) =>
  rt.osSignal('planning_review_pairs', {
    since: sinceFrom(rt.config, rt.now()),
    ...(cfgStr(rt.config, 'target_kind') ? { target_kind: cfgStr(rt.config, 'target_kind')! } : {}),
  }),
));

registerConnector(builtin('action_completion_rate', async (rt) => {
  const since = sinceFrom(rt.config, rt.now());
  const total = await rt.count('action_items', { since });
  if (total === 0) return null;
  const done = await rt.count('action_items', { since, where: [{ col: 'status', value: 'done' }] });
  return done / total;
}));

for (const c of [githubConnector, linearConnector, sentryConnector]) registerConnector(c);

// Freeze the registry at the end of module initialization as the built-ins — every built-in registration must be above this line (reservation, grade and disable look at this table).
const BUILTIN_CONNECTORS: ReadonlyMap<string, Connector> = new Map(REGISTRY);
onSeal(() => {
  const replaced = [...BUILTIN_CONNECTORS].filter(([k, b]) => REGISTRY.get(k) !== b).map(([k]) => k);
  return replaced.length ? `built-in connectors replaced before seal: ${replaced.join(', ')}` : null;
});
/** Distinguished by object, not name — a registration that overwrote the same kind does not receive the built-in grade or the 'builtin' lineage. */
export function isBuiltinConnector(kind: string): boolean {
  const b = BUILTIN_CONNECTORS.get(kind);
  return b !== undefined && REGISTRY.get(kind) === b;
}
/** Kinds an install package cannot use — built-ins ∪ grade-table keys (also blocks names that have only a grade with no code). */
export function reservedConnectorKinds(): ReadonlySet<string> {
  return new Set([...BUILTIN_CONNECTORS.keys(), ...Object.keys(CAPABILITY)]);
}
export function builtinConnectorKinds(): ReadonlySet<string> {
  return new Set(BUILTIN_CONNECTORS.keys());
}
export function builtinConnector(kind: string): Connector | undefined {
  return BUILTIN_CONNECTORS.get(kind);
}

export type ObservationStatus = 'observed' | 'not_observed';

export interface Observation {
  value: number | null;
  status: ObservationStatus;
  observed_at: number;
  provenance: string;
  drift: number | null;
  key: string;
}

export interface ObserveOpts {
  provenance?: string;
  prevValue?: number | null;
  key?: string;
}

export async function observe(
  conn: Connector,
  sql: DB,
  ctx: ConnectorCtx,
  opts: ObserveOpts = {},
): Promise<Observation> {
  const value = await conn.evaluate(makeConnectorRuntime(sql, ctx));
  const status: ObservationStatus = value == null ? 'not_observed' : 'observed';
  const drift = status === 'observed' && opts.prevValue != null ? (value as number) - opts.prevValue : null;
  return {
    value, status, observed_at: ctx.nowTs,
    provenance: opts.provenance ?? 'connector', drift, key: opts.key ?? '',
  };
}

export type ObservationHealth = 'healthy' | 'stale' | 'missing';

export function observationHealth(
  args: { currentValue: number | null; lastObservedAt: number | null; latestStatus: ObservationStatus | null },
  nowTs: number,
  freshnessMs: number | null,
): ObservationHealth {
  if (args.currentValue == null) return 'missing';
  if (args.latestStatus === 'not_observed') return 'stale';
  if (freshnessMs != null && args.lastObservedAt != null && nowTs - args.lastObservedAt > freshnessMs) return 'stale';
  return 'healthy';
}
