// The text filter of the memory list (the web Memories search when the server has no tenant setting) — a query with Hangul, kana or Han keeps the rows
// holding every two-character piece of it, while other queries keep websearch's rule (every word, by its stem).
import { describe, test, expect, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, contentHash, type DB } from '../src/db.ts';
import { listMemories, type ListMemoriesOpts } from '../src/memory.ts';

afterAll(async () => { await closeTestDb(); });

let clock = 1_700_000_000_000;
async function insertRow(sql: DB, org: string, r: { label: string; truth?: string; raw?: string; meta?: Record<string, unknown> }): Promise<string> {
  const id = ulid();
  const t = (clock += 1000);   // strictly increasing, so newest first is the reverse of insertion order
  await sql`
    INSERT INTO memories
      (id, user_id, org_id, type, tmt_level, topic_summary, compiled_truth, raw_dialogue, meta_json,
       content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
    VALUES
      (${id}, ${org}, ${org}, 'semantic', 'session', ${r.label}, ${r.truth ?? null}, ${r.raw ?? null}, ${r.meta ? sql.json(r.meta as never) : null},
       ${contentHash(r.label + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
  return id;
}

const labels = async (sql: DB, org: string, query: string, extra: Partial<ListMemoriesOpts> = {}): Promise<string[]> =>
  (await listMemories(sql, { org_id: org, query, ...extra })).rows.map(r => r.topic_summary);

describe('memory list — text filter in Korean, Japanese and English', () => {
  test('each query keeps the rows holding all of it — a word with a particle attached, Japanese without spaces, English by stem, a one-character word as written', async () => {
    const sql = await openTestDb();
    const org = `org:l-${ulid()}`;
    for (const label of ['회의를 다음 주로 미뤘습니다', '배포 일정은 금요일로 확정했다', '배포 스크립트를 고쳤다', '会議を来週に延期しました',
      'リリースの日程は金曜日に決まった', 'We postponed the meetings to next week', '차 한 잔 마셨다', '자동차를 샀다']) await insertRow(sql, org, { label });
    const cases: Array<[string, string[]]> = [
      ['회의', ['회의를 다음 주로 미뤘습니다']],
      ['배포 일정', ['배포 일정은 금요일로 확정했다']],                    // every piece — the row holding only the first word stays out
      ['배포 일정?', ['배포 일정은 금요일로 확정했다']],                   // punctuation forms no piece of its own
      ['배포', ['배포 스크립트를 고쳤다', '배포 일정은 금요일로 확정했다']],   // newest first, as before
      ['会議', ['会議を来週に延期しました']],
      ['日程', ['リリースの日程は金曜日に決まった']],
      ['meeting', ['We postponed the meetings to next week']],
      ['차', ['차 한 잔 마셨다']],                                      // no piece — the english rule, which matches the word as written
    ];
    for (const [q, want] of cases) expect({ q, got: await labels(sql, org, q) }).toEqual({ q, got: want });
  });

  test('a word only in the label or only in the summary of a row that has raw text is found, as is a word of the raw text', async () => {
    const sql = await openTestDb();
    const org = `org:l-${ulid()}`;
    await insertRow(sql, org, { label: '현대미술관 방문 계획', truth: '여동생이 나흘 동안 머문다', raw: '여동생 에마가 2주 뒤에 토론토에서 놀러 와요.' });
    await insertRow(sql, org, { label: '점심 메뉴', raw: '오늘 점심은 국수로 정했다.' });
    for (const q of ['방문', '머문다', '토론토']) expect({ q, got: await labels(sql, org, q) }).toEqual({ q, got: ['현대미술관 방문 계획'] });
  });

  test('newest first and paging under the filter — the window counts only matching rows', async () => {
    const sql = await openTestDb();
    const org = `org:l-${ulid()}`;
    for (const label of ['1분기 매출 정리', '점심 메뉴', '2분기 매출 정리', '3분기 매출 정리']) await insertRow(sql, org, { label });
    const p1 = await listMemories(sql, { org_id: org, query: '분기', limit: 2 });
    expect(p1.rows.map(r => r.topic_summary)).toEqual(['3분기 매출 정리', '2분기 매출 정리']);
    expect([p1.window.total, p1.window.more]).toEqual([3, true]);
    const p2 = await listMemories(sql, { org_id: org, query: '분기', limit: 2, before: p1.next_before! });
    expect(p2.rows.map(r => r.topic_summary)).toEqual(['1분기 매출 정리']);
    expect(p2.window.more).toBe(false);
  });

  test('a confidential row stays hidden from a viewer without the grade', async () => {
    const sql = await openTestDb();
    const org = `org:l-${ulid()}`;
    await insertRow(sql, org, { label: '회의 기밀 메모', meta: { confidential: true } });
    await insertRow(sql, org, { label: '회의 공개 메모' });
    expect(await labels(sql, org, '회의', { viewer_agent_id: 'agent:x', sees_confidential: false })).toEqual(['회의 공개 메모']);
    expect(await labels(sql, org, '회의', { viewer_agent_id: 'agent:x', sees_confidential: true })).toEqual(['회의 공개 메모', '회의 기밀 메모']);
  });
});
