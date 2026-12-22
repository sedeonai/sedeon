import type { DB } from './db.ts';

export interface LineageNode {
  id: string;
  depth: number;
  via: 'self' | 'parent_id' | 'superseded_by' | 'meeting_decided_belief';
  kind: 'fact' | 'belief' | null;
  holder: string | null;
  topic_summary: string;
  invalid_at: number | null;
  is_canon: boolean;
  canon_by: string | null;
  source_meeting_id: string | null;
}

export interface CanonProvenance {
  canon: LineageNode;
  meeting: {
    id: string;
    title: string | null;
    chair: string | null;
    decided_at: number | null;
    outcome: string | null;
  } | null;
  participants: Array<{ agent_id: string; role: string | null }>;
  parent_chain: LineageNode[];
  superseded_chain: LineageNode[];
}

export interface TraverseLineageOpts {
  maxDepth?: number;
  relations?: Array<'parent_id' | 'superseded_by' | 'meeting_decided_belief'>;
  /** Default true — lineage must show even invalidated memories for the history to connect. */
  includeInvalid?: boolean;
}

export async function traverseLineage(
  sql: DB,
  memoryId: string,
  opts: TraverseLineageOpts = {},
): Promise<LineageNode[]> {
  const maxDepth = opts.maxDepth ?? 5;
  const rels = new Set(opts.relations ?? ['parent_id', 'superseded_by', 'meeting_decided_belief']);
  const includeInvalid = opts.includeInvalid ?? true;

  // meeting_decided_belief must go through meta_json, so it is not put in the recursive CTE; it is widened once below from the start node.
  const followParent = rels.has('parent_id');
  const followSuperseded = rels.has('superseded_by');

  // Only a request for no relation at all is the start node alone — meeting_decided_belief by itself still widens below.
  if (!followParent && !followSuperseded && !rels.has('meeting_decided_belief')) {
    return await loadSingle(sql, memoryId, 'self', 0);
  }

  const rows = await sql<Array<{
    id: string; depth: number; via: string;
    kind: string | null; holder: string | null; topic_summary: string;
    invalid_at: string | number | null; meta_json: { canon?: boolean; canon_by?: string;
      via?: string; meeting_id?: string } | null;
  }>>`
    WITH RECURSIVE lineage AS (
      SELECT m.id, 0 AS depth, 'self'::text AS via,
             m.kind, m.holder, m.topic_summary, m.invalid_at, m.meta_json
      FROM memories m
      WHERE m.id = ${memoryId}
      UNION
      SELECT m.id, l.depth + 1, rel.via,
             m.kind, m.holder, m.topic_summary, m.invalid_at, m.meta_json
      FROM lineage l
      CROSS JOIN LATERAL (
        SELECT 'parent_id'::text AS via, p.parent_id AS next_id
        FROM memories p WHERE p.id = l.id AND ${followParent}
        UNION ALL
        SELECT 'superseded_by'::text AS via, p.superseded_by AS next_id
        FROM memories p WHERE p.id = l.id AND ${followSuperseded}
      ) rel
      JOIN memories m ON m.id = rel.next_id
      WHERE l.depth < ${maxDepth}
        AND rel.next_id IS NOT NULL
        AND (${includeInvalid} OR m.invalid_at IS NULL)
    )
    SELECT DISTINCT ON (id) id, depth, via, kind, holder, topic_summary, invalid_at, meta_json
    FROM lineage
    ORDER BY id, depth
  `;

  const result: LineageNode[] = rows.map(toLineageNode);

  if (rels.has('meeting_decided_belief')) {
    const startNode = result.find(n => n.id === memoryId);
    if (startNode?.source_meeting_id) {
      const siblingCanons = await sql<Array<{
        id: string; kind: string | null; holder: string | null;
        topic_summary: string; invalid_at: string | number | null;
        meta_json: { canon?: boolean; canon_by?: string; via?: string; meeting_id?: string } | null;
      }>>`
        SELECT id, kind, holder, topic_summary, invalid_at, meta_json
        FROM memories
        WHERE meta_json->>'meeting_id' = ${startNode.source_meeting_id}
          AND meta_json->>'canon' = 'true'
          AND id <> ${memoryId}
          AND (${includeInvalid} OR invalid_at IS NULL)
      `;
      for (const row of siblingCanons) {
        if (result.some(n => n.id === row.id)) continue;
        result.push({
          ...toLineageNode({ ...row, depth: 1, via: 'meeting_decided_belief' }),
        });
      }
    }
  }

  result.sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id));
  return result;
}

async function loadSingle(sql: DB, memoryId: string, via: LineageNode['via'], depth: number): Promise<LineageNode[]> {
  const rows = await sql<Array<{
    id: string; kind: string | null; holder: string | null;
    topic_summary: string; invalid_at: string | number | null;
    meta_json: { canon?: boolean; canon_by?: string; via?: string; meeting_id?: string } | null;
  }>>`
    SELECT id, kind, holder, topic_summary, invalid_at, meta_json
    FROM memories WHERE id = ${memoryId}
  `;
  if (rows.length === 0) return [];
  return [toLineageNode({ ...rows[0]!, depth, via })];
}

function toLineageNode(r: {
  id: string; depth: number; via: string;
  kind: string | null; holder: string | null; topic_summary: string;
  invalid_at: string | number | null;
  meta_json: { canon?: boolean; canon_by?: string; via?: string; meeting_id?: string } | null;
}): LineageNode {
  const meta = r.meta_json ?? {};
  return {
    id: r.id,
    depth: Number(r.depth),
    via: r.via as LineageNode['via'],
    kind: r.kind as LineageNode['kind'],
    holder: r.holder,
    topic_summary: r.topic_summary,
    invalid_at: r.invalid_at === null ? null
              : typeof r.invalid_at === 'string' ? Number(r.invalid_at) : r.invalid_at,
    is_canon: meta.canon === true,
    canon_by: meta.canon_by ?? null,
    source_meeting_id: meta.via === 'meeting' ? (meta.meeting_id ?? null) : null,
  };
}

export async function canonProvenance(sql: DB, canonMemoryId: string): Promise<CanonProvenance | null> {
  const startNodes = await loadSingle(sql, canonMemoryId, 'self', 0);
  if (startNodes.length === 0) return null;
  const canon = startNodes[0]!;
  if (!canon.is_canon) return null;

  let meeting: CanonProvenance['meeting'] = null;
  let participants: CanonProvenance['participants'] = [];
  if (canon.source_meeting_id) {
    const meetingRows = await sql<Array<{
      id: string; topic: string;
      chair: string;
      closed_at: string | number | null;
      outcome: string | null;
    }>>`
      SELECT id, topic, chair, closed_at, outcome
      FROM meetings WHERE id = ${canon.source_meeting_id}
    `;
    if (meetingRows.length > 0) {
      const m = meetingRows[0]!;
      meeting = {
        id: m.id,
        title: m.topic,
        chair: m.chair,
        decided_at: m.closed_at === null ? null
                  : typeof m.closed_at === 'string' ? Number(m.closed_at) : m.closed_at,
        outcome: m.outcome,
      };
      const partRows = await sql<Array<{ agent_id: string; role: string | null }>>`
        SELECT agent_id, role FROM meeting_participants
        WHERE meeting_id = ${canon.source_meeting_id}
      `;
      participants = partRows.map(p => ({ agent_id: p.agent_id, role: p.role }));
    }
  }

  const parentChainAll = await traverseLineage(sql, canonMemoryId, {
    relations: ['parent_id'], maxDepth: 5, includeInvalid: true,
  });
  const parent_chain = parentChainAll.filter(n => n.id !== canonMemoryId);

  // The previous belief is found as the superseded row of the same (parent_id, holder) pair, not by following superseded_by backwards — only one belief per pair is live.
  const superseded_chain: LineageNode[] = [];
  if (canon.kind === 'belief') {
    const parentRow = await sql<Array<{ parent_id: string | null }>>`
      SELECT parent_id FROM memories WHERE id = ${canonMemoryId}
    `;
    const parentId = parentRow[0]?.parent_id;
    if (parentId && canon.holder) {
      const histRows = await sql<Array<{
        id: string; kind: string | null; holder: string | null;
        topic_summary: string; invalid_at: string | number | null;
        meta_json: { canon?: boolean; canon_by?: string; via?: string; meeting_id?: string } | null;
      }>>`
        SELECT id, kind, holder, topic_summary, invalid_at, meta_json
        FROM memories
        WHERE parent_id = ${parentId} AND holder = ${canon.holder}
          AND id <> ${canonMemoryId}
          AND superseded_by IS NOT NULL
        ORDER BY valid_at DESC LIMIT 10
      `;
      for (const r of histRows) {
        superseded_chain.push(toLineageNode({ ...r, depth: 1, via: 'superseded_by' }));
      }
    }
  }

  return { canon, meeting, participants, parent_chain, superseded_chain };
}

export async function traverseSupersedes(sql: DB, memoryId: string, maxDepth = 10): Promise<LineageNode[]> {
  return await traverseLineage(sql, memoryId, {
    relations: ['superseded_by'], maxDepth, includeInvalid: true,
  });
}

export interface MeetingReference {
  meeting_id: string;
  title: string | null;
  state: string | null;
  reason: 'turn_attachment' | 'canon_source';
}

export async function meetingsReferencingMemory(sql: DB, memoryId: string): Promise<MeetingReference[]> {
  const result: MeetingReference[] = [];

  const memRow = await sql<Array<{ meta_json: { via?: string; meeting_id?: string } | null }>>`
    SELECT meta_json FROM memories WHERE id = ${memoryId}
  `;
  const mid = memRow[0]?.meta_json?.via === 'meeting' ? memRow[0].meta_json.meeting_id : null;
  if (mid) {
    const meetingRows = await sql<Array<{ id: string; topic: string; state: string | null }>>`
      SELECT id, topic, state FROM meetings WHERE id = ${mid}
    `;
    for (const m of meetingRows) {
      result.push({ meeting_id: m.id, title: m.topic, state: m.state, reason: 'canon_source' });
    }
  }

  // If this id appears quoted anywhere in a meeting message payload, treat it as a reference — the name of the citing field is not fixed.
  const turnMeetings = await sql<Array<{ meeting_id: string; topic: string; state: string | null }>>`
    SELECT DISTINCT m.id AS meeting_id, m.topic, m.state
    FROM meetings m
    JOIN messages msg ON msg.meeting_id = m.id
    WHERE msg.payload IS NOT NULL
      AND (
        msg.payload::text LIKE ${'%"' + memoryId + '"%'}
      )
  `;
  for (const tm of turnMeetings) {
    if (result.some(r => r.meeting_id === tm.meeting_id)) continue;
    result.push({ meeting_id: tm.meeting_id, title: tm.topic, state: tm.state, reason: 'turn_attachment' });
  }

  return result;
}

export async function relatedByCoOccurrence(
  sql: DB,
  memoryId: string,
  opts: { depth?: number; decay?: number; limit?: number } = {},
): Promise<Array<{ memory_id: string; weight: number; via: string }>> {
  const depth = opts.depth ?? 3;
  const decay = opts.decay ?? 0.5;
  const limit = opts.limit ?? 20;

  const lineage = await traverseLineage(sql, memoryId, {
    relations: ['parent_id', 'superseded_by', 'meeting_decided_belief'],
    maxDepth: depth,
    includeInvalid: false,
  });

  const out: Array<{ memory_id: string; weight: number; via: string }> = [];
  for (const n of lineage) {
    if (n.id === memoryId) continue;
    out.push({ memory_id: n.id, weight: Math.pow(decay, n.depth), via: n.via });
  }
  out.sort((a, b) => b.weight - a.weight);
  return out.slice(0, limit);
}
