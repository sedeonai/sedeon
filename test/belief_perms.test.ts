import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { believe, recall } from '../src/memory.ts';
import { grantBeliefRead, revokeBeliefRead, canReadBelief } from '../src/perms.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertFact(
  sql: DB,
  opts: { id?: string; user_id: string; topic: string },
): Promise<string> {
  const id = opts.id ?? ulid();
  const t = now();
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, kind, topic_summary,
       content_hash, created_at, valid_at, last_accessed, source_event_ids,
       storage_tier)
    VALUES
      (${id}, ${opts.user_id}, NULL, 'semantic', 'session', 'fact',
       ${opts.topic}, ${contentHash(opts.topic)},
       ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')
  `;
  return id;
}

describe('belief_perms', () => {
  test('team-read default — same workspace allows', async () => {
    const sql = await openTestDb();
    const user = `l1-1-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'topic L1-1' });
    const beliefId = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'demand=high', confidence: 0.8,
    });
    const res = await canReadBelief(sql, {
      belief_memory_id: beliefId,
      viewer_agent_id: 'agent:erin',
      viewer_user_id: user,
    });
    expect(res.allowed).toBe(true);
    expect(res.reason).toBe('team_read');
  });

  test('is_private_default=true with no grant → deny', async () => {
    const sql = await openTestDb();
    const user = `l1-2-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'topic L1-2' });
    const beliefId = await believe(sql, {
      user_id: user, holder: 'agent:alice', parent_id: factId,
      content: 'compensation=X', confidence: 0.9,
      is_private_default: true,
    });
    const res = await canReadBelief(sql, {
      belief_memory_id: beliefId,
      viewer_agent_id: 'agent:erin',
      viewer_user_id: user,
    });
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe('no_permission');
  });

  test('L1-3: is_private_default=true + grant → allow', async () => {
    const sql = await openTestDb();
    const user = `l1-3-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'topic L1-3' });
    const beliefId = await believe(sql, {
      user_id: user, holder: 'agent:alice', parent_id: factId,
      content: 'compensation=X', confidence: 0.9,
      is_private_default: true,
    });
    await grantBeliefRead(sql, {
      belief_memory_id: beliefId,
      viewer_agent_id: 'agent:erin',
      actor: 'agent:alice',
    });
    const res = await canReadBelief(sql, {
      belief_memory_id: beliefId,
      viewer_agent_id: 'agent:erin',
      viewer_user_id: user,
    });
    expect(res.allowed).toBe(true);
    expect(res.reason).toBe('granted');
  });

  test('B12: a grant made again in the millisecond of its revoke is stored and readable', async () => {
    const sql = await openTestDb();
    const user = `b12-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'topic B12' });
    const beliefId = await believe(sql, {
      user_id: user, holder: 'agent:alice', parent_id: factId,
      content: 'compensation=X', confidence: 0.9,
      is_private_default: true,
    });
    const ts = now();
    const g = { belief_memory_id: beliefId, viewer_agent_id: 'agent:erin', actor: 'agent:alice', ts };
    await grantBeliefRead(sql, g);
    await revokeBeliefRead(sql, g);
    await grantBeliefRead(sql, g);
    const rows = await sql<Array<{ g: string; open: boolean }>>`
      SELECT granted_at::text AS g, revoked_at IS NULL AS open FROM belief_perms WHERE belief_memory_id = ${beliefId} ORDER BY granted_at`;
    expect(rows.map(r => [Number(r.g), r.open])).toEqual([[ts, false], [ts + 1, true]]);
    const res = await canReadBelief(sql, { belief_memory_id: beliefId, viewer_agent_id: 'agent:erin', viewer_user_id: user, t: ts + 1 });
    expect(res.allowed).toBe(true);
  });

  test('grant + revoke → retroactive deny at time t', async () => {
    const sql = await openTestDb();
    const user = `l1-4-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'topic L1-4' });
    const beliefId = await believe(sql, {
      user_id: user, holder: 'agent:alice', parent_id: factId,
      content: 'private opinion', confidence: 0.7,
      is_private_default: true,
    });
    const t1 = now();
    await grantBeliefRead(sql, {
      belief_memory_id: beliefId,
      viewer_agent_id: 'ext:pr-agency',
      actor: 'agent:alice',
      ts: t1,
    });
    const before = await canReadBelief(sql, {
      belief_memory_id: beliefId,
      viewer_agent_id: 'ext:pr-agency',
      t: t1 + 100,
    });
    expect(before.allowed).toBe(true);
    const t2 = t1 + 1000;
    await revokeBeliefRead(sql, {
      belief_memory_id: beliefId,
      viewer_agent_id: 'ext:pr-agency',
      actor: 'agent:alice',
      ts: t2,
    });
    const after = await canReadBelief(sql, {
      belief_memory_id: beliefId,
      viewer_agent_id: 'ext:pr-agency',
      t: t2 + 100,
    });
    expect(after.allowed).toBe(false);
    expect(after.reason).toBe('no_permission');
    // Retroactive — query at t1+100, a time *before* the revoke → the grant was alive then, so allow
    const retroactive = await canReadBelief(sql, {
      belief_memory_id: beliefId,
      viewer_agent_id: 'ext:pr-agency',
      t: t1 + 100,
    });
    expect(retroactive.allowed).toBe(true);
    expect(retroactive.reason).toBe('granted');
  });

  test('the holder reading their own belief is always allowed (regardless of private)', async () => {
    const sql = await openTestDb();
    const user = `l1-5-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'topic L1-5' });
    const beliefId = await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'my opinion', confidence: 0.6,
      is_private_default: true,
    });
    const res = await canReadBelief(sql, {
      belief_memory_id: beliefId,
      viewer_agent_id: 'agent:pat',
      viewer_user_id: user,
    });
    expect(res.allowed).toBe(true);
    expect(res.reason).toBe('holder');
  });

  test('external workspace with no grant → deny (even with private_default=false)', async () => {
    const sql = await openTestDb();
    const userA = `l1-6-A-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: userA, topic: 'topic L1-6' });
    const beliefId = await believe(sql, {
      user_id: userA, holder: 'agent:pat', parent_id: factId,
      content: 'team belief', confidence: 0.8,
    });
    const res = await canReadBelief(sql, {
      belief_memory_id: beliefId,
      viewer_agent_id: 'ext:auditor',
    });
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe('no_permission');
  });

  test('missing belief_memory_id → belief_not_found', async () => {
    const sql = await openTestDb();
    const res = await canReadBelief(sql, {
      belief_memory_id: 'nonexistent',
      viewer_agent_id: 'agent:pat',
    });
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe('belief_not_found');
  });
});

describe('recall belief_perms filter', () => {
  let originalEnv: string | undefined;
  const setEnv = (v: string | undefined) => {
    originalEnv = process.env['SEDEON_BELIEF_PERMS'];
    if (v === undefined) delete process.env['SEDEON_BELIEF_PERMS'];
    else process.env['SEDEON_BELIEF_PERMS'] = v;
  };
  const restoreEnv = () => {
    if (originalEnv === undefined) delete process.env['SEDEON_BELIEF_PERMS'];
    else process.env['SEDEON_BELIEF_PERMS'] = originalEnv;
  };

  test('is_private_default=false with a team viewer → recall passes (env on)', async () => {
    const sql = await openTestDb();
    setEnv('on');
    const user = `l2-1-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'L2-1 visible' });
    await believe(sql, {
      user_id: user, holder: 'agent:pat', parent_id: factId,
      content: 'visible team belief', confidence: 0.8,
    });
    const rows = await recall(sql, {
      user_id: user,
      query: 'visible team',
      kind: 'belief',
      viewer_agent_id: 'agent:erin',
    });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.topic_summary).toContain('visible team belief');
    restoreEnv();
  });

  test('is_private_default=true with an external viewer and no grant → excluded from recall', async () => {
    const sql = await openTestDb();
    setEnv('on');
    const user = `l2-2-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'L2-2 private' });
    await believe(sql, {
      user_id: user, holder: 'agent:alice', parent_id: factId,
      content: 'private compensation', confidence: 0.9,
      is_private_default: true,
    });
    const rows = await recall(sql, {
      user_id: user, query: 'private',
      kind: 'belief',
      viewer_agent_id: 'agent:erin',
    });
    expect(rows.length).toBe(0);
    restoreEnv();
  });

  test('recall passes once a grant is in place', async () => {
    const sql = await openTestDb();
    setEnv('on');
    const user = `l2-3-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'L2-3 granted' });
    const beliefId = await believe(sql, {
      user_id: user, holder: 'agent:alice', parent_id: factId,
      content: 'granted to erin', confidence: 0.8,
      is_private_default: true,
    });
    await grantBeliefRead(sql, {
      belief_memory_id: beliefId,
      viewer_agent_id: 'agent:erin',
      actor: 'agent:alice',
    });
    const rows = await recall(sql, {
      user_id: user, query: 'granted',
      kind: 'belief',
      viewer_agent_id: 'agent:erin',
    });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    restoreEnv();
  });

  test('env off → permission check skipped (existing behaviour, regression)', async () => {
    const sql = await openTestDb();
    // The default is on, so 'off' must be set explicitly to take this path.
    setEnv('off');
    const user = `l2-4-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'L2-4 envoff' });
    await believe(sql, {
      user_id: user, holder: 'agent:alice', parent_id: factId,
      content: 'still visible even private', confidence: 0.8,
      is_private_default: true,
    });
    const rows = await recall(sql, {
      user_id: user, query: 'visible',
      kind: 'belief',
      viewer_agent_id: 'agent:erin',
    });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    restoreEnv();
  });

  // An unset env must mean on — without this test nobody would notice if the default went back to off.
  test('env unset → the gate defaults to on (private beliefs are hidden)', async () => {
    setEnv(undefined);
    const sql = await openTestDb();
    const user = `l2-5-${Math.random().toString(36).slice(2, 10)}`;
    const factId = await insertFact(sql, { user_id: user, topic: 'L2-5 default-on' });
    await believe(sql, {
      user_id: user, holder: 'agent:alice', parent_id: factId,
      content: 'private opinion that must not leak', confidence: 0.8,
      is_private_default: true,
    });
    const rows = await recall(sql, {
      user_id: user, query: 'private opinion',
      kind: 'belief',
      viewer_agent_id: 'agent:erin',
    });
    expect(rows.length).toBe(0);
    const own = await recall(sql, {
      user_id: user, query: 'private opinion',
      kind: 'belief',
      viewer_agent_id: 'agent:alice',
    });
    expect(own.length).toBeGreaterThanOrEqual(1);
    restoreEnv();
  });
});
