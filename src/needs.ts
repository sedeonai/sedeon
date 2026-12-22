import type { DB } from './db.ts';
import { now, ulid } from './db.ts';
import { audit } from './perms.ts';
import { canonicalJson } from './pack-manifest.ts';

export type NeedView = 'resident' | 'governance' | 'operator';

export async function orgHasPackApplications(sql: DB, org_id: string): Promise<boolean> {
  const [r] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pack_applications WHERE org_id = ${org_id}`;
  return (r?.n ?? 0) > 0;
}
/** install_changed — a new version was installed whose declared surface differs from the connected version (resolved when the operator reconnects). */
export type ImplInstalled = 'installed' | 'builtin' | 'disabled' | 'not_installed' | 'install_changed';
export type ImplSecured = 'secured' | 'unverified' | 'not_provisioned' | 'not_installed' | 'not_bound' | 'awaiting_ratification' | 'failing' | 'unknown' | 'install_changed';

export class NeedError extends Error {
  constructor(public readonly reason: 'not_found' | 'not_installed' | 'already_linked' | 'reason_required' | 'invalid_kind', message: string) { super(message); }
}

interface NeedRow { id: string; need_key: string; statement: string; rationale: string | null; direction: 'acquired' | 'produced'; examples: unknown; accepted_by: string; accepted_at: string | number;
  origin_package_id: string | null; origin_item_id: string | null; retired_by: string | null; retired_at: string | number | null; retire_reason: string | null }
interface LinkRow { id: string; need_id: string; impl_kind: 'adapter' | 'connector'; impl_name: string; package_id: string | null; install_id: string | null; linked_by: string; linked_at: string | number }

/** need_key is opaque so it is not split and read — the source is taken from the decision row. */
function originOf(n: NeedRow): { package_id: string; item_id: string } {
  return { package_id: n.origin_package_id ?? '', item_id: n.origin_item_id ?? '' };
}

/** install_id is the install row id · 'builtin' for a built-in · null if there is no install record. */
async function installation(sql: DB, kind: 'adapter' | 'connector', name: string): Promise<{ state: Exclude<ImplInstalled, 'install_changed'>; package_id: string | null; install_id: string | null; credential_name: string }> {
  if (kind === 'adapter') {
    const { listToolProviders, installedProviderMeta } = await import('./adapter-tools.ts');
    const builtin = listToolProviders().find(p => p.provider() === name && !installedProviderMeta(name));
    if (builtin) return { state: 'builtin', package_id: null, install_id: 'builtin', credential_name: builtin.credentialAdapter?.() ?? name };
    const [p] = await sql<Array<{ enabled: boolean; package_id: string | null; install_id: string | null }>>`
      SELECT p.enabled, i.package_id, i.id AS install_id FROM adapter_packages p LEFT JOIN extension_installs i ON i.id = p.install_id WHERE p.provider = ${name}`;
    // The credential name of an installed package is pinned by the loader through provider() — so credentialAdapter() is not read.
    return { state: !p || !p.package_id ? 'not_installed' : p.enabled ? 'installed' : 'disabled', package_id: p?.package_id ?? null, install_id: p?.install_id ?? null, credential_name: name };
  }
  const { builtinConnectorKinds } = await import('./connectors.ts');
  if (builtinConnectorKinds().has(name)) return { state: 'builtin', package_id: null, install_id: 'builtin', credential_name: name };
  const [p] = await sql<Array<{ enabled: boolean; package_id: string | null; install_id: string | null }>>`
    SELECT p.enabled, i.package_id, i.id AS install_id FROM connector_packages p LEFT JOIN extension_installs i ON i.id = p.install_id WHERE p.kind = ${name}`;
  return { state: !p || !p.package_id ? 'not_installed' : p.enabled ? 'installed' : 'disabled', package_id: p?.package_id ?? null, install_id: p?.install_id ?? null, credential_name: name };
}

// A connector has no tool table, so it is compared by descriptor — comparing by table would always be equal, so the connection would follow unconditionally and its access would widen; the version key differs between versions, so it is left out.
// A connector install with no descriptor is null — if it cannot be compared, it is not followed (the closed side).
export async function declaredSurface(sql: DB, kind: 'adapter' | 'connector', install_id: string | null): Promise<Map<string, string> | null> {
  if (!install_id || install_id === 'builtin') return new Map();
  const [r] = await sql<Array<{ manifest_raw: string; descriptor: Record<string, unknown> | null }>>`SELECT manifest_raw, descriptor FROM extension_installs WHERE id = ${install_id}`;
  if (!r) return new Map();
  if (kind === 'adapter') {
    const tools = ((JSON.parse(r.manifest_raw) as { tools?: Array<{ name: string; effect: string; risk?: string }> }).tools ?? []);
    return new Map(tools.map(t => [t.name, canonicalJson({ effect: t.effect, risk: t.risk ?? null })]));
  }
  if (!r.descriptor) return null;
  return descriptorSurface(r.descriptor);
}
export function descriptorSurface(d: Record<string, unknown>): Map<string, string> {
  return new Map(Object.keys(d).filter(k => k !== 'version').map(k => [k, canonicalJson(d[k] ?? null)]));
}
export function adapterToolSurface(tools: Array<{ name: string; effect: string; risk?: string | null }>): Map<string, string> {
  return new Map(tools.map(t => [t.name, canonicalJson({ effect: t.effect, risk: t.risk ?? null })]));
}
export function surfaceDiff(before: Map<string, string> | null, after: Map<string, string> | null): { added: string[]; removed: string[]; changed: string[]; same: boolean } {
  if (!before || !after) return { added: [], removed: [], changed: ['(descriptor)'], same: false };
  const added = [...after.keys()].filter(k => !before.has(k)).sort(), removed = [...before.keys()].filter(k => !after.has(k)).sort();
  const changed = [...after.keys()].filter(k => before.has(k) && before.get(k) !== after.get(k)).sort();
  return { added, removed, changed, same: added.length + removed.length + changed.length === 0 };
}

/** Called by recordInstall in the same transaction as the install — only a connection with the same declared surface follows the new version; if different, it stays tied to the old version until confirmed again. */
export async function followInstallChange(sql: DB, o: { kind: 'adapter' | 'connector'; name: string; from_install_id: string; to_install_id: string; actor: string; ts: number }): Promise<{ followed: number; recheck: number }> {
  const links = await sql<Array<{ id: string; need_id: string; org_id: string }>>`
    SELECT id, need_id, org_id FROM org_need_implementations
     WHERE impl_kind = ${o.kind} AND impl_name = ${o.name} AND install_id = ${o.from_install_id} AND unlinked_at IS NULL`;
  if (links.length === 0) return { followed: 0, recheck: 0 };
  const diff = surfaceDiff(await declaredSurface(sql, o.kind, o.from_install_id), await declaredSurface(sql, o.kind, o.to_install_id));
  if (!diff.same) return { followed: 0, recheck: links.length };
  for (const l of links) {
    await sql`UPDATE org_need_implementations SET install_id = ${o.to_install_id} WHERE id = ${l.id}`;
    await audit(sql, { actor: o.actor, op: 'NEED_IMPLEMENTATION_FOLLOWED', target_kind: 'need', target_id: l.need_id, org_id: l.org_id, ts: o.ts,
      meta: { link_id: l.id, kind: o.kind, name: o.name, from_install_id: o.from_install_id, to_install_id: o.to_install_id } });
  }
  return { followed: links.length, recheck: 0 };
}

/** If next is null, recheck is null too — a connector descriptor comes only from importing the code and the preview does not import, so only the bound count (bound) is given. */
export async function linksNeedingRecheck(sql: DB, kind: 'adapter' | 'connector', name: string, next: Map<string, string> | null): Promise<{ recheck: number | null; bound: number }> {
  const cur = await installation(sql, kind, name);
  if (!cur.install_id || cur.install_id === 'builtin') return { recheck: 0, bound: 0 };
  const [r] = await sql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM org_need_implementations WHERE impl_kind = ${kind} AND impl_name = ${name} AND install_id = ${cur.install_id} AND unlinked_at IS NULL`;
  const bound = r?.n ?? 0;
  if (bound === 0) return { recheck: 0, bound };
  if (next === null) return { recheck: null, bound };
  return { recheck: surfaceDiff(await declaredSurface(sql, kind, cur.install_id), next).same ? 0 : bound, bound };
}

export interface ImplementationState {
  link_id: string; kind: 'adapter' | 'connector'; name: string; linked_at: number;
  installed: ImplInstalled; secured: ImplSecured;
  basis?: 'adapter_reported_acquisition' | 'adapter_reported_production' | 'metric_observations';
  last_evidence_at?: number | null;
  residents_provisioned?: number; residents_with_evidence?: number;
  me_provisioned?: boolean;
  provisioned_residents?: string[]; evidence_residents?: string[];
  linked_package_id?: string | null;
  linked_install_id?: string | null;
  current_install_id?: string | null;
  install_diff?: { added: string[]; removed: string[]; changed: string[] };
}

async function implementationState(sql: DB, org_id: string, need: NeedRow, link: LinkRow, view: NeedView, viewer: string | null, ts: number): Promise<ImplementationState> {
  const linked_at = Number(link.linked_at);
  const inst = await installation(sql, link.impl_kind, link.impl_name);
  // If the connected version and the current version differ, the coverage is not computed (the closed side) — an old connection with a NULL install_id does not know its version either, so it counts as the same.
  const changed = (inst.state === 'installed' || inst.state === 'builtin') && link.install_id !== inst.install_id;
  const installed: ImplInstalled = changed ? 'install_changed' : inst.state;
  const base: ImplementationState = { link_id: link.id, kind: link.impl_kind, name: link.impl_name, linked_at, installed, secured: 'unverified',
    ...(view !== 'resident' ? { linked_package_id: link.package_id, linked_install_id: link.install_id, current_install_id: inst.install_id } : {}) };
  if (inst.state === 'not_installed' || inst.state === 'disabled') return { ...base, secured: 'not_installed' };
  if (changed) {
    if (view === 'resident') return { ...base, secured: 'install_changed' };
    const { same: _same, ...install_diff } = surfaceDiff(await declaredSurface(sql, link.impl_kind, link.install_id), await declaredSurface(sql, link.impl_kind, inst.install_id));
    return { ...base, secured: 'install_changed', install_diff };
  }
  if (link.impl_kind === 'connector') {
    const ms = await sql<Array<{ id: string; status: string }>>`SELECT id, status FROM metrics WHERE org_id = ${org_id} AND source_kind = ${link.impl_name}`;
    if (ms.length === 0) return { ...base, secured: 'not_bound' };
    const active = ms.filter(m => m.status === 'active').map(m => m.id);
    // refreshOrgMetrics observes only active metrics — before ratification no observation can exist, so say that instead of unverified.
    if (active.length === 0) return { ...base, secured: 'awaiting_ratification' };
    // Successful observations are counted only for the connected version and failures regardless of version — so another version's success is not used to claim coverage.
    const [o] = await sql<Array<{ status: string; observed_at: string | number }>>`
      SELECT status, observed_at FROM metric_observations
       WHERE metric_id IN ${sql(active)} AND observed_at >= ${linked_at}
         AND (status <> 'observed' OR extension_install_id = ${link.install_id})
       ORDER BY observed_at DESC, id DESC LIMIT 1`;
    if (!o) return { ...base, secured: 'unverified', basis: 'metric_observations', last_evidence_at: null };
    return { ...base, secured: o.status === 'observed' ? 'secured' : 'failing', basis: 'metric_observations', last_evidence_at: Number(o.observed_at) };
  }
  // Count directly from the table — calling resolveCredential · collectAdapterTools changes last_used_at, leaving a false trace that it was 'used'.
  const creds = (await sql<Array<{ agent_id: string }>>`
    SELECT DISTINCT agent_id FROM agent_credentials WHERE org_id = ${org_id} AND adapter = ${inst.credential_name} AND status = 'active' AND expires_at > ${ts}`).map(r => r.agent_id);
  const residentFields = (evidence: string[]): Partial<ImplementationState> => view === 'resident'
    ? { residents_provisioned: creds.length, residents_with_evidence: evidence.length, ...(viewer ? { me_provisioned: creds.includes(viewer) } : {}) }
    : { residents_provisioned: creds.length, residents_with_evidence: evidence.length, ...(view === 'operator' ? { provisioned_residents: [...creds].sort(), evidence_residents: [...evidence].sort() } : {}) };
  if (creds.length === 0) return { ...base, secured: 'not_provisioned', ...residentFields([]) };
  const { readLogEnabled } = await import('./resource-reads.ts');
  const { writeLogEnabled } = await import('./resource-writes.ts');
  const acquired = need.direction === 'acquired';
  // If recording is off, the evidence is not 'absent' but 'unseen' — unknown, not unverified.
  if (acquired ? !readLogEnabled() : !writeLogEnabled()) return { ...base, secured: 'unknown', ...residentFields([]) };
  // The prefix is compared only with starts_with — putting a name in LIKE makes '_' a one-character wildcard, so a_b would count evidence of axb.
  const prefix = `${link.impl_name}.`;
  const rows = acquired
    ? await sql<Array<{ agent_id: string; last: string | number }>>`
        SELECT agent_id, max(read_at) AS last FROM resource_reads
         WHERE org_id = ${org_id} AND via = 'content' AND starts_with(site, ${prefix}) AND read_at >= ${linked_at}
           AND extension_install_id = ${link.install_id} GROUP BY agent_id`
    : await sql<Array<{ agent_id: string; last: string | number }>>`
        SELECT agent_id, max(written_at) AS last FROM resource_writes
         WHERE org_id = ${org_id} AND starts_with(site, ${prefix}) AND written_at >= ${linked_at}
           AND extension_install_id = ${link.install_id} GROUP BY agent_id`;
  const evidence = rows.map(r => r.agent_id);
  const last = rows.length ? Math.max(...rows.map(r => Number(r.last))) : null;
  return { ...base, secured: rows.length ? 'secured' : 'unverified', basis: acquired ? 'adapter_reported_acquisition' : 'adapter_reported_production',
    last_evidence_at: last, ...residentFields(evidence) };
}

export interface NeedDescription {
  need_id: string; statement: string; direction: 'acquired' | 'produced';
  /** package_id is only the source the pack claimed, not an assurance. */
  origin: { package_id: string; item_id: string };
  implementation: 'chosen' | 'none_chosen';
  implementations: ImplementationState[];
  rationale?: string | null; accepted_by?: string; accepted_at?: number;
  /** Only an example the pack wrote, neither an assurance nor a requirement — installed_here means installed, not chosen as the implementation. */
  examples?: Array<{ claim: Record<string, unknown>; installed_here: boolean }>;
  retired?: { by: string | null; at: number; reason: string | null };
}

/** What each view gives differs — the resident id list goes only to the operator; the grounds · pack example · install version · withdrawn needs are not given to a resident. */
export async function describeNeeds(sql: DB, org_id: string, opts: { view?: NeedView; viewer_agent_id?: string | null; ts?: number; include_retired?: boolean } = {}): Promise<NeedDescription[]> {
  const view = opts.view ?? 'resident', ts = opts.ts ?? now(), viewer = opts.viewer_agent_id ?? null;
  const withRetired = opts.include_retired === true && view !== 'resident';
  const needs = await sql<NeedRow[]>`
    SELECT n.id, n.need_key, n.statement, n.rationale, n.direction, n.examples, n.accepted_by, n.accepted_at, n.retired_by, n.retired_at, n.retire_reason,
           e.package_id AS origin_package_id, c.item_id AS origin_item_id
      FROM org_needs n
      LEFT JOIN pack_decisions d ON d.id = n.decision_id
      LEFT JOIN pack_candidates c ON c.id = d.candidate_id
      LEFT JOIN pack_applications a ON a.id = c.application_id
      LEFT JOIN extension_installs e ON e.id = a.install_id
     WHERE n.org_id = ${org_id} ${withRetired ? sql`` : sql`AND n.retired_at IS NULL`} ORDER BY n.accepted_at, n.id`;
  if (needs.length === 0) return [];
  const links = await sql<LinkRow[]>`
    SELECT id, need_id, impl_kind, impl_name, package_id, install_id, linked_by, linked_at FROM org_need_implementations
     WHERE org_id = ${org_id} AND unlinked_at IS NULL ORDER BY linked_at, id`;
  const out: NeedDescription[] = [];
  for (const n of needs) {
    const implementations: ImplementationState[] = [];
    for (const l of links.filter(x => x.need_id === n.id)) implementations.push(await implementationState(sql, org_id, n, l, view, viewer, ts));
    const row: NeedDescription = { need_id: n.id, statement: n.statement, direction: n.direction, origin: originOf(n),
      implementation: implementations.length ? 'chosen' : 'none_chosen', implementations };
    if (view !== 'resident') {
      const examples: Array<{ claim: Record<string, unknown>; installed_here: boolean }> = [];
      for (const ex of (Array.isArray(n.examples) ? n.examples : []) as Array<Record<string, unknown>>) {
        const k = ex['kind'] === 'connector' ? 'connector' : 'adapter';
        const inst = typeof ex['name'] === 'string' ? await installation(sql, k, ex['name']) : { state: 'not_installed' as const };
        examples.push({ claim: ex, installed_here: inst.state === 'installed' || inst.state === 'builtin' });
      }
      Object.assign(row, { rationale: n.rationale, accepted_by: n.accepted_by, accepted_at: Number(n.accepted_at), examples,
        ...(n.retired_at != null ? { retired: { by: n.retired_by, at: Number(n.retired_at), reason: n.retire_reason } } : {}) });
    }
    out.push(row);
  }
  return out;
}

export async function linkNeedImplementation(sql: DB, o: { org_id: string; need_id: string; kind: string; name: string; linked_by: string; ts?: number }): Promise<{ link_id: string }> {
  if (o.kind !== 'adapter' && o.kind !== 'connector') throw new NeedError('invalid_kind', `kind must be adapter or connector (got ${JSON.stringify(o.kind)})`);
  const ts = o.ts ?? now();
  const [n] = await sql<Array<{ id: string }>>`SELECT id FROM org_needs WHERE id = ${o.need_id} AND org_id = ${o.org_id} AND retired_at IS NULL`;
  if (!n) throw new NeedError('not_found', `need ${o.need_id} not found in this org (or retired)`);
  const inst = await installation(sql, o.kind, o.name);
  if (inst.state !== 'installed' && inst.state !== 'builtin') throw new NeedError('not_installed', `${o.kind} '${o.name}' is not installed and enabled here — install it first (linking does not install)`);
  const id = ulid(ts);
  try {
    await sql`INSERT INTO org_need_implementations (id, need_id, org_id, impl_kind, impl_name, package_id, install_id, linked_by, linked_at)
              VALUES (${id}, ${o.need_id}, ${o.org_id}, ${o.kind}, ${o.name}, ${inst.package_id}, ${inst.install_id}, ${o.linked_by}, ${ts})`;
  } catch (e) {
    if (/uq_org_need_impl_active|duplicate key/.test((e as Error).message)) throw new NeedError('already_linked', `${o.kind} '${o.name}' is already linked to this need`);
    throw e;
  }
  await audit(sql, { actor: o.linked_by, op: 'NEED_IMPLEMENTATION_LINKED', target_kind: 'need', target_id: o.need_id, org_id: o.org_id, ts,
    meta: { link_id: id, kind: o.kind, name: o.name, package_id: inst.package_id, install_id: inst.install_id, installed: inst.state } });
  return { link_id: id };
}

/** Does not delete the row, only marks it released — so the evidence from while it was connected can be read later. */
export async function unlinkNeedImplementation(sql: DB, o: { org_id: string; link_id: string; reason: string; actor: string; ts?: number }): Promise<{ need_id: string; kind: string }> {
  if (!o.reason?.trim()) throw new NeedError('reason_required', 'unlink needs a reason');
  const ts = o.ts ?? now();
  const [r] = await sql<Array<{ need_id: string; impl_kind: string; impl_name: string }>>`
    UPDATE org_need_implementations SET unlinked_by = ${o.actor}, unlinked_at = ${ts}, unlink_reason = ${o.reason}
     WHERE id = ${o.link_id} AND org_id = ${o.org_id} AND unlinked_at IS NULL RETURNING need_id, impl_kind, impl_name`;
  if (!r) throw new NeedError('not_found', `link ${o.link_id} not found in this org (or already unlinked)`);
  await audit(sql, { actor: o.actor, op: 'NEED_IMPLEMENTATION_UNLINKED', target_kind: 'need', target_id: r.need_id, org_id: o.org_id, ts,
    meta: { link_id: o.link_id, kind: r.impl_kind, name: r.impl_name, reason: o.reason } });
  return { need_id: r.need_id, kind: r.impl_kind };
}

export async function needLinkKind(sql: DB, org_id: string, link_id: string): Promise<'adapter' | 'connector' | null> {
  const [r] = await sql<Array<{ impl_kind: 'adapter' | 'connector' }>>`SELECT impl_kind FROM org_need_implementations WHERE id = ${link_id} AND org_id = ${org_id}`;
  return r?.impl_kind ?? null;
}

/** A connection is not deleted — if revived, the remaining connection comes alive again as it was. */
export async function retireNeed(sql: DB, o: { org_id: string; need_id: string; reason: string; actor: string; ts?: number }): Promise<boolean> {
  if (!o.reason?.trim()) throw new NeedError('reason_required', 'retiring a need needs a reason');
  const ts = o.ts ?? now();
  const res = await sql`UPDATE org_needs SET retired_by = ${o.actor}, retired_at = ${ts}, retire_reason = ${o.reason}
                         WHERE id = ${o.need_id} AND org_id = ${o.org_id} AND retired_at IS NULL`;
  if (res.count === 0) throw new NeedError('not_found', `need ${o.need_id} not found in this org (or already retired)`);
  await audit(sql, { actor: o.actor, op: 'NEED_RETIRED', target_kind: 'need', target_id: o.need_id, org_id: o.org_id, ts, meta: { reason: o.reason } });
  return true;
}

// The permission for reviving (preview · execution) is checked by the route · CLI with the same capability as withdrawal (okr:write) — not checked here.
export async function previewReviveNeed(sql: DB, o: { org_id: string; need_id: string }): Promise<{ need_id: string; links: Array<{ link_id: string; kind: string; name: string; linked_at: number }> }> {
  const [n] = await sql<Array<{ id: string }>>`SELECT id FROM org_needs WHERE id = ${o.need_id} AND org_id = ${o.org_id} AND retired_at IS NOT NULL`;
  if (!n) throw new NeedError('not_found', `need ${o.need_id} not found in this org (or not retired)`);
  const links = await sql<Array<{ id: string; impl_kind: string; impl_name: string; linked_at: string | number }>>`
    SELECT id, impl_kind, impl_name, linked_at FROM org_need_implementations WHERE need_id = ${o.need_id} AND org_id = ${o.org_id} AND unlinked_at IS NULL ORDER BY linked_at, id`;
  return { need_id: o.need_id, links: links.map(l => ({ link_id: l.id, kind: l.impl_kind, name: l.impl_name, linked_at: Number(l.linked_at) })) };
}
export async function reviveNeed(sql: DB, o: { org_id: string; need_id: string; reason: string; actor: string; ts?: number }): Promise<{ revived: true; links: Array<{ link_id: string; kind: string; name: string; linked_at: number }> }> {
  if (!o.reason?.trim()) throw new NeedError('reason_required', 'reviving a need needs a reason');
  const ts = o.ts ?? now();
  return sql.begin(async (tx) => {
    const { links } = await previewReviveNeed(tx as unknown as DB, o);
    const res = await tx`UPDATE org_needs SET retired_by = NULL, retired_at = NULL, retire_reason = NULL
                          WHERE id = ${o.need_id} AND org_id = ${o.org_id} AND retired_at IS NOT NULL`;
    if (res.count === 0) throw new NeedError('not_found', `need ${o.need_id} not found in this org (or not retired)`);
    await audit(tx as unknown as DB, { actor: o.actor, op: 'NEED_REVIVED', target_kind: 'need', target_id: o.need_id, org_id: o.org_id, ts,
      meta: { reason: o.reason.trim(), links } });
    return { revived: true as const, links };
  });
}
