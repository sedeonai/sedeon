import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import {
  grantUserAgent, revokeUserAgent,
  grantAgentResource, revokeAgentResource,
  setMemoryPerm, visibleMemories, canAccess, audit,
} from '../src/perms.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertMemory(
  sql: DB,
  opts: {
    id?: string;
    user_id: string;
    agent_id?: string | null;
    topic: string;
    truth?: string;
    valid_at?: number;
  },
): Promise<string> {
  const id = opts.id ?? ulid();
  const valid_at = opts.valid_at ?? now();
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, topic_summary, compiled_truth,
       content_hash, created_at, valid_at, last_accessed, source_event_ids,
       storage_tier)
    VALUES
      (${id}, ${opts.user_id}, ${opts.agent_id ?? null}, 'semantic', 'session',
       ${opts.topic}, ${opts.truth ?? null},
       ${contentHash(opts.topic)}, ${valid_at}, ${valid_at}, ${valid_at},
       ${sql.json([])}, 'db_only')
  `;
  return id;
}

describe('grant/revoke basics + audit', () => {
  test('one grant + one revoke → 1 user_agent_grants row + 2 audit_log rows', async () => {
    const sql = await openTestDb();
    const t1 = 1_000_000;
    const t2 = 2_000_000;
    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: t1 });
    expect(await revokeUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: t2 })).toBe(1);
    // Nothing left to revoke — the caller is told (0), and no second audit row is written.
    expect(await revokeUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: t2 + 1 })).toBe(0);

    const grants = await sql<Array<{ user_id: string; agent_id: string; granted_at: string | number; revoked_at: string | number | null }>>`
      SELECT user_id, agent_id, granted_at, revoked_at FROM user_agent_grants
    `;
    expect(grants.length).toBe(1);
    expect(Number(grants[0]!.granted_at)).toBe(t1);
    expect(Number(grants[0]!.revoked_at)).toBe(t2);

    const audits = await sql<Array<{ op: string; target_id: string }>>`
      SELECT op, target_id FROM audit_log ORDER BY ts
    `;
    expect(audits.length).toBe(2);
    expect(audits[0]!.op).toBe('GRANT');
    expect(audits[1]!.op).toBe('REVOKE');
    expect(audits[0]!.target_id).toBe('uag:alice:pat');
  });

  test('duplicate grant is idempotent — no INSERT while an active one exists', async () => {
    const sql = await openTestDb();
    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 100 });
    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 200 });
    const grants = await sql`SELECT 1 FROM user_agent_grants`;
    expect(grants.length).toBe(1);
    const audits = await sql`SELECT 1 FROM audit_log WHERE op = 'GRANT'`;
    expect(audits.length).toBe(1);
  });

  test('re-grant — granting again after revoke gives 2 history rows', async () => {
    const sql = await openTestDb();
    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 100 });
    await revokeUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 200 });
    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 300 });
    const grants = await sql<Array<{ granted_at: string | number; revoked_at: string | number | null }>>`
      SELECT granted_at, revoked_at FROM user_agent_grants ORDER BY granted_at
    `;
    expect(grants.length).toBe(2);
    expect(Number(grants[0]!.granted_at)).toBe(100);
    expect(Number(grants[0]!.revoked_at)).toBe(200);
    expect(Number(grants[1]!.granted_at)).toBe(300);
    expect(grants[1]!.revoked_at).toBeNull();
  });
});

describe('visibleMemories: visible once permissions are written', () => {
  test('no grant → visibleMemories is empty', async () => {
    const sql = await openTestDb();
    const m = await insertMemory(sql, { user_id: 'alice', topic: 'fact-1' });
    await setMemoryPerm(sql, {
      memory_id: m, contributor_agents: ['pat'], source_resources: [],
    });
    const rows = await visibleMemories(sql, { user_id: 'alice', agent_id: 'pat', t: now() });
    expect(rows.length).toBe(0);
  });

  test('after grant visibleMemories returns 1', async () => {
    const sql = await openTestDb();
    const m = await insertMemory(sql, { user_id: 'alice', topic: 'fact-1', valid_at: 100 });
    await setMemoryPerm(sql, {
      memory_id: m, contributor_agents: ['pat'], source_resources: [],
    });
    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 200 });

    const rows = await visibleMemories(sql, { user_id: 'alice', agent_id: 'pat', t: 300 });
    expect(rows.length).toBe(1);
    expect(rows[0]!.id).toBe(m);
    expect(rows[0]!.kind).toBe('fact');
  });

  test('a memory without memory_perms is not in visibleMemories (gradual migration)', async () => {
    const sql = await openTestDb();
    await insertMemory(sql, { user_id: 'alice', topic: 'legacy-no-perm' });
    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 100 });
    const rows = await visibleMemories(sql, { user_id: 'alice', agent_id: 'pat', t: 200 });
    expect(rows.length).toBe(0);
  });
});

describe('scenario B: agent replacement', () => {
  test('revoking an agent makes all memories it contributed invisible', async () => {
    const sql = await openTestDb();
    const m1 = await insertMemory(sql, { user_id: 'alice', topic: 'pat-1', valid_at: 100 });
    const m2 = await insertMemory(sql, { user_id: 'alice', topic: 'pat-2', valid_at: 110 });
    const m3 = await insertMemory(sql, { user_id: 'alice', topic: 'erin-1', valid_at: 120 });
    await setMemoryPerm(sql, { memory_id: m1, contributor_agents: ['pat'], source_resources: [] });
    await setMemoryPerm(sql, { memory_id: m2, contributor_agents: ['pat'], source_resources: [] });
    await setMemoryPerm(sql, { memory_id: m3, contributor_agents: ['erin'], source_resources: [] });

    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 200 });
    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'erin', actor: 'alice', ts: 200 });

    // The 𝒜 axis sees all agents the user recognizes — independent of the querying agent_id (agent_id only affects the ℛ-axis check).
    const viaPat300 = await visibleMemories(sql, { user_id: 'alice', agent_id: 'pat', t: 300 });
    expect(viaPat300.map((r) => r.id).sort()).toEqual([m1, m2, m3].sort());
    const viaErin300 = await visibleMemories(sql, { user_id: 'alice', agent_id: 'erin', t: 300 });
    expect(viaErin300.map((r) => r.id).sort()).toEqual([m1, m2, m3].sort());

    await revokeUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 400 });

    const viaPatPost = await visibleMemories(sql, { user_id: 'alice', agent_id: 'pat', t: 500 });
    expect(viaPatPost.map((r) => r.id)).toEqual([m3]);
    const viaErinPost = await visibleMemories(sql, { user_id: 'alice', agent_id: 'erin', t: 500 });
    expect(viaErinPost.map((r) => r.id)).toEqual([m3]);
  });
});

describe('scenario C: external document expiry', () => {
  test('one resource revoke makes every memory referencing that resource invisible', async () => {
    const sql = await openTestDb();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const m = await insertMemory(sql, { user_id: 'bob', topic: `budget-fact-${i}`, valid_at: 100 + i });
      await setMemoryPerm(sql, {
        memory_id: m, contributor_agents: ['pat'], source_resources: ['doc:Q1-budget'],
      });
      ids.push(m);
    }
    const mOther = await insertMemory(sql, { user_id: 'bob', topic: 'unrelated', valid_at: 200 });
    await setMemoryPerm(sql, {
      memory_id: mOther, contributor_agents: ['pat'], source_resources: ['doc:other'],
    });

    await grantUserAgent(sql, { user_id: 'bob', agent_id: 'pat', actor: 'bob', ts: 250 });
    await grantAgentResource(sql, { agent_id: 'pat', resource_id: 'doc:Q1-budget', actor: 'admin', ts: 250 });
    await grantAgentResource(sql, { agent_id: 'pat', resource_id: 'doc:other', actor: 'admin', ts: 250 });

    const before = await visibleMemories(sql, { user_id: 'bob', agent_id: 'pat', t: 300 });
    expect(before.length).toBe(4);

    await revokeAgentResource(sql, { agent_id: 'pat', resource_id: 'doc:Q1-budget', actor: 'admin', ts: 400 });

    const after = await visibleMemories(sql, { user_id: 'bob', agent_id: 'pat', t: 500 });
    expect(after.length).toBe(1);
    expect(after[0]!.id).toBe(mOther);
  });
});

describe('key differentiator: retroactive revoke (point in time t)', () => {
  test('after revoke, a query at t=past vs t=now — results differ by point in time', async () => {
    const sql = await openTestDb();
    const m = await insertMemory(sql, { user_id: 'alice', topic: 'retro', valid_at: 100 });
    await setMemoryPerm(sql, { memory_id: m, contributor_agents: ['pat'], source_resources: [] });

    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 200 });
    await revokeUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 400 });

    const tNow = await visibleMemories(sql, { user_id: 'alice', agent_id: 'pat', t: 500 });
    expect(tNow.length).toBe(0);

    const tPast = await visibleMemories(sql, { user_id: 'alice', agent_id: 'pat', t: 300 });
    expect(tPast.length).toBe(1);
    expect(tPast[0]!.id).toBe(m);

    const ac = await canAccess(sql, {
      memory_id: m, user_id: 'alice', agent_id: 'pat', t: 500,
      audit_actor: 'pat',
    });
    expect(ac.allowed).toBe(false);
    expect(ac.reason).toBe('agent_not_granted');
    expect(ac.missing).toEqual(['pat']);

    const denies = await sql<Array<{ reason: string; meta_json: { missing: string[] } | null }>>`
      SELECT reason, meta_json FROM audit_log WHERE op = 'DENY' AND target_id = ${m}
    `;
    expect(denies.length).toBe(1);
    expect(denies[0]!.reason).toBe('agent_not_granted');
    expect(denies[0]!.meta_json?.missing).toEqual(['pat']);
  });

  test('re-grant restores automatically — times between revoke and re-grant are invisible, visible after the new grant', async () => {
    const sql = await openTestDb();
    const m = await insertMemory(sql, { user_id: 'alice', topic: 'recover', valid_at: 100 });
    await setMemoryPerm(sql, { memory_id: m, contributor_agents: ['pat'], source_resources: [] });

    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 200 });
    await revokeUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 400 });
    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 600 });

    expect((await visibleMemories(sql, { user_id: 'alice', agent_id: 'pat', t: 250 })).length).toBe(1);
    expect((await visibleMemories(sql, { user_id: 'alice', agent_id: 'pat', t: 500 })).length).toBe(0);
    expect((await visibleMemories(sql, { user_id: 'alice', agent_id: 'pat', t: 700 })).length).toBe(1);
  });
});

describe('canAccess deny classification', () => {
  test('no_perm_row — no memory_perms row', async () => {
    const sql = await openTestDb();
    const m = await insertMemory(sql, { user_id: 'alice', topic: 'no-perm' });
    const ac = await canAccess(sql, {
      memory_id: m, user_id: 'alice', agent_id: 'pat', t: now(),
    });
    expect(ac.allowed).toBe(false);
    expect(ac.reason).toBe('no_perm_row');
  });

  test('memory_invalid — memory with invalid_at set', async () => {
    const sql = await openTestDb();
    const m = await insertMemory(sql, { user_id: 'alice', topic: 'invalid' });
    await setMemoryPerm(sql, { memory_id: m, contributor_agents: ['pat'], source_resources: [] });
    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 100 });
    await sql`UPDATE memories SET invalid_at = ${now()} WHERE id = ${m}`;
    const ac = await canAccess(sql, {
      memory_id: m, user_id: 'alice', agent_id: 'pat', t: now(),
    });
    expect(ac.allowed).toBe(false);
    expect(ac.reason).toBe('memory_invalid');
  });

  test('resource_not_granted — agent_resource_grants missing', async () => {
    const sql = await openTestDb();
    const m = await insertMemory(sql, { user_id: 'alice', topic: 'no-resource' });
    await setMemoryPerm(sql, {
      memory_id: m, contributor_agents: ['pat'], source_resources: ['doc:secret'],
    });
    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 100 });
    const ac = await canAccess(sql, {
      memory_id: m, user_id: 'alice', agent_id: 'pat', t: 200,
    });
    expect(ac.allowed).toBe(false);
    expect(ac.reason).toBe('resource_not_granted');
    expect(ac.missing).toEqual(['doc:secret']);
  });

  test('allowed — all conditions met', async () => {
    const sql = await openTestDb();
    const m = await insertMemory(sql, { user_id: 'alice', topic: 'ok' });
    await setMemoryPerm(sql, {
      memory_id: m, contributor_agents: ['pat'], source_resources: ['doc:public'],
    });
    await grantUserAgent(sql, { user_id: 'alice', agent_id: 'pat', actor: 'alice', ts: 100 });
    await grantAgentResource(sql, { agent_id: 'pat', resource_id: 'doc:public', actor: 'admin', ts: 100 });
    const ac = await canAccess(sql, {
      memory_id: m, user_id: 'alice', agent_id: 'pat', t: 200,
      audit_actor: 'pat',
    });
    expect(ac.allowed).toBe(true);

    const reads = await sql`SELECT 1 FROM audit_log WHERE op = 'READ' AND target_id = ${m}`;
    expect(reads.length).toBe(1);
  });
});

describe('Phase G — audit() helper', () => {
  test('meta_json round-trip', async () => {
    const sql = await openTestDb();
    await audit(sql, {
      actor: 'pat', op: 'WRITE', target_kind: 'memory', target_id: 'mem-1',
      meta: { source_event_ids: ['e1', 'e2'], tier: 'session' }, ts: 500,
    });
    const rows = await sql<Array<{ meta_json: Record<string, unknown> }>>`
      SELECT meta_json FROM audit_log WHERE target_id = 'mem-1'
    `;
    expect(rows[0]!.meta_json.tier).toBe('session');
    expect((rows[0]!.meta_json.source_event_ids as string[]).length).toBe(2);
  });
});

describe('Phase J-3 — grantUserAgent token verify', () => {
  beforeEach(() => { clearRevokedForTest(); });

  test('valid token + sub=actor → success', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const u = `j3-g1-${Math.random().toString(36).slice(2, 10)}`;
    const t = await issueToken(sql, {
      sub: u, caps: ['grant:write'], privateKey,
    });
    await grantUserAgent(sql, {
      user_id: u, agent_id: 'agent:pat', actor: u,
      capability_token: t.token, verify_public_key: publicKey,
    });
    const rows = await sql`SELECT 1 FROM user_agent_grants WHERE user_id = ${u} AND agent_id = 'agent:pat' AND revoked_at IS NULL`;
    expect(rows.length).toBe(1);
  });

  test('expired token → expired', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const t0 = now();
    const u = `j3-g2-${Math.random().toString(36).slice(2, 10)}`;
    const t = await issueToken(sql, {
      sub: u, caps: ['grant:write'], privateKey, ttl_sec: 1, ts: t0,
    });
    await expect(grantUserAgent(sql, {
      user_id: u, agent_id: 'agent:pat', actor: u,
      capability_token: t.token, verify_public_key: publicKey,
      ts: t0 + 2000,
    })).rejects.toThrow(/expired/);
  });

  test('missing caps → missing_capability', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const u = `j3-g3-${Math.random().toString(36).slice(2, 10)}`;
    const t = await issueToken(sql, {
      sub: u, caps: ['memory:read'], privateKey,
    });
    await expect(grantUserAgent(sql, {
      user_id: u, agent_id: 'agent:pat', actor: u,
      capability_token: t.token, verify_public_key: publicKey,
    })).rejects.toThrow(/missing_capability/);
  });

  test('J3-grant-4: sub mismatch → sub_mismatch', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const u = `j3-g4-${Math.random().toString(36).slice(2, 10)}`;
    const t = await issueToken(sql, {
      sub: 'wrong-user', caps: ['grant:write'], privateKey,
    });
    await expect(grantUserAgent(sql, {
      user_id: u, agent_id: 'agent:pat', actor: u,        // actor=u ≠ token.sub
      capability_token: t.token, verify_public_key: publicKey,
    })).rejects.toThrow(/sub_mismatch/);
  });
});

describe('Phase J-3 — revokeUserAgent token verify', () => {
  beforeEach(() => { clearRevokedForTest(); });

  test('valid token → success', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const u = `j3-r1-${Math.random().toString(36).slice(2, 10)}`;
    await grantUserAgent(sql, { user_id: u, agent_id: 'agent:pat', actor: u });
    const t = await issueToken(sql, {
      sub: u, caps: ['grant:write'], privateKey,
    });
    await revokeUserAgent(sql, {
      user_id: u, agent_id: 'agent:pat', actor: u,
      capability_token: t.token, verify_public_key: publicKey,
    });
    const rows = await sql`SELECT 1 FROM user_agent_grants WHERE user_id = ${u} AND agent_id = 'agent:pat' AND revoked_at IS NULL`;
    expect(rows.length).toBe(0);
  });

  test('expired token → expired', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const t0 = now();
    const u = `j3-r2-${Math.random().toString(36).slice(2, 10)}`;
    await grantUserAgent(sql, { user_id: u, agent_id: 'agent:pat', actor: u });
    const t = await issueToken(sql, {
      sub: u, caps: ['grant:write'], privateKey, ttl_sec: 1, ts: t0,
    });
    await expect(revokeUserAgent(sql, {
      user_id: u, agent_id: 'agent:pat', actor: u,
      capability_token: t.token, verify_public_key: publicKey,
      ts: t0 + 2000,
    })).rejects.toThrow(/expired/);
  });

  test('missing caps → missing_capability', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const u = `j3-r3-${Math.random().toString(36).slice(2, 10)}`;
    await grantUserAgent(sql, { user_id: u, agent_id: 'agent:pat', actor: u });
    const t = await issueToken(sql, {
      sub: u, caps: ['memory:read'], privateKey,
    });
    await expect(revokeUserAgent(sql, {
      user_id: u, agent_id: 'agent:pat', actor: u,
      capability_token: t.token, verify_public_key: publicKey,
    })).rejects.toThrow(/missing_capability/);
  });

  test('J3-revoke-4: sub mismatch → sub_mismatch', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const u = `j3-r4-${Math.random().toString(36).slice(2, 10)}`;
    await grantUserAgent(sql, { user_id: u, agent_id: 'agent:pat', actor: u });
    const t = await issueToken(sql, {
      sub: 'wrong-user', caps: ['grant:write'], privateKey,
    });
    await expect(revokeUserAgent(sql, {
      user_id: u, agent_id: 'agent:pat', actor: u,
      capability_token: t.token, verify_public_key: publicKey,
    })).rejects.toThrow(/sub_mismatch/);
  });
});

describe('grant again in the millisecond of a revoke', () => {
  test('B12: user↔agent and agent↔resource grants are stored, and the audit names the stored time', async () => {
    const sql = await openTestDb();
    const u = `b12-${ulid()}`;
    const ts = 1_700_000_000_000;
    for (let i = 0; i < 2; i++) {
      await grantUserAgent(sql, { user_id: u, agent_id: 'pat', actor: u, ts });
      await revokeUserAgent(sql, { user_id: u, agent_id: 'pat', actor: u, ts: i === 0 ? ts : ts + 1 });
    }
    await grantUserAgent(sql, { user_id: u, agent_id: 'pat', actor: u, ts });
    const uag = await sql<Array<{ g: string; open: boolean }>>`
      SELECT granted_at::text AS g, revoked_at IS NULL AS open FROM user_agent_grants WHERE user_id = ${u} ORDER BY granted_at`;
    expect(uag.map(r => [Number(r.g), r.open])).toEqual([[ts, false], [ts + 1, false], [ts + 2, true]]);
    const uagAudit = await sql<Array<{ ts: string }>>`
      SELECT ts::text AS ts FROM audit_log WHERE op = 'GRANT' AND target_id = ${`uag:${u}:pat`} ORDER BY ts`;
    expect(uagAudit.map(a => Number(a.ts))).toEqual([ts, ts + 1, ts + 2]);

    const res = `res-${u}`;
    await grantAgentResource(sql, { agent_id: 'pat', resource_id: res, actor: u, ts });
    await revokeAgentResource(sql, { agent_id: 'pat', resource_id: res, actor: u, ts });
    await grantAgentResource(sql, { agent_id: 'pat', resource_id: res, actor: u, ts });
    const arg = await sql<Array<{ g: string; open: boolean }>>`
      SELECT granted_at::text AS g, revoked_at IS NULL AS open FROM agent_resource_grants WHERE resource_id = ${res} ORDER BY granted_at`;
    expect(arg.map(r => [Number(r.g), r.open])).toEqual([[ts, false], [ts + 1, true]]);
  });

  test('B12: concurrent grants of one pair leave one open row and one audit', async () => {
    const sql = await openTestDb();
    const u = `b12c-${ulid()}`;
    const ts = 1_700_000_000_000;
    // Hold the pair's lock and an uncommitted row at ts until all three grants wait — without the lock each would read 'no open grant' first.
    let release!: () => void;
    const released = new Promise<void>((r) => { release = r; });
    let held!: () => void;
    const isHeld = new Promise<void>((r) => { held = r; });
    const holder = sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`user_agent_grants|${u}|pat`}))`;
      await tx`INSERT INTO user_agent_grants (user_id, agent_id, granted_at, revoked_at) VALUES (${u}, 'pat', ${ts}, NULL)`;
      held();
      await released;
      throw new Error('roll back the held row');
    }).catch(() => {});
    await isHeld;
    const runs = Promise.all([1, 2, 3].map(() => grantUserAgent(sql, { user_id: u, agent_id: 'pat', actor: u, ts })));
    for (let i = 0; i < 300; i++) {
      const [w] = await sql<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'
           AND (query LIKE '%pg_advisory_xact_lock%' OR query LIKE '%INSERT INTO user_agent_grants%')`;
      if (w!.n >= 3) break;
      await Bun.sleep(10);
    }
    release();
    await holder;
    await runs;
    const open = await sql`SELECT 1 FROM user_agent_grants WHERE user_id = ${u} AND revoked_at IS NULL`;
    expect(open.length).toBe(1);
    const audits = await sql`SELECT 1 FROM audit_log WHERE op = 'GRANT' AND target_id = ${`uag:${u}:pat`}`;
    expect(audits.length).toBe(1);
  });
});

