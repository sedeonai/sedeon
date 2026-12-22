import type postgres from 'postgres';
import { capHolders, humanOwners } from './urgent-reports.ts';
import { humanChannelsOf } from './message-outbox.ts';

type SqlLike = postgres.ISql<{}>;

export type ReadinessLevel = 'risk' | 'warning';
export interface ReadinessFinding { level: ReadinessLevel; code: string; message: string; refs?: string[] }
export interface OrgReadiness { org_id: string; findings: ReadinessFinding[]; counts: { risk: number; warning: number } }

export async function orgReadiness(sql: SqlLike, org_id: string): Promise<OrgReadiness> {
  const findings: ReadinessFinding[] = [];
  const objectives = await sql<Array<{ id: string; objective_ref: string; node: string | null; members: number }>>`
    SELECT o.id, o.objective_ref, o.primary_owner_node_id AS node,
           (SELECT count(*)::int FROM organization_node_members nm JOIN agents a ON a.agent_id = nm.agent_id
             WHERE nm.organization_node_id = o.primary_owner_node_id AND COALESCE(a.status, 'active') = 'active') AS members
      FROM objectives o WHERE o.org_id = ${org_id} AND o.status = 'active' ORDER BY o.objective_ref`;
  const noNode = objectives.filter((o) => !o.node).map((o) => o.objective_ref);
  const emptyNode = objectives.filter((o) => o.node && o.members === 0).map((o) => o.objective_ref);
  if (noNode.length) findings.push({ level: 'risk', code: 'objective_without_owner_node', refs: noNode,
    message: `${noNode.length} active objective(s) have no primary owner node — an urgent report about them has no owner among its recipients` });
  if (emptyNode.length) findings.push({ level: 'risk', code: 'objective_owner_node_empty', refs: emptyNode,
    message: `${emptyNode.length} active objective(s) have a primary owner node with no active member — an urgent report about them has no owner among its recipients` });
  const conveners = await capHolders(sql, org_id, 'meeting:convene');
  if (conveners.length === 0) findings.push({ level: 'warning', code: 'no_convene_authority',
    message: 'no active member holds meeting:convene — an urgent meeting for a time-bound decision cannot be opened' });
  const owners = await humanOwners(sql, org_id);
  if (owners.length === 0) findings.push({ level: 'warning', code: 'no_human_owner',
    message: 'the organization has no active human member — urgent reports and the escalation ladder have no human recipient' });
  const noChannel: string[] = [];
  for (const h of owners) { const ch = await humanChannelsOf(sql, h); if (!ch.slack && !ch.email) noChannel.push(h); }
  if (noChannel.length) findings.push({ level: 'warning', code: 'human_recipient_without_channel', refs: noChannel,
    message: `${noChannel.length} human recipient(s) have neither Slack nor email — urgent notices reach them only in agent-web` });
  return { org_id, findings, counts: { risk: findings.filter((f) => f.level === 'risk').length, warning: findings.filter((f) => f.level === 'warning').length } };
}

/** For the unauthenticated /health, so it only sums counts (no organization or member ids) — it looks only up to the cap so many organizations stay cheap. */
export async function readinessSummary(sql: SqlLike, o: { limit?: number } = {}): Promise<{ orgs: number; with_risk: number; with_warning: number; risks: number; warnings: number; truncated: boolean }> {
  const orgs = await sql<Array<{ id: string }>>`SELECT id FROM orgs ORDER BY created_at LIMIT ${(o.limit ?? 50) + 1}`;
  const take = orgs.slice(0, o.limit ?? 50);
  let withRisk = 0, withWarning = 0, risks = 0, warnings = 0;
  for (const g of take) {
    const r = await orgReadiness(sql, g.id);
    if (r.counts.risk) withRisk++;
    if (r.counts.warning) withWarning++;
    risks += r.counts.risk; warnings += r.counts.warning;
  }
  return { orgs: take.length, with_risk: withRisk, with_warning: withWarning, risks, warnings, truncated: orgs.length > take.length };
}
