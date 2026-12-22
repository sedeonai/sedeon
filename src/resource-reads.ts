import type { DB } from './db.ts';
import { ulid, now } from './db.ts';

/** memory means a memory tagged with that resource was read — weaker evidence than content, where the body was read directly. */
export type ReadVia = 'content' | 'memory';

export interface ResourceReadEntry {
  resource_id: string;
  via: ReadVia;
  memory_id?: string;
}

export interface RecordReadsOpts {
  agent_id: string;
  entries: ResourceReadEntry[];
  /** Tenant id — in this repository, user_id is the tenant id. */
  org_id?: string;
  site?: string;
  t?: number;
  /** Install row id of the code that made the read, or 'builtin' for a built-in adapter — empty for a read that did not go through an extension (via memory etc.). */
  extension_install_id?: string;
}

/** On by default and turned off only with SEDEON_READ_LOG=off — an observation that must be switched on is never switched on and is the same as absent. */
export function readLogEnabled(): boolean {
  return process.env['SEDEON_READ_LOG'] !== 'off';
}

/** The caller loads this in one go, not inside the gate (canAccess) — the gate runs per memory, so one read would trigger several writes.
 *  A failure does not break the read (it is an observation, not a gate) — instead it warns once per process. */
export async function recordResourceReads(sql: DB, opts: RecordReadsOpts): Promise<number> {
  if (!readLogEnabled()) return 0;
  if (opts.entries.length === 0) return 0;
  const t = opts.t ?? now();
  // Duplicates within the same read (several memories tagged with the same resource) are folded into one row —
  // counting the same resource twice at the same moment does not change the upper bound.
  const seen = new Set<string>();
  const rows = opts.entries.filter((e) => {
    const k = `${e.resource_id} ${e.via}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (rows.length === 0) return 0;
  try {
    await sql`
      INSERT INTO resource_reads ${sql(
        rows.map((e) => ({
          id: ulid(),
          org_id: opts.org_id ?? null,
          agent_id: opts.agent_id,
          resource_id: e.resource_id,
          via: e.via,
          memory_id: e.memory_id ?? null,
          site: opts.site ?? null,
          read_at: t,
          extension_install_id: opts.extension_install_id ?? null,
        })),
        'id', 'org_id', 'agent_id', 'resource_id', 'via', 'memory_id', 'site', 'read_at', 'extension_install_id',
      )}
    `;
    return rows.length;
  } catch (e) {
    warnReadLogFailure((e as Error).message);
    return 0;
  }
}

const _warnedReadLog = new Set<string>();
function warnReadLogFailure(msg: string): void {
  const key = msg.slice(0, 60);
  if (_warnedReadLog.has(key)) return;
  _warnedReadLog.add(key);
  console.warn(`[read-log] failed to record (reading continues): ${msg}`);
}

export interface ReadLogRow {
  agent_id: string;
  resource_id: string;
  via: ReadVia;
  memory_id: string | null;
  site: string | null;
  read_at: number;
}

/** The window is set by the caller — using time proximity as a stand-in for provenance could wrongly certify a missing record as a legitimate source, so it is not set here. */
export async function resourcesReadBy(
  sql: DB,
  opts: { agent_id: string; org_id?: string; since?: number; until?: number; via?: ReadVia },
): Promise<ReadLogRow[]> {
  const rows = await sql<Array<ReadLogRow & { read_at: string | number }>>`
    SELECT agent_id, resource_id, via, memory_id, site, read_at
      FROM resource_reads
     WHERE agent_id = ${opts.agent_id}
       AND (${opts.org_id ?? null}::text IS NULL OR org_id = ${opts.org_id ?? null})
       AND (${opts.since ?? null}::bigint IS NULL OR read_at >= ${opts.since ?? null})
       AND (${opts.until ?? null}::bigint IS NULL OR read_at <= ${opts.until ?? null})
       AND (${opts.via ?? null}::text IS NULL OR via = ${opts.via ?? null})
     ORDER BY read_at DESC
  `;
  return rows.map((r) => ({ ...r, read_at: Number(r.read_at) }));
}

/** Nothing is blocked by this yet — it is not a verdict that it was made from that resource but an upper bound on the fact of having read it.
 *  It holds only reads that went through sedeon — what a resident read with its own tools is missing. */
export async function readUpperBound(
  sql: DB,
  opts: { agent_id: string; org_id?: string; since?: number; until?: number },
): Promise<Set<string>> {
  const rows = await resourcesReadBy(sql, opts);
  return new Set(rows.map((r) => r.resource_id));
}
