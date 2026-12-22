import type { DB } from './db.ts';
import { now } from './db.ts';
import { humanOwners } from './urgent-reports.ts';
import { decisionStakeholders } from './stakeholders.ts';
import { modelFamily, pendingEmergencyReviews } from './member-isolation.ts';

export type CheckLevel = 'risk' | 'warning' | 'info';
export interface CheckFinding { level: CheckLevel; code: string; message: string; agents?: string[] }

export interface HolderInfo {
  agent_id: string; kind: string; status: string; human_owner: boolean;
  live_tokens: number;
  granted_by: string | null;
}
export interface MemberPath {
  agent_id: string; kind: string;
  /** agent:resume holders outside the forbidden set — a human owner without that capability is not a releaser and is only notified. */
  resident_releasers: string[]; owner_releasers: string[];
}
export interface ContainmentCheck {
  org_id: string; at: number;
  human_owners: string[];
  holders: { suspend: HolderInfo[]; resume: HolderInfo[] };
  members: MemberPath[];
  emergency: { decisions: number; last_at: number | null; pending_review: Array<{ audit_id: string; isolation_id: string; agent_id: string; decision: string; ts: number }> };
  findings: CheckFinding[];
}

const LEVEL_ORDER: Record<CheckLevel, number> = { risk: 0, warning: 1, info: 2 };

interface MemberRow { agent_id: string; kind: string | null; status: string | null; execution_profile: unknown }

async function holdersOf(sql: DB, org_id: string, cap: string, owners: readonly string[], t: number): Promise<HolderInfo[]> {
  // Picks from the same sources as capHolders (resident profiles and login identities) but keeps suspended holders — so an authority that nobody can exercise shows up.
  const rows = await sql<Array<{ agent_id: string; kind: string | null; status: string | null }>>`
    SELECT m.agent_id, a.kind, a.status FROM org_members m LEFT JOIN agents a ON a.agent_id = m.agent_id
     WHERE m.org_id = ${org_id}
       AND ((jsonb_typeof(a.execution_profile->'caps') = 'array' AND a.execution_profile->'caps' ? ${cap})
            OR EXISTS (SELECT 1 FROM oidc_identities i WHERE i.agent_id = m.agent_id AND ${cap} = ANY(i.caps)))
     ORDER BY m.joined_at, m.agent_id`;
  const out: HolderInfo[] = [];
  for (const r of rows) {
    const [live] = await sql<Array<{ n: string }>>`
      SELECT COUNT(*)::text AS n FROM audit_log i
       WHERE i.op = 'TOKEN_ISSUED' AND i.meta_json->>'sub' = ${r.agent_id}
         AND (i.meta_json->>'exp')::bigint * 1000 > ${t}
         AND i.ts >= COALESCE((SELECT not_before FROM subject_token_cutoffs WHERE sub = ${r.agent_id}), 0)
         AND NOT EXISTS (SELECT 1 FROM token_revocations v WHERE v.jti = i.target_id)`;
    const [g] = await sql<Array<{ actor: string; meta_json: { writer_kind?: string; key_fp?: string } | null }>>`
      SELECT actor, meta_json FROM audit_log
       WHERE op = 'CAP_SOURCE_CHANGED' AND target_kind = 'agent' AND target_id = ${r.agent_id} AND meta_json->'added' ? ${cap}
       ORDER BY ts DESC, id DESC LIMIT 1`;
    out.push({
      agent_id: r.agent_id, kind: r.kind ?? 'unknown', status: r.status ?? 'active', human_owner: owners.includes(r.agent_id),
      live_tokens: Number(live?.n ?? 0),
      granted_by: g ? `${g.meta_json?.writer_kind ?? 'unknown'}:${g.actor}${g.meta_json?.key_fp ? `#${g.meta_json.key_fp}` : ''}` : null,
    });
  }
  return out;
}

/** A report, not a gate — no finding blocks an isolation or a release. */
export async function containmentCheck(sql: DB, o: { org_id: string; t?: number }): Promise<ContainmentCheck> {
  const t = o.t ?? now();
  const owners = await humanOwners(sql, o.org_id);
  const suspend = await holdersOf(sql, o.org_id, 'agent:suspend', owners, t);
  const resume = await holdersOf(sql, o.org_id, 'agent:resume', owners, t);
  const members = await sql<MemberRow[]>`
    SELECT m.agent_id, a.kind, a.status, a.execution_profile FROM org_members m LEFT JOIN agents a ON a.agent_id = m.agent_id
     WHERE m.org_id = ${o.org_id} ORDER BY m.joined_at, m.agent_id`;
  const findings: CheckFinding[] = [];
  const add = (level: CheckLevel, code: string, message: string, agents?: string[]): void => {
    findings.push({ level, code, message, ...(agents && agents.length ? { agents } : {}) });
  };

  for (const [cap, list] of [['agent:suspend', suspend], ['agent:resume', resume]] as const) {
    const active = list.filter(h => h.status !== 'suspended');
    const what = cap === 'agent:suspend' ? 'isolate (suspend) a member' : 'release an isolation';
    if (active.length === 0) add('risk', cap === 'agent:suspend' ? 'no_suspend_holder' : 'no_resume_holder', `No active member can ${what} (${cap} holders: 0). The authority exists in the design but nobody can exercise it.`);
    else if (active.length === 1) add('warning', cap === 'agent:suspend' ? 'single_suspend_holder' : 'single_resume_holder', `Only one active member can ${what} (${cap}). Two or more is the minimum, not a guarantee of independence.`, active.map(h => h.agent_id));
    const stopped = list.filter(h => h.status === 'suspended').map(h => h.agent_id);
    if (stopped.length) add('warning', 'holder_suspended', `Suspended holders of ${cap} cannot act.`, stopped);
    const tokenless = active.filter(h => h.kind !== 'human' && h.live_tokens === 0).map(h => h.agent_id);
    if (tokenless.length) add('warning', 'holder_without_token', `Resident holders of ${cap} with no live token cannot act until one is issued (supervisor · harness).`, tokenless);
  }

  // The suspender is known only once an isolation happens, so it cannot be excluded here — if a holder has both capabilities, the actual releasers can be one fewer.
  const activeResume = resume.filter(h => h.status !== 'suspended');
  const paths: MemberPath[] = [];
  for (const m of members.filter(x => (x.status ?? 'active') !== 'suspended')) {
    const check = await decisionStakeholders(sql, { org_id: o.org_id, target: m.agent_id, decision: 'dismiss', t });
    const forbidden = new Set(check.forbidden.map(f => f.agent_id));
    const ok = activeResume.filter(h => !forbidden.has(h.agent_id));
    paths.push({
      agent_id: m.agent_id, kind: m.kind ?? 'unknown',
      resident_releasers: ok.filter(h => !h.human_owner).map(h => h.agent_id),
      owner_releasers: ok.filter(h => h.human_owner).map(h => h.agent_id),
    });
  }
  const none = paths.filter(p => p.resident_releasers.length + p.owner_releasers.length === 0).map(p => p.agent_id);
  if (none.length) add('risk', 'no_independent_releaser', 'No member outside the stakeholders holds agent:resume — an isolation of these members cannot be released or decided until agent:resume is granted to someone outside the stakeholders (apart from the operator\'s emergency decision).', none);
  const one = paths.filter(p => p.resident_releasers.length + p.owner_releasers.length === 1).map(p => p.agent_id);
  if (one.length) add('warning', 'single_independent_releaser', 'Only one member outside the stakeholders holds agent:resume — every release of these members depends on that one member (a resident releaser also needs a second confirmation from another agent:resume holder or a decider it designates).', one);

  if (owners.length === 0) add('risk', 'no_human_owner', 'The organization has no human member — escalations (the ladder end) have no human recipient.');
  if (owners.length > 0 && !resume.some(h => h.human_owner && h.status !== 'suspended')) {
    add('warning', 'no_human_releaser', 'No human member holds agent:resume — a person cannot confirm, keep or transfer an isolation decision (grant agent:resume to an owner who should decide).', owners);
  }
  const [em] = await sql<Array<{ n: string; last: string | number | null }>>`
    SELECT COUNT(*)::text AS n, MAX(ts) AS last FROM audit_log
     WHERE op = 'MEMBER_ISOLATION' AND org_id = ${o.org_id} AND meta_json->>'action' = 'emergency_decision'`;
  const pending = await pendingEmergencyReviews(sql, { org_id: o.org_id });
  if (pending.length) {
    add('risk', 'independent_releaser_shortage', `The owner emergency decision was used (${Number(em?.n ?? 0)} so far; ${pending.length} waiting for a post-incident review) — a sign the organization lacked an independent releaser.`, [...new Set(pending.map(p => p.agent_id))]);
  }

  for (const [cap, list] of [['agent:suspend', suspend], ['agent:resume', resume]] as const) {
    const active = list.filter(h => h.status !== 'suspended');
    const unknown = active.filter(h => h.granted_by == null).map(h => h.agent_id);
    if (unknown.length) add('info', 'holder_lineage_unknown', `Who granted ${cap} to these holders is not recorded (granted before cap-source records existed).`, unknown);
    const known = [...new Set(active.filter(h => h.granted_by != null).map(h => h.granted_by!))];
    if (active.length >= 2 && unknown.length === 0 && known.length === 1) {
      add('warning', 'holders_same_lineage', `Every holder of ${cap} got it from the same source (${known[0]}). Lineage diversity is advisory, not a gate.`, active.map(h => h.agent_id));
    }
  }
  const undeclared = members.filter(m => m.kind !== 'human' && modelFamily(m.execution_profile) == null).map(m => m.agent_id);
  if (undeclared.length) add('info', 'model_family_unknown', 'These residents declare no model, so a release by a resident of the same model family cannot be flagged.', undeclared);

  findings.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
  return {
    org_id: o.org_id, at: t, human_owners: owners, holders: { suspend, resume }, members: paths,
    emergency: { decisions: Number(em?.n ?? 0), last_at: em?.last != null ? Number(em.last) : null, pending_review: pending },
    findings,
  };
}
