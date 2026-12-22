import type { DB } from './db.ts';

// Near the last passage (CURSOR_MARGIN_MS — more than an in-flight INSERT or a server clock skew) an event counts as consumed by id,
// not by time: recorded_at is fixed before the commit, so comparing times alone never compresses an event that committed late.
// Passages of the agent count at every tmt_level (the LLM compressor may pick a level other than session); listing every level lets the index apply.
const CURSOR_MARGIN_MS = 10 * 60_000;
const ALL_TMT_LEVELS = ['raw', 'session', 'daily', 'weekly', 'persona'];

function sessionPassages(sql: DB) {
  return sql`
    m.user_id = e.user_id AND m.tmt_level = ANY(${ALL_TMT_LEVELS}) AND m.context = e.session_id
    AND m.invalid_at IS NULL AND m.agent_id = e.agent_id AND m.unit = 'passage'`;
}

function lastPassageAt(sql: DB) {
  return sql`COALESCE((SELECT MAX(m.created_at) FROM memories m WHERE ${sessionPassages(sql)}), 0)`;
}

/** Is the events row aliased e not consumed yet — finding candidates, compressing, and the idle and importance triggers all use this one
 *  fragment (if they disagree, a trigger fires for a session that has nothing left to compress, or never fires for one that has). */
export function unconsumedEvent(sql: DB) {
  return sql`
    e.recorded_at > ${lastPassageAt(sql)} - ${CURSOR_MARGIN_MS}
    AND NOT EXISTS (SELECT 1 FROM memories m WHERE ${sessionPassages(sql)} AND m.source_event_ids @> jsonb_build_array(e.id))`;
}

/** For events aliased e and grouped by user_id, agent_id, session_id: can the group still hold an unconsumed event? A cheap necessary
 *  condition, checked once per group — unconsumedEvent decides. */
export function sessionMayHaveUnconsumed(sql: DB) {
  return sql`MAX(e.recorded_at) > ${lastPassageAt(sql)} - ${CURSOR_MARGIN_MS}`;
}
