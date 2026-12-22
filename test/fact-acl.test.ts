import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { recall } from '../src/memory.ts';
import { setMemoryPerm, grantAgentResource } from '../src/perms.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertFact(sql: DB, opts: { user_id: string; topic: string }): Promise<string> {
  const id = ulid();
  const t = now();
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, kind, topic_summary,
       content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
    VALUES
      (${id}, ${opts.user_id}, NULL, 'semantic', 'session', 'fact',
       ${opts.topic}, ${contentHash(opts.topic)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
  return id;
}

const withFactAcl = async (on: boolean, fn: () => Promise<void>) => {
  const prev = process.env['SEDEON_FACT_ACL'];
  process.env['SEDEON_FACT_ACL'] = on ? 'on' : 'off';
  try { await fn(); } finally {
    if (prev === undefined) delete process.env['SEDEON_FACT_ACL']; else process.env['SEDEON_FACT_ACL'] = prev;
  }
};

describe('Eq.3 on fact recall (blocks restricted-source fact leakage)', () => {
  test('restricted-source fact + viewer without permission → excluded from recall', async () => {
    const sql = await openTestDb();
    const user = `fa1-${Math.random().toString(36).slice(2, 8)}`;
    const fid = await insertFact(sql, { user_id: user, topic: 'restricted salary insight alpha' });
    await setMemoryPerm(sql, { memory_id: fid, contributor_agents: [], source_resources: ['gdoc:salary'] });
    await withFactAcl(true, async () => {
      const rows = await recall(sql, { user_id: user, query: 'restricted salary alpha', viewer_agent_id: 'agent:sales' });
      expect(rows.length).toBe(0);
    });
  });

  test('same fact + viewer has source permission → passes recall', async () => {
    const sql = await openTestDb();
    const user = `fa2-${Math.random().toString(36).slice(2, 8)}`;
    const fid = await insertFact(sql, { user_id: user, topic: 'restricted salary insight beta' });
    await setMemoryPerm(sql, { memory_id: fid, contributor_agents: [], source_resources: ['gdoc:salary'] });
    await grantAgentResource(sql, { agent_id: 'agent:hr', resource_id: 'gdoc:salary', actor: user });
    await withFactAcl(true, async () => {
      const rows = await recall(sql, { user_id: user, query: 'restricted salary beta', viewer_agent_id: 'agent:hr' });
      expect(rows.length).toBeGreaterThanOrEqual(1);
    });
  });

  test('internal fact with no memory_perms row → unconstrained pass (0 regressions)', async () => {
    const sql = await openTestDb();
    const user = `fa3-${Math.random().toString(36).slice(2, 8)}`;
    await insertFact(sql, { user_id: user, topic: 'internal roadmap note gamma' });
    await withFactAcl(true, async () => {
      const rows = await recall(sql, { user_id: user, query: 'internal roadmap gamma', viewer_agent_id: 'agent:sales' });
      expect(rows.length).toBeGreaterThanOrEqual(1);
    });
  });

  test('env off → no gate (restricted facts are visible, existing behavior)', async () => {
    const sql = await openTestDb();
    const user = `fa4-${Math.random().toString(36).slice(2, 8)}`;
    const fid = await insertFact(sql, { user_id: user, topic: 'restricted salary insight delta' });
    await setMemoryPerm(sql, { memory_id: fid, contributor_agents: [], source_resources: ['gdoc:salary'] });
    await withFactAcl(false, async () => {
      const rows = await recall(sql, { user_id: user, query: 'restricted salary delta', viewer_agent_id: 'agent:sales' });
      expect(rows.length).toBeGreaterThanOrEqual(1);
    });
  });

  test('no viewer_agent_id → no gate (internal system call)', async () => {
    const sql = await openTestDb();
    const user = `fa5-${Math.random().toString(36).slice(2, 8)}`;
    const fid = await insertFact(sql, { user_id: user, topic: 'restricted salary insight epsilon' });
    await setMemoryPerm(sql, { memory_id: fid, contributor_agents: [], source_resources: ['gdoc:salary'] });
    await withFactAcl(true, async () => {
      const rows = await recall(sql, { user_id: user, query: 'restricted salary epsilon' });
      expect(rows.length).toBeGreaterThanOrEqual(1);
    });
  });
});
