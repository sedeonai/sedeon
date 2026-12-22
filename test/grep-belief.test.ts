// A belief has NULL raw_dialogue and its body in topic_summary — the passage filter must not filter on raw_dialogue and miss beliefs.

import { describe, test, expect } from 'bun:test';
import { openTestDb, ulid, now } from '../src/db.ts';
import { believe } from '../src/memory.ts';
import { grepMemories } from '../src/context.ts';

async function seedFactAndBelief(sql: Awaited<ReturnType<typeof openTestDb>>, user: string) {
  const factId = ulid();
  const ts = now();
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary,
                          raw_dialogue, content_hash, source_event_ids, storage_tier,
                          feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
    VALUES (${factId}, ${user}, ${user}, 'agent:a', 'episodic', 'session',
            'vendor decision', 'We rejected the Northwind bid over the SLA penalty clause.',
            ${'h' + factId}, ${sql.json([])}, 'db_only', 0.5, 0.5, ${ts}, ${ts}, ${ts}, 'passage', 'fact')`;
  // opinion (belief) — no raw_dialogue, topic_summary holds the body
  await believe(sql, {
    user_id: user, holder: 'agent:b', parent_id: factId,
    content: 'The Northwind penalty clause was a pretext; the real blocker was price.',
    confidence: 0.6,
  });
  return factId;
}

describe('grep kind axis — belief lookup', () => {
  test('the default (kind unspecified) looks at records only — belief is opt-in', async () => {
    const sql = await openTestDb();
    const user = `grepbelief-${Math.random().toString(36).slice(2, 8)}`;
    await seedFactAndBelief(sql, user);
    const g = await grepMemories(sql, { user_id: user, pattern: 'Northwind', viewer_agent_id: 'agent:b' });
    expect(g.hits).toBe(1);
    expect(g.text).toContain('rejected the Northwind bid');
    expect(g.text).not.toContain('pretext');
  });

  test("kind:'belief' — it used to be caught by none of the three modes", async () => {
    const sql = await openTestDb();
    const user = `grepbelief-${Math.random().toString(36).slice(2, 8)}`;
    await seedFactAndBelief(sql, user);
    const g = await grepMemories(sql, { user_id: user, pattern: 'pretext', kind: 'belief', viewer_agent_id: 'agent:b' });
    expect(g.hits).toBe(1);
    expect(g.text).toContain('[belief]');
    expect(g.text).toContain('recorded beliefs');
  });

  test("kind:'both' — records and opinions are told apart by label", async () => {
    const sql = await openTestDb();
    const user = `grepbelief-${Math.random().toString(36).slice(2, 8)}`;
    await seedFactAndBelief(sql, user);
    const g = await grepMemories(sql, { user_id: user, pattern: 'Northwind', kind: 'both', viewer_agent_id: 'agent:b' });
    expect(g.hits).toBe(2);
    const beliefLines = g.text.split('\n').filter(l => l.includes('[belief]'));
    expect(beliefLines.length).toBe(1);
  });

  test('access control comes along — a private belief is not visible to others', async () => {
    const sql = await openTestDb();
    const user = `grepbelief-${Math.random().toString(36).slice(2, 8)}`;
    const factId = ulid();
    const ts = now();
    await sql`
      INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary,
                            content_hash, source_event_ids, storage_tier, feedback_weight,
                            importance_weight, created_at, valid_at, last_accessed, unit, kind)
      VALUES (${factId}, ${user}, ${user}, 'agent:a', 'semantic', 'session', 'anchor',
              ${'h' + factId}, ${sql.json([])}, 'db_only', 0.5, 0.5, ${ts}, ${ts}, ${ts}, 'passage', 'fact')`;
    await believe(sql, {
      user_id: user, holder: 'agent:a', parent_id: factId,
      content: 'privately I think the Northwind team is unreliable',
      confidence: 0.9, is_private_default: true,
    });
    const asOther = await grepMemories(sql, { user_id: user, pattern: 'unreliable', kind: 'belief', viewer_agent_id: 'agent:zzz' });
    expect(asOther.hits).toBe(0);
    const asHolder = await grepMemories(sql, { user_id: user, pattern: 'unreliable', kind: 'belief', viewer_agent_id: 'agent:a' });
    expect(asHolder.hits).toBe(1);
  });

  test("unit:'passage' no longer drops rows without raw text", async () => {
    const sql = await openTestDb();
    const user = `grepbelief-${Math.random().toString(36).slice(2, 8)}`;
    const id = ulid();
    const ts = now();
    // A fact inserted directly without raw_dialogue — this is how the setup script really inserts them
    await sql`
      INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary,
                            content_hash, source_event_ids, storage_tier, feedback_weight,
                            importance_weight, created_at, valid_at, last_accessed, unit, kind)
      VALUES (${id}, ${user}, ${user}, 'agent:a', 'semantic', 'session',
              'completion_rate — action 완료율(done/total)',
              ${'h' + id}, ${sql.json([])}, 'db_only', 0.5, 0.5, ${ts}, ${ts}, ${ts}, 'passage', 'fact')`;
    const g = await grepMemories(sql, { user_id: user, pattern: 'completion_rate', viewer_agent_id: 'agent:a' });
    expect(g.hits).toBe(1);
  });
});
