import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { enqueueTask, claimTask } from '../src/execqueue.ts';
import { queryAudit } from '../src/perms.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

describe('deliver ⊥ accept — capability axis', () => {
  test('residents only submit, Authority only closes — each gets 403 on the other side', async () => {
    const sql = await openTestDb();
    const ORG = 'org:task-auth';
    await seedOrg(sql, ORG, ['builder-1']);
    const { publicKey, privateKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';   // without it dev mode applies (anonymous = admin:*) and capability gating is meaningless
    const { handle, base } = await startTestServer(sql, publicKey);
    const post = (path: string, token: string, body: unknown) => fetch(`${base}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    try {
      const authority = (await issueToken(sql, { sub: 'user:owner',
        caps: ['okr:write', 'okr:ratify', 'memory:read', 'planning:propose', 'task:create', 'task:complete'], org: ORG, privateKey })).token;
      const worker = (await issueToken(sql, { sub: 'agent:builder-1',
        caps: ['memory:read', 'planning:propose', 'task:claim', 'task:create'], org: ORG, privateKey })).token;
      const bystander = (await issueToken(sql, { sub: 'agent:bystander', caps: ['memory:read'], org: ORG, privateKey })).token;
      // okr:write alone cannot close — the permission to write objectives and the permission to close work are different axes.
      const okrOnly = (await issueToken(sql, { sub: 'agent:planner', caps: ['okr:write', 'okr:ratify'], org: ORG, privateKey })).token;

      const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'kr-b-deliverable', producer: 'user:owner' });
      expect(await claimTask(sql, { id, worker_id: 'agent:builder-1' })).not.toBeNull();

      expect((await post(`/api/tasks/${id}/deliver`, bystander, { output: 'x' })).status).toBe(403);
      // Authority does not produce output — if the judging capability also produced, output and judgement would mix.
      expect((await post(`/api/tasks/${id}/deliver`, authority, { output: 'x' })).status).toBe(403);
      expect((await post(`/api/tasks/${id}/deliver`, worker, { output: '초안' })).status).toBe(200);
      const [mid] = await sql`SELECT status FROM execution_tasks WHERE id = ${id}`;
      expect((mid as { status: string }).status).toBe('submitted');

      const get = (path: string, token: string) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
      expect((await get('/api/tasks/awaiting-acceptance', worker)).status).toBe(403);
      const queue = await get('/api/tasks/awaiting-acceptance', authority);
      expect(queue.status).toBe(200);
      const qrows = (await queue.json() as { rows: Array<{ id: string; output: string; submitted_by: string }> }).rows;
      expect(qrows.length).toBe(1);
      expect(qrows[0]!.id).toBe(id);
      expect(qrows[0]!.output).toBe('초안');
      expect(qrows[0]!.submitted_by).toBe('agent:builder-1');

      expect((await post(`/api/tasks/${id}/accept`, bystander, {})).status).toBe(403);
      expect((await post(`/api/tasks/${id}/accept`, okrOnly, {})).status).toBe(403);
      // Residents rotating acceptance among themselves is blocked — peer acceptance is not Authority acceptance.
      expect((await post(`/api/tasks/${id}/accept`, worker, {})).status).toBe(403);

      const ok = await post(`/api/tasks/${id}/accept`, authority, { decision: 'accepted', note: '산출물 확인' });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ ok: true, status: 'done', self_accepted: false, submitted_by: 'agent:builder-1' });
      const [row] = await sql`SELECT status FROM execution_tasks WHERE id = ${id}`;
      expect((row as { status: string }).status).toBe('done');

      const a = await queryAudit(sql, { op: 'TASK_COMPLETED', target_id: id });
      const meta = a[0]!.meta_json as { submitted_by: string; self_completed: boolean };
      expect(a[0]!.actor).toBe('user:owner');
      expect(meta.submitted_by).toBe('agent:builder-1');
      expect(meta.self_completed).toBe(false);

      const gone = await post(`/api/tasks/${id}/complete`, authority, { output: 'x' });
      expect(gone.status).toBe(410);
      expect((await gone.json() as { error: string }).error).toContain('/accept');
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });
});
