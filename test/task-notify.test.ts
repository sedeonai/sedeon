import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { registerAgent } from '../src/principals.ts';
import { enqueueTask, claimTask, submitTask, acceptTask } from '../src/execqueue.ts';
import { setObjective, setPrimaryOwner } from '../src/okr.ts';
import { createOrgNode, addNodeMember, endorseObjective } from '../src/org-node.ts';
import { TASK_SENDER, safeTaskNotice } from '../src/task-notify.ts';
import { seedOrg, startTestServer, makeKeys, mintToken } from './adversarial/_helpers.ts';

const ORG = 'org:tasknote';
const B1 = 'agent:b1', B2 = 'agent:b2', CH = 'agent:chair', OBS = 'agent:observer', HUMAN = 'user:founder';
const RESIDENT_CAPS = ['task:claim', 'messages:read', 'messages:send'];
let sql: DB;

beforeEach(async () => {
  sql = await openTestDb();
  await seedOrg(sql, ORG, [B1, B2, CH, OBS, HUMAN]);
  await registerAgent(sql, { agent_id: B1, kind: 'service', org_id: ORG, execution_profile: { caps: [...RESIDENT_CAPS, 'x:special'], tools: [], domains: ['billing'] }, created_by: 'op' });
  await registerAgent(sql, { agent_id: B2, kind: 'service', org_id: ORG, execution_profile: { caps: RESIDENT_CAPS, tools: [] }, created_by: 'op' });
  await registerAgent(sql, { agent_id: CH, kind: 'service', org_id: ORG, execution_profile: { caps: [...RESIDENT_CAPS, 'task:complete'], tools: [] }, created_by: 'op' });
  await registerAgent(sql, { agent_id: OBS, kind: 'service', org_id: ORG, execution_profile: { caps: ['messages:read'], tools: [] }, created_by: 'op' });
});
afterAll(async () => { await closeTestDb(); });

const notices = async (to?: string) => sql<Array<{ id: string; to_agent: string; speech_act: string; subject: string | null; kind: string; acked_at: string | null }>>`
  SELECT id, to_agent, speech_act, subject, payload->'task_notice'->>'kind' AS kind, acked_at FROM messages
   WHERE from_agent = ${TASK_SENDER} ${to ? sql`AND to_agent = ${to}` : sql``} ORDER BY ts, to_agent`;
const task = (ref: string, extra: Record<string, unknown> = {}) => enqueueTask(sql, { org_id: ORG, kind: 'work', ref, label: `do ${ref}`, producer: B2, ...extra } as never);

describe('task notifications', () => {
  test('new task → residents entitled to take it · excluding the creator, residents without the claim capability, and humans · one event line', async () => {
    const r = await task('t1');
    expect(r.created).toBe(true);
    const n = await notices();
    expect(n.map((x) => [x.to_agent, x.kind, x.speech_act])).toEqual([[B1, 'created', 'INFORM'], [CH, 'created', 'INFORM']]);
    expect(n[0]!.subject).toContain('do t1');
    const [ev] = await sql<Array<{ line: string; group_key: string }>>`SELECT line, group_key FROM agent_events WHERE agent_id = ${B1} AND kind = 'message' ORDER BY created_at DESC LIMIT 1`;
    expect(ev!.line).toContain('task update');
    expect(ev!.group_key).toBe('notice:task');
  });

  test('when the objective has an owning node, only the entitled residents of that node', async () => {
    const oid = await setObjective(sql, { org_id: ORG, objective_ref: 'O1', title: 'o', description: 'd', status: 'active' });
    const team = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team', kind: 'team' });
    await addNodeMember(sql, team, B1);
    await endorseObjective(sql, team, oid);
    expect(await setPrimaryOwner(sql, oid, team)).toBe(true);
    await task('t2', { objective_id: oid });
    expect((await notices()).map((x) => x.to_agent)).toEqual([B1]);
  });

  test('only residents matching the required capability and area', async () => {
    await task('t3', { required_caps: ['x:special'] });
    expect((await notices()).map((x) => x.to_agent)).toEqual([B1]);
    await sql`UPDATE messages SET acked_at = 1 WHERE from_agent = ${TASK_SENDER}`;
    await task('t4', { domain: 'billing' });
    expect((await notices()).filter((x) => x.acked_at === null).map((x) => x.to_agent)).toEqual([B1]);
  });

  test('batching — an unacknowledged new-task notification inside the window is not sent again · after acknowledgement it notifies again', async () => {
    await task('t5');
    await task('t6');
    expect((await notices(B1)).length).toBe(1);
    await sql`UPDATE messages SET acked_at = 1 WHERE to_agent = ${B1} AND from_agent = ${TASK_SENDER}`;
    await task('t7');
    expect((await notices(B1)).length).toBe(2);
  });

  test('submission → REQUEST to residents with acceptance permission · the submitter is excluded', async () => {
    const r = await task('t8');
    await sql`DELETE FROM messages WHERE from_agent = ${TASK_SENDER}`;
    expect(await claimTask(sql, { id: r.id, worker_id: B1, grants: { org_id: ORG, agent_id: B1, caps: RESIDENT_CAPS } })).toBeTruthy();
    await submitTask(sql, { id: r.id, agent_id: B1, observations: [{ content: 'done it' }] } as never);
    const n = await notices();
    expect(n.map((x) => [x.to_agent, x.kind, x.speech_act])).toEqual([[CH, 'submitted', 'REQUEST']]);
  });

  test('acceptance → INFORM to the submitter · rework → REQUEST to the submitter (what to fix)', async () => {
    const r = await task('t9');
    await claimTask(sql, { id: r.id, worker_id: B1, grants: { org_id: ORG, agent_id: B1, caps: RESIDENT_CAPS } });
    await submitTask(sql, { id: r.id, agent_id: B1, observations: [{ content: 'first try' }] } as never);
    await sql`DELETE FROM messages WHERE from_agent = ${TASK_SENDER}`;
    expect(await acceptTask(sql, { id: r.id, actor: CH, decision: 'rework', note: 'cite the source' })).toMatchObject({ ok: true });
    let n = await notices(B1);
    expect(n.map((x) => [x.kind, x.speech_act])).toEqual([['rework', 'REQUEST']]);
    const [body] = await sql<Array<{ b: string }>>`SELECT payload->>'body' AS b FROM messages WHERE id = ${n[0]!.id}`;
    expect(body!.b).toContain('cite the source');
    await submitTask(sql, { id: r.id, agent_id: B1, observations: [{ content: 'second try' }] } as never);
    expect(await acceptTask(sql, { id: r.id, actor: CH, decision: 'accepted' })).toMatchObject({ ok: true });
    n = await notices(B1);
    expect(n.map((x) => x.kind)).toEqual(['rework', 'accepted']);
  });

  test('a notification failure does not roll back the transition, including inside a transaction', async () => {
    await expect(safeTaskNotice(sql, 'boom', async () => { throw new Error('send failed'); })).resolves.toBeUndefined();
    let called = false;
    await sql.begin(async (tx) => { await safeTaskNotice(tx as unknown as DB, 'in-tx', async () => { called = true; }); });
    expect(called).toBe(false);
  });

  test('entry point — a task created through REST POST /api/tasks also reaches residents', async () => {
    const keys = await makeKeys();
    const s = await startTestServer(sql, keys.publicKey);
    try {
      const tok = await mintToken(sql, keys, { sub: B2, caps: ['task:create'], org: ORG });
      const res = await fetch(`${s.base}/api/tasks`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
        body: JSON.stringify({ kind: 'work', ref: 'rest-1', label: 'from rest', execution_purpose: 'MAINTENANCE' }) });
      expect(res.status).toBeLessThan(300);
      expect((await notices()).map((x) => x.to_agent).sort()).toEqual([B1, CH]);
    } finally { s.handle.server.stop(true); }
  });
});
