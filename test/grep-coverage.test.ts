// If the cap is skewed to the newest sessions, an answer found only in old sessions is cut and read as 'not in the records' — sample evenly across the matching range.

import { describe, test, expect } from 'bun:test';
import { openTestDb, ulid, now } from '../src/db.ts';
import { grepMemories } from '../src/context.ts';

async function seedSessions(sql: Awaited<ReturnType<typeof openTestDb>>, user: string, sessions: number) {
  const base = Date.parse('2024-01-01T00:00:00Z');
  for (let i = 1; i <= sessions; i++) {
    const id = ulid();
    // The common token 'config' is in every session · the answer 'zippedArchive' only in s2
    const body = i === 2
      ? 'logger config here: datePattern YYYY-MM-DD-HH with zippedArchive true and 14d retention'
      : `logger config discussed again in session ${i}, nothing new decided about it`;
    await sql`
      INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary,
                            raw_dialogue, context, content_hash, source_event_ids, storage_tier,
                            feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
      VALUES (${id}, ${user}, ${user}, 'agent:a', 'episodic', 'session', ${'s' + i},
              ${body}, ${'s' + i + '-c1'}, ${'h' + id}, ${sql.json([])}, 'db_only',
              0.5, 0.5, ${now()}, ${base + i * 86400000}, ${now()}, 'passage', 'fact')`;
  }
}

describe('the grep cap is not skewed toward the newest', () => {
  test('an answer found only in an old session is visible even with a common pattern', async () => {
    const sql = await openTestDb();
    const user = `grepcov-${Math.random().toString(36).slice(2, 8)}`;
    await seedSessions(sql, user, 12);

    const g = await grepMemories(sql, {
      user_id: user, pattern: 'config', max_hits: 6, viewer_agent_id: 'agent:a',
    });
    expect(g.hits).toBe(6);
    const shown = [...g.text.matchAll(/session=s(\d+)-c1\]/g)].map(m => Number(m[1]));
    // Sample evenly across the matching range — both ends (newest and oldest) are always included.
    expect(Math.max(...shown)).toBe(12);
    expect(Math.min(...shown)).toBe(1);
    expect(new Set(shown).size).toBe(6);
    expect(shown.filter(n => n <= 6).length).toBeGreaterThanOrEqual(1);
  });

  test('when the cap is at least the number of matches, everything is shown (no sampling)', async () => {
    const sql = await openTestDb();
    const user = `grepcov-${Math.random().toString(36).slice(2, 8)}`;
    await seedSessions(sql, user, 8);
    const g = await grepMemories(sql, {
      user_id: user, pattern: 'config', max_hits: 30, viewer_agent_id: 'agent:a',
    });
    expect(g.hits).toBe(8);
    const shown = [...g.text.matchAll(/session=s(\d+)-c1\]/g)].map(m => Number(m[1]));
    expect(new Set(shown).size).toBe(8);
  });

  test('when truncated, it says how many of how many places are shown', async () => {
    const sql = await openTestDb();
    const user = `grepcov-${Math.random().toString(36).slice(2, 8)}`;
    await seedSessions(sql, user, 12);
    const g = await grepMemories(sql, {
      user_id: user, pattern: 'config', max_hits: 5, viewer_agent_id: 'agent:a',
    });
    expect(g.text).toContain('only 5 of 12 matching places are shown');
  });

  test('everything is returned when the cap is not hit (regression)', async () => {
    const sql = await openTestDb();
    const user = `grepcov-${Math.random().toString(36).slice(2, 8)}`;
    await seedSessions(sql, user, 3);
    const g = await grepMemories(sql, {
      user_id: user, pattern: 'zippedArchive', viewer_agent_id: 'agent:a',
    });
    expect(g.hits).toBe(1);
    expect(g.exhaustive).toBe(true);
  });
});
