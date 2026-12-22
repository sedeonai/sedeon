import { sendMessage } from './messages.ts';
import { now, type DB } from './db.ts';

/** If the proposer is not a resident, send to all residents of the organization — reaching them matters more than precision. */
export async function decisionRecipients(sql: DB, o: { org_id: string; proposed_by: string | null; actor: string }): Promise<string[]> {
  const to = new Set<string>();
  if (o.proposed_by?.startsWith('agent:')) to.add(o.proposed_by);
  else {
    const residents = await sql<Array<{ agent_id: string }>>`SELECT agent_id FROM org_members WHERE org_id = ${o.org_id} AND agent_id LIKE 'agent:%' ORDER BY agent_id`;
    for (const s of residents) to.add(s.agent_id);
    if (o.proposed_by) to.add(o.proposed_by);
  }
  to.delete(o.actor);
  return [...to];
}

async function sendAll(sql: DB, to: readonly string[], m: { actor: string; org_id: string; subject: string; payload: Record<string, unknown>; ts: number }): Promise<string[]> {
  const sent: string[] = [];
  for (const t of to) {
    try {
      await sendMessage(sql, { from_agent: m.actor, to_agent: t, speech_act: 'DECIDE', scope: 'planning', org_id: m.org_id, ts: m.ts, subject: m.subject, payload: m.payload });
      sent.push(t);
    } catch { /* best-effort — a notification failure does not undo the decision */ }
  }
  return sent;
}

export async function notifyKrRatified(sql: DB, o: { org_id: string; kr_id: string; actor: string; active: boolean; reason?: string | null; detail?: string | null; ts?: number }): Promise<string[]> {
  const [kr] = await sql<Array<{ objective_ref: string; description: string; proposed_by: string | null }>>`
    SELECT objective_ref, description, proposed_by FROM key_results WHERE id = ${o.kr_id} AND org_id = ${o.org_id}`;
  if (!kr) return [];
  const to = await decisionRecipients(sql, { org_id: o.org_id, proposed_by: kr.proposed_by, actor: o.actor });
  return sendAll(sql, to, {
    actor: o.actor, org_id: o.org_id, ts: o.ts ?? now(),
    subject: o.active ? `KR proposal ratified (${kr.objective_ref}) → active` : `KR ratification result (${kr.objective_ref}) — not active yet`,
    payload: { kind: 'kr_ratified', kr_id: o.kr_id, objective_ref: kr.objective_ref, description: kr.description, active: o.active,
      ...(o.active ? {} : { ...(o.reason ? { reason: o.reason } : {}), ...(o.detail ? { detail: o.detail } : {}) }) },
  });
}

export async function notifyMetricDecision(sql: DB, o: { org_id: string; metric_id: string; actor: string; kind: string; detail?: Record<string, unknown>; ts?: number }): Promise<string[]> {
  const [m] = await sql<Array<{ name: string; proposed_by: string | null; org_id: string | null }>>`
    SELECT name, proposed_by, org_id FROM metrics WHERE id = ${o.metric_id}`;
  if (!m) return [];
  // The decision is told in the metric's own organization; the caller's is used only for a metric without one.
  const org_id = m.org_id ?? o.org_id;
  const to = await decisionRecipients(sql, { org_id, proposed_by: m.proposed_by, actor: o.actor });
  return sendAll(sql, to, {
    actor: o.actor, org_id, ts: o.ts ?? now(), subject: `metric ${m.name} — ${o.kind}`,
    payload: { kind: `metric_${o.kind}`, metric_id: o.metric_id, metric_name: m.name, ...(o.detail ?? {}) },
  });
}
