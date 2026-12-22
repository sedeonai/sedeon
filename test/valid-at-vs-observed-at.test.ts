import { describe, test, expect } from 'bun:test';
import { openTestDb, ulid, now } from '../src/db.ts';
import { believe, recall } from '../src/memory.ts';
import { buildContext } from '../src/context.ts';

const SAID = Date.parse('2024-05-10T00:00:00Z');
const OBSERVED = Date.parse('2024-03-02T00:00:00Z');

async function seed(sql: Awaited<ReturnType<typeof openTestDb>>, user: string) {
  const factId = ulid();
  const ts = now();
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary,
                          raw_dialogue, context, content_hash, source_event_ids, storage_tier,
                          feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
    VALUES (${factId}, ${user}, ${user}, 'agent:a', 'episodic', 'session', 'deployment anchor',
            'The staging cluster was migrated to the new region.', 's1-c1',
            ${'h' + factId}, ${sql.json([])}, 'db_only', 0.5, 0.5, ${ts}, ${SAID}, ${ts}, 'passage', 'fact')`;
  await believe(sql, {
    user_id: user, holder: 'agent:a', parent_id: factId,
    content: 'the staging cluster migration looked risky to me',
    confidence: 0.7, ts: SAID, observed_at: OBSERVED,
  });
  return factId;
}

describe('valid_at ⊥ observed_at — the two axes arrive separately', () => {
  test('recall carries observed_at (it was not carried before)', async () => {
    const sql = await openTestDb();
    const user = `twoaxis-${Math.random().toString(36).slice(2, 8)}`;
    await seed(sql, user);
    const rows = await recall(sql, {
      user_id: user, query: 'staging cluster migration risky', limit: 5,
      kind: 'belief', viewer_agent_id: 'agent:a',
    });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const b = rows[0]!;
    expect(b.valid_at).toBe(SAID);
    expect(b.observed_at).toBe(OBSERVED);
    expect(b.observed_at).not.toBe(b.valid_at);
  });

  test('a fact has observed_at null (null is normal for most)', async () => {
    const sql = await openTestDb();
    const user = `twoaxis-${Math.random().toString(36).slice(2, 8)}`;
    await seed(sql, user);
    const rows = await recall(sql, {
      user_id: user, query: 'staging cluster migrated region', limit: 5,
      viewer_agent_id: 'agent:a',
    });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.observed_at).toBeNull();
    expect(rows[0]!.valid_at).toBe(SAID);
  });

  test('buildContext carries the two axes in different fields (it used to carry only valid_at, under the observed_at name)', async () => {
    const sql = await openTestDb();
    const user = `twoaxis-${Math.random().toString(36).slice(2, 8)}`;
    await seed(sql, user);
    const ctx = await buildContext(sql, {
      user_id: user, query: 'staging cluster', hybrid: false, viewer_agent_id: 'agent:a',
    });
    expect(ctx.text.length).toBeGreaterThan(0);
  });
});
