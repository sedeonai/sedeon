import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now, ulid } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { cancelTask } from '../src/execqueue.ts';

let sql: DB;
const ORG = 'org:tc';
const OWNER = 'agent:builder-1';
const OTHER = 'agent:builder-2';

beforeEach(async () => { sql = await openTestDb(); });
afterAll(async () => { await closeTestDb(); });

async function task(opts: { producer?: string; status?: string; claimed_by?: string } = {}): Promise<string> {
  const id = ulid(), t = now();
  await sql`INSERT INTO execution_tasks (id, org_id, kind, ref, label, producer, status, claimed_by, created_at, updated_at)
            VALUES (${id}, ${ORG}, 'task', ${'ref:' + id}, ${'중복 문서 작성'}, ${opts.producer ?? OWNER},
                    ${opts.status ?? 'pending'}, ${opts.claimed_by ?? null}, ${t}, ${t})`;
  return id;
}
const stateOf = async (id: string) => (await sql<Array<{ status: string; cancel_reason: string | null; cancelled_by: string | null; label: string | null }>>`
  SELECT status, cancel_reason, cancelled_by, label FROM execution_tasks WHERE id = ${id}`)[0];

describe('task cancellation', () => {
  test('a producer cancels its own pending task', async () => {
    const id = await task();
    const r = await cancelTask(sql, { id, actor: OWNER, reason: 'O1 반려 이력 요약 중복 — 원본 M1XW…로 충분' });
    expect(r.ok).toBe(true);
    const st = await stateOf(id);
    expect(st!.status).toBe('cancelled');
    expect(st!.cancelled_by).toBe(OWNER);
    expect(st!.cancel_reason).toContain('중복');
  });

  test('the row is not deleted — the reason it went away stays', async () => {
    const id = await task();
    await cancelTask(sql, { id, actor: OWNER, reason: 'objective 종료' });
    const st = await stateOf(id);
    expect(st).toBeDefined();
    expect(st!.label).toBe('중복 문서 작성');
    expect(st!.cancel_reason).toBe('objective 종료');
  });

  test('a task of another producer cannot be cancelled (without task:cancel)', async () => {
    const id = await task({ producer: OWNER });
    const r = await cancelTask(sql, { id, actor: OTHER, reason: '내가 보기엔 필요 없다' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not_owner');
    expect(r.producer).toBe(OWNER);
    expect((await stateOf(id))!.status).toBe('pending');
  });

  test('a holder of task:cancel can cancel tasks of other producers too', async () => {
    const id = await task({ producer: OWNER });
    const r = await cancelTask(sql, { id, actor: OTHER, reason: '조직 정리', canCancelAny: true });
    expect(r.ok).toBe(true);
    expect((await stateOf(id))!.status).toBe('cancelled');
  });

  test('a claimed task cannot be cancelled — someone is working on it', async () => {
    const id = await task({ status: 'claimed', claimed_by: OTHER });
    const r = await cancelTask(sql, { id, actor: OWNER, reason: '그만두자' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not_pending');
    expect(r.status).toBe('claimed');
    expect((await stateOf(id))!.status).toBe('claimed');
  });

  test('a done task cannot be cancelled either (finished work is not undone)', async () => {
    const id = await task({ status: 'done' });
    const r = await cancelTask(sql, { id, actor: OWNER, reason: '취소' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not_pending');
  });

  test('unknown id', async () => {
    const r = await cancelTask(sql, { id: 'NO_SUCH', actor: OWNER, reason: 'x' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('not_found');
  });

  test('cancellation is recorded in the audit log (who deleted it and why)', async () => {
    const id = await task();
    await cancelTask(sql, { id, actor: OWNER, reason: 'duplicate of X' });
    const [a] = await sql<Array<{ actor: string; meta_json: { reason?: string; producer?: string } | null }>>`
      SELECT actor, meta_json FROM audit_log WHERE op = 'TASK_CANCELLED' AND target_id = ${id}`;
    expect(a!.actor).toBe(OWNER);
    expect(a!.meta_json?.reason).toBe('duplicate of X');
    expect(a!.meta_json?.producer).toBe(OWNER);
  });

  test('a cancelled task drops out of the pending list', async () => {
    const keep = await task(), drop = await task();
    await cancelTask(sql, { id: drop, actor: OWNER, reason: '중복' });
    const rows = await sql<Array<{ id: string }>>`
      SELECT id FROM execution_tasks WHERE org_id = ${ORG} AND status = 'pending'`;
    expect(rows.map(r => r.id)).toEqual([keep]);
  });
});
