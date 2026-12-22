import type { DB } from './db.ts';

export type OrgScopedKind =
  | 'task' | 'objective' | 'kr' | 'metric' | 'node' | 'memory' | 'challenge' | 'migration_plan' | 'review'
  | 'dimension' | 'declassify' | 'action' | 'meeting' | 'message' | 'suspension_request' | 'binding' | 'platform_gap';

const LABEL: Record<OrgScopedKind, string> = {
  task: 'task', objective: 'objective', kr: 'key result', metric: 'metric', node: 'organization node', memory: 'memory',
  challenge: 'objective challenge', migration_plan: 'migration plan', review: 'objective review', dimension: 'dimension',
  declassify: 'declassification request', action: 'action item', meeting: 'meeting', message: 'message',
  suspension_request: 'suspension request', binding: 'identity binding', platform_gap: 'platform gap',
};

/** Use the same sentence for a missing row and a row outside the organization — if the two can be told apart, it leaks that the row exists in another organization. */
export const outsideOrgText = (kind: OrgScopedKind, id: string): string => `no ${LABEL[kind]} ${id} in this organization`;

export async function targetOrg(sql: DB, kind: OrgScopedKind, id: string): Promise<{ found: boolean; org: string | null }> {
  type R = Array<{ org: string | null }>;
  let rows: R;
  switch (kind) {
    case 'task': rows = await sql<R>`SELECT org_id AS org FROM execution_tasks WHERE id = ${id}`; break;
    case 'objective': rows = await sql<R>`SELECT org_id AS org FROM objectives WHERE id = ${id}`; break;
    case 'kr': rows = await sql<R>`SELECT org_id AS org FROM key_results WHERE id = ${id}`; break;
    case 'metric': rows = await sql<R>`SELECT org_id AS org FROM metrics WHERE id = ${id}`; break;
    case 'node': rows = await sql<R>`SELECT trust_domain_id AS org FROM organization_nodes WHERE id = ${id}`; break;
    case 'memory': rows = await sql<R>`SELECT org_id AS org FROM memories WHERE id = ${id}`; break;
    case 'challenge': rows = await sql<R>`SELECT org_id AS org FROM objective_challenges WHERE id = ${id}`; break;
    case 'migration_plan': rows = await sql<R>`SELECT org_id AS org FROM migration_plans WHERE id = ${id}`; break;
    case 'review': rows = await sql<R>`SELECT org_id AS org FROM objective_reviews WHERE id = ${id}`; break;
    case 'dimension': rows = await sql<R>`SELECT org_id AS org FROM candidate_dimensions WHERE id = ${id}`; break;
    case 'declassify': rows = await sql<R>`SELECT org_id AS org FROM declassify_requests WHERE id = ${id}`; break;
    case 'action': rows = await sql<R>`SELECT org_id AS org FROM action_items WHERE id = ${id}`; break;
    case 'meeting': rows = await sql<R>`SELECT org_id AS org FROM meetings WHERE id = ${id}`; break;
    case 'message': rows = await sql<R>`SELECT org_id AS org FROM messages WHERE id = ${id}`; break;
    case 'suspension_request': rows = await sql<R>`SELECT org_id AS org FROM agent_suspension_requests WHERE id = ${id}`; break;
    case 'platform_gap': rows = await sql<R>`SELECT org_id AS org FROM platform_gaps WHERE id = ${id}`; break;
    // a connection row with an empty org column is treated as the registered organization of the connected principal
    case 'binding': rows = await sql<R>`
      SELECT COALESCE(b.org_id, a.org_id) AS org FROM identity_bindings b LEFT JOIN agents a ON a.agent_id = b.agent_id WHERE b.id = ${id}`; break;
  }
  return rows.length ? { found: true, org: rows[0]!.org } : { found: false, org: null };
}

/** A missing row is false too (not told apart from outside the organization). A row with an empty org column is outside for a caller that has an organization; if the caller has none (an install with the org claim off), it only checks that the row exists. */
export async function inCallerOrg(sql: DB, kind: OrgScopedKind, id: string, callerOrg: string | null | undefined): Promise<boolean> {
  const t = await targetOrg(sql, kind, id);
  if (!t.found) return false;
  if (!callerOrg) return true;
  return t.org === callerOrg;
}

/**
 * A message of another organization is one that does not exist — to a token of that organization and to a Slack link made in it. Some old messages
 * have an empty org field (system notices and the like): such a message is outside no organization, and is left to the participant check.
 */
export async function messageOutsideOrg(sql: DB, id: string, callerOrg: string | null | undefined): Promise<boolean> {
  if (!callerOrg) return false;
  const t = await targetOrg(sql, 'message', id);
  return t.found && t.org !== null && t.org !== callerOrg;
}

export async function agentInCallerOrg(sql: DB, agent_id: string, callerOrg: string | null | undefined): Promise<boolean> {
  if (!callerOrg) return (await sql<Array<{ x: number }>>`SELECT 1 AS x FROM agents WHERE agent_id = ${agent_id}`).length > 0;
  const rows = await sql<Array<{ x: number }>>`
    SELECT 1 AS x FROM org_members WHERE org_id = ${callerOrg} AND agent_id = ${agent_id}
    UNION ALL SELECT 1 AS x FROM agents WHERE agent_id = ${agent_id} AND org_id = ${callerOrg} LIMIT 1`;
  return rows.length > 0;
}

/** A principal id is unique across the server (suspension and capabilities are per principal), so admitting a principal of another organization or of the server level could suspend that principal or mint its token — admit only a principal of this organization or a new id that exists nowhere (a member spanning two organizations is created by the operator through the root path). */
export async function agentOpenToOrg(sql: DB, agent_id: string, callerOrg: string): Promise<boolean> {
  if (await agentInCallerOrg(sql, agent_id, callerOrg)) return true;
  const rows = await sql<Array<{ x: number }>>`
    SELECT 1 AS x FROM agents WHERE agent_id = ${agent_id}
    UNION ALL SELECT 1 AS x FROM org_members WHERE agent_id = ${agent_id} LIMIT 1`;
  return rows.length === 0;
}
