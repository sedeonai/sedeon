import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../../src/db.ts';
import { recordAnomaly, listAnomalies } from '../../src/anomaly.ts';
import { consolidateObservations } from '../../src/observe.ts';
import { openChallenge, resolveChallenge } from '../../src/challenge.ts';
import { remember } from '../../src/memory.ts';
import { seedOrg, insertFact, insertBelief } from '../adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:anompersist';

async function observe(sql: any, agent: string, parent: string, content: string) {
  return remember(sql, content, { user_id: ORG, org_id: ORG, agent_id: agent, kind: 'observation', meta: { observe_parent: parent } });
}

describe('epistemic: anomaly persistence', () => {
  test('adoption → anomaly persisted as suspected', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 's1', 's2']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'market' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'market is growing', canon: true });
    await observe(sql, 'agent:s1', parent, 'market is shrinking');
    await observe(sql, 'agent:s2', parent, 'market is flat and stalling');
    await consolidateObservations(sql, { user_id: ORG, org_id: ORG, agent_id: 'agent:s1', parent_id: parent });
    await consolidateObservations(sql, { user_id: ORG, org_id: ORG, agent_id: 'agent:s2', parent_id: parent });

    const list = await listAnomalies(sql, { org_id: ORG });
    expect(list).toHaveLength(1);
    expect(list[0]!.state).toBe('suspected');
    expect(list[0]!.parent_id).toBe(parent);
    expect(list[0]!.independent_actor_divergence).toBe(2);
  });

  test('lifecycle: suspected → charged(open) → resolved(upheld), history preserved', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'market' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'market is growing', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'market is shrinking' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'market is flat and stalling' });

    await recordAnomaly(sql, { org_id: ORG, parent_id: parent });
    expect((await listAnomalies(sql, { org_id: ORG, state: 'suspected' }))).toHaveLength(1);

    await openChallenge(sql, { canon_id: canon, actor: 'agent:b', org_id: ORG });
    expect((await listAnomalies(sql, { org_id: ORG, state: 'charged' }))).toHaveLength(1);
    expect((await listAnomalies(sql, { org_id: ORG, state: 'suspected' }))).toHaveLength(0);

    await resolveChallenge(sql, { canon_id: canon, resolution: 'upheld', actor: 'human:ceo', org_id: ORG });
    const resolved = await listAnomalies(sql, { org_id: ORG, state: 'resolved' });
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.resolution).toBe('upheld');
    expect((await listAnomalies(sql, { org_id: ORG }))).toHaveLength(1);
  });

  test('resolve(revoked) is also preserved as history', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'p' });
    const canon = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'X', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'Y' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'Z' });
    await openChallenge(sql, { canon_id: canon, actor: 'agent:b', org_id: ORG });
    await resolveChallenge(sql, { canon_id: canon, resolution: 'revoked', actor: 'human:ceo', org_id: ORG });
    const resolved = await listAnomalies(sql, { org_id: ORG, state: 'resolved' });
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.resolution).toBe('revoked');
  });

  test('without canon no anomaly is persisted (conservative)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'no canon' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'lone view' });
    const id = await recordAnomaly(sql, { org_id: ORG, parent_id: parent });
    expect(id).toBeNull();
    expect((await listAnomalies(sql, { org_id: ORG }))).toHaveLength(0);
  });

  test('org scope — another org\'s anomaly is not mixed in', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b']);
    await seedOrg(sql, 'org:other2', ['x', 'y']);
    for (const [org, holders] of [[ORG, ['a', 'b']], ['org:other2', ['x', 'y']]] as const) {
      const parent = await insertFact(sql, { org_id: org, topic: 'm' });
      await insertBelief(sql, { org_id: org, parent_id: parent, holder: `agent:${holders[0]}`, topic: 'canon', canon: true });
      await insertBelief(sql, { org_id: org, parent_id: parent, holder: `agent:${holders[1]}`, topic: 'dissent' });
      await recordAnomaly(sql, { org_id: org, parent_id: parent });
    }
    expect((await listAnomalies(sql, { org_id: ORG }))).toHaveLength(1);
    expect((await listAnomalies(sql, { org_id: 'org:other2' }))).toHaveLength(1);
  });

  test('B3-a: two recordings at once share one open case', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'race' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'market is growing', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'market is shrinking' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'market is flat and stalling' });
    const ids = await Promise.all([1, 2, 3, 4].map(() => recordAnomaly(sql, { org_id: ORG, parent_id: parent })));
    expect(new Set(ids).size).toBe(1);
    expect(await listAnomalies(sql, { org_id: ORG })).toHaveLength(1);
  });

  test('B3-b: a challenge on the second canon of a parent opens the case on that canon', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['a', 'b', 'c', 'd']);
    const parent = await insertFact(sql, { org_id: ORG, topic: 'two canons' });
    const older = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:a', topic: 'market is growing', canon: true });
    const newer = await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:d', topic: 'market growth is slowing down', canon: true });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:b', topic: 'market is shrinking' });
    await insertBelief(sql, { org_id: ORG, parent_id: parent, holder: 'agent:c', topic: 'market is flat and stalling' });
    expect((await openChallenge(sql, { canon_id: newer, actor: 'agent:b', org_id: ORG })).ok).toBe(true);
    const all = await listAnomalies(sql, { org_id: ORG });
    expect(all.map(x => [x.canon_id, x.state])).toEqual([[newer, 'charged']]);
    expect(all.some(x => x.canon_id === older)).toBe(false);
  });
});
