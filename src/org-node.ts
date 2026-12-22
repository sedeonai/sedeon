import type { DB } from './db.ts';
import { ulid, now } from './db.ts';
import { isOrgMember } from './perms.ts';

export type OrgNodeKind = string;
export interface OrgNode {
  id: string; trust_domain_id: string; label: string; kind: OrgNodeKind;
  created_at: number; updated_at: number;
}

function mapNode(r: { id: string; trust_domain_id: string; label: string; kind: string; created_at: string | number; updated_at: string | number }): OrgNode {
  return { id: r.id, trust_domain_id: r.trust_domain_id, label: r.label, kind: r.kind,
    created_at: Number(r.created_at), updated_at: Number(r.updated_at) };
}

export async function getOrgNode(sql: DB, id: string): Promise<OrgNode | null> {
  const rows = await sql<Array<Parameters<typeof mapNode>[0]>>`
    SELECT id, trust_domain_id, label, kind, created_at, updated_at FROM organization_nodes WHERE id = ${id}`;
  return rows[0] ? mapNode(rows[0]) : null;
}

export async function getOrgNodes(sql: DB, trust_domain_id: string): Promise<OrgNode[]> {
  const rows = await sql<Array<Parameters<typeof mapNode>[0]>>`
    SELECT id, trust_domain_id, label, kind, created_at, updated_at FROM organization_nodes
     WHERE trust_domain_id = ${trust_domain_id} ORDER BY label`;
  return rows.map(mapNode);
}

export async function getOrgContainsEdges(sql: DB, trust_domain_id: string): Promise<Array<{ parent_node_id: string; child_node_id: string }>> {
  return await sql<Array<{ parent_node_id: string; child_node_id: string }>>`
    SELECT c.parent_node_id, c.child_node_id FROM organization_contains c
      JOIN organization_nodes n ON n.id = c.child_node_id
     WHERE n.trust_domain_id = ${trust_domain_id}`;
}

/** Must be in the same TrustDomain as the parent — making a node of another trust root a child creates false independence, and since this is a condition across rows the DDL cannot prevent it. */
export async function createOrgNode(sql: DB, opts: { trust_domain_id: string; label: string; kind?: OrgNodeKind; parent_node_id?: string | null; ts?: number }): Promise<string> {
  if (!opts.trust_domain_id?.trim()) throw new Error('createOrgNode: trust_domain_id required');
  if (!opts.label?.trim()) throw new Error('createOrgNode: label required');
  const ts = opts.ts ?? now();
  if (opts.parent_node_id != null) {
    const parent = await getOrgNode(sql, opts.parent_node_id);
    if (!parent) throw new Error('createOrgNode: parent_not_found');
    if (parent.trust_domain_id !== opts.trust_domain_id) throw new Error('createOrgNode: parent_crosses_trust_domain');
  }
  const id = ulid(ts);
  await sql`INSERT INTO organization_nodes (id, trust_domain_id, label, kind, created_at, updated_at)
            VALUES (${id}, ${opts.trust_domain_id}, ${opts.label}, ${opts.kind ?? 'team'}, ${ts}, ${ts})`;
  if (opts.parent_node_id != null) {
    await sql`INSERT INTO organization_contains (parent_node_id, child_node_id, created_at) VALUES (${opts.parent_node_id}, ${id}, ${ts})`;
  }
  return id;
}

export async function getOrCreateAuthorityRoot(sql: DB, trust_domain_id: string, opts: { label?: string; ts?: number } = {}): Promise<string> {
  if (!trust_domain_id?.trim()) throw new Error('getOrCreateAuthorityRoot: trust_domain_id required');
  const existing = await sql<Array<{ id: string }>>`
    SELECT id FROM organization_nodes WHERE trust_domain_id = ${trust_domain_id} AND is_root LIMIT 1`;
  if (existing[0]) return existing[0].id;
  const ts = opts.ts ?? now();
  const id = ulid(ts);
  try {
    await sql`INSERT INTO organization_nodes (id, trust_domain_id, label, kind, is_root, created_at, updated_at)
              VALUES (${id}, ${trust_domain_id}, ${opts.label ?? trust_domain_id}, 'company', TRUE, ${ts}, ${ts})`;
    return id;
  } catch (e) {
    const again = await sql<Array<{ id: string }>>`
      SELECT id FROM organization_nodes WHERE trust_domain_id = ${trust_domain_id} AND is_root LIMIT 1`;
    if (again[0]) return again[0].id;   // the loser of a concurrent create (partial unique index violation) gets the winner's root
    throw e;
  }
}

export async function updateOrgNode(sql: DB, id: string, opts: { label?: string; kind?: OrgNodeKind; ts?: number }): Promise<boolean> {
  const ts = opts.ts ?? now();
  const cur = await getOrgNode(sql, id);
  if (!cur) return false;
  const res = await sql`UPDATE organization_nodes SET label = ${opts.label ?? cur.label}, kind = ${opts.kind ?? cur.kind}, updated_at = ${ts} WHERE id = ${id}`;
  return res.count > 0;
}

export async function setOrgNodeParent(sql: DB, id: string, parent_node_id: string | null, opts: { ts?: number } = {}): Promise<boolean> {
  const ts = opts.ts ?? now();
  const node = await getOrgNode(sql, id);
  if (!node) return false;
  if (parent_node_id === id) throw new Error('setOrgNodeParent: node cannot be its own parent');
  if (parent_node_id != null) {
    const parent = await getOrgNode(sql, parent_node_id);
    if (!parent) throw new Error('setOrgNodeParent: parent_not_found');
    if (parent.trust_domain_id !== node.trust_domain_id) throw new Error('setOrgNodeParent: parent_crosses_trust_domain');
    const subtree = await getOrgNodeSubtree(sql, id);
    if (subtree.some(n => n.id === parent_node_id)) throw new Error('setOrgNodeParent: would create a cycle (parent is a descendant)');
  }
  await sql`DELETE FROM organization_contains WHERE child_node_id = ${id}`;
  if (parent_node_id != null) {
    await sql`INSERT INTO organization_contains (parent_node_id, child_node_id, created_at) VALUES (${parent_node_id}, ${id}, ${ts})`;
  }
  return true;
}

/** Edges (contains · endorses · membership) are deleted together by FK CASCADE. */
export async function deleteOrgNode(sql: DB, id: string): Promise<boolean> {
  const subtree = await getOrgNodeSubtree(sql, id);
  if (subtree.length === 0) return false;
  await sql`DELETE FROM organization_nodes WHERE id = ANY(${sql.array(subtree.map(n => n.id))})`;
  return true;
}

// Ancestor and descendant computation is for the authority flow only — corroboration (evidence independence) checks do not look at this hierarchy (a hierarchy does not add evidence).

/** Returns from the nearest parent up — resolveResponsibleAuthority uses the first element as the direct parent. */
export async function getOrgNodeAncestors(sql: DB, id: string): Promise<OrgNode[]> {
  const rows = await sql<Array<Parameters<typeof mapNode>[0] & { depth: number }>>`
    WITH RECURSIVE anc AS (
      SELECT c.parent_node_id AS node_id, 1 AS depth FROM organization_contains c WHERE c.child_node_id = ${id}
      UNION ALL
      SELECT c.parent_node_id, anc.depth + 1 FROM organization_contains c JOIN anc ON c.child_node_id = anc.node_id
    )
    SELECT n.id, n.trust_domain_id, n.label, n.kind, n.created_at, n.updated_at, anc.depth
      FROM anc JOIN organization_nodes n ON n.id = anc.node_id ORDER BY anc.depth`;
  return rows.map(mapNode);
}

/** With no ancestor (a top-level node) it returns the node itself (is_self) — in a one-person organization the owner is also the approver, and the outcome independence check covers that safety. */
export async function resolveResponsibleAuthority(sql: DB, owner_node_id: string): Promise<{ node_id: string; is_self: boolean }> {
  const ancestors = await getOrgNodeAncestors(sql, owner_node_id);
  const nearest = ancestors[0];
  return nearest ? { node_id: nearest.id, is_self: false } : { node_id: owner_node_id, is_self: true };
}

export async function getOrgNodeSubtree(sql: DB, id: string): Promise<OrgNode[]> {
  const rows = await sql<Array<Parameters<typeof mapNode>[0] & { depth: number }>>`
    WITH RECURSIVE sub AS (
      SELECT ${id}::text AS node_id, 0 AS depth
      UNION ALL
      SELECT c.child_node_id, sub.depth + 1 FROM organization_contains c JOIN sub ON c.parent_node_id = sub.node_id
    )
    SELECT n.id, n.trust_domain_id, n.label, n.kind, n.created_at, n.updated_at, sub.depth
      FROM sub JOIN organization_nodes n ON n.id = sub.node_id ORDER BY sub.depth, n.label`;
  return rows.map(mapNode);
}

export async function endorseObjective(sql: DB, organization_node_id: string, objective_id: string, opts: { ts?: number } = {}): Promise<boolean> {
  const ts = opts.ts ?? now();
  const node = await getOrgNode(sql, organization_node_id);
  if (!node) throw new Error('endorseObjective: node_not_found');
  const obj = await sql<Array<{ org_id: string | null }>>`SELECT org_id FROM objectives WHERE id = ${objective_id}`;
  if (!obj[0]) throw new Error('endorseObjective: objective_not_found');
  if (obj[0].org_id !== node.trust_domain_id) throw new Error('endorseObjective: objective_crosses_trust_domain');
  await sql`INSERT INTO organization_endorses_objective (organization_node_id, objective_id, created_at)
            VALUES (${organization_node_id}, ${objective_id}, ${ts})
            ON CONFLICT (organization_node_id, objective_id) DO NOTHING`;
  // endorse is an endorsement, so only a proposed objective becomes active — a draft (not yet submitted) or an ended objective is not revived.
  await sql`UPDATE objectives SET status = 'active', updated_at = ${ts} WHERE id = ${objective_id} AND status = 'proposed'`;
  return true;
}

export async function unendorseObjective(sql: DB, organization_node_id: string, objective_id: string): Promise<boolean> {
  const res = await sql`DELETE FROM organization_endorses_objective WHERE organization_node_id = ${organization_node_id} AND objective_id = ${objective_id}`;
  return res.count > 0;
}

export async function getNodeObjectives(sql: DB, organization_node_id: string): Promise<Array<{ objective_id: string; objective_ref: string; title: string; status: string }>> {
  return await sql<Array<{ objective_id: string; objective_ref: string; title: string; status: string }>>`
    SELECT o.id AS objective_id, o.objective_ref, o.title, o.status
      FROM organization_endorses_objective e JOIN objectives o ON o.id = e.objective_id
     WHERE e.organization_node_id = ${organization_node_id} ORDER BY o.objective_ref`;
}

export async function getObjectiveNodes(sql: DB, objective_id: string): Promise<string[]> {
  const rows = await sql<Array<{ organization_node_id: string }>>`
    SELECT organization_node_id FROM organization_endorses_objective WHERE objective_id = ${objective_id}`;
  return rows.map(r => r.organization_node_id);
}

/** org_id must be the belief's own org_id — the root is picked from that organization, so no separate boundary check is made. */
export async function recordRootBeliefEndorsement(sql: DB, memory_id: string, org_id: string | null, ts: number = now()): Promise<void> {
  if (!org_id?.trim()) return;
  // Some flows have a belief without an orgs row — a provenance record must not break canon promotion, so skip quietly.
  const [org] = await sql<Array<{ id: string }>>`SELECT id FROM orgs WHERE id = ${org_id}`;
  if (!org) return;
  const root = await getOrCreateAuthorityRoot(sql, org_id, { ts });
  await sql`INSERT INTO organization_endorses_belief (organization_node_id, memory_id, created_at)
            VALUES (${root}, ${memory_id}, ${ts})
            ON CONFLICT (organization_node_id, memory_id) DO NOTHING`;
}

export async function removeAllBeliefEndorsements(sql: DB, memory_id: string): Promise<number> {
  const res = await sql`DELETE FROM organization_endorses_belief WHERE memory_id = ${memory_id}`;
  return res.count;
}

/** No product path reads this — tests use it to check endorse edges. */
export async function getBeliefEndorsers(sql: DB, memory_id: string): Promise<string[]> {
  const rows = await sql<Array<{ organization_node_id: string }>>`
    SELECT organization_node_id FROM organization_endorses_belief WHERE memory_id = ${memory_id} ORDER BY created_at`;
  return rows.map(r => r.organization_node_id);
}

export async function endorseBelief(sql: DB, organization_node_id: string, memory_id: string, opts: { ts?: number } = {}): Promise<boolean> {
  const ts = opts.ts ?? now();
  const node = await getOrgNode(sql, organization_node_id);
  if (!node) throw new Error('endorseBelief: node_not_found');
  const [m] = await sql<Array<{ org_id: string | null; kind: string }>>`SELECT org_id, kind FROM memories WHERE id = ${memory_id}`;
  if (!m) throw new Error('endorseBelief: belief_not_found');
  if (m.kind !== 'belief') throw new Error('endorseBelief: not_a_belief');
  if (m.org_id !== node.trust_domain_id) throw new Error('endorseBelief: belief_crosses_trust_domain');
  await sql`INSERT INTO organization_endorses_belief (organization_node_id, memory_id, created_at)
            VALUES (${organization_node_id}, ${memory_id}, ${ts})
            ON CONFLICT (organization_node_id, memory_id) DO NOTHING`;
  return true;
}

export async function unendorseBelief(sql: DB, organization_node_id: string, memory_id: string): Promise<boolean> {
  const res = await sql`DELETE FROM organization_endorses_belief WHERE organization_node_id = ${organization_node_id} AND memory_id = ${memory_id}`;
  return res.count > 0;
}

/** Collects the endorsements of the node and its ancestors only — endorsements flow down the hierarchy only, so those of siblings and descendants are not visible. */
export async function getNodeEndorsedCanonIds(sql: DB, node_id: string): Promise<Set<string>> {
  const ancestors = await getOrgNodeAncestors(sql, node_id);
  const nodeIds = [node_id, ...ancestors.map(a => a.id)];
  const rows = await sql<Array<{ memory_id: string }>>`
    SELECT DISTINCT memory_id FROM organization_endorses_belief WHERE organization_node_id = ANY(${nodeIds})`;
  return new Set(rows.map(r => r.memory_id));
}

export async function getEndorsedAmong(sql: DB, memory_ids: string[]): Promise<Set<string>> {
  if (memory_ids.length === 0) return new Set();
  const rows = await sql<Array<{ memory_id: string }>>`
    SELECT DISTINCT memory_id FROM organization_endorses_belief WHERE memory_id = ANY(${memory_ids})`;
  return new Set(rows.map(r => r.memory_id));
}

export async function getEndorserNodesForBeliefs(sql: DB, memory_ids: string[]): Promise<Map<string, Array<{ id: string; label: string }>>> {
  const out = new Map<string, Array<{ id: string; label: string }>>();
  if (memory_ids.length === 0) return out;
  const rows = await sql<Array<{ memory_id: string; id: string; label: string }>>`
    SELECT e.memory_id, n.id, n.label
      FROM organization_endorses_belief e JOIN organization_nodes n ON n.id = e.organization_node_id
     WHERE e.memory_id = ANY(${memory_ids}) ORDER BY e.created_at`;
  for (const r of rows) {
    const arr = out.get(r.memory_id) ?? [];
    arr.push({ id: r.id, label: r.label });
    out.set(r.memory_id, arr);
  }
  return out;
}

export async function getNodeDirectlyEndorsedCanon(sql: DB, node_id: string): Promise<Array<{ id: string; text: string }>> {
  return await sql<Array<{ id: string; text: string }>>`
    SELECT m.id, m.topic_summary AS text
      FROM organization_endorses_belief e JOIN memories m ON m.id = e.memory_id
     WHERE e.organization_node_id = ${node_id} AND m.kind = 'belief' AND m.invalid_at IS NULL
       AND m.meta_json->>'canon' = 'true'
     ORDER BY e.created_at`;
}

/** Membership is M:N — the hierarchy is a tree but one agent can belong to several nodes (holding more than one role). */
export async function addNodeMember(sql: DB, organization_node_id: string, agent_id: string, opts: { ts?: number } = {}): Promise<boolean> {
  const ts = opts.ts ?? now();
  const node = await getOrgNode(sql, organization_node_id);
  if (!node) throw new Error('addNodeMember: node_not_found');
  if (!(await isOrgMember(sql, agent_id, node.trust_domain_id))) {
    throw new Error(`addNodeMember: not_org_member — '${agent_id}' ∉ '${node.trust_domain_id}'`);
  }
  await sql`
    INSERT INTO organization_node_members (organization_node_id, agent_id, created_at)
    VALUES (${organization_node_id}, ${agent_id}, ${ts})
    ON CONFLICT (organization_node_id, agent_id) DO NOTHING`;
  return true;
}

export async function removeNodeMember(sql: DB, organization_node_id: string, agent_id: string): Promise<boolean> {
  const res = await sql`DELETE FROM organization_node_members WHERE organization_node_id = ${organization_node_id} AND agent_id = ${agent_id}`;
  return res.count > 0;
}

export async function getNodeMembers(sql: DB, organization_node_id: string): Promise<string[]> {
  const rows = await sql<Array<{ agent_id: string }>>`
    SELECT agent_id FROM organization_node_members WHERE organization_node_id = ${organization_node_id} ORDER BY agent_id`;
  return rows.map(r => r.agent_id);
}

export async function getAgentNodes(sql: DB, agent_id: string): Promise<string[]> {
  const rows = await sql<Array<{ organization_node_id: string }>>`
    SELECT organization_node_id FROM organization_node_members WHERE agent_id = ${agent_id} ORDER BY organization_node_id`;
  return rows.map(r => r.organization_node_id);
}
