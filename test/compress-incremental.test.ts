// The second compression must also create a new memory — if sessions that already have a memory are excluded from candidates, utterances after the first compression are never recalled.
import { describe, test, expect } from 'bun:test';
import { openTestDb } from '../src/db.ts';
import { remember, compress, recall } from '../src/memory.ts';

describe('compress — incremental (the span after the first compression)', () => {
  test('the second compress creates a new memory holding only the later utterances', async () => {
    const sql = await openTestDb();
    const U = 'u-inc', A = 'agent:inc', S = 'sess-inc';

    await remember(sql, 'I adopted a beagle named Momo.', { user_id: U, agent_id: A, session_id: S });
    await remember(sql, 'She is 3 years old.', { user_id: U, agent_id: A, session_id: S });
    const first = await compress(sql, { user_id: U });
    expect(first.memories_created).toBe(1);

    await remember(sql, 'I signed a lease in Mapo.', { user_id: U, agent_id: A, session_id: S });
    await remember(sql, 'The deposit was 30000000 won.', { user_id: U, agent_id: A, session_id: S });
    const second = await compress(sql, { user_id: U });

    expect(second.memories_created).toBe(1);
    expect(second.events_consumed).toBe(2);

    const rows = await sql<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM memories WHERE user_id = ${U}`;
    expect(rows[0]!.n).toBe(2);
  });

  test('utterances after the first compression are also recalled', async () => {
    const sql = await openTestDb();
    const U = 'u-inc2', A = 'agent:inc2', S = 'sess-inc2';

    await remember(sql, 'I adopted a beagle named Momo.', { user_id: U, agent_id: A, session_id: S });
    await compress(sql, { user_id: U });
    await remember(sql, 'I signed a lease in Mapo.', { user_id: U, agent_id: A, session_id: S });
    await compress(sql, { user_id: U });

    const hits = await recall(sql, { user_id: U, query: 'Mapo lease', limit: 5 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some(h => (h.raw_dialogue ?? '').includes('Mapo'))).toBe(true);
  });

  test('with no new events nothing is created (idempotent)', async () => {
    const sql = await openTestDb();
    const U = 'u-inc3', A = 'agent:inc3', S = 'sess-inc3';

    await remember(sql, 'only one utterance', { user_id: U, agent_id: A, session_id: S });
    expect((await compress(sql, { user_id: U })).memories_created).toBe(1);
    const again = await compress(sql, { user_id: U });
    expect(again.memories_created).toBe(0);
    expect(again.sessions_processed).toBe(0);
  });
});
