import type { DB } from './db.ts';
import { now } from './db.ts';
import { setOrgMemory, type OrgKind } from './org.ts';
import { audit } from './perms.ts';
import { DEFAULT_PRIORITY_POLICY, DEFAULT_RESOLUTION_POLICY, DEFAULT_APPROVAL_POLICY, DEFAULT_ESCALATION_POLICY } from './attention.ts';

export interface GenesisOpts {
  org_id: string;
  mission: string;
  founder: string;
  ts?: number;
}

export interface GenesisResult {
  mission_id: string;
  origin: 'genesis';
}

/** Policies would run on defaults even if absent, but they are seeded here — as drafts visible in organization memory that the founder can edit. Operational artifacts such as objectives · key results · nodes · budget are not created. */
export async function applyGenesis(sql: DB, opts: GenesisOpts): Promise<GenesisResult> {
  const ts = opts.ts ?? now();
  const origin = 'genesis' as const;

  const mission_id = await setOrgMemory(sql, { user_id: opts.org_id, org_id: opts.org_id, kind: 'mission', content: opts.mission, ts });

  // The self-reference of a policy change needing approval is cut at the founder's starting values — so here they are written directly, without approval.
  const policies: Array<[kind: OrgKind, content: unknown, summary: string]> = [
    ['priority_policy', DEFAULT_PRIORITY_POLICY, 'priority policy'],
    ['resolution_policy', DEFAULT_RESOLUTION_POLICY, 'resolution policy'],
    ['approval_policy', DEFAULT_APPROVAL_POLICY, 'approval policy'],
    ['escalation_policy', DEFAULT_ESCALATION_POLICY, 'escalation policy'],
  ];
  for (const [kind, content, summary] of policies) {
    await setOrgMemory(sql, { user_id: opts.org_id, org_id: opts.org_id, kind, content: JSON.stringify(content), summary, ts });
    await audit(sql, {
      actor: opts.founder, op: 'WRITE', target_kind: 'memory', target_id: opts.org_id,
      reason: `genesis seed ${summary}`, org_id: opts.org_id, ts, meta: { genesis: true, origin, kind },
    });
  }
  return { mission_id, origin };
}
