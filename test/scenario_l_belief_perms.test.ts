import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { believe, recall } from '../src/memory.ts';
import { grantBeliefRead, revokeBeliefRead, canReadBelief } from '../src/perms.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertFact(
  sql: DB, opts: { id?: string; user_id: string; topic: string },
): Promise<string> {
  const id = opts.id ?? ulid();
  const t = now();
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, kind, topic_summary,
       content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
    VALUES
      (${id}, ${opts.user_id}, NULL, 'semantic', 'session', 'fact',
       ${opts.topic}, ${contentHash(opts.topic)},
       ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')
  `;
  return id;
}

describe('belief_perms integration scenario (acme + external PR/auditor)', () => {
  let originalEnv: string | undefined;
  beforeEach(() => { originalEnv = process.env['SEDEON_BELIEF_PERMS']; });
  const restoreEnv = () => {
    if (originalEnv === undefined) delete process.env['SEDEON_BELIEF_PERMS'];
    else process.env['SEDEON_BELIEF_PERMS'] = originalEnv;
  };

  test('full flow: 5 members + external PR + auditor + Eq.3 retroactive', async () => {
    const sql = await openTestDb();
    process.env['SEDEON_BELIEF_PERMS'] = 'on';
    const acme = `acme-l4-${Math.random().toString(36).slice(2, 10)}`;

    const factId = await insertFact(sql, {
      user_id: acme, topic: 'Customer dashboard-export request',
    });

    const patBelief = await believe(sql, {
      user_id: acme, holder: 'agent:pat', parent_id: factId,
      content: 'demand=high (3 customers)', confidence: 0.75,
    });

    const aliceBelief = await believe(sql, {
      user_id: acme, holder: 'agent:alice', parent_id: factId,
      content: 'compensation=$50k', confidence: 0.95,
      is_private_default: true,
    });

    const erinPat = await recall(sql, {
      user_id: acme, query: 'demand',
      kind: 'belief', viewer_agent_id: 'agent:erin',
    });
    expect(erinPat.map(r => r.id)).toContain(patBelief);

    const erinAlice = await recall(sql, {
      user_id: acme, query: 'compensation',
      kind: 'belief', viewer_agent_id: 'agent:erin',
    });
    expect(erinAlice.map(r => r.id)).not.toContain(aliceBelief);

    // recall returns an empty set because of user_id isolation, so canReadBelief is called directly.
    const prBeforeGrant = await canReadBelief(sql, {
      belief_memory_id: patBelief,
      viewer_agent_id: 'ext:pr-agency',
    });
    expect(prBeforeGrant.allowed).toBe(false);
    expect(prBeforeGrant.reason).toBe('no_permission');

    const t1 = now();
    await grantBeliefRead(sql, {
      belief_memory_id: patBelief,
      viewer_agent_id: 'ext:pr-agency',
      actor: 'agent:pat',
      scope: 'partner',
      ts: t1,
    });
    const prAfterGrant = await canReadBelief(sql, {
      belief_memory_id: patBelief,
      viewer_agent_id: 'ext:pr-agency',
      t: t1 + 100,
    });
    expect(prAfterGrant.allowed).toBe(true);
    expect(prAfterGrant.reason).toBe('granted');

    const auditorAlice = await canReadBelief(sql, {
      belief_memory_id: aliceBelief,
      viewer_agent_id: 'ext:auditor',
    });
    expect(auditorAlice.allowed).toBe(false);
    expect(auditorAlice.reason).toBe('no_permission');

    const t2 = t1 + 1000;
    await revokeBeliefRead(sql, {
      belief_memory_id: patBelief,
      viewer_agent_id: 'ext:pr-agency',
      actor: 'agent:pat',
      ts: t2,
    });
    const prAfterRevoke = await canReadBelief(sql, {
      belief_memory_id: patBelief,
      viewer_agent_id: 'ext:pr-agency',
      t: t2 + 100,
    });
    expect(prAfterRevoke.allowed).toBe(false);
    expect(prAfterRevoke.reason).toBe('no_permission');

    const prHistorical = await canReadBelief(sql, {
      belief_memory_id: patBelief,
      viewer_agent_id: 'ext:pr-agency',
      t: t1 + 100,
    });
    expect(prHistorical.allowed).toBe(true);
    expect(prHistorical.reason).toBe('granted');

    const aliceSelf = await canReadBelief(sql, {
      belief_memory_id: aliceBelief,
      viewer_agent_id: 'agent:alice',
      viewer_user_id: acme,
    });
    expect(aliceSelf.allowed).toBe(true);
    expect(aliceSelf.reason).toBe('holder');

    restoreEnv();
  });
});
