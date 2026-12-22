import { describe, test, expect } from 'bun:test';
import { openTestDb } from '../src/db.ts';
import { remember, compress, recall } from '../src/memory.ts';
import { grepMemories } from '../src/context.ts';

const TENANT = 'org:vis-test';

async function seedPrecedent(sql: Awaited<ReturnType<typeof openTestDb>>, user: string) {
  await remember(sql, 'We rejected the vendor Northwind proposal because their SLA had no penalty clause.',
    { user_id: user, agent_id: 'agent:a', session_id: 's1', kind: 'utterance' });
  await compress(sql, { user_id: user });
}

describe('organization memory visibility — precedent recall across residents', () => {
  test('B finds the precedent A left through recall (when agent_id is not passed)', async () => {
    const sql = await openTestDb();
    const user = `${TENANT}-${Math.random().toString(36).slice(2, 8)}`;
    await seedPrecedent(sql, user);

    // How the MCP boundary does it — pass the viewer but not agent_id.
    const asB = await recall(sql, {
      user_id: user, query: 'vendor SLA penalty', limit: 5,
      viewer_agent_id: 'agent:b',
    });
    expect(asB.length).toBeGreaterThanOrEqual(1);
  });

  test('regression guard — passing agent_id creates a silo (the library contract is unchanged)', async () => {
    const sql = await openTestDb();
    const user = `${TENANT}-${Math.random().toString(36).slice(2, 8)}`;
    await seedPrecedent(sql, user);

    // Passing agent_id still filters (the single-user assistant contract).
    const siloed = await recall(sql, {
      user_id: user, query: 'vendor SLA penalty', limit: 5,
      agent_id: 'agent:b', viewer_agent_id: 'agent:b',
    });
    expect(siloed.length).toBe(0);

    const own = await recall(sql, {
      user_id: user, query: 'vendor SLA penalty', limit: 5,
      agent_id: 'agent:a', viewer_agent_id: 'agent:a',
    });
    expect(own.length).toBeGreaterThanOrEqual(1);
  });

  test('recall and grep see the same thing (it does not vary by tool)', async () => {
    const sql = await openTestDb();
    const user = `${TENANT}-${Math.random().toString(36).slice(2, 8)}`;
    await seedPrecedent(sql, user);

    const r = await recall(sql, {
      user_id: user, query: 'vendor SLA penalty', limit: 5, viewer_agent_id: 'agent:b',
    });
    const g = await grepMemories(sql, {
      user_id: user, pattern: 'penalty', viewer_agent_id: 'agent:b',
    });
    expect(r.length).toBeGreaterThanOrEqual(1);
    expect(g.hits).toBeGreaterThanOrEqual(1);
  });
});
