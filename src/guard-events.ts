import type { DB } from './db.ts';
import { now, ulid } from './db.ts';
import type { GuardEvent } from './mcp-budget.ts';

export async function recordGuardEvent(sql: DB, opts: GuardEvent & { org_id: string; agent_id: string; ts?: number }): Promise<string> {
  const ts = opts.ts ?? now();
  const id = ulid(ts);
  await sql`INSERT INTO mcp_guard_events (id, org_id, agent_id, tool, event, chars, bytes, root_id, page, done, note, created_at)
            VALUES (${id}, ${opts.org_id}, ${opts.agent_id}, ${opts.tool}, ${opts.event}, ${Math.round(opts.chars)}, ${Math.round(opts.bytes)},
                    ${opts.root_id}, ${Math.round(opts.page)}, ${opts.done}, ${opts.note ?? null}, ${ts})`;
  return id;
}

export interface GuardEventRow extends GuardEvent { id: string; org_id: string; agent_id: string; created_at: number }

export async function listGuardEvents(sql: DB, opts: { org_id?: string; since?: number; tool?: string; limit?: number } = {}): Promise<GuardEventRow[]> {
  const rows = await sql<Array<Omit<GuardEventRow, 'created_at'> & { created_at: string | number }>>`
    SELECT id, org_id, agent_id, tool, event, chars, bytes, root_id, page, done, note, created_at FROM mcp_guard_events
     WHERE TRUE
       ${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``}
       ${opts.since !== undefined ? sql`AND created_at >= ${opts.since}` : sql``}
       ${opts.tool ? sql`AND tool = ${opts.tool}` : sql``}
     ORDER BY created_at DESC, id DESC
     LIMIT ${Math.min(Math.max(opts.limit ?? 200, 1), 1000)}`;
  return rows.map(r => ({ ...r, created_at: Number(r.created_at) }));
}

export async function summarizeGuardEvents(sql: DB, opts: { org_id?: string; since?: number } = {}): Promise<Array<{
  tool: string; paged: number; failed: number; continued: number; completed: number; completion_rate: number | null; max_chars: number;
}>> {
  const rows = await sql<Array<{ tool: string; paged: number; failed: number; continued: number; completed: number; max_chars: number }>>`
    WITH roots AS (
      SELECT tool, root_id, bool_or(event = 'paged') AS paged, bool_or(event = 'failed') AS failed,
             bool_or(event = 'paged' AND done) AS one_page,
             bool_or(event = 'read') AS continued, bool_or(event = 'read' AND done) AS completed,
             max(CASE WHEN event IN ('paged','failed') THEN chars ELSE 0 END) AS max_chars
        FROM mcp_guard_events
       WHERE TRUE
         ${opts.org_id ? sql`AND org_id = ${opts.org_id}` : sql``}
         ${opts.since !== undefined ? sql`AND created_at >= ${opts.since}` : sql``}
       GROUP BY tool, root_id)
    SELECT tool, count(*) FILTER (WHERE paged AND NOT one_page)::int AS paged, count(*) FILTER (WHERE failed)::int AS failed,
           count(*) FILTER (WHERE continued)::int AS continued, count(*) FILTER (WHERE completed)::int AS completed,
           max(max_chars)::int AS max_chars
      FROM roots GROUP BY tool ORDER BY paged DESC, failed DESC, tool`;
  return rows.map(r => ({ ...r, completion_rate: r.paged > 0 ? Math.round((r.completed / r.paged) * 1000) / 1000 : null }));
}
