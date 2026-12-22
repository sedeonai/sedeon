// Keyword recall for Korean, Japanese and Chinese queries — the english text search configuration keeps a particle attached to its word and does not split kana or Han,
// so a query with those characters searches the two-character pieces (search_bigrams) instead, while English queries stay on the stemmed search.
import { describe, test, expect, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, ulid, now, contentHash, type DB } from '../src/db.ts';
import { recallWindow } from '../src/memory.ts';
import { grepMemories } from '../src/context.ts';
import type { RecallOpts } from '../src/types.ts';

afterAll(async () => { await closeTestDb(); });

async function insertMem(sql: DB, user_id: string, raw: string, meta?: Record<string, unknown>): Promise<string> {
  const id = ulid();
  const t = now();
  await sql`
    INSERT INTO memories
      (id, user_id, agent_id, type, tmt_level, topic_summary, compiled_truth, raw_dialogue,
       context, meta_json, content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
    VALUES
      (${id}, ${user_id}, NULL, 'semantic', 'session', ${raw.slice(0, 40)}, NULL, ${raw}, NULL,
       ${meta ? sql.json(meta as never) : null}, ${contentHash(raw + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')
  `;
  return id;
}

const ROWS = [
  '회의를 다음 주로 미뤘습니다',
  '배포 일정은 금요일로 확정했다',
  '会議を来週に延期しました',
  'リリースの日程は金曜日に決まった',
  'We postponed the meetings to next week',
  '점심 메뉴를 정했다',
  'ランチの店を決めた',
];

async function seed(): Promise<{ sql: DB; u: string }> {
  const sql = await openTestDb();
  const u = `u_${ulid()}`;
  for (const r of ROWS) await insertMem(sql, u, r);
  return { sql, u };
}

const found = async (sql: DB, u: string, query: string, extra: Partial<RecallOpts> = {}): Promise<string[]> =>
  (await recallWindow(sql, { user_id: u, query, hybrid: false, limit: 5, ...extra })).rows.map(r => r.raw_dialogue ?? '');

describe('recall — keyword search in Korean, Japanese and English', () => {
  test('each query finds its row and only that row', async () => {
    const { sql, u } = await seed();
    const cases: Array<[string, string]> = [
      ['회의', '회의를 다음 주로 미뤘습니다'],
      ['배포 일정', '배포 일정은 금요일로 확정했다'],
      ['会議', '会議を来週に延期しました'],
      ['日程', 'リリースの日程は金曜日に決まった'],
      ['meeting', 'We postponed the meetings to next week'],
    ];
    for (const [q, want] of cases) expect({ q, got: await found(sql, u, q) }).toEqual({ q, got: [want] });
  });

  test('a query word with another particle, a Japanese question without spaces, and a query mixing English and Korean', async () => {
    const { sql, u } = await seed();
    expect((await found(sql, u, '회의는'))[0]).toBe('회의를 다음 주로 미뤘습니다');
    expect((await found(sql, u, '日程はいつ'))[0]).toBe('リリースの日程は金曜日に決まった');
    expect((await found(sql, u, 'API 배포 일정?'))[0]).toBe('배포 일정은 금요일로 확정했다');
  });

  test('relaxed needs any piece and strict all of them', async () => {
    const { sql, u } = await seed();
    expect((await found(sql, u, '배포 회의')).sort()).toEqual(['배포 일정은 금요일로 확정했다', '회의를 다음 주로 미뤘습니다']);
    expect(await found(sql, u, '배포 회의', { fts_mode: 'strict' })).toEqual([]);
    expect(await found(sql, u, '배포 일정', { fts_mode: 'strict' })).toEqual(['배포 일정은 금요일로 확정했다']);
  });

  test('rank is the share of the query pieces a row has, and the snippet marks the match', async () => {
    const { sql, u } = await seed();
    const { rows } = await recallWindow(sql, { user_id: u, query: '배포 일정', hybrid: false, limit: 5 });
    expect(rows[0]!.fts_rank).toBe(1);
    expect(rows[0]!.fts_snippet).toContain('«배포»');
  });

  test('more rows with the pieces rank by how many of them they hold', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    await insertMem(sql, u, '배포 이야기만 했다');
    await insertMem(sql, u, '배포 일정은 금요일로 확정했다');
    for (let i = 0; i < 10; i++) await insertMem(sql, u, `점심 메뉴 ${i}`);
    expect(await found(sql, u, '배포 일정')).toEqual(['배포 일정은 금요일로 확정했다', '배포 이야기만 했다']);
  });

  test('when more rows hold pieces than the limit, the ones holding the most are kept', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    for (let i = 0; i < 3; i++) await insertMem(sql, u, `배포 이야기 ${i}`);
    await insertMem(sql, u, '배포 일정은 금요일로 확정했다');
    for (let i = 0; i < 20; i++) await insertMem(sql, u, `점심 메뉴 ${i}`);
    expect(await found(sql, u, '배포 일정', { limit: 1 })).toEqual(['배포 일정은 금요일로 확정했다']);
  });

  test('pieces no row holds do not crowd out the one that does — a long query of unknown pieces still finds its row', async () => {
    const { sql, u } = await seed();
    expect(await found(sql, u, '가나다라마바사아자차카타파하거너더러머버서어저처커터퍼허고노도로모구누두루무부수우주추쿠투푸후 회의')).toEqual(['회의를 다음 주로 미뤘습니다']);
  });

  test('rows the filters leave out stay out — an invalidated row and a row of another unit', async () => {
    const { sql, u } = await seed();
    const gone = await insertMem(sql, u, '회의 취소된 기록');
    await sql`UPDATE memories SET invalid_at = ${now()} WHERE id = ${gone}`;
    const fact = await insertMem(sql, u, '회의 한 줄 사실');
    await sql`UPDATE memories SET unit = 'fact' WHERE id = ${fact}`;
    expect(await found(sql, u, '회의')).toEqual(['회의를 다음 주로 미뤘습니다']);
    expect((await found(sql, u, '회의', { unit: 'fact' }))).toEqual(['회의 한 줄 사실']);
  });

  test('order_by_confidence orders before the limit is taken', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    for (const c of [0.2, 0.5, 0.9]) {
      const id = await insertMem(sql, u, `회의 의견 ${c}`);
      await sql`UPDATE memories SET kind = 'belief', holder = 'h1', confidence = ${c} WHERE id = ${id}`;
    }
    expect(await found(sql, u, '회의', { holder: 'h1', order_by_confidence: true, limit: 1 })).toEqual(['회의 의견 0.9']);
  });

  test('the visibility filters still apply — a confidential row stays hidden from a viewer without the grade', async () => {
    const { sql, u } = await seed();
    await insertMem(sql, u, '회의 기밀 메모', { confidential: true });
    const hidden = await found(sql, u, '회의', { viewer_agent_id: 'viewer-1', sees_confidential: false });
    expect(hidden).toEqual(['회의를 다음 주로 미뤘습니다']);
    const shown = await found(sql, u, '회의', { viewer_agent_id: 'viewer-1', sees_confidential: true });
    expect(shown.sort()).toEqual(['회의 기밀 메모', '회의를 다음 주로 미뤘습니다']);
  });

  test('hybrid search takes the piece rows as its keyword half', async () => {
    const { sql, u } = await seed();
    const stub = { kind: 'stub' as const, dim: 384, embed: async (ts: string[]) => ts.map(() => Array.from({ length: 384 }, () => 0.1)) };
    const { rows, mode } = await recallWindow(sql, { user_id: u, query: '会議', limit: 5, embedder: stub });
    expect(mode).toBe('hybrid');
    expect(rows.map(r => r.raw_dialogue)).toEqual(['会議を来週に延期しました']);
  });

  test('a query of single CJK characters has no pieces and falls back to the full-text search without an error', async () => {
    const { sql, u } = await seed();
    expect(await found(sql, u, '차')).toEqual([]);
  });

  test('a word only in the label or only in the summary of a row that has raw text is found — grep still matches the raw text alone', async () => {
    const sql = await openTestDb();
    const u = `u_${ulid()}`;
    const id = ulid();
    const t = now();
    const raw = '여동생 에마가 2주 뒤에 토론토에서 놀러 와요.';
    await sql`
      INSERT INTO memories
        (id, user_id, agent_id, type, tmt_level, topic_summary, compiled_truth, raw_dialogue,
         content_hash, created_at, valid_at, last_accessed, source_event_ids, storage_tier)
      VALUES
        (${id}, ${u}, NULL, 'episodic', 'session', '현대미술관 방문 계획', '여동생이 나흘 동안 머문다', ${raw},
         ${contentHash(raw + id)}, ${t}, ${t}, ${t}, ${sql.json([])}, 'db_only')`;
    await insertMem(sql, u, '오늘 점심은 국수로 정했다.');
    for (const q of ['방문', '머문다', '토론토']) {
      expect({ q, got: await found(sql, u, q) }).toEqual({ q, got: [raw] });
      expect({ q, got: await found(sql, u, q, { fts_mode: 'strict' }) }).toEqual({ q, got: [raw] });
    }
    expect((await grepMemories(sql, { user_id: u, pattern: '방문' })).hits).toBe(0);   // grep reads the stored body — the raw text here
    expect((await grepMemories(sql, { user_id: u, pattern: '토론토' })).hits).toBe(1);
  });
});
