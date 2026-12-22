import { describe, test, expect } from 'bun:test';
import { openTestDb } from '../src/db.ts';
import { remember, compress } from '../src/memory.ts';
import { grepMemories } from '../src/context.ts';

async function seed(sql: Awaited<ReturnType<typeof openTestDb>>, u: string) {
  const A = 'agent:grep';
  await remember(sql, 'I jogged for 45 minutes on Monday and 30 minutes on Wednesday.',
    { user_id: u, agent_id: A, session_id: `${u}-s1` });
  await compress(sql, { user_id: u });
  await remember(sql, 'The deadline moved to March 12. It was updated from March 5.',
    { user_id: u, agent_id: A, session_id: `${u}-s2` });
  await compress(sql, { user_id: u });
}

describe('grepMemories', () => {
  test('scans the raw text with a regex and returns the matching ranges', async () => {
    const sql = await openTestDb();
    const U = 'u-grep1';
    await seed(sql, U);
    const r = await grepMemories(sql, { user_id: U, pattern: '\\d+ minutes' });
    // hits is the **number of unique snippets** — 45 and 30 minutes are in one sentence, so they fold into one line (both show in the text).
    expect(r.hits).toBeGreaterThanOrEqual(1);
    expect(r.text).toContain('45 minutes');
    expect(r.text).toContain('30 minutes');
  });

  test('tracking value changes — the changed|updated pattern matches', async () => {
    const sql = await openTestDb();
    const U = 'u-grep2';
    await seed(sql, U);
    const r = await grepMemories(sql, { user_id: U, pattern: 'updated|moved|changed' });
    expect(r.hits).toBeGreaterThan(0);
    expect(r.text).toMatch(/March/);
  });

  test('memory_ids narrows the scope', async () => {
    const sql = await openTestDb();
    const U = 'u-grep3';
    await seed(sql, U);
    const rows = await sql<Array<{ id: string; context: string }>>`
      SELECT id, context FROM memories WHERE user_id = ${U} ORDER BY context`;
    const s1 = rows.find(r => r.context.endsWith('-s1'))!;
    const all = await grepMemories(sql, { user_id: U, pattern: 'March|minutes' });
    const only1 = await grepMemories(sql, { user_id: U, pattern: 'March|minutes', memory_ids: [s1.id] });
    expect(only1.scanned).toBe(1);
    expect(only1.hits).toBeLessThan(all.hits);
    // The header echoes the pattern as is, so look at the snippet lines only
    const snippets = only1.text.split('\n').filter(l => l.startsWith('- ')).join('\n');
    expect(snippets).not.toContain('March');
    expect(snippets).toContain('minutes');
  });

  test('says so explicitly when nothing matches (not an empty string)', async () => {
    const sql = await openTestDb();
    const U = 'u-grep4';
    await seed(sql, U);
    const r = await grepMemories(sql, { user_id: U, pattern: 'zzzznotfound' });
    expect(r.hits).toBe(0);
    expect(r.text).toContain('No match');
  });

  test('an invalid regex is demoted to a literal and does not crash', async () => {
    const sql = await openTestDb();
    const U = 'u-grep5';
    await seed(sql, U);
    // A lone '(' makes regex parsing fail — if the tool threw, the agent loop would break
    const r = await grepMemories(sql, { user_id: U, pattern: 'minutes(' });
    expect(r.hits).toBe(0);
    expect(r.text).toContain('No match');
  });
});
