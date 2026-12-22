// A belief holder has a separate read permission (canReadBelief) — when the source file is lost, the source ACL must win of the two gates.
// Revocation propagates as late as the cache window, that window must be closable, and every revocation axis is fail-closed.
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { recall, believe } from '../src/memory.ts';
import { grepMemories } from '../src/context.ts';
import {
  setMemoryPerm, grantAgentResource, canAccess,
  grantBeliefRead, getSharedBeliefs, canReadBelief,
} from '../src/perms.ts';
import { MockAccessProvider, registerAccessProvider, clearAccessProviders } from '../src/access.ts';
import { promoteToCanon } from '../src/org.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

const FILE_A = 'mock:document:finance-report';
const FILE_B = 'mock:document:eng-note';

async function insertFact(sql: DB, o: { user_id: string; agent_id: string; topic: string }): Promise<string> {
  const id = ulid(), t = now();
  await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, topic_summary,
              content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
            VALUES (${id}, ${o.user_id}, ${o.user_id}, ${o.agent_id}, 'semantic', 'session', 'fact', ${o.topic},
                    ${contentHash(o.topic + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
  return id;
}

async function withAccess(mock: MockAccessProvider | null, fn: () => Promise<void>): Promise<void> {
  const prev = { a: process.env['SEDEON_ACCESS_PROVIDER'], f: process.env['SEDEON_FACT_ACL'], s: process.env['SEDEON_ACCESS_MAX_STALENESS_MS'] };
  process.env['SEDEON_ACCESS_PROVIDER'] = 'on';
  process.env['SEDEON_FACT_ACL'] = 'on';
  clearAccessProviders();
  if (mock) registerAccessProvider(mock);
  try { await fn(); } finally {
    clearAccessProviders();
    for (const [k, v] of [['SEDEON_ACCESS_PROVIDER', prev.a], ['SEDEON_FACT_ACL', prev.f], ['SEDEON_ACCESS_MAX_STALENESS_MS', prev.s]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

describe('the creator losing their own permission — "what I made" is not an exception', () => {
  test('A loses the file a fact was made from, so **A cannot read it either**', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rv1';
    const mock = new MockAccessProvider('mock', null);
    mock.grant('agent:a', FILE_A);
    await withAccess(mock, async () => {
      const id = await insertFact(sql, { user_id: ORG, agent_id: 'agent:a', topic: 'rv1 finance summary' });
      await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources: [FILE_A] });

      const before = await recall(sql, { user_id: ORG, query: 'rv1', viewer_agent_id: 'agent:a' });
      expect(before.map(r => r.id)).toContain(id);

      mock.revoke('agent:a', FILE_A);
      const after = await recall(sql, { user_id: ORG, query: 'rv1', viewer_agent_id: 'agent:a' });
      expect(after.map(r => r.id)).not.toContain(id);
      const acc = await canAccess(sql, { memory_id: id, user_id: ORG, agent_id: 'agent:a' });
      expect(acc.allowed).toBe(false);
      expect(acc.reason).toBe('resource_not_granted');
    });
  });

  test('blocked even for the belief **holder** — holder permission does not beat the source ACL', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rv2';
    const mock = new MockAccessProvider('mock', null);
    mock.grant('agent:a', FILE_A);
    await withAccess(mock, async () => {
      const anchor = await insertFact(sql, { user_id: ORG, agent_id: 'agent:a', topic: 'rv2 anchor' });
      const bid = await believe(sql, {
        user_id: ORG, org_id: ORG, holder: 'agent:a', agent_id: 'agent:a',
        parent_id: anchor, belief_kind: 'REALITY_STATE', content: 'rv2 budget belief', confidence: 0.8,
      });
      await setMemoryPerm(sql, { memory_id: bid, contributor_agents: [], source_resources: [FILE_A] });
      expect((await recall(sql, { user_id: ORG, query: 'rv2', viewer_agent_id: 'agent:a', kind: 'belief' })).map(r => r.id)).toContain(bid);

      mock.revoke('agent:a', FILE_A);
      // The belief gate alone passes because the caller is the holder — the source ACL blocks separately.
      const beliefGate = await canReadBelief(sql, { belief_memory_id: bid, viewer_agent_id: 'agent:a', viewer_user_id: ORG });
      expect(beliefGate.allowed).toBe(true);
      expect(beliefGate.reason).toBe('holder');
      expect((await canAccess(sql, { memory_id: bid, user_id: ORG, agent_id: 'agent:a' })).allowed).toBe(false);
      expect((await recall(sql, { user_id: ORG, query: 'rv2', viewer_agent_id: 'agent:a', kind: 'belief' })).map(r => r.id)).not.toContain(bid);
    });
  });

  test('multiple evidence — losing **just one** blocks it (partial access is not access)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rv3';
    const mock = new MockAccessProvider('mock', null);
    mock.grant('agent:a', FILE_A); mock.grant('agent:a', FILE_B);
    await withAccess(mock, async () => {
      const id = await insertFact(sql, { user_id: ORG, agent_id: 'agent:a', topic: 'rv3 cross-source' });
      await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources: [FILE_A, FILE_B] });
      expect((await canAccess(sql, { memory_id: id, user_id: ORG, agent_id: 'agent:a' })).allowed).toBe(true);

      mock.revoke('agent:a', FILE_B);
      const acc = await canAccess(sql, { memory_id: id, user_id: ORG, agent_id: 'agent:a' });
      expect(acc.allowed).toBe(false);
      expect(acc.missing).toEqual([FILE_B]);
    });
  });
});

describe('do all read paths give the same answer', () => {
  test('recall and grep give the same answer (visible before revocation, not after)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rv4';
    const mock = new MockAccessProvider('mock', null);
    mock.grant('agent:a', FILE_A);
    await withAccess(mock, async () => {
      const id = await insertFact(sql, { user_id: ORG, agent_id: 'agent:a', topic: 'rv4 quarterly numbers' });
      await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources: [FILE_A] });
      const grepHits = async () => (await grepMemories(sql, { user_id: ORG, viewer_agent_id: 'agent:a', pattern: 'rv4' })).hits;
      expect(await grepHits()).toBeGreaterThan(0);

      mock.revoke('agent:a', FILE_A);
      expect(await grepHits()).toBe(0);
      expect((await recall(sql, { user_id: ORG, query: 'rv4', viewer_agent_id: 'agent:a' })).length).toBe(0);
    });
  });

  test('the briefing delivery boundary (stripUndisclosable) also blocks **retroactively**', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rv5';
    const mock = new MockAccessProvider('mock', null);
    mock.grant('agent:a', FILE_A);
    await withAccess(mock, async () => {
      const id = await insertFact(sql, { user_id: ORG, agent_id: 'agent:a', topic: 'rv5 payload' });
      await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources: [FILE_A] });
      const { stripUndisclosable } = await import('../src/disclosure.ts');
      const strip = async () => (await stripUndisclosable(sql, {
        memory_ids: [id], receiver_agent_ids: ['agent:a'], channel: 'briefing', actor: 'system:test', observe: false,
      })).allowed;
      expect(await strip()).toContain(id);

      mock.revoke('agent:a', FILE_A);
      expect(await strip()).not.toContain(id);
    });
  });

  test('the cross-org shared statement (getSharedBeliefs) also blocks retroactively', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rv6';
    const mock = new MockAccessProvider('mock', null);
    mock.grant('agent:a', FILE_A); mock.grant('agent:partner', FILE_A);
    await withAccess(mock, async () => {
      const anchor = await insertFact(sql, { user_id: ORG, agent_id: 'agent:a', topic: 'rv6 anchor' });
      const bid = await believe(sql, {
        user_id: ORG, org_id: ORG, holder: 'agent:a', agent_id: 'agent:a',
        parent_id: anchor, belief_kind: 'REALITY_STATE', content: 'rv6 restricted insight', confidence: 0.8,
      });
      await setMemoryPerm(sql, { memory_id: bid, contributor_agents: [], source_resources: [FILE_A] });
      await grantBeliefRead(sql, { belief_memory_id: bid, viewer_agent_id: 'agent:partner', actor: 'agent:a', scope: 'partner' });
      expect((await getSharedBeliefs(sql, 'agent:partner')).map(r => r.belief_id)).toContain(bid);

      mock.revoke('agent:partner', FILE_A);
      const after = await getSharedBeliefs(sql, 'agent:partner');
      expect(after.map(r => r.belief_id)).not.toContain(bid);
    });
  });
});

describe('revocation propagates as late as the cache window, and the window can be closed', () => {
  test('still visible while the fresh cache lasts (a documented tradeoff) — a cap of 0 closes it immediately', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rv7';
    const mock = new MockAccessProvider('mock', 3_600_000);
    mock.grant('agent:a', FILE_A);
    await withAccess(mock, async () => {
      const id = await insertFact(sql, { user_id: ORG, agent_id: 'agent:a', topic: 'rv7 cached' });
      await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources: [FILE_A] });
      expect((await canAccess(sql, { memory_id: id, user_id: ORG, agent_id: 'agent:a' })).allowed).toBe(true);

      mock.revoke('agent:a', FILE_A);
      expect((await canAccess(sql, { memory_id: id, user_id: ORG, agent_id: 'agent:a' })).allowed).toBe(true);

      process.env['SEDEON_ACCESS_MAX_STALENESS_MS'] = '0';
      expect((await canAccess(sql, { memory_id: id, user_id: ORG, agent_id: 'agent:a' })).allowed).toBe(false);
    });
  });
});

describe('four revocation axes — all fail-closed', () => {
  test('a vendor outage (observation failure) is **deny, not allow**', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rv8';
    const mock = new MockAccessProvider('mock', null);
    mock.grant('agent:a', FILE_A);
    await withAccess(mock, async () => {
      const id = await insertFact(sql, { user_id: ORG, agent_id: 'agent:a', topic: 'rv8 outage' });
      await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources: [FILE_A] });
      expect((await canAccess(sql, { memory_id: id, user_id: ORG, agent_id: 'agent:a' })).allowed).toBe(true);

      mock.setFailing(true);
      expect((await canAccess(sql, { memory_id: id, user_id: ORG, agent_id: 'agent:a' })).allowed).toBe(false);
    });
  });

  test('deny when IdentityMap cannot resolve the principal — same axis as revoking the identity binding', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rv9';
    const mock = new MockAccessProvider('mock', null);
    mock.grant('vendor-subject@example.com', FILE_A);
    await withAccess(mock, async () => {
      const id = await insertFact(sql, { user_id: ORG, agent_id: 'agent:a', topic: 'rv9 unbound' });
      await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources: [FILE_A] });
      expect((await canAccess(sql, { memory_id: id, user_id: ORG, agent_id: 'agent:a' })).allowed).toBe(false);
    });
  });
});

describe('documenting where the bypass is', () => {
  test('provider unregistered + stale manual grant = silently reopens (the price of a deployment error)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rv10';
    const mock = new MockAccessProvider('mock', null);
    await withAccess(mock, async () => {
      const id = await insertFact(sql, { user_id: ORG, agent_id: 'agent:a', topic: 'rv10 bypass' });
      await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources: [FILE_A] });
      await grantAgentResource(sql, { agent_id: 'agent:a', resource_id: FILE_A, actor: 'admin' });
      expect((await canAccess(sql, { memory_id: id, user_id: ORG, agent_id: 'agent:a' })).allowed).toBe(false);

      // If the provider disappears (deployment error) it falls back to the manual grant path and reopens — a known bypass.
      clearAccessProviders();
      expect((await canAccess(sql, { memory_id: id, user_id: ORG, agent_id: 'agent:a' })).allowed).toBe(true);
    });
  });

  test('a restricted belief is not promoted to canon (promotion = broadcast to the whole org)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:rv11';
    const anchor = await insertFact(sql, { user_id: ORG, agent_id: 'agent:a', topic: 'rv11 anchor' });
    const bid = await believe(sql, {
      user_id: ORG, org_id: ORG, holder: 'agent:a', agent_id: 'agent:a',
      parent_id: anchor, belief_kind: 'REALITY_STATE', content: 'rv11 restricted', confidence: 0.8,
    });
    await setMemoryPerm(sql, { memory_id: bid, contributor_agents: [], source_resources: [FILE_A] });
    expect(await promoteToCanon(sql, bid, 'agent:admin')).toBe(false);
    const obs = await sql<Array<{ decision: string }>>`
      SELECT decision FROM disclosure_observations WHERE reference_memory_ids @> ${sql.json([bid] as never)}`;
    expect(obs.map(o => o.decision)).toContain('deny');
  });
});
