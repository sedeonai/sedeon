import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { enqueueTask, claimTask, deliverTask, acceptTask, cancelTask, claimTaskDetailed, CLAIM_REASON_DETAIL } from '../src/execqueue.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('task visibility — tasks I am involved in · why a claim failed', () => {
  test('GET /api/tasks?mine=1 also returns finished work and who claimed it · a failed claim gives reason+hint', async () => {
    const sql = await openTestDb();
    const ORG = 'org:task-vis';
    await seedOrg(sql, ORG, ['builder-1', 'builder-2']);
    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const caps = ['task:claim', 'task:create', 'memory:read'];
      const me = (await issueToken(sql, { sub: 'agent:builder-1', caps, org: ORG, privateKey })).token;
      const get = async (qs: string): Promise<{ rows: Array<Record<string, unknown>> }> =>
        await (await fetch(`${base}/api/tasks${qs}`, { headers: { authorization: `Bearer ${me}` } })).json() as { rows: Array<Record<string, unknown>> };

      const done = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'vis-done' });
      await claimTask(sql, { id: done.id, worker_id: 'agent:builder-1' });
      await deliverTask(sql, { id: done.id, worker_id: 'agent:builder-1', output: 'ok' });
      await acceptTask(sql, { id: done.id, actor: 'human:owner', decision: 'accepted' });
      const off = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'vis-off', producer: 'agent:builder-1' });
      await claimTask(sql, { id: off.id, worker_id: 'agent:builder-2' });
      await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'vis-other', producer: 'agent:builder-2' });

      const mine = await get('?mine=1');
      expect(mine.rows.map(r => r.ref).sort()).toEqual(['vis-done', 'vis-off']);
      expect(mine.rows.find(r => r.ref === 'vis-done')!.status).toBe('done');
      const handed = mine.rows.find(r => r.ref === 'vis-off')!;
      expect(handed.claimed_by).toBe('agent:builder-2');
      expect((await get('?mine=1&status=done')).rows.map(r => r.ref)).toEqual(['vis-done']);

      const again = await (await fetch(`${base}/api/tasks/${done.id}/claim`, {
        method: 'POST', headers: { authorization: `Bearer ${me}` },
      })).json() as { claimed: boolean; reason?: string; detail?: string; claimed_by?: string };
      expect(again.claimed).toBe(false);
      expect(again.reason).toBe('already_done');
      // detail only describes the state — it neither denies a misunderstanding nor directs the next action.
      expect(again.detail).toContain('status=done or expired');
      expect(again.claimed_by).toBe('agent:builder-1');

      const lost = await (await fetch(`${base}/api/tasks/${off.id}/claim`, {
        method: 'POST', headers: { authorization: `Bearer ${me}` },
      })).json() as { reason?: string; claimed_by?: string };
      expect(lost.reason).toBe('lost_race');
      expect(lost.claimed_by).toBe('agent:builder-2');
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });

  // A row of another organization must look the same as a missing row — existence, status, holder and cancellation reason must not leak through the claim failure reason.
  test('a claim failure on a task of another organization is only not_found — it reveals no status, holder or cancellation reason (REST · function) · the same organization gets the reason as is', async () => {
    const sql = await openTestDb();
    const A = 'org:task-vis-a', B = 'org:task-vis-b';
    await seedOrg(sql, A, ['agent:vis-a1', 'agent:vis-a2']);
    await seedOrg(sql, B, ['agent:vis-b1']);
    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const caps = ['task:claim', 'task:create', 'memory:read'];
      const held = await enqueueTask(sql, { org_id: A, kind: 'work', ref: 'vis-a-held' });
      await claimTask(sql, { id: held.id, worker_id: 'agent:vis-a2' });
      const gone = await enqueueTask(sql, { org_id: A, kind: 'work', ref: 'vis-a-gone', producer: 'agent:vis-a1' });
      expect((await cancelTask(sql, { id: gone.id, actor: 'agent:vis-a1', reason: 'private-plan-change' })).ok).toBe(true);
      const fin = await enqueueTask(sql, { org_id: A, kind: 'work', ref: 'vis-a-fin' });
      await claimTask(sql, { id: fin.id, worker_id: 'agent:vis-a2' });
      await deliverTask(sql, { id: fin.id, worker_id: 'agent:vis-a2', output: 'ok' });
      await acceptTask(sql, { id: fin.id, actor: 'human:a-owner', decision: 'accepted' });
      const open = await enqueueTask(sql, { org_id: A, kind: 'work', ref: 'vis-a-open' });

      const claimAs = async (sub: string, org: string, id: string): Promise<{ raw: string; body: Record<string, unknown> }> => {
        const tok = (await issueToken(sql, { sub, caps, org, privateKey })).token;
        const raw = await (await fetch(`${base}/api/tasks/${id}/claim`, { method: 'POST', headers: { authorization: `Bearer ${tok}` } })).text();
        return { raw, body: JSON.parse(raw) as Record<string, unknown> };
      };
      for (const t of [held, gone, fin, open]) {
        const r = await claimAs('agent:vis-b1', B, t.id);
        expect(r.body['claimed']).toBe(false);
        expect(r.body['reason']).toBe('not_found');
        expect(r.body['detail']).toBe(CLAIM_REASON_DETAIL.not_found);
        for (const k of ['claimed_by', 'cancelled_by', 'cancel_reason', 'cancelled_at']) expect(r.body).not.toHaveProperty(k);
        for (const s of ['agent:vis-a2', 'agent:vis-a1', 'private-plan-change']) expect(r.raw).not.toContain(s);
        const f = await claimTaskDetailed(sql, { id: t.id, worker_id: 'agent:vis-b1', grants: { org_id: B, agent_id: 'agent:vis-b1', caps, acl: caps, tools: [] } });
        expect(f).toEqual({ task: null, reason: 'not_found', detail: CLAIM_REASON_DETAIL.not_found });
      }
      expect((await sql<Array<{ status: string }>>`SELECT status FROM execution_tasks WHERE id = ${open.id}`)[0]!.status).toBe('pending');
      const lost = await claimAs('agent:vis-a1', A, held.id);
      expect(lost.body['reason']).toBe('lost_race');
      expect(lost.body['claimed_by']).toBe('agent:vis-a2');
      const withdrawn = await claimAs('agent:vis-a1', A, gone.id);
      expect(withdrawn.body['reason']).toBe('already_cancelled');
      expect(withdrawn.body['cancel_reason']).toBe('private-plan-change');
      expect((await claimAs('agent:vis-a1', A, fin.id)).body['reason']).toBe('already_done');
      expect((await claimAs('agent:vis-a1', A, open.id)).body['claimed']).toBe(true);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});
