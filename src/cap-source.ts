import type postgres from 'postgres';
import type { DB } from './db.ts';
import { audit } from './perms.ts';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
type SqlLike = postgres.ISql<{}>;

/** The path that wrote. member = member token · operator = an operations tool holding the signing key and the DB · init-admin = first-admin bootstrap · script = an install script holding the DB. */
export type CapWriterKind = 'member' | 'operator' | 'init-admin' | 'script';
/** A source change through this path is treated only as a lineage warning in stakeholder judgement, not as a reason to forbid (it is not a member's action). */
export const ROOT_CAP_WRITER_KINDS: readonly CapWriterKind[] = ['operator', 'init-admin', 'script'];

export interface CapWriter {
  actor: string; kind: CapWriterKind; key_fp?: string;
  /** On a member path, pass the capabilities of the writer's token — without it, a write that adds suspend or release capabilities is refused. */
  caps?: readonly string[];
}

// On a member path only a holder of this capability can add it to a source — so one cannot write agent:resume into a puppet resident and issue by proxy to get around the isolation release rule.
// Removal is always allowed and does not block other capabilities — proxy issuance relies on the issuer not needing to hold all the target's capabilities.
export const GRANT_GUARDED_CAPS: readonly string[] = ['agent:suspend', 'agent:resume'];

/** Thrown inside the transaction to roll back the write — a refusal must also be recorded as a control failure, so attempt is carried for the caller to record outside the transaction. */
export class CapGrantRefusedError extends Error {
  constructor(message: string, readonly attempt: { actor: string; target: string; caps: string[] }) { super(message); }
}

export function capsOfProfile(profile: unknown): string[] {
  const c = (profile as { caps?: unknown } | null | undefined)?.caps;
  return Array.isArray(c) ? [...new Set(c.filter((x): x is string => typeof x === 'string'))] : [];
}

export interface CapSourceChange {
  target: string; source: 'profile' | 'login'; email?: string;
  before: readonly string[] | null; after: readonly string[] | null;
  writer?: CapWriter; org_id?: string | null; t: number;
}

// Called inside the transaction that writes the source — the write and the record are kept or lost together. Without a writer, the source stays unknown.
// If a capability was removed, raise the target's cutoff — a token's capabilities are a copy taken at issuance, so otherwise the removed capability stays in the token (adding does not raise it).
export async function recordCapSourceChange(tx: SqlLike, c: CapSourceChange): Promise<boolean> {
  const before = c.before == null ? null : [...new Set(c.before)].sort();
  const after = c.after == null ? null : [...new Set(c.after)].sort();
  const b = new Set(before ?? []), a = new Set(after ?? []);
  const added = [...a].filter(x => !b.has(x)).sort();
  const removed = [...b].filter(x => !a.has(x)).sort();
  const created = before === null && after !== null;
  if (!created && added.length === 0 && removed.length === 0) return false;
  if (c.writer?.kind === 'member') {
    const missing = added.filter(x => GRANT_GUARDED_CAPS.includes(x) && !(c.writer!.caps ?? []).includes(x));
    if (missing.length > 0) {
      throw new CapGrantRefusedError(`${c.writer.actor} cannot add ${missing.join(', ')} to ${c.target}'s cap source without holding ${missing.length > 1 ? 'them' : 'it'} — only holders extend the holder set`,
        { actor: c.writer.actor, target: c.target, caps: missing });
    }
  }
  await audit(tx as unknown as DB, {
    actor: c.writer?.actor ?? 'system:unknown', op: 'CAP_SOURCE_CHANGED', target_kind: 'agent', target_id: c.target, ts: c.t,
    ...(c.org_id ? { org_id: c.org_id } : {}),
    meta: {
      source: c.source, ...(c.email ? { email: c.email } : {}), before, after, added, removed,
      ...(c.writer ? { writer_kind: c.writer.kind } : {}), ...(c.writer?.key_fp ? { key_fp: c.writer.key_fp } : {}),
    },
  });
  if (removed.length > 0) {
    const { cutOffSubjectTokens } = await import('./auth.ts');
    await cutOffSubjectTokens(tx, {
      sub: c.target, actor: c.writer?.actor ?? 'system:unknown', t: c.t, ...(c.org_id ? { org_id: c.org_id } : {}),
      reason: `cap source narrowed (${c.source}${c.email ? ` ${c.email}` : ''}): ${removed.join(', ')}`,
    });
  }
  return true;
}
