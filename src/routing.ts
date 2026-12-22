import type { DB } from './db.ts';
import { getAgentNodes, getNodeObjectives, getOrgNodeAncestors } from './org-node.ts';
import { getObjectiveDescendants, getObjectiveAncestors } from './okr.ts';

// objective must outweigh capability — my own objective first, then specialties that match another team's objective (domain only), unrelated work last.
const W_OBJECTIVE = 2;
const W_CAPABILITY = 1;

export async function getAgentRelevantObjectives(sql: DB, agent_id: string): Promise<Set<string>> {
  const set = new Set<string>();
  const nodes = await getAgentNodes(sql, agent_id);
  for (const node of nodes) {
    for (const o of await getNodeObjectives(sql, node)) {
      set.add(o.objective_id);
      for (const d of await getObjectiveDescendants(sql, o.objective_id)) set.add(d);
    }
  }
  return set;
}

/** Unlike routing, this goes upward (my node's ancestors and align ancestors) — a view that carries why something is done, not what to do.
 *  If it is under no node, this is null and the caller falls back to the whole organization. It is not access control (ACL). */
export async function getAgentWorkingSetObjectives(sql: DB, agent_id: string): Promise<Set<string> | null> {
  const myNodes = await getAgentNodes(sql, agent_id);
  if (myNodes.length === 0) return null;
  const nodes = new Set(myNodes);
  for (const n of myNodes) for (const anc of await getOrgNodeAncestors(sql, n)) nodes.add(anc.id);
  const set = new Set<string>();
  for (const node of nodes) for (const o of await getNodeObjectives(sql, node)) set.add(o.objective_id);
  for (const oid of [...set]) for (const anc of await getObjectiveAncestors(sql, oid)) set.add(anc);
  return set;
}

/** Reorders only, does not filter — visibility was already decided by execqueue, and score-0 work stays at the back so one can help another team or explore.
 *  Ties keep the input order (oldest first) — urgency is stood in for by that order. */
export async function rankTasks<T extends { objective_id?: string | null; domain?: string | null }>(
  sql: DB, agent_id: string, tasks: T[], opts: { domains?: string[] } = {},
): Promise<T[]> {
  if (tasks.length === 0) return tasks;
  const relevant = await getAgentRelevantObjectives(sql, agent_id);
  const myDomains = new Set(opts.domains ?? []);
  const score = (task: T): number => {
    let s = 0;
    if (task.objective_id != null && relevant.has(task.objective_id)) s += W_OBJECTIVE;
    if (task.domain != null && myDomains.has(task.domain)) s += W_CAPABILITY;
    return s;
  };
  return tasks
    .map((task, i) => ({ task, i, s: score(task) }))
    .sort((a, b) => (b.s - a.s) || (a.i - b.i))
    .map((x) => x.task);
}
