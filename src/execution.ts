// Change together with the schema's execution_purpose CHECK (four tables) — a value added only here is caught by the CHECK on INSERT.

export type ExecutionPurpose = 'OBJECTIVE' | 'INCIDENT' | 'EXPLORATION' | 'MAINTENANCE';

export const EXECUTION_PURPOSES: readonly ExecutionPurpose[] = [
  'OBJECTIVE', 'INCIDENT', 'EXPLORATION', 'MAINTENANCE',
];

/** The DB CHECK also blocks it, but give an easier-to-understand error first. */
export function assertPurpose(p: string | null | undefined): void {
  if (p != null && !EXECUTION_PURPOSES.includes(p as ExecutionPurpose)) {
    throw new Error(`execution_purpose: invalid '${p}'. one of: ${EXECUTION_PURPOSES.join('/')}`);
  }
}

/** objective_id cannot be made required (some work has no objective) — so make purpose required, turning an omission into the declaration 'not objective work'. */
export async function assertTaskObjectiveLink(
  sql: { <T extends readonly unknown[]>(...a: never[]): Promise<T> } | any,
  opts: { org_id?: string | undefined; execution_purpose?: string | undefined; objective_id?: string | undefined },
): Promise<string | undefined> {
  assertPurpose(opts.execution_purpose);
  if (!opts.execution_purpose) {
    throw new Error(
      `execution_purpose required — say why this work exists: ${EXECUTION_PURPOSES.join(' / ')}. `
      + 'OBJECTIVE means it serves a specific Objective (then objective_id is required too); '
      + 'the others mean it deliberately stands outside the OKR tree.',
    );
  }
  if (opts.execution_purpose !== 'OBJECTIVE') return opts.objective_id;

  // Accept both id and objective_ref — callers often know only the ref.
  // Block missing values here too — an FK error on INSERT does not tell what was wrong.
  const active = await sql`
    SELECT id, objective_ref, title, status FROM objectives
     WHERE ${opts.org_id ?? null}::text IS NOT DISTINCT FROM org_id
     ORDER BY objective_ref` as Array<{ id: string; objective_ref: string; title: string; status: string }>;
  if (opts.objective_id) {
    const hit = active.find(o => o.id === opts.objective_id || o.objective_ref === opts.objective_id);
    if (hit) return hit.id;
  }
  const usable = active.filter(o => o.status === 'active');
  const list = usable.length
    ? usable.map(r => `${r.id} (ref ${r.objective_ref}: ${r.title})`).join(' | ')
    : '(none active — either endorse an Objective first, or use a different execution_purpose)';
  throw new Error(
    opts.objective_id
      ? `objective_id "${opts.objective_id}" not found in this org — pass the id or the objective_ref. Active objectives: ${list}`
      : `objective_id required when execution_purpose=OBJECTIVE — a task with no objective counts toward no KR `
        + `and carries no cost attribution. Active objectives: ${list}`,
  );
}
