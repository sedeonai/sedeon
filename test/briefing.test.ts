import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { sendMessage } from '../src/messages.ts';
import { believe } from '../src/memory.ts';
import { makeBriefingHandler } from '../src/handlers.ts';
import { enqueueJob, claimNextJob, finishJob, clearHandlersForTest, registerHandler } from '../src/jobs.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertFact(
  sql: DB,
  opts: { id?: string; user_id: string; agent_id?: string; topic: string },
): Promise<string> {
  const id = opts.id ?? ulid();
  const ts = now();
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, kind, holder, confidence,
       topic_summary, content_hash, created_at, valid_at, last_accessed,
       source_event_ids, storage_tier)
    VALUES
      (${id}, ${opts.user_id}, ${opts.agent_id ?? null}, 'semantic', 'session',
       'fact', NULL, NULL,
       ${opts.topic}, ${contentHash(opts.topic)}, ${ts}, ${ts}, ${ts},
       ${sql.json([])}, 'db_only')
  `;
  return id;
}

describe('Briefing handler (integration)', () => {
  beforeEach(() => { clearHandlersForTest(); });

  test('Pat belief + Erin belief + INFORM → the markdown quotes both beliefs', async () => {
    const sql = await openTestDb();
    const user_id = `b1-user-${Math.random().toString(36).slice(2, 10)}`;
    const scope = `b1:org:${Math.random().toString(36).slice(2, 10)}`;
    const agentId = 'alice';

    const factId = await insertFact(sql, { user_id, agent_id: 'pat', topic: 'dashboard-export' });
    const patBelief = await believe(sql, {
      user_id, holder: 'agent:pat', parent_id: factId,
      content: 'demand=high', confidence: 0.75,
    });
    const erinBelief = await believe(sql, {
      user_id, holder: 'agent:erin', parent_id: factId,
      content: 'feasibility=8w', confidence: 0.85,
    });

    await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: agentId,
      speech_act: 'INFORM',
      subject: 'dashboard-export demand + feasibility',
      payload: { belief_ids: [patBelief, erinBelief] },
      scope,
    });

    const h = makeBriefingHandler();
    await h(sql, { user_id, agent_id: agentId, since: now() - 3600_000 });

    const briefRows = await sql<Array<{ id: string; compiled_truth: string }>>`
      SELECT id, compiled_truth FROM memories
      WHERE user_id = ${user_id} AND agent_id = ${agentId}
        AND type = 'episodic' AND tmt_level = 'daily'
      ORDER BY created_at DESC LIMIT 1
    `;
    expect(briefRows.length).toBe(1);
    const md = briefRows[0]!.compiled_truth;
    expect(md).toContain('# Daily Briefing for alice');
    expect(md).toContain('## INFORM');
    expect(md).toContain('demand=high');
    expect(md).toContain('feasibility=8w');
    expect(md).toContain('holder=agent:pat');
    expect(md).toContain('holder=agent:erin');
  });

  test('a belief from another user_id workspace is excluded from quotes by visibility isolation', async () => {
    const sql = await openTestDb();
    const userA = `b2-userA-${Math.random().toString(36).slice(2, 10)}`;
    const userB = `b2-userB-${Math.random().toString(36).slice(2, 10)}`;
    const scope = `b2:org:${Math.random().toString(36).slice(2, 10)}`;
    const agentId = 'alice';

    const factA = await insertFact(sql, { user_id: userA, agent_id: 'pat', topic: 'topic-A' });
    const beliefA = await believe(sql, {
      user_id: userA, holder: 'agent:pat', parent_id: factA,
      content: 'visible opinion', confidence: 0.8,
    });
    const factB = await insertFact(sql, { user_id: userB, agent_id: 'pat', topic: 'topic-B' });
    const beliefB = await believe(sql, {
      user_id: userB, holder: 'agent:pat', parent_id: factB,
      content: 'cross-workspace opinion', confidence: 0.7,
    });

    await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: agentId,
      speech_act: 'INFORM',
      subject: 'mixed-workspace refs',
      payload: { belief_ids: [beliefA, beliefB] },
      scope,
    });

    const h = makeBriefingHandler();
    await h(sql, { user_id: userA, agent_id: agentId, since: now() - 3600_000 });

    const briefRows = await sql<Array<{ compiled_truth: string }>>`
      SELECT compiled_truth FROM memories
      WHERE user_id = ${userA} AND agent_id = ${agentId}
        AND type = 'episodic' AND tmt_level = 'daily'
      ORDER BY created_at DESC LIMIT 1
    `;
    expect(briefRows.length).toBe(1);
    const md = briefRows[0]!.compiled_truth;
    expect(md).toContain('## INFORM');
    expect(md).toContain('mixed-workspace refs');
    expect(md).toContain('visible opinion');
    expect(md).not.toContain('cross-workspace opinion');
  });

  test('enqueueing the same (agent_id, since) twice → only one job', async () => {
    const sql = await openTestDb();
    const user_id = `b3-user-${Math.random().toString(36).slice(2, 10)}`;
    const agentId = 'alice';
    const since = now();

    registerHandler('generate_briefing', makeBriefingHandler());

    const r1 = await enqueueJob(sql, 'generate_briefing', { user_id, agent_id: agentId, since }, 'manual');
    expect(r1.created).toBe(true);
    const r2 = await enqueueJob(sql, 'generate_briefing', { user_id, agent_id: agentId, since }, 'manual');
    expect(r2.created).toBe(false);

    const j1 = await claimNextJob(sql);
    expect(j1).not.toBeNull();
    expect(j1!.kind).toBe('generate_briefing');
    await finishJob(sql, j1!.id);
  });
});
