import type { DB } from './db.ts';

/** A security gate, so it is on when unset — off only when 'off' is stated explicitly. */
function enabled(v: string | undefined): boolean {
  return v !== 'off';
}

export function beliefPermsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return enabled(env['SEDEON_BELIEF_PERMS']);
}

export function factAclEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return enabled(env['SEDEON_FACT_ACL']);
}

/** Governance write caps are also in the viewing grade — if one can edit, one must be able to see. */
export const CONFIDENTIAL_READ_CAPS = [
  'governance:confidential', 'admin:read', 'admin:write',
  'mission:write', 'okr:write', 'okr:ratify', 'canon:propose', 'canon:promote', 'canon:ratify', 'canon:revoke',
] as const;
export function seesConfidentialCaps(caps: readonly string[]): boolean {
  return caps.includes('admin:*') || CONFIDENTIAL_READ_CAPS.some(c => caps.includes(c));
}

/** If there is a viewing principal but no viewing grade is passed, confidential items are removed (fail-closed) — internal calls without a principal (compress, worker) do not filter. */
export function hidesConfidential(o: { viewer_agent_id?: string | undefined; sees_confidential?: boolean | undefined }): boolean {
  return !!o.viewer_agent_id && o.sees_confidential !== true;
}

/** Those of ids that are confidential (`meta_json.confidential` = true — whether boolean or string, `->>` gives 'true'). */
export async function confidentialIds(sql: DB, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await sql<Array<{ id: string }>>`
    SELECT id FROM memories WHERE id = ANY(${ids as string[]}) AND COALESCE(meta_json->>'confidential', '') = 'true'`;
  return new Set(rows.map(r => r.id));
}
