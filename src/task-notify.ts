import type { DB } from './db.ts';
import { now } from './db.ts';
import { sendMessage } from './messages.ts';
import { getNodeMembers } from './org-node.ts';

export const TASK_SENDER = 'system:tasks';
export const NEW_TASK_WINDOW_MS = 5 * 60_000;

export interface TaskNoticeRow {
  id: string; org_id: string | null; kind: string; ref: string; label: string | null; producer: string | null; objective_id: string | null;
  required_caps: string[]; required_tools: string[]; required_acl: string[]; domain: string | null;
  claimed_by: string | null; submitted_by: string | null;
}

const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const titleOf = (t: TaskNoticeRow): string => (t.label?.trim() || t.ref).slice(0, 120);

async function loadTask(sql: DB, id: string): Promise<TaskNoticeRow | null> {
  const [t] = await sql<TaskNoticeRow[]>`
    SELECT id, org_id, kind, ref, label, producer, objective_id, required_caps, required_tools, required_acl, domain, claimed_by, submitted_by
      FROM execution_tasks WHERE id = ${id}`;
  return t ?? null;
}

async function orgResidents(sql: DB, org_id: string): Promise<Array<{ agent_id: string; caps: string[]; tools: string[]; acl: string[]; domains: string[] }>> {
  const rows = await sql<Array<{ agent_id: string; execution_profile: Record<string, unknown> | null }>>`
    SELECT a.agent_id, a.execution_profile FROM agents a JOIN org_members m ON m.agent_id = a.agent_id AND m.org_id = ${org_id}
     WHERE a.kind = 'service' AND a.status = 'active' ORDER BY a.agent_id`;
  return rows.map((r) => {
    const p = r.execution_profile ?? {};
    return { agent_id: r.agent_id, caps: arr(p['caps']), tools: arr(p['tools']), acl: arr(p['acl']), domains: arr(p['domains']) };
  });
}

/** If the objective's owning node has qualified residents, notify only them — narrows only the notification; eligibility to take the task stays open to everyone. */
export async function newTaskRecipients(sql: DB, t: TaskNoticeRow): Promise<string[]> {
  if (!t.org_id) return [];
  const eligible = (await orgResidents(sql, t.org_id)).filter((s) => s.agent_id !== t.producer
    && s.caps.includes('task:claim')
    && t.required_caps.every((c) => s.caps.includes(c)) && t.required_tools.every((x) => s.tools.includes(x)) && t.required_acl.every((x) => s.acl.includes(x))
    && (!t.domain || s.domains.includes(t.domain))).map((s) => s.agent_id);
  if (t.objective_id && eligible.length) {
    const [o] = await sql<Array<{ node: string | null }>>`SELECT primary_owner_node_id AS node FROM objectives WHERE id = ${t.objective_id}`;
    if (o?.node) {
      const members = new Set(await getNodeMembers(sql, o.node));
      const owners = eligible.filter((a) => members.has(a));
      if (owners.length) return owners;
    }
  }
  return eligible;
}

async function notice(sql: DB, t: TaskNoticeRow, to: string, kind: 'created' | 'submitted' | 'accepted' | 'rework',
  speech_act: 'INFORM' | 'REQUEST', subject: string, body: string, ts: number): Promise<void> {
  await sendMessage(sql, {
    from_agent: TASK_SENDER, to_agent: to, speech_act, scope: `task:${t.id}`, subject,
    payload: { body, task_notice: { kind, task_id: t.id } }, org_id: t.org_id!, ts, notice: 'task',
  });
}

/** Skip a resident who has an unacknowledged 'new task' notification inside the window — that notification already tells them to look at the queue. */
export async function notifyTaskCreated(sql: DB, taskId: string, ts: number = now()): Promise<string[]> {
  const t = await loadTask(sql, taskId);
  if (!t?.org_id) return [];
  const sent: string[] = [];
  for (const resident of await newTaskRecipients(sql, t)) {
    const [recent] = await sql<Array<{ id: string }>>`
      SELECT id FROM messages WHERE to_agent = ${resident} AND from_agent = ${TASK_SENDER} AND acked_at IS NULL
         AND payload->'task_notice'->>'kind' = 'created' AND ts > ${ts - NEW_TASK_WINDOW_MS} LIMIT 1`;
    if (recent) continue;
    await notice(sql, t, resident, 'created', 'INFORM', `New task in the queue: ${titleOf(t)}`,
      `A new task is waiting to be claimed: "${titleOf(t)}" (${t.kind} · ${t.id}). There may be more — browse the queue with task.list (pending) and claim one if it fits you. `
      + 'Only one resident can claim a task; if someone else got it first, go back to your own work.', ts);
    sent.push(resident);
  }
  return sent;
}

export async function notifyTaskSubmitted(sql: DB, taskId: string, ts: number = now()): Promise<string[]> {
  const t = await loadTask(sql, taskId);
  if (!t?.org_id) return [];
  let to = (await orgResidents(sql, t.org_id)).filter((s) => s.caps.includes('task:complete') && s.agent_id !== t.submitted_by).map((s) => s.agent_id);
  if (!to.length && t.producer && t.producer !== t.submitted_by) {
    const [m] = await sql<Array<{ x: number }>>`SELECT 1 AS x FROM org_members WHERE org_id = ${t.org_id} AND agent_id = ${t.producer}`;
    if (m) to = [t.producer];
  }
  for (const a of to) {
    await notice(sql, t, a, 'submitted', 'REQUEST', `Submitted for acceptance: ${titleOf(t)}`,
      `${t.submitted_by ?? 'A resident'} submitted "${titleOf(t)}" (${t.id}). Read it with task.get and decide with task.accept — accepted, or rework with what to fix (quotes) and what to keep.`, ts);
  }
  return to;
}

export async function notifyTaskDecided(sql: DB, taskId: string, o: { decision: 'accepted' | 'rework'; actor: string; note?: string | null; ts?: number }): Promise<string[]> {
  const t = await loadTask(sql, taskId);
  const to = t?.submitted_by ?? null;
  if (!t?.org_id || !to || to === o.actor) return [];
  const ts = o.ts ?? now();
  if (o.decision === 'accepted') {
    await notice(sql, t, to, 'accepted', 'INFORM', `Accepted: ${titleOf(t)}`, `${o.actor} accepted "${titleOf(t)}" (${t.id}). The task is closed.`, ts);
  } else {
    await notice(sql, t, to, 'rework', 'REQUEST', `Returned for rework: ${titleOf(t)}`,
      `${o.actor} returned "${titleOf(t)}" (${t.id}) for rework: ${(o.note ?? '').slice(0, 600)} — read the quoted points and what to keep with task.get, fix them, and submit again.`, ts);
  }
  return [to];
}

/** A failure does not roll back the transition (the queue is the source of truth). Not sent inside a transaction — sending a message opens its own transaction. */
export async function safeTaskNotice(sql: DB, what: string, fn: () => Promise<unknown>): Promise<void> {
  if (typeof (sql as { savepoint?: unknown }).savepoint === 'function') { console.error(`[task-notice] ${what} skipped — called inside a transaction`); return; }
  try { await fn(); } catch (err) { console.error(`[task-notice] ${what} failed:`, err instanceof Error ? err.message.slice(0, 200) : err); }
}
