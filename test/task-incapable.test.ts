import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { enqueueTask, claimTask, rejectTask, reportIncapable, listAvailableTasks, cancelTask } from '../src/execqueue.ts';
import { scanAttention } from '../src/attention.ts';

let sql: DB;
const ORG = 'org:ti';
const A = 'agent:alice';
const B = 'agent:bob';
const CAPS = ['task:claim'];

beforeEach(async () => { sql = await openTestDb(); });
afterAll(async () => { await closeTestDb(); });

const grants = (agent: string) => ({ org_id: ORG, agent_id: agent, caps: CAPS, acl: CAPS, tools: [] as string[] });

async function makeTask(ref: string): Promise<string> {
  const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'generic', ref, label: ref });
  return id;
}

describe('task.incapable', () => {
  test('goes back to pending (this is not an event that fails the task)', async () => {
    const id = await makeTask('t1');
    expect(await claimTask(sql, { id, worker_id: A, grants: grants(A) })).not.toBeNull();
    expect(await reportIncapable(sql, { id, worker_id: A, reason: 'no ERP access' })).toBe(true);
    const [row] = await sql<Array<{ status: string; claimed_by: string | null }>>`
      SELECT status, claimed_by FROM execution_tasks WHERE id = ${id}`;
    expect(row!.status).toBe('pending');
    expect(row!.claimed_by).toBeNull();
  });

  test('hidden from the resident that reported it and visible to other residents (prevents an endless round trip)', async () => {
    const id = await makeTask('t2');
    await claimTask(sql, { id, worker_id: A, grants: grants(A) });
    await reportIncapable(sql, { id, worker_id: A, reason: 'no ERP access' });

    const forA = await listAvailableTasks(sql, grants(A));
    const forB = await listAvailableTasks(sql, grants(B));
    expect(forA.map((t) => t.id)).not.toContain(id);
    expect(forB.map((t) => t.id)).toContain(id);
  });

  test('cannot be claimed again (what was seen = what can be claimed)', async () => {
    const id = await makeTask('t3');
    await claimTask(sql, { id, worker_id: A, grants: grants(A) });
    await reportIncapable(sql, { id, worker_id: A, reason: 'no access' });
    expect(await claimTask(sql, { id, worker_id: A, grants: grants(A) })).toBeNull();
    expect(await claimTask(sql, { id, worker_id: B, grants: grants(B) })).not.toBeNull();
  });

  test('does not raise reject_count (avoids polluting the health signal)', async () => {
    const id = await makeTask('t4');
    await claimTask(sql, { id, worker_id: A, grants: grants(A) });
    await reportIncapable(sql, { id, worker_id: A, reason: 'no access' });
    const [after] = await sql<Array<{ reject_count: number; reject_reason: string | null }>>`
      SELECT reject_count, reject_reason FROM execution_tasks WHERE id = ${id}`;
    expect(Number(after!.reject_count)).toBe(0);
    expect(after!.reject_reason).toBeNull();

    await claimTask(sql, { id, worker_id: B, grants: grants(B) });
    await rejectTask(sql, { id, worker_id: B, reason: 'quota_exhausted' });
    const [afterReject] = await sql<Array<{ reject_count: number }>>`
      SELECT reject_count FROM execution_tasks WHERE id = ${id}`;
    expect(Number(afterReject!.reject_count)).toBe(1);
  });

  test('a capability gap rises to Authority attention (if gaps pile up with no reader, that is a failure)', async () => {
    const id = await makeTask('t5');
    await claimTask(sql, { id, worker_id: A, grants: grants(A) });
    await reportIncapable(sql, { id, worker_id: A, reason: 'no ERP', reported_capability: 'ERP 월별 원가 조회' });
    const rows = await sql<Array<{ type: string; ref_id: string; state: string; meta_json: Record<string, unknown> }>>`
      SELECT type, ref_id, state, meta_json FROM attention_items WHERE org_id = ${ORG} AND type = 'CAPABILITY_GAP'`;
    expect(rows.length).toBe(1);
    expect(rows[0]!.ref_id).toBe(id);
    expect(rows[0]!.state).toBe('open');
    expect(rows[0]!.meta_json['reported_capability']).toBe('ERP 월별 원가 조회');
  });

  test('a single report does not open a meeting (it flows to the briefing)', async () => {
    const { isMeetingEligible } = await import('../src/attention.ts');
    // One report must not shake governance — the occurrence is visible but is not a meeting subject.
    expect(isMeetingEligible({ type: 'CAPABILITY_GAP', meta_json: {} })).toBe(false);
    expect(isMeetingEligible({ type: 'WATCHDOG', meta_json: {} })).toBe(true);
  });

  test('reported_capability is not promoted to required_tools (non-authoritative observation)', async () => {
    const id = await makeTask('t6');
    await claimTask(sql, { id, worker_id: A, grants: grants(A) });
    await reportIncapable(sql, { id, worker_id: A, reason: 'x', reported_capability: 'erp.read_costs' });
    const [row] = await sql<Array<{ required_tools: string[] }>>`
      SELECT required_tools FROM execution_tasks WHERE id = ${id}`;
    // Even a string that looks like a tool name does not become a requirement — it cannot be verified as a real capability.
    expect(row!.required_tools).toEqual([]);
    expect((await listAvailableTasks(sql, grants(B))).map((t) => t.id)).toContain(id);
  });

  test('a task that was not claimed cannot be reported (a claim held by another cannot be undone)', async () => {
    const id = await makeTask('t7');
    expect(await reportIncapable(sql, { id, worker_id: A, reason: 'x' })).toBe(false);
    await claimTask(sql, { id, worker_id: A, grants: grants(A) });
    expect(await reportIncapable(sql, { id, worker_id: B, reason: 'x' })).toBe(false);
    expect(await reportIncapable(sql, { id, worker_id: A, reason: 'x' })).toBe(true);
  });

  test('TASK_INCAPABLE is left in the audit log (distinct from TASK_REJECTED)', async () => {
    const id = await makeTask('t8');
    await claimTask(sql, { id, worker_id: A, grants: grants(A) });
    await reportIncapable(sql, { id, worker_id: A, reason: 'no access' });
    const ops = await sql<Array<{ op: string }>>`
      SELECT op FROM audit_log WHERE target_id = ${id} ORDER BY ts`;
    expect(ops.map((o) => o.op)).toContain('TASK_INCAPABLE');
    expect(ops.map((o) => o.op)).not.toContain('TASK_REJECTED');
  });

  test('CAPABILITY_GAP stays open only while the task is still waiting — once it is cancelled the scan closes it', async () => {
    const id = await makeTask('t9');
    await claimTask(sql, { id, worker_id: A, grants: grants(A) });
    await reportIncapable(sql, { id, worker_id: A, reason: 'no ERP access' });
    const state = async () => (await sql<Array<{ state: string }>>`SELECT state FROM attention_items WHERE type = 'CAPABILITY_GAP' AND ref_id = ${id}`)[0]?.state;
    expect(await state()).toBe('open');
    await scanAttention(sql, ORG);
    expect(await state()).toBe('open');
    expect((await cancelTask(sql, { id, actor: 'agent:producer', reason: '필요 없어졌다', canCancelAny: true })).ok).toBe(true);
    await scanAttention(sql, ORG);
    expect(await state()).toBe('closed');
  });
});

