import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, now, contentHash } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { buildContext, contextWindowNote, ndcgAggregateSessions, formatContextNdcg, type PoolMemory } from '../src/context.ts';
import { writeBriefingEpisode } from '../src/memory.ts';
import { setOrgMemory } from '../src/org.ts';

afterAll(async () => { await closeTestDb(); });

async function passage(sql: DB, org: string, text: string, context: string): Promise<string> {
  const id = ulid(); const t = now();
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary, raw_dialogue, context, content_hash,
                          source_event_ids, storage_tier, feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
    VALUES (${id}, ${org}, ${org}, 'agent:w', 'episodic', 'session', ${text.slice(0, 40)}, ${text}, ${context}, ${contentHash(id + text)},
            ${sql.json([])}, 'db_only', 0.5, 0.5, ${t}, ${t}, ${t}, 'passage', 'fact')`;
  return id;
}

describe('memory without a session', () => {
  test('when only the minutes match, it gives their body instead of empty text · [sources] has session=(none)', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmb-min-${Date.now()}`;
    const m = await writeBriefingEpisode(sql, { user_id: ORG, agent_id: 'system:meeting', topic_summary: 'Minutes: zephyr launch',
      markdown: 'Decision: adopt plan B for the zephyr launch.' });
    const b = await buildContext(sql, { user_id: ORG, org_id: ORG, query: 'zephyr launch decision', hybrid: false });
    expect(b.text).toContain('adopt plan B');
    expect(b.text).toMatch(/standalone, not part of a conversation session/);
    expect(b.sessions).toEqual([{ session_id: null, rank: 1, memory_ids: [m] }]);
    expect(b.window).toEqual({ shown: 1, total: 1, omitted: 0, more: false, limit: 10, order: 'most relevant first' });
    expect(b.stats.pool).toBe(1);
  });

  test('mixed with session memory, it takes its place in the recall ranking · the mission body also appears', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmb-mix-${Date.now()}`;
    await passage(sql, ORG, 'onboarding checklist talk, nothing decided', 's-1');
    const mission = await setOrgMemory(sql, { user_id: ORG, kind: 'mission', content: 'Mission: make onboarding take three days or less.' });
    const b = await buildContext(sql, { user_id: ORG, org_id: ORG, query: 'onboarding', hybrid: false });
    expect(b.sessions.some(s => s.session_id === null && s.memory_ids.includes(mission))).toBe(true);
    expect(b.sessions.some(s => s.session_id === 's-1')).toBe(true);
    expect(b.text).toContain('three days or less');
  });

  test('confidential mission — does not appear in brief for a viewer without a clearance', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmb-conf-${Date.now()}`;
    await setOrgMemory(sql, { user_id: ORG, kind: 'mission', content: 'NWMISSION never pay more than 30 billion won.', confidential: true });
    const hidden = await buildContext(sql, { user_id: ORG, org_id: ORG, query: 'billion won', hybrid: false, viewer_agent_id: 'agent:x', sees_confidential: false });
    expect(hidden.text).not.toContain('NWMISSION');
    const seen = await buildContext(sql, { user_id: ORG, org_id: ORG, query: 'billion won', hybrid: false, viewer_agent_id: 'agent:x', sees_confidential: true });
    expect(seen.text).toContain('NWMISSION');
  });

  test('ndcgAggregateSessions — one group per memory without a session · score by the same rule', () => {
    const mk = (id: string, session: string | null, rank: number): PoolMemory => ({
      id, topic_summary: id, compiled_truth: null, raw_dialogue: 'x', meta_json: null, session_id: session, said_at: null, observed_at: null, pool_rank: rank,
    });
    // score: a = 1/log2(2) = 1 · s = 1/log2(3) + 1/log2(10) ≈ 0.93 · c = 1/log2(4) = 0.5
    const groups = ndcgAggregateSessions([mk('a', null, 1), mk('b', 's', 2), mk('c', null, 3), mk('d', 's', 9)], 10);
    expect(groups.map(g => [g.session_id, g.memories.map(m => m.id)])).toEqual([[null, ['a']], ['s', ['b', 'd']], [null, ['c']]]);
    expect(groups[0]!.score).toBeCloseTo(1, 6);
    const text = formatContextNdcg(groups, false, 'q', 'raw-full');
    expect(text).toMatch(/^## Record 1 — standalone/);
    expect(text).toContain('## Session 2 (');
  });
});

describe('window — how many groups of how many', () => {
  test('when top_sessions cuts, it says how many groups were dropped', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmb-win-${Date.now()}`;
    for (let i = 0; i < 3; i++) await passage(sql, ORG, `zephyr launch planning conversation ${i}`, `s-${i}`);
    const b = await buildContext(sql, { user_id: ORG, org_id: ORG, query: 'zephyr launch', hybrid: false, top_sessions: 2 });
    expect(b.mode).toBe('sessions');
    expect(b.window).toEqual({ shown: 2, total: 3, omitted: 1, more: true, limit: 2, order: 'most relevant first' });
    expect(b.pool_window.more).toBe(false);
    expect(contextWindowNote(b)).toBe('[window] showing 2 of 3 sessions (most relevant first) — 1 not shown; raise top_sessions (max 30)');
  });

  test('when max_chars drops some, it names that knob · and if more exist outside the pool, that too', () => {
    const note = contextWindowNote({
      mode: 'sessions', truncated: true,
      window: { shown: 1, total: 4, omitted: 3, more: true, limit: 10, order: 'most relevant first' },
      pool_window: { shown: 20, total: null, omitted: null, more: true, limit: 20, order: 'most relevant first' },
    });
    expect(note).toMatch(/raise max_chars/);
    expect(note).toMatch(/built from the 20 best-matching memories — more matches exist beyond that pool/);
  });

  test('flat mode — memory unit', async () => {
    const sql = await openTestDb();
    const ORG = `org:wmb-flat-${Date.now()}`;
    for (let i = 0; i < 4; i++) await passage(sql, ORG, `budget report draft ${i}`, `s-${i}`);
    const b = await buildContext(sql, { user_id: ORG, org_id: ORG, query: 'budget report', hybrid: false, mode: 'flat', limit: 3 });
    expect(b.mode).toBe('flat');
    expect(b.window.shown).toBe(3);
    expect(b.pool_window.more).toBe(true);
    expect(contextWindowNote(b)).toMatch(/^\[window\] 3 memories \(all shown · most relevant first\) · built from the 3 best-matching memories — more matches exist/);
  });

  test('an empty result also has a window', async () => {
    const sql = await openTestDb();
    const b = await buildContext(sql, { user_id: `org:wmb-empty-${Date.now()}`, query: 'zzzznothing', hybrid: false });
    expect(b.text).toBe('');
    expect(b.window).toEqual({ shown: 0, total: 0, omitted: 0, more: false, limit: 10, order: 'most relevant first' });
  });
});
