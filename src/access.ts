import { assertUnsealed } from './seal.ts';
import type { DB } from './db.ts';
import { ulid, now } from './db.ts';

export interface ResourceRef { provider: string; type: string; id: string; raw: string }

/** The format is 'provider:type:id' — otherwise null, and the resource is judged through the manual grant path. */
export function parseResourceRef(resource_id: string): ResourceRef | null {
  const parts = resource_id.split(':');
  if (parts.length < 3) return null;
  const provider = parts[0]!, type = parts[1]!, id = parts.slice(2).join(':');
  if (!provider || !type || !id) return null;
  return { provider, type, id, raw: resource_id };
}

function intOrNull(v: string | undefined): number | null {
  return v != null && /^\d+$/.test(v.trim()) ? parseInt(v.trim(), 10) : null;
}

/** The core treats it as opaque — only that provider's project and subjects interpret it. */
export type AclSnapshot = unknown;

/** When org_id is given, observe with that tenant's credential — ignoring it makes every tenant share one vendor credential. */
export interface AccessObserveCtx { org_id?: string }

/** This layer only observes access — operations such as reads differ in shape per vendor, so the adapter declares them itself as a ToolProvider. */

export interface AccessProvider {
  provider(): string;
  /** Throws if the observation fails — observeAccess treats that as a refusal. */
  snapshot(resource: ResourceRef, ctx?: AccessObserveCtx): Promise<AclSnapshot>;
  /** Looks only at the snapshot and the subject (no re-fetch) — one cached snapshot judges every subject. */
  project(snapshot: AclSnapshot, subject: string): boolean | Promise<boolean>;
  /** observeAccess does not use this — because of the cache it calls snapshot and project separately. */
  canAccess?(subject: string, resource: ResourceRef, ctx?: AccessObserveCtx): Promise<boolean>;
  /** Maximum allowed staleness of an observation (ms). null = caching is meaningless (always re-observe). */
  freshnessMs?(): number | null;
  /** Used when revocation detection compares two snapshots — a provider that does not implement it drops out of revocation detection as 'cannot see'. */
  subjects?(snapshot: AclSnapshot): string[];
}

const REGISTRY = new Map<string, AccessProvider>();
export function registerAccessProvider(p: AccessProvider): void { assertUnsealed('registerAccessProvider'); REGISTRY.set(p.provider(), p); }
export function getAccessProvider(provider: string): AccessProvider | undefined { return REGISTRY.get(provider); }
export function listAccessProviders(): string[] { return [...REGISTRY.keys()]; }
export function clearAccessProviders(): void { assertUnsealed('clearAccessProviders'); REGISTRY.clear(); }
/** Used to remove providers an extension import registered covertly and restore the registry. */
export function unregisterAccessProvider(provider: string): boolean { assertUnsealed('unregisterAccessProvider'); return REGISTRY.delete(provider); }

export type AccessObserveReason = 'fresh_cache' | 'observed' | 'stale_deny';

export async function observeAccess(
  sql: DB, provider: AccessProvider, subject: string, resource: ResourceRef,
  opts: { t?: number; maxStalenessMs?: number; org_id?: string } = {},
): Promise<{ allow: boolean; reason: AccessObserveReason }> {
  const t = opts.t ?? now();
  const pv = provider.provider();
  // The cache is per tenant — without the org, answers could come from a snapshot taken with another organization's credential.
  const org = opts.org_id ?? null;
  // Security comes first, so an override (env cap or per-call value) can only narrow the window — 0 means no cache, re-observe every time.
  const clampFresh = (v: number | null, cap: number | null): number | null =>
    v == null || cap == null ? v : Math.min(v, cap);
  const envCap = intOrNull(process.env['SEDEON_ACCESS_MAX_STALENESS_MS']);
  let fresh = provider.freshnessMs?.() ?? null;
  fresh = clampFresh(clampFresh(fresh, envCap), opts.maxStalenessMs ?? null);

  if (fresh != null) {
    const cached = await sql<Array<{ snapshot: AclSnapshot; observed_at: string | number }>>`
      SELECT snapshot, observed_at FROM access_observations
       WHERE provider = ${pv} AND resource_id = ${resource.raw}
         AND org_id IS NOT DISTINCT FROM ${org}
       ORDER BY observed_at DESC LIMIT 1`;
    if (cached.length > 0 && t - Number(cached[0]!.observed_at) <= fresh) {
      return { allow: await provider.project(cached[0]!.snapshot, subject), reason: 'fresh_cache' };
    }
  }

  try {
    const snapshot = await provider.snapshot(resource, org ? { org_id: org } : {});
    await sql`
      INSERT INTO access_observations
        (id, provider, resource_id, org_id, snapshot, observed_at, source, confidence, created_at)
      VALUES (${ulid(t)}, ${pv}, ${resource.raw}, ${org}, ${sql.json(snapshot as never)}, ${t}, ${'live'}, 1, ${t})`;
    return { allow: await provider.project(snapshot, subject), reason: 'observed' };
  } catch {
    // Refuse if re-observation fails — a stale snapshot delays revocation, so it is not trusted even if present.
    return { allow: false, reason: 'stale_deny' };
  }
}

export class MockAccessProvider implements AccessProvider {
  private table = new Map<string, Set<string>>();
  private _fail = false;
  constructor(private readonly _provider = 'mock', private readonly _freshnessMs: number | null = null) {}
  provider(): string { return this._provider; }
  freshnessMs(): number | null { return this._freshnessMs; }
  grant(subject: string, resourceRaw: string): void {
    (this.table.get(subject) ?? this.table.set(subject, new Set()).get(subject)!).add(resourceRaw);
  }
  revoke(subject: string, resourceRaw: string): void { this.table.get(subject)?.delete(resourceRaw); }
  setFailing(f: boolean): void { this._fail = f; }
  async snapshot(resource: ResourceRef): Promise<AclSnapshot> {
    if (this._fail) throw new Error('mock provider unavailable');
    const granted: string[] = [];
    for (const [subj, set] of this.table) if (set.has(resource.raw)) granted.push(subj);
    return granted;
  }
  project(snapshot: AclSnapshot, subject: string): boolean {
    return Array.isArray(snapshot) && snapshot.includes(subject);
  }
  subjects(snapshot: AclSnapshot): string[] {
    return Array.isArray(snapshot) ? (snapshot as string[]) : [];
  }
  async canAccess(subject: string, resource: ResourceRef): Promise<boolean> {
    return this.project(await this.snapshot(resource), subject);
  }
}
