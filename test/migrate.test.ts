import { test, expect, describe, beforeEach, afterAll } from 'bun:test';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { migrateFilesToSqlite } from '../src/migrate.ts';
import { compress, recall } from '../src/memory.ts';
import { FilesBackend } from '../src/files.ts';

afterAll(async () => { await closeTestDb(); });

function mkRoot(): string {
  return mkdtempSync(join(tmpdir(), 'sedeon-migrate-'));
}

describe('migrate — line parsing', () => {
  test('parses well-formed lines', async () => {
    const sql = await openTestDb();
    const root = mkRoot();
    mkdirSync(join(root, 'alice'), { recursive: true });
    writeFileSync(
      join(root, 'alice', 'codex.md'),
      [
        '- [2026-05-01T10:00:00.000Z] [utterance] hello world',
        '- [2026-05-01T10:05:00.000Z] [observation] {"src":"sensor"} temp=22',
        '- [2026-05-02T11:00:00.000Z] [utterance] next day',
      ].join('\n') + '\n',
    );

    const res = await migrateFilesToSqlite(sql, { root });
    expect(res.files_scanned).toBe(1);
    expect(res.lines_parsed).toBe(3);
    expect(res.events_inserted).toBe(3);
    expect(res.parse_errors).toBe(0);
  });

  test('skips blank lines and counts unparseable lines as errors', async () => {
    const sql = await openTestDb();
    const root = mkRoot();
    mkdirSync(join(root, 'alice'), { recursive: true });
    writeFileSync(
      join(root, 'alice', 'codex.md'),
      [
        '',
        'this is just a stray line, not our format',
        '- [2026-05-01T10:00:00.000Z] [utterance] valid',
        '   ',
      ].join('\n'),
    );

    const res = await migrateFilesToSqlite(sql, { root });
    expect(res.lines_parsed).toBe(1);
    expect(res.events_inserted).toBe(1);
    expect(res.parse_errors).toBe(1);
  });

  test('round-trips ⏎ → \\n', async () => {
    const sql = await openTestDb();
    const root = mkRoot();
    mkdirSync(join(root, 'alice'), { recursive: true });
    writeFileSync(
      join(root, 'alice', 'codex.md'),
      `- [2026-05-01T10:00:00.000Z] [utterance] line one ⏎ line two\n`,
    );
    await migrateFilesToSqlite(sql, { root });
    const ev = await sql<Array<{ content: string }>>`SELECT content FROM events LIMIT 1`;
    expect(ev[0]!.content).toBe('line one\nline two');
  });
});

describe('migrate — session strategies', () => {
  function setup(): string {
    const root = mkRoot();
    mkdirSync(join(root, 'alice'), { recursive: true });
    writeFileSync(
      join(root, 'alice', 'codex.md'),
      [
        '- [2026-05-01T10:00:00.000Z] [utterance] a',
        '- [2026-05-01T10:10:00.000Z] [utterance] b',
        '- [2026-05-02T11:00:00.000Z] [utterance] c',
      ].join('\n') + '\n',
    );
    return root;
  }

  test('day strategy: 2 sessions (5/1, 5/2)', async () => {
    const sql = await openTestDb();
    const res = await migrateFilesToSqlite(sql, { root: setup(), session_strategy: 'day' });
    expect(res.sessions_created).toBe(2);
    const sids = await sql<Array<{ session_id: string }>>`
      SELECT DISTINCT session_id FROM events ORDER BY session_id
    `;
    expect(sids[0]!.session_id).toBe('migrated-alice-codex-2026-05-01');
    expect(sids[1]!.session_id).toBe('migrated-alice-codex-2026-05-02');
  });

  test('single strategy: 1 session', async () => {
    const sql = await openTestDb();
    const res = await migrateFilesToSqlite(sql, { root: setup(), session_strategy: 'single' });
    expect(res.sessions_created).toBe(1);
    const sids = await sql<Array<{ session_id: string }>>`SELECT DISTINCT session_id FROM events`;
    expect(sids.length).toBe(1);
    expect(sids[0]!.session_id).toBe('migrated-alice-codex');
  });

  test('gap strategy 30min: 2 sessions', async () => {
    const sql = await openTestDb();
    const res = await migrateFilesToSqlite(sql, {
      root: setup(), session_strategy: 'gap', gap_minutes: 30,
    });
    expect(res.sessions_created).toBe(2);
  });

  test('gap strategy 5min: 3 sessions', async () => {
    const sql = await openTestDb();
    const res = await migrateFilesToSqlite(sql, {
      root: setup(), session_strategy: 'gap', gap_minutes: 5,
    });
    expect(res.sessions_created).toBe(3);
  });
});

describe('migrate — dedup / idempotency', () => {
  test('re-running migrate skips all (dedup by user+agent+content_hash)', async () => {
    const sql = await openTestDb();
    const root = mkRoot();
    mkdirSync(join(root, 'alice'), { recursive: true });
    writeFileSync(
      join(root, 'alice', 'codex.md'),
      `- [2026-05-01T10:00:00.000Z] [utterance] hello\n`,
    );

    const r1 = await migrateFilesToSqlite(sql, { root });
    expect(r1.events_inserted).toBe(1);
    expect(r1.events_skipped_dup).toBe(0);

    const r2 = await migrateFilesToSqlite(sql, { root });
    expect(r2.events_inserted).toBe(0);
    expect(r2.events_skipped_dup).toBe(1);

    const count = await sql<Array<{ n: string | number }>>`SELECT COUNT(*)::bigint AS n FROM events`;
    expect(Number(count[0]!.n)).toBe(1);
  });

  test('same content under different agent → both inserted', async () => {
    const sql = await openTestDb();
    const root = mkRoot();
    mkdirSync(join(root, 'alice'), { recursive: true });
    writeFileSync(join(root, 'alice', 'codex.md'),
      `- [2026-05-01T10:00:00.000Z] [utterance] same content\n`);
    writeFileSync(join(root, 'alice', 'claude.md'),
      `- [2026-05-01T10:00:00.000Z] [utterance] same content\n`);
    const res = await migrateFilesToSqlite(sql, { root });
    expect(res.events_inserted).toBe(2);
  });
});

describe('migrate — dry-run', () => {
  test('dry-run reports counts but inserts nothing', async () => {
    const sql = await openTestDb();
    const root = mkRoot();
    mkdirSync(join(root, 'alice'), { recursive: true });
    writeFileSync(join(root, 'alice', 'codex.md'),
      [
        '- [2026-05-01T10:00:00.000Z] [utterance] a',
        '- [2026-05-01T10:01:00.000Z] [utterance] b',
      ].join('\n') + '\n');
    const res = await migrateFilesToSqlite(sql, { root, dry_run: true });
    expect(res.events_inserted).toBe(2);
    const count = await sql<Array<{ n: string | number }>>`SELECT COUNT(*)::bigint AS n FROM events`;
    expect(Number(count[0]!.n)).toBe(0);
  });
});

describe('migrate — filters', () => {
  let root: string;
  beforeEach(() => {
    root = mkRoot();
    for (const u of ['alice', 'bob']) {
      mkdirSync(join(root, u), { recursive: true });
      for (const a of ['codex', 'claude']) {
        writeFileSync(join(root, u, `${a}.md`),
          `- [2026-05-01T10:00:00.000Z] [utterance] from ${u}/${a}\n`);
      }
    }
  });

  test('user filter', async () => {
    const sql = await openTestDb();
    const res = await migrateFilesToSqlite(sql, { root, user_filter: 'alice' });
    expect(res.files_scanned).toBe(2);
    expect(res.events_inserted).toBe(2);
  });

  test('agent filter', async () => {
    const sql = await openTestDb();
    const res = await migrateFilesToSqlite(sql, { root, agent_filter: 'codex' });
    expect(res.files_scanned).toBe(2);
    expect(res.events_inserted).toBe(2);
  });

  test('user + agent filter', async () => {
    const sql = await openTestDb();
    const res = await migrateFilesToSqlite(sql, {
      root, user_filter: 'alice', agent_filter: 'codex',
    });
    expect(res.files_scanned).toBe(1);
    expect(res.events_inserted).toBe(1);
  });
});

describe('migrate → compress → recall — end-to-end', () => {
  test('round-trip from FilesBackend through migrate to recall', async () => {
    const root = mkRoot();
    const fb = new FilesBackend(root);
    fb.remember('점심에 김치찌개 먹음', { user_id: 'alice', agent_id: 'codex', ts: Date.parse('2026-05-01T12:00:00Z') });
    fb.remember('저녁에 회의', { user_id: 'alice', agent_id: 'codex', ts: Date.parse('2026-05-01T18:00:00Z') });
    fb.remember('다음날 산책', { user_id: 'alice', agent_id: 'codex', ts: Date.parse('2026-05-02T09:00:00Z') });

    const sql = await openTestDb();
    const m = await migrateFilesToSqlite(sql, { root, session_strategy: 'day' });
    expect(m.events_inserted).toBe(3);
    expect(m.sessions_created).toBe(2);

    const c = await compress(sql, { user_id: 'alice' });
    expect(c.memories_created).toBe(2);
    expect(c.events_consumed).toBe(3);

    const hits = await recall(sql, { user_id: 'alice', query: '김치찌개' });
    expect(hits.length).toBe(1);
    expect(hits[0]!.tmt_level).toBe('session');
  });
});
