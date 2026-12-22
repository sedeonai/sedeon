import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { recall } from '../src/memory.ts';
import { setMemoryPerm, grantAgentResource, canAccess } from '../src/perms.ts';
import {
  parseResourceRef, observeAccess, MockAccessProvider,
  registerAccessProvider, clearAccessProviders,
} from '../src/access.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });

async function insertFact(sql: DB, opts: { user_id: string; agent_id?: string | null; topic: string }): Promise<string> {
  const id = ulid();
  const t = now();
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, kind, topic_summary,
       content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
    VALUES
      (${id}, ${opts.user_id}, ${opts.agent_id ?? null}, 'semantic', 'session', 'fact',
       ${opts.topic}, ${contentHash(opts.topic)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
  return id;
}

const withAccess = async (mock: MockAccessProvider | null, fn: () => Promise<void>) => {
  const prevA = process.env['SEDEON_ACCESS_PROVIDER'], prevF = process.env['SEDEON_FACT_ACL'];
  process.env['SEDEON_ACCESS_PROVIDER'] = 'on';
  process.env['SEDEON_FACT_ACL'] = 'on';
  clearAccessProviders();
  if (mock) registerAccessProvider(mock);
  try { await fn(); } finally {
    clearAccessProviders();
    if (prevA === undefined) delete process.env['SEDEON_ACCESS_PROVIDER']; else process.env['SEDEON_ACCESS_PROVIDER'] = prevA;
    if (prevF === undefined) delete process.env['SEDEON_FACT_ACL']; else process.env['SEDEON_FACT_ACL'] = prevF;
  }
};

describe('AccessProvider — parse + observation governance (unit)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('parseResourceRef — parses only provider-owned ("a:b:c"); a 2-part ref ("gdoc:salary") gives null', () => {
    const r = parseResourceRef('google:document:abc123');
    expect(r).toEqual({ provider: 'google', type: 'document', id: 'abc123', raw: 'google:document:abc123' });
    expect(parseResourceRef('gdoc:salary')).toBeNull();
    expect(parseResourceRef('google:document:a:b')).toEqual({ provider: 'google', type: 'document', id: 'a:b', raw: 'google:document:a:b' });
  });

  test('observeAccess — the Observation stores a raw snapshot; allow is projected from the snapshot', async () => {
    const sql = await openTestDb();
    const mock = new MockAccessProvider('google');
    mock.grant('agent:alice', 'google:document:x');
    const ref = parseResourceRef('google:document:x')!;
    const a = await observeAccess(sql, mock, 'agent:alice', ref);
    const b = await observeAccess(sql, mock, 'agent:bob', ref);
    expect(a).toEqual({ allow: true, reason: 'observed' });
    expect(b).toEqual({ allow: false, reason: 'observed' });
    const rows = await sql<Array<{ resource_id: string; snapshot: unknown }>>`SELECT resource_id, snapshot FROM access_observations WHERE provider='google' ORDER BY observed_at DESC LIMIT 1`;
    expect(rows[0]!.resource_id).toBe('google:document:x');
    expect(rows[0]!.snapshot).toEqual(['agent:alice']);
  });

  test('stale → deny — past freshness + re-observation fails → deny (unknown); a stale value is not trusted as allow', async () => {
    const sql = await openTestDb();
    const mock = new MockAccessProvider('google', 1000);
    mock.grant('agent:alice', 'google:document:x');
    const ref = parseResourceRef('google:document:x')!;
    const t0 = now();
    await observeAccess(sql, mock, 'agent:alice', ref, { t: t0 });
    mock.setFailing(true);
    const stale = await observeAccess(sql, mock, 'agent:alice', ref, { t: t0 + 5000 });
    expect(stale).toEqual({ allow: false, reason: 'stale_deny' });
  });

  test('fresh cache — within freshness the cache is used without calling the provider again', async () => {
    const sql = await openTestDb();
    const mock = new MockAccessProvider('google', 10_000);
    mock.grant('agent:alice', 'google:document:x');
    const ref = parseResourceRef('google:document:x')!;
    const t0 = now();
    await observeAccess(sql, mock, 'agent:alice', ref, { t: t0 });
    mock.setFailing(true);
    const cached = await observeAccess(sql, mock, 'agent:alice', ref, { t: t0 + 2000 });
    expect(cached).toEqual({ allow: true, reason: 'fresh_cache' });
  });
});

describe('AccessProvider — recall wiring (integration)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('differential access — alice (observed allow) is recalled / bob (deny) is excluded', async () => {
    const sql = await openTestDb();
    const user = `ap5-${Math.random().toString(36).slice(2, 8)}`;
    const fid = await insertFact(sql, { user_id: user, topic: 'restricted workspace doc omega' });
    await setMemoryPerm(sql, { memory_id: fid, contributor_agents: [], source_resources: ['google:document:omega'] });
    const mock = new MockAccessProvider('google');
    mock.grant('agent:alice', 'google:document:omega');
    await withAccess(mock, async () => {
      const aliceRows = await recall(sql, { user_id: user, query: 'restricted workspace omega', viewer_agent_id: 'agent:alice' });
      const bobRows = await recall(sql, { user_id: user, query: 'restricted workspace omega', viewer_agent_id: 'agent:bob' });
      expect(aliceRows.length).toBeGreaterThanOrEqual(1);
      expect(bobRows.length).toBe(0);
    });
  });

  test('revoke → deny — after a revoke in the mock the next recall excludes it (live observation is reflected)', async () => {
    const sql = await openTestDb();
    const user = `ap6-${Math.random().toString(36).slice(2, 8)}`;
    const fid = await insertFact(sql, { user_id: user, topic: 'restricted workspace doc sigma' });
    await setMemoryPerm(sql, { memory_id: fid, contributor_agents: [], source_resources: ['google:document:sigma'] });
    const mock = new MockAccessProvider('google');
    mock.grant('agent:alice', 'google:document:sigma');
    await withAccess(mock, async () => {
      expect((await recall(sql, { user_id: user, query: 'restricted workspace sigma', viewer_agent_id: 'agent:alice' })).length).toBeGreaterThanOrEqual(1);
      mock.revoke('agent:alice', 'google:document:sigma');
      expect((await recall(sql, { user_id: user, query: 'restricted workspace sigma', viewer_agent_id: 'agent:alice' })).length).toBe(0);
    });
  });

  test('creation ≠ consumption — a restricted fact made by the heartbeat (System) cannot be recalled by itself', async () => {
    const sql = await openTestDb();
    const user = `ap7-${Math.random().toString(36).slice(2, 8)}`;
    const fid = await insertFact(sql, { user_id: user, agent_id: 'system:heartbeat', topic: 'restricted workspace doc tau' });
    await setMemoryPerm(sql, { memory_id: fid, contributor_agents: [], source_resources: ['google:document:tau'] });
    const mock = new MockAccessProvider('google');
    await withAccess(mock, async () => {
      const rows = await recall(sql, { user_id: user, query: 'restricted workspace tau', viewer_agent_id: 'system:heartbeat' });
      expect(rows.length).toBe(0);
    });
  });

  test('no regression — with the flag off, a provider-owned resource still takes the existing grant path', async () => {
    const sql = await openTestDb();
    const user = `ap8-${Math.random().toString(36).slice(2, 8)}`;
    const fid = await insertFact(sql, { user_id: user, topic: 'restricted workspace doc rho' });
    await setMemoryPerm(sql, { memory_id: fid, contributor_agents: [], source_resources: ['google:document:rho'] });
    await grantAgentResource(sql, { agent_id: 'agent:carol', resource_id: 'google:document:rho', actor: user });
    const prevA = process.env['SEDEON_ACCESS_PROVIDER'];
    delete process.env['SEDEON_ACCESS_PROVIDER'];
    try {
      const acc = await canAccess(sql, { memory_id: fid, user_id: user, agent_id: 'agent:carol' });
      expect(acc.allowed).toBe(true);
      const noGrant = await canAccess(sql, { memory_id: fid, user_id: user, agent_id: 'agent:dave' });
      expect(noGrant.allowed).toBe(false);
    } finally {
      if (prevA === undefined) delete process.env['SEDEON_ACCESS_PROVIDER']; else process.env['SEDEON_ACCESS_PROVIDER'] = prevA;
    }
  });
});

describe('AccessProvider — freshness tuning (staleness window)', () => {
  beforeEach(async () => { await openTestDb(); });
  const REF = parseResourceRef('google:document:x')!;

  test('freshness=0 → immediate revoke (no cache, re-observe every time)', async () => {
    const sql = await openTestDb();
    const m = new MockAccessProvider('google', 0);
    m.grant('s', 'google:document:x');
    const t0 = now();
    expect((await observeAccess(sql, m, 's', REF, { t: t0 })).allow).toBe(true);
    m.revoke('s', 'google:document:x');
    const r = await observeAccess(sql, m, 's', REF, { t: t0 + 1 });
    expect(r.allow).toBe(false);
    expect(r.reason).toBe('observed');
  });

  test('inside the window the cache is used (propagation delay); outside it, re-observation revokes', async () => {
    const sql = await openTestDb();
    const m = new MockAccessProvider('google', 10_000);
    const t0 = now();
    await observeAccess(sql, m, 's', REF, { t: t0 });
    m.grant('s', 'google:document:x');
    await observeAccess(sql, m, 's', REF, { t: t0 + 20_000 });
    m.revoke('s', 'google:document:x');
    const within = await observeAccess(sql, m, 's', REF, { t: t0 + 21_000 });
    expect(within).toEqual({ allow: true, reason: 'fresh_cache' });
    const beyond = await observeAccess(sql, m, 's', REF, { t: t0 + 35_000 });
    expect(beyond.allow).toBe(false);
  });

  test('global env cap SEDEON_ACCESS_MAX_STALENESS_MS=0 → ignores the provider window and acts immediately', async () => {
    const sql = await openTestDb();
    const prev = process.env['SEDEON_ACCESS_MAX_STALENESS_MS'];
    process.env['SEDEON_ACCESS_MAX_STALENESS_MS'] = '0';
    try {
      const m = new MockAccessProvider('google', 10_000);
      m.grant('s', 'google:document:x');
      const t0 = now();
      await observeAccess(sql, m, 's', REF, { t: t0 });
      m.revoke('s', 'google:document:x');
      expect((await observeAccess(sql, m, 's', REF, { t: t0 + 1 })).allow).toBe(false);
    } finally {
      if (prev === undefined) delete process.env['SEDEON_ACCESS_MAX_STALENESS_MS']; else process.env['SEDEON_ACCESS_MAX_STALENESS_MS'] = prev;
    }
  });

  test('per-call maxStalenessMs override → only that check is immediate', async () => {
    const sql = await openTestDb();
    const m = new MockAccessProvider('google', 10_000);
    m.grant('s', 'google:document:x');
    const t0 = now();
    await observeAccess(sql, m, 's', REF, { t: t0 });
    m.revoke('s', 'google:document:x');
    expect((await observeAccess(sql, m, 's', REF, { t: t0 + 1 })).allow).toBe(true);
    expect((await observeAccess(sql, m, 's', REF, { t: t0 + 2, maxStalenessMs: 0 })).allow).toBe(false);
  });

  test('a provider that never caches (freshness null) keeps re-observing — a positive env or per-call cap does not open a cache window for it', async () => {
    const sql = await openTestDb();
    const prev = process.env['SEDEON_ACCESS_MAX_STALENESS_MS'];
    process.env['SEDEON_ACCESS_MAX_STALENESS_MS'] = '60000';
    try {
      const m = new MockAccessProvider('google', null);
      m.grant('s', 'google:document:x');
      const t0 = now();
      expect((await observeAccess(sql, m, 's', REF, { t: t0 })).allow).toBe(true);
      m.revoke('s', 'google:document:x');
      expect(await observeAccess(sql, m, 's', REF, { t: t0 + 1 })).toEqual({ allow: false, reason: 'observed' });
      m.grant('s', 'google:document:x');
      await observeAccess(sql, m, 's', REF, { t: t0 + 2 });
      m.revoke('s', 'google:document:x');
      expect(await observeAccess(sql, m, 's', REF, { t: t0 + 3, maxStalenessMs: 60_000 })).toEqual({ allow: false, reason: 'observed' });
    } finally {
      if (prev === undefined) delete process.env['SEDEON_ACCESS_MAX_STALENESS_MS']; else process.env['SEDEON_ACCESS_MAX_STALENESS_MS'] = prev;
    }
  });
});
