import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now, type DB } from '../src/db.ts';
import { audit, queryAudit, queryAuditWindow, auditResponse, auditNote, auditPublicRow, AUDIT_DEFAULT_LIMIT, AUDIT_MAX_LIMIT } from '../src/perms.ts';

afterAll(async () => { await closeTestDb(); });

async function seed(sql: DB, opts: { actor: string; org: string; n: number; same: number; t0: number }): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < opts.n; i++) {
    const tid = `t${String(i).padStart(3, '0')}`;
    await audit(sql, { actor: opts.actor, op: 'READ', target_kind: 'message', target_id: tid, org_id: opts.org, ts: i < opts.same ? opts.t0 : opts.t0 + i });
    ids.push(tid);
  }
  return ids;
}

describe('WOA — queryAudit · queryAuditWindow', () => {
  test('the default is ascending as before (internal callers) — the same ts goes in written order (id) · order desc is exactly the reverse', async () => {
    const sql = await openTestDb();
    const ids = await seed(sql, { actor: 'agent:w1', org: 'org:woa1', n: 8, same: 5, t0: now() - 100_000 });
    const asc = await queryAudit(sql, { actor: 'agent:w1' });
    expect(asc.map(r => r.target_id)).toEqual(ids);
    const desc = await queryAudit(sql, { actor: 'agent:w1', order: 'desc' });
    expect(desc.map(r => r.target_id)).toEqual([...ids].reverse());
    expect((await queryAudit(sql, { actor: 'agent:w1', limit: 1 })).map(r => r.target_id)).toEqual([ids[0]!]);
  });

  test('org scope — rows of another organization are in neither total nor rows', async () => {
    const sql = await openTestDb();
    const t0 = now() - 100_000;
    await seed(sql, { actor: 'agent:shared', org: 'org:woa2-a', n: 3, same: 0, t0 });
    await seed(sql, { actor: 'agent:shared', org: 'org:woa2-b', n: 4, same: 0, t0: t0 + 10 });
    const a = await queryAuditWindow(sql, { actor: 'agent:shared', org_id: 'org:woa2-a' });
    expect(a.rows.length).toBe(3);
    expect(a.window).toMatchObject({ shown: 3, total: 3, omitted: 0, more: false });
    expect((await queryAudit(sql, { actor: 'agent:shared', org_id: 'org:woa2-b' })).length).toBe(4);
    expect((await queryAudit(sql, { actor: 'agent:shared' })).length).toBe(7);
  });

  test('the surface version starts from the newest · total (same condition) · following the cursor yields everything with no overlap (across a same-ts group)', async () => {
    const sql = await openTestDb();
    const ids = await seed(sql, { actor: 'agent:w3', org: 'org:woa3', n: 12, same: 6, t0: now() - 100_000 });
    const p1 = await queryAuditWindow(sql, { actor: 'agent:w3', org_id: 'org:woa3', limit: 5 });
    expect(p1.rows.map(r => r.target_id)).toEqual([...ids].reverse().slice(0, 5));
    expect(p1.window).toMatchObject({ shown: 5, total: 12, omitted: 7, more: true, limit: 5, order: 'newest first' });
    expect(p1.next_cursor).toBe(`${Number(p1.rows.at(-1)!.ts)}:${p1.rows.at(-1)!.id}`);
    const seen = p1.rows.map(r => r.target_id);
    let cur = p1;
    while (cur.next_cursor) {
      cur = await queryAuditWindow(sql, { actor: 'agent:w3', org_id: 'org:woa3', limit: 5, cursor: cur.next_cursor });
      seen.push(...cur.rows.map(r => r.target_id));
    }
    expect(seen).toEqual([...ids].reverse());
    expect(new Set(seen).size).toBe(12);
    const p2 = await queryAuditWindow(sql, { actor: 'agent:w3', org_id: 'org:woa3', limit: 5, cursor: p1.next_cursor! });
    expect(p2.window).toMatchObject({ shown: 5, total: 7, omitted: 2, more: true });
    const a1 = await queryAuditWindow(sql, { actor: 'agent:w3', org_id: 'org:woa3', limit: 4, order: 'asc' });
    const a2 = await queryAuditWindow(sql, { actor: 'agent:w3', org_id: 'org:woa3', limit: 4, order: 'asc', cursor: a1.next_cursor! });
    expect([...a1.rows, ...a2.rows].map(r => r.target_id)).toEqual(ids.slice(0, 8));
    expect(a1.window.order).toBe('oldest first');
  });

  test('limit is clamped to 1..500 and reported in window.limit · with count:false there is only more, no total', async () => {
    const sql = await openTestDb();
    await seed(sql, { actor: 'agent:w4', org: 'org:woa4', n: 3, same: 0, t0: now() - 100_000 });
    expect((await queryAuditWindow(sql, { actor: 'agent:w4', limit: 0 })).window).toMatchObject({ shown: 1, total: 3, omitted: 2, more: true, limit: 1 });
    expect((await queryAuditWindow(sql, { actor: 'agent:w4', limit: 9999 })).window.limit).toBe(AUDIT_MAX_LIMIT);
    expect((await queryAuditWindow(sql, { actor: 'agent:w4', limit: Number('abc') })).window.limit).toBe(AUDIT_DEFAULT_LIMIT);
    const probe = await queryAuditWindow(sql, { actor: 'agent:w4', limit: 2, count: false });
    expect(probe.window).toMatchObject({ shown: 2, total: null, omitted: null, more: true, limit: 2 });
    expect(probe.next_cursor).not.toBeNull();
    await expect(queryAuditWindow(sql, { actor: 'agent:w4', cursor: 'nope' })).rejects.toThrow(/next_cursor/);
  });

  test('target filters (target_id · target_kind · op · since · until) apply to rows and total alike', async () => {
    const sql = await openTestDb();
    const t0 = now() - 100_000;
    await audit(sql, { actor: 'agent:w5', op: 'WRITE', target_kind: 'execution_task', target_id: 'T1', org_id: 'org:woa5', ts: t0 });
    await audit(sql, { actor: 'agent:w5', op: 'WRITE', target_kind: 'execution_task', target_id: 'T1', org_id: 'org:woa5', ts: t0 + 1 });
    await audit(sql, { actor: 'agent:w5', op: 'READ', target_kind: 'message', target_id: 'M1', org_id: 'org:woa5', ts: t0 + 2 });
    const t = await queryAuditWindow(sql, { actor: 'agent:w5', target_id: 'T1', target_kind: 'execution_task' });
    expect(t.window).toMatchObject({ shown: 2, total: 2, more: false });
    expect((await queryAuditWindow(sql, { actor: 'agent:w5', op: 'READ' })).rows.map(r => r.target_id)).toEqual(['M1']);
    expect((await queryAuditWindow(sql, { actor: 'agent:w5', ops: ['READ', 'WRITE'] })).window.total).toBe(3);
    expect((await queryAuditWindow(sql, { actor: 'agent:w5', ops: ['READ'] })).window.total).toBe(1);
    expect((await queryAuditWindow(sql, { actor: 'agent:w5', ops: [] })).window.total).toBe(3);
    expect((await queryAuditWindow(sql, { actor: 'agent:w5', since: t0 + 1, until: t0 + 2 })).window.total).toBe(1);
  });

  test('one shape of the surface (auditResponse) — row keys as before (reason · meta included) · total is the count of the same condition · a note line and cursor', async () => {
    const sql = await openTestDb();
    const t0 = now() - 100_000;
    await audit(sql, { actor: 'agent:w6', op: 'WRITE', target_kind: 'execution_task', target_id: 'T1', org_id: 'org:woa6', ts: t0, reason: 'why', meta: { k: 1 } });
    await audit(sql, { actor: 'agent:w6', op: 'WRITE', target_kind: 'execution_task', target_id: 'T2', org_id: 'org:woa6', ts: t0 + 1 });
    await audit(sql, { actor: 'agent:w6', op: 'WRITE', target_kind: 'execution_task', target_id: 'T3', org_id: 'org:woa6-other', ts: t0 + 2 });
    const w = await queryAuditWindow(sql, { actor: 'agent:w6', org_id: 'org:woa6', limit: 1 });
    const res = auditResponse(w);
    expect(Object.keys(res).sort()).toEqual(['next_cursor', 'note', 'rows', 'total', 'window']);
    expect(res.total).toBe(2);
    expect(res.rows).toEqual([{ ts: t0 + 1, actor: 'agent:w6', op: 'WRITE', target_kind: 'execution_task', target_id: 'T2', reason: null, meta: null }]);
    expect(res.note).toBe(`showing 1 of 2 audit rows (newest first) — 1 not shown; pass cursor "${w.next_cursor}" for the next page`);
    expect(auditNote(w)).toBe(res.note);
    const all = await queryAuditWindow(sql, { actor: 'agent:w6', org_id: 'org:woa6' });
    expect(auditNote(all)).toBe('2 audit rows (all shown · newest first)');
    expect(auditPublicRow(all.rows.at(-1)!)).toEqual({ ts: t0, actor: 'agent:w6', op: 'WRITE', target_kind: 'execution_task', target_id: 'T1', reason: 'why', meta: { k: 1 } });
  });
});
