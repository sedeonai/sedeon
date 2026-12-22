// The system does not know intent — this measures whether read surface shrank outside when nobody decided it inside.
// A revocation inside the organization has an author; a vendor-side change does not.
import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, now } from '../src/db.ts';
import { detectAccessRegressions, summarize, observationStaleness } from '../src/access-regression.ts';
import { MockAccessProvider, registerAccessProvider, clearAccessProviders } from '../src/access.ts';
import { setMemoryPerm } from '../src/perms.ts';
import { registerAgent, bindIdentity, revokeIdentity } from '../src/principals.ts';
import type { DB } from '../src/db.ts';

afterAll(async () => { await closeTestDb(); });
beforeEach(() => { clearAccessProviders(); });

const RES = 'mock:document:folder-x';
const ORG = 'org:areg';

async function snap(sql: DB, subjects: string[], ts: number, resource = RES, org: string | null = ORG): Promise<void> {
  await sql`
    INSERT INTO access_observations
      (id, provider, resource_id, org_id, snapshot, observed_at, source, confidence, created_at)
    VALUES (${ulid(ts)}, 'mock', ${resource}, ${org}, ${sql.json(subjects as never)}, ${ts}, 'live', 1, ${ts})`;
}

async function factWithSource(sql: DB, topic: string, resource: string): Promise<string> {
  const id = ulid(), t = now();
  await sql`INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, kind, topic_summary,
              content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
            VALUES (${id}, ${ORG}, ${ORG}, ${'agent:a'}, 'semantic','session','fact', ${topic},
                    ${contentHash(topic + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
  await setMemoryPerm(sql, { memory_id: id, contributor_agents: [], source_resources: [resource] });
  return id;
}

describe('two snapshots are actually compared', () => {
  test('a vanished principal is caught as a shrink; growth alone is not', async () => {
    const sql = await openTestDb();
    registerAccessProvider(new MockAccessProvider('mock', null));
    const t = now();
    await snap(sql, ['alice@x.com', 'bob@x.com'], t - 3000);
    await snap(sql, ['alice@x.com', 'bob@x.com', 'carol@x.com'], t - 2000);
    await snap(sql, ['alice@x.com', 'carol@x.com'], t - 1000);

    const r = await detectAccessRegressions(sql, { org_id: ORG });
    expect(r.regressions).toHaveLength(1);
    expect(r.regressions[0]!.lost).toEqual(['bob@x.com']);
    expect(r.regressions[0]!.gained).toEqual([]);
  });

  test('a single snapshot is **reported as not comparable** (not a silent zero)', async () => {
    const sql = await openTestDb();
    registerAccessProvider(new MockAccessProvider('mock', null));
    await snap(sql, ['alice@x.com'], now());
    const r = await detectAccessRegressions(sql, { org_id: ORG });
    expect(r.regressions).toHaveLength(0);
    expect(r.blind.single_snapshot).toBe(1);
  });

  test('an unregistered provider is **reported** as unresolvable', async () => {
    const sql = await openTestDb();
    const t = now();
    await snap(sql, ['alice@x.com'], t - 2000);
    await snap(sql, [], t - 1000);
    const r = await detectAccessRegressions(sql, { org_id: ORG });
    expect(r.regressions).toHaveLength(0);
    expect(r.blind.unreadable).toEqual([{ provider: 'mock', resource_id: RES, reason: 'unregistered' }]);
  });
});

describe('attribution — decisions made inside drop out of the signal', () => {
  test('an internal decision (IDENTITY_REVOKED) makes it attributed and removes it from unattributed', async () => {
    const sql = await openTestDb();
    registerAccessProvider(new MockAccessProvider('mock', null));
    await registerAgent(sql, { agent_id: 'agent:bob', kind: 'service', org_id: ORG });
    const t = now();
    await bindIdentity(sql, { agent_id: 'agent:bob', provider: 'mock', subject: 'bob@x.com', bound_by: 'op', org_id: ORG, ts: t - 5000 });
    await snap(sql, ['alice@x.com', 'bob@x.com'], t - 3000);
    await revokeIdentity(sql, { agent_id: 'agent:bob', provider: 'mock', actor: 'owner@example.com', org_id: ORG, ts: t - 2000 });
    await snap(sql, ['alice@x.com'], t - 1000);

    const r = await detectAccessRegressions(sql, { org_id: ORG });
    expect(r.regressions).toHaveLength(1);
    const reg = r.regressions[0]!;
    expect(reg.lost).toEqual(['bob@x.com']);
    expect(reg.affected_agents).toEqual(['agent:bob']);
    expect(reg.attributed.map(a => a.op)).toContain('IDENTITY_REVOKED');
    expect(reg.attributed[0]!.actor).toBe('owner@example.com');
    expect(reg.unattributed).toEqual([]);
    expect(reg.remedy).toMatch(/no action needed/);
  });

  test('the revocation audit says **by itself** who it is (readable without a join)', async () => {
    // Reading only the audit log must tell who lost vendor access — the detector also finds the resident through the binding join, so it would pass even if meta.agent_id were missing.
    const sql = await openTestDb();
    await registerAgent(sql, { agent_id: 'agent:bob', kind: 'service', org_id: ORG });
    const t = now();
    await bindIdentity(sql, { agent_id: 'agent:bob', provider: 'mock', subject: 'bob@x.com', bound_by: 'op', org_id: ORG, ts: t - 5000 });
    await revokeIdentity(sql, { agent_id: 'agent:bob', provider: 'mock', actor: 'op', org_id: ORG, ts: t - 2000 });
    const rows = await sql<Array<{ meta_json: Record<string, unknown> | null }>>`
      SELECT meta_json FROM audit_log WHERE op = 'IDENTITY_REVOKED'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.meta_json?.['agent_id']).toBe('agent:bob');
    expect(rows[0]!.meta_json?.['provider']).toBe('mock');
  });

  test('attribution is **not duplicated** when one resident has several binding rows', async () => {
    // Rebinding leaves the old row as revoked — the resident must not be counted once per row.
    const sql = await openTestDb();
    registerAccessProvider(new MockAccessProvider('mock', null));
    await registerAgent(sql, { agent_id: 'agent:bob', kind: 'service', org_id: ORG });
    const t = now();
    for (const dt of [7000, 6000, 5000]) {
      await bindIdentity(sql, { agent_id: 'agent:bob', provider: 'mock', subject: 'bob@x.com', bound_by: 'op', org_id: ORG, ts: t - dt });
    }
    await snap(sql, ['alice@x.com', 'bob@x.com'], t - 3000);
    await revokeIdentity(sql, { agent_id: 'agent:bob', provider: 'mock', actor: 'op', org_id: ORG, ts: t - 2000 });
    await snap(sql, ['alice@x.com'], t - 1000);

    const reg = (await detectAccessRegressions(sql, { org_id: ORG })).regressions[0]!;
    expect(reg.affected_agents).toEqual(['agent:bob']);
    expect(reg.attributed).toHaveLength(1);
    expect(reg.unattributed).toEqual([]);
  });

  test('the same shrink with no internal decision stays **unattributed** (a candidate for a mistake)', async () => {
    const sql = await openTestDb();
    registerAccessProvider(new MockAccessProvider('mock', null));
    await registerAgent(sql, { agent_id: 'agent:bob', kind: 'service', org_id: ORG });
    const t = now();
    await bindIdentity(sql, { agent_id: 'agent:bob', provider: 'mock', subject: 'bob@x.com', bound_by: 'op', org_id: ORG, ts: t - 5000 });
    await snap(sql, ['alice@x.com', 'bob@x.com'], t - 3000);
    await snap(sql, ['alice@x.com'], t - 1000);

    const reg = (await detectAccessRegressions(sql, { org_id: ORG })).regressions[0]!;
    expect(reg.attributed).toEqual([]);
    expect(reg.unattributed).toEqual(['bob@x.com']);
    expect(reg.affected_agents).toEqual(['agent:bob']);
  });
});

describe('blast radius and recovery command', () => {
  test('gives the number of memories sourced from that resource together with **how to undo it**', async () => {
    const sql = await openTestDb();
    registerAccessProvider(new MockAccessProvider('mock', null));
    const t = now();
    await factWithSource(sql, 'ar6 quarterly', RES);
    await factWithSource(sql, 'ar6 forecast', RES);
    await factWithSource(sql, 'ar6 unrelated', 'mock:document:other');
    await snap(sql, ['alice@x.com', 'bob@x.com'], t - 3000);
    await snap(sql, ['alice@x.com'], t - 1000);

    const reg = (await detectAccessRegressions(sql, { org_id: ORG })).regressions[0]!;
    expect(reg.memories_affected).toBe(2);
    expect(reg.sample_memory_ids).toHaveLength(2);
    expect(reg.remedy).toContain(RES);
    expect(reg.remedy).toContain('bob@x.com');
    expect(summarize(reg)).toContain('memories 2');
  });
});

describe('exposing the blind spots', () => {
  test('observation freshness — gives as a number the fact that the older it is, the later a shrink is seen', async () => {
    const sql = await openTestDb();
    const t = now();
    await snap(sql, ['alice@x.com'], t - 7_200_000);
    await snap(sql, ['alice@x.com'], t - 3_600_000, 'mock:document:b');
    const stale = await observationStaleness(sql, { org_id: ORG, ts: t });
    expect(stale).toHaveLength(2);
    expect(stale[0]!.resource_id).toBe(RES);
    expect(Math.round(stale[0]!.age_ms / 3_600_000)).toBe(2);
  });

  test('scopes by tenant — a shrink in another org is not mixed in', async () => {
    const sql = await openTestDb();
    registerAccessProvider(new MockAccessProvider('mock', null));
    const t = now();
    await snap(sql, ['alice@x.com', 'bob@x.com'], t - 3000, RES, 'org:other');
    await snap(sql, ['alice@x.com'], t - 1000, RES, 'org:other');
    const mine = await detectAccessRegressions(sql, { org_id: ORG });
    expect(mine.regressions).toHaveLength(0);
    const theirs = await detectAccessRegressions(sql, { org_id: 'org:other' });
    expect(theirs.regressions).toHaveLength(1);
  });
});
