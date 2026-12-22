// Running a regex supplied by a resident without limit on the shared server's event loop is a ReDoS — the scan runs in a Worker and ends at the cap.

import { describe, test, expect } from 'bun:test';
import { openTestDb, ulid, now } from '../src/db.ts';
import { grepMemories } from '../src/context.ts';
import { scanSnippetsYielding, scanSnippetsBounded } from '../src/grep-scan.ts';

type DB = Awaited<ReturnType<typeof openTestDb>>;

async function seedRow(sql: DB, user: string, body: string, context: string | null, validAt: number): Promise<string> {
  const id = ulid();
  await sql`
    INSERT INTO memories (id, user_id, org_id, agent_id, type, tmt_level, topic_summary,
                          raw_dialogue, context, content_hash, source_event_ids, storage_tier,
                          feedback_weight, importance_weight, created_at, valid_at, last_accessed, unit, kind)
    VALUES (${id}, ${user}, ${user}, 'agent:a', 'episodic', 'session', 'note',
            ${body}, ${context}, ${'h' + id}, ${sql.json([])}, 'db_only',
            0.5, 0.5, ${now()}, ${validAt}, ${now()}, 'passage', 'fact')`;
  return id;
}

const userOf = () => `grepscan-${Math.random().toString(36).slice(2, 8)}`;
// Exponential backtracking pattern — the JSC regex engine bounds one matchAll at about 0.57 s (7 words).
const SEVEN = Array.from({ length: 7 }, (_, i) => `word${i}`).join(' ');
const EVIL = '(\\w+\\s?)+#zz9';

describe('GS grep scan time cap', () => {
  test('exponential backtracking pattern — cut off within the cap and asserts nothing · the event loop keeps running meanwhile', async () => {
    const sql = await openTestDb();
    const user = userOf();
    for (let k = 0; k < 5; k++) await seedRow(sql, user, SEVEN, null, Date.parse('2026-11-01T00:00:00Z') + k);
    let maxLag = 0, last = performance.now();
    const iv = setInterval(() => { const t = performance.now(); maxLag = Math.max(maxLag, t - last - 20); last = t; }, 20);
    const t0 = performance.now();
    const g = await grepMemories(sql, { user_id: user, pattern: EVIL, scan_timeout_ms: 500 });
    const took = performance.now() - t0;
    clearInterval(iv);
    expect(g.text).toContain('grep stopped');
    expect(g.text).toContain('Nothing is concluded');
    expect(g.exhaustive).toBe(false);
    expect(g.hits).toBe(0);
    expect(took).toBeLessThan(3000);
    // Had it run on the main thread, the timer would stall for the whole scan and the delay would reach the cap (500 ms) or more
    expect(maxLag).toBeLessThan(300);
  }, 15000);

  test('an ordinary pattern is not cut off and produces the same lines as before', async () => {
    const sql = await openTestDb();
    const user = userOf();
    const ctx = ulid();
    const id = await seedRow(sql, user, 'the quarterly digest was delivered to the steward', ctx, Date.parse('2026-11-01T00:00:00Z'));
    const g = await grepMemories(sql, { user_id: user, pattern: 'digest', scan_timeout_ms: 500 });
    expect(g.hits).toBe(1);
    expect(g.text).not.toContain('grep stopped');
    expect(g.text).toContain(`- [memory=${id} session=${ctx}] `);
    const none = await grepMemories(sql, { user_id: user, pattern: 'absent-literal-zq', scan_timeout_ms: 500 });
    expect(none.hits).toBe(0);
    expect(none.text).not.toContain('grep stopped');
  });

  test('scanSnippetsYielding — the same row and snippet appear once · belief is marked · session= only when present', async () => {
    const rows = [
      { id: 'A', context: 'S1', kind: 'fact', body: 'alpha beta alpha beta' },
      { id: 'B', context: null, kind: 'belief', body: 'gamma alpha' },
      { id: 'C', context: null, kind: 'fact', body: '' },
    ];
    const out = await scanSnippetsYielding(rows, 'alpha', 'gi', 3);
    expect(out.length).toBe(2);
    expect(out[0]!.every(l => l.startsWith('- [memory=A session=S1] …'))).toBe(true);
    expect(new Set(out[0]).size).toBe(out[0]!.length);
    expect(out[1]![0]!.startsWith('- [belief] [memory=B] …')).toBe(true);
  });

  test('a cut-off Worker does not go through the remaining rows — it does not keep holding the CPU', async () => {
    // Eight rows × about 0.57 s — if the remaining rows were still processed after the cut, one core would be used for about 4 s.
    const rows = Array.from({ length: 8 }, (_, k) => ({ id: `X${k}`, context: null, kind: 'fact', body: SEVEN }));
    const r = await scanSnippetsBounded(rows, EVIL, 'gi', 10, 300);
    expect('timedOut' in r).toBe(true);
    // terminate is not immediate — it stops when the regex engine returns to JS at its internal cap (about 0.5 s). So wait out the tail before measuring.
    await Bun.sleep(1200);
    const c0 = process.cpuUsage();
    await Bun.sleep(1000);
    const c = process.cpuUsage(c0);
    expect((c.user + c.system) / 1000).toBeLessThan(200);
  }, 15000);
});
