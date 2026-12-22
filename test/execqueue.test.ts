import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import {
  enqueueTask, listAvailableTasks, claimTask, submitTask, rejectTask, deliverTask, acceptTask,
  reclaimStaleTasks, completeTasksDeterministic, SPECIALIST_RESERVE_MS, CLAIM_TIMEOUT_MS,
  claimTaskDetailed, listMyTasks, CLAIM_REASON_DETAIL,
} from '../src/execqueue.ts';
import { explorationDebt } from '../src/exploration.ts';
import { queryAudit } from '../src/perms.ts';

afterAll(async () => { await closeTestDb(); });
const ORG = 'org:eq';

describe('Execution Queue', () => {
  beforeEach(async () => { await openTestDb(); });

  test('enqueue dedup — does not create a duplicate for a live task with the same (org,ref,mode,slot)', async () => {
    const sql = await openTestDb();
    const a = await enqueueTask(sql, { org_id: ORG, kind: 'active_dimension', ref: 'd1', lane: 'explore', mode: 'internal_recall' });
    const b = await enqueueTask(sql, { org_id: ORG, kind: 'active_dimension', ref: 'd1', lane: 'explore', mode: 'internal_recall' });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.id).toBe(a.id);
  });

  test('lifecycle pending→claimed→done, claim CAS (the race loser gets null)', async () => {
    const sql = await openTestDb();
    const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'active_dimension', ref: 'd2', mode: 'internal_recall' });
    const w1 = await claimTask(sql, { id, worker_id: 'agent:a' });
    expect(w1?.status).toBe('claimed');
    const w2 = await claimTask(sql, { id, worker_id: 'agent:b' });
    expect(w2).toBeNull();
  });

  test('canSee caps — hidden and claim refused when required_caps ⊄ worker caps', async () => {
    const sql = await openTestDb();
    const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'd3', required_caps: ['finance:read'] });
    const noneList = await listAvailableTasks(sql, { org_id: ORG, caps: [] });
    expect(noneList.find(t => t.id === id)).toBeUndefined();
    expect(await claimTask(sql, { id, worker_id: 'agent:x', grants: { org_id: ORG, caps: [] } })).toBeNull();
    const okList = await listAvailableTasks(sql, { org_id: ORG, caps: ['finance:read'] });
    expect(okList.find(t => t.id === id)).toBeDefined();
    expect(await claimTask(sql, { id, worker_id: 'agent:y', grants: { org_id: ORG, caps: ['finance:read'] } })).not.toBeNull();
  });

  test('canSee tools — required_tools matching (today the execution_profile.tools axis)', async () => {
    const sql = await openTestDb();
    const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'd4', required_tools: ['web_search'] });
    expect((await listAvailableTasks(sql, { org_id: ORG, tools: [] })).find(t => t.id === id)).toBeUndefined();
    expect((await listAvailableTasks(sql, { org_id: ORG, tools: ['web_search'] })).find(t => t.id === id)).toBeDefined();
  });

  test('canSee domain — a specialist sees it at once inside the reservation window, a generalist after the window expires', async () => {
    const sql = await openTestDb();
    const t0 = now();
    const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'd5', domain: 'finance' }, t0);
    expect((await listAvailableTasks(sql, { org_id: ORG, domains: [] }, { ts: t0 + 1000 })).find(t => t.id === id)).toBeUndefined();
    expect((await listAvailableTasks(sql, { org_id: ORG, domains: ['finance'] }, { ts: t0 + 1000 })).find(t => t.id === id)).toBeDefined();
    expect((await listAvailableTasks(sql, { org_id: ORG, domains: [] }, { ts: t0 + SPECIALIST_RESERVE_MS + 1000 })).find(t => t.id === id)).toBeDefined();
  });

  test('org scoping — another org\'s task is invisible · an org resident never claims a global (org NULL) task · a worker without an org is not filtered', async () => {
    // What is claimed is what is read — an org resident claims only tasks of its own org, and a task without an org is claimed only by a worker without an org.
    const sql = await openTestDb();
    const mine = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'mine' });
    const other = await enqueueTask(sql, { org_id: 'org:other', kind: 'dimension', ref: 'other' });
    const global = await enqueueTask(sql, { kind: 'dimension', ref: 'global' });
    const ids = (await listAvailableTasks(sql, { org_id: ORG })).map(t => t.id);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(global.id);
    expect(ids).not.toContain(other.id);
    expect((await listAvailableTasks(sql, {})).map(t => t.id)).toContain(global.id);
  });

  test('submit — records an observation (warrant stamp) + task submitted (awaiting acceptance)', async () => {
    const sql = await openTestDb();
    const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'competitor_pricing', mode: 'external_probe' });
    await claimTask(sql, { id, worker_id: 'agent:research-bot' });
    const n = await submitTask(sql, { id, agent_id: 'agent:research-bot', observations: [
      { content: 'competitor raised prices 20%', source_ref: 'https://example.com/a', observation_type: 'external_claim' },
      { content: 'unverified rumor', observation_type: 'rumor' },
    ]});
    expect(n).toBe(2);
    // Submission is the worker's event and completion is the acceptor's event — after submission the state is submitted.
    const [row] = await sql`SELECT status, submitted_by FROM execution_tasks WHERE id = ${id}`;
    expect(row!.status).toBe('submitted');
    expect(row!.submitted_by).toBe('agent:research-bot');
    const obs = await sql`SELECT content, meta_json->>'observation_type' AS w, meta_json->>'dimension_ref' AS dref, meta_json->>'execution_task_id' AS tid FROM events WHERE org_id = ${ORG} AND kind='observation' ORDER BY ts`;
    expect(obs.length).toBe(2);
    expect(obs[0]!.w).toBe('external_claim');
    expect(obs[1]!.w).toBe('rumor');
    expect(obs[0]!.dref).toBe('competitor_pricing');
    expect(obs[0]!.tid).toBe(id);
    // Submitting again to something already submitted reports the state as it is — collapsing it into 'not claimed' would state a wrong fact.
    let err: Error | null = null;
    try { await submitTask(sql, { id, agent_id: 'agent:research-bot', observations: [{ content: 'x' }] }); }
    catch (e) { err = e as Error; }
    expect(err?.message).toContain('already submitted');
    expect((await acceptTask(sql, { id, actor: 'human:alice', decision: 'accepted' })).ok).toBe(true);
    expect(await submitTask(sql, { id, agent_id: 'agent:research-bot', observations: [{ content: 'x' }] })).toBe(false);
  });

  test('reject(reason) — claimed→pending active return + reject_count + audit', async () => {
    const sql = await openTestDb();
    const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'd8', mode: 'external_probe' });
    await claimTask(sql, { id, worker_id: 'agent:research-bot' });
    expect(await rejectTask(sql, { id, worker_id: 'agent:research-bot', reason: 'quota_exhausted' })).toBe(true);
    const [row] = await sql`SELECT status, claimed_by, reject_reason, reject_count FROM execution_tasks WHERE id = ${id}`;
    expect(row!.status).toBe('pending');
    expect(row!.claimed_by).toBeNull();
    expect(row!.reject_reason).toBe('quota_exhausted');
    expect(row!.reject_count).toBe(1);
    expect(await claimTask(sql, { id, worker_id: 'agent:b' })).not.toBeNull();
    const a = await queryAudit(sql, { op: 'TASK_REJECTED' });
    expect(a.length).toBeGreaterThanOrEqual(1);
    const { id: id2 } = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'd8b' });
    expect(await rejectTask(sql, { id: id2, worker_id: 'agent:x', reason: 'x' })).toBe(false);
  });

  test('EQ-8b: only the holder can reject — another worker cannot hand someone else\'s claim back to the queue', async () => {
    const sql = await openTestDb();
    const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'd8c', mode: 'external_probe' });
    await claimTask(sql, { id, worker_id: 'agent:holder' });
    expect(await rejectTask(sql, { id, worker_id: 'agent:other', reason: 'quota_exhausted' })).toBe(false);
    const [row] = await sql`SELECT status, claimed_by, reject_count FROM execution_tasks WHERE id = ${id}`;
    expect([row!.status, row!.claimed_by, Number(row!.reject_count)]).toEqual(['claimed', 'agent:holder', 0]);
    expect(await rejectTask(sql, { id, worker_id: 'agent:holder', reason: 'quota_exhausted' })).toBe(true);
  });

  test('reclaimStaleTasks — reclaims claimed tasks past the timeout to pending (passive backstop)', async () => {
    const sql = await openTestDb();
    const t0 = now();
    const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'd9', mode: 'external_probe' }, t0);
    await claimTask(sql, { id, worker_id: 'agent:dead', ts: t0 });
    expect(await reclaimStaleTasks(sql, { ts: t0 + 1000 })).toBe(0);
    expect(await reclaimStaleTasks(sql, { ts: t0 + CLAIM_TIMEOUT_MS + 1000 })).toBe(1);
    const [row] = await sql`SELECT status FROM execution_tasks WHERE id = ${id}`;
    expect(row!.status).toBe('pending');
  });

  test('completeTasksDeterministic — auto-completes deterministic mode', async () => {
    const sql = await openTestDb();
    await enqueueTask(sql, { org_id: ORG, kind: 'active_dimension', ref: 'd10', mode: 'recluster' });
    const n = await completeTasksDeterministic(sql, { org_id: ORG, ref: 'd10', mode: 'recluster' });
    expect(n).toBe(1);
    const [row] = await sql`SELECT status FROM execution_tasks WHERE org_id=${ORG} AND ref='d10'`;
    expect(row!.status).toBe('done');
  });

  test('ordinary task — create→claim→deliver(output)→accept without a lane, coexists with no Debt', async () => {
    const sql = await openTestDb();
    const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'summarize-2026-07-05-meeting', label: 'Summarize the 07-05 meeting', producer: 'human:alice' });
    expect(await claimTask(sql, { id, worker_id: 'agent:summarizer' })).not.toBeNull();
    expect(await deliverTask(sql, { id, worker_id: 'agent:summarizer', output: 'meeting summary: 3 decisions, 2 actions' })).toBe(true);
    const [row] = await sql`SELECT status FROM execution_tasks WHERE id=${id}`;
    expect(row!.status).toBe('submitted');
    const obs = await sql`SELECT count(*)::int AS c FROM events WHERE org_id=${ORG} AND kind='observation'`;
    expect((obs[0] as { c: number }).c).toBe(0);
    expect((await queryAudit(sql, { op: 'TASK_SUBMITTED' })).length).toBeGreaterThanOrEqual(1);
    expect((await queryAudit(sql, { op: 'TASK_COMPLETED' })).length).toBe(0);
    expect((await acceptTask(sql, { id, actor: 'human:alice', decision: 'accepted' })).ok).toBe(true);
    const [row2] = await sql`SELECT status FROM execution_tasks WHERE id=${id}`;
    expect(row2!.status).toBe('done');
    expect((await queryAudit(sql, { op: 'TASK_COMPLETED' })).length).toBe(1);
    const d = await explorationDebt(sql, ORG);
    expect(d.pending + d.claimed + d.submitted + d.done).toBe(0);
    expect(await deliverTask(sql, { id, worker_id: 'agent:x' })).toBe(false);
  });

  test('submit — cannot submit to an unclaimed (pending) task', async () => {
    const sql = await openTestDb();
    const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'eq12', mode: 'external_probe' });
    let err: Error | null = null;
    try { await submitTask(sql, { id, agent_id: 'agent:a', observations: [{ content: 'x' }] }); }
    catch (e) { err = e as Error; }
    expect(err?.message).toContain('not claimed');
    const [row] = await sql`SELECT status FROM execution_tasks WHERE id=${id}`;
    expect((row as { status: string }).status).toBe('pending');
    const obs = await sql`SELECT count(*)::int AS c FROM events WHERE org_id=${ORG} AND kind='observation'`;
    expect((obs[0] as { c: number }).c).toBe(0);
  });

  test('submit — cannot submit to a task someone else claimed (blocks claim hijacking)', async () => {
    const sql = await openTestDb();
    const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'eq13', mode: 'external_probe' });
    expect(await claimTask(sql, { id, worker_id: 'agent:owner' })).not.toBeNull();
    let err: Error | null = null;
    try { await submitTask(sql, { id, agent_id: 'agent:other', observations: [{ content: 'x' }] }); }
    catch (e) { err = e as Error; }
    expect(err?.message).toContain('agent:owner');
    const [row] = await sql`SELECT status FROM execution_tasks WHERE id=${id}`;
    expect((row as { status: string }).status).toBe('claimed');
    expect(await submitTask(sql, { id, agent_id: 'agent:owner', observations: [{ content: 'found' }] })).toBe(1);
    // The audit records the claim fact in the same field as deliverTask.
    const a = await queryAudit(sql, { op: 'TASK_SUBMITTED' });
    const meta = a[0]!.meta_json as { was_claimed: boolean; claimed_by: string; self_submitted: boolean; self_completed?: boolean };
    expect(meta.was_claimed).toBe(true);
    expect(meta.claimed_by).toBe('agent:owner');
    // Without self_submitted, a reader would interpret null as 'submitted without a claim' and state a wrong fact.
    expect(meta.self_submitted).toBe(true);
    // self_completed is deliberately absent — submission is not completion, and the same name with two meanings in two places would skew the verdict.
    expect(meta.self_completed).toBeUndefined();
  });

  test('accept — submission and acceptance are separate events, and who did what is recorded', async () => {
    const sql = await openTestDb();
    const { id } = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'eq14', producer: 'human:alice' });
    expect(await claimTask(sql, { id, worker_id: 'agent:maker' })).not.toBeNull();
    expect(await deliverTask(sql, { id, worker_id: 'agent:maker', output: 'draft' })).toBe(true);
    const [mid] = await sql`SELECT status FROM execution_tasks WHERE id=${id}`;
    expect((mid as { status: string }).status).toBe('submitted');

    const r = await acceptTask(sql, { id, actor: 'human:alice', decision: 'accepted', note: 'ok' });
    expect(r.ok).toBe(true);
    expect(r.ok && r.self_accepted).toBe(false);
    const [row] = await sql`SELECT status FROM execution_tasks WHERE id=${id}`;
    expect((row as { status: string }).status).toBe('done');

    const a = await queryAudit(sql, { op: 'TASK_COMPLETED' });
    const meta = a[0]!.meta_json as { submitted_by: string; self_completed: boolean };
    expect(meta.submitted_by).toBe('agent:maker');
    expect(meta.self_completed).toBe(false);
    const ev = await sql`SELECT decision, actor, submitted_by, self_accepted, note FROM task_acceptances WHERE task_id = ${id}`;
    expect(ev.length).toBe(1);
    expect((ev[0] as { decision: string }).decision).toBe('accepted');
    expect((ev[0] as { self_accepted: boolean }).self_accepted).toBe(false);
  });

  test('accept(rework) — returns to claimed + restores the submitter + the **material to fix** is visible to the reader', async () => {
    const sql = await openTestDb();
    const ORG2 = 'org:eq14b';
    const { id } = await enqueueTask(sql, { org_id: ORG2, kind: 'work', ref: 'eq14b' });
    await claimTask(sql, { id, worker_id: 'agent:maker' });
    await deliverTask(sql, { id, worker_id: 'agent:maker', output: 'draft' });
    // A return without a reason is refused — sending it back without saying what to fix brings the same thing again.
    let err: Error | null = null;
    try { await acceptTask(sql, { id, actor: 'human:alice', decision: 'rework' }); } catch (e) { err = e as Error; }
    expect(err?.message).toContain('note');

    const r = await acceptTask(sql, { id, actor: 'human:alice', decision: 'rework', note: '근거 링크가 없다' });
    expect(r.ok).toBe(true);
    const [row] = await sql`SELECT status, claimed_by, claimed_at FROM execution_tasks WHERE id=${id}`;
    expect((row as { status: string }).status).toBe('claimed');
    expect((row as { claimed_by: string }).claimed_by).toBe('agent:maker');
    expect(Number((row as { claimed_at: number }).claimed_at)).toBeGreaterThan(0);

    const mine = await listMyTasks(sql, { actor: 'agent:maker', org_id: ORG2 });
    expect(mine[0]!.acceptance_decision).toBe('rework');
    expect(mine[0]!.acceptance_note).toBe('근거 링크가 없다');
    expect(mine[0]!.acceptance_by).toBe('human:alice');
    expect(await deliverTask(sql, { id, worker_id: 'agent:maker', output: '근거 추가' })).toBe(true);
    const [row2] = await sql`SELECT status FROM execution_tasks WHERE id=${id}`;
    expect((row2 as { status: string }).status).toBe('submitted');
  });
  test('claimTaskDetailed — distinguishes already_done / already_yours / lost_race / not_visible / not_found', async () => {
    const sql = await openTestDb();
    const done = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'eq15a' });
    await claimTask(sql, { id: done.id, worker_id: 'agent:me' });
    await deliverTask(sql, { id: done.id, worker_id: 'agent:me', output: 'ok' });
    await acceptTask(sql, { id: done.id, actor: 'human:alice', decision: 'accepted' });
    const r1 = await claimTaskDetailed(sql, { id: done.id, worker_id: 'agent:me' });
    expect(r1.task).toBeNull();
    expect(r1.reason).toBe('already_done');
    expect(CLAIM_REASON_DETAIL[r1.reason!]).toContain('status=done or expired');

    // A task I am holding is not already_done — lumping them under one label gives a wrong fact.
    const held = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'eq15-mine' });
    await claimTask(sql, { id: held.id, worker_id: 'agent:me' });
    const r0 = await claimTaskDetailed(sql, { id: held.id, worker_id: 'agent:me' });
    expect(r0.reason).toBe('already_yours');
    expect(r0.claimed_by).toBe('agent:me');
    expect(CLAIM_REASON_DETAIL[r0.reason!]).toContain('claimed_by=you');

    // The wording only describes — sentences that deny a misreading and instructions for the next action are forbidden (prescriptions go stale and are the agent's call).
    for (const d of Object.values(CLAIM_REASON_DETAIL)) {
      expect(d).not.toMatch(/\bnot a .*bug|no .*bug|nothing is broken/i);
      expect(d).not.toMatch(/\b(go (straight )?to|read it with|re-read|use task\.|instead of|pass your|pick a different)\b/i);
    }

    // Letting a task awaiting acceptance fall through as not_visible gives the wrong fact 'pending but lacks eligibility'.
    const waiting = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'eq15-sub' });
    await claimTask(sql, { id: waiting.id, worker_id: 'agent:me' });
    await deliverTask(sql, { id: waiting.id, worker_id: 'agent:me', output: 'x' });
    const rs = await claimTaskDetailed(sql, { id: waiting.id, worker_id: 'agent:me' });
    expect(rs.reason).toBe('already_submitted');
    expect(CLAIM_REASON_DETAIL[rs.reason!]).toContain('status=submitted');

    const theirs = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'eq15b' });
    await claimTask(sql, { id: theirs.id, worker_id: 'agent:other' });
    const r2 = await claimTaskDetailed(sql, { id: theirs.id, worker_id: 'agent:me' });
    expect(r2.reason).toBe('lost_race');
    expect(r2.claimed_by).toBe('agent:other');

    const gated = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'eq15c', required_caps: ['finance:read'] });
    const r3 = await claimTaskDetailed(sql, { id: gated.id, worker_id: 'agent:me', grants: { org_id: ORG, caps: [] } });
    expect(r3.reason).toBe('not_visible');

    expect((await claimTaskDetailed(sql, { id: 'nope', worker_id: 'agent:me' })).reason).toBe('not_found');
  });

  test('listMyTasks — returns what I claimed or created, with status and claimed_by', async () => {
    const sql = await openTestDb();
    const ORG2 = 'org:eq16';
    const mine = await enqueueTask(sql, { org_id: ORG2, kind: 'work', ref: 'm1' });
    await claimTask(sql, { id: mine.id, worker_id: 'agent:me' });
    await deliverTask(sql, { id: mine.id, worker_id: 'agent:me', output: 'done' });
    await acceptTask(sql, { id: mine.id, actor: 'human:alice', decision: 'accepted' });
    const handedOff = await enqueueTask(sql, { org_id: ORG2, kind: 'work', ref: 'm2', producer: 'agent:me' });
    await claimTask(sql, { id: handedOff.id, worker_id: 'agent:other' });
    await enqueueTask(sql, { org_id: ORG2, kind: 'work', ref: 'm3', producer: 'agent:stranger' });

    const rows = await listMyTasks(sql, { actor: 'agent:me', org_id: ORG2 });
    expect(rows.map(r => r.ref).sort()).toEqual(['m1', 'm2']);
    expect(rows.find(r => r.ref === 'm1')!.status).toBe('done');
    const off = rows.find(r => r.ref === 'm2')!;
    expect(off.status).toBe('claimed');
    expect(off.claimed_by).toBe('agent:other');
    expect(off.producer).toBe('agent:me');
    expect((await listMyTasks(sql, { actor: 'agent:me', org_id: ORG2, status: 'done' })).map(r => r.ref)).toEqual(['m1']);
  });
  // dedup looks only at pending/claimed (some work recurs) — a finished task is not blocked, only reported as prior_closed.
  test('enqueue — reports prior_closed when a finished task with the same ref exists (does not block)', async () => {
    const sql = await openTestDb();
    const ORG2 = 'org:eq17';
    const first = await enqueueTask(sql, { org_id: ORG2, kind: 'work', ref: 'again' });
    await claimTask(sql, { id: first.id, worker_id: 'agent:a' });
    await deliverTask(sql, { id: first.id, worker_id: 'agent:a', output: 'ok' });
    await acceptTask(sql, { id: first.id, actor: 'human:alice', decision: 'accepted' });

    const second = await enqueueTask(sql, { org_id: ORG2, kind: 'work', ref: 'again' });
    expect(second.created).toBe(true);
    expect(second.id).not.toBe(first.id);
    expect(second.prior_closed?.id).toBe(first.id);
    expect(second.prior_closed?.status).toBe('done');
    expect(second.prior_closed?.claimed_by).toBe('agent:a');

    const third = await enqueueTask(sql, { org_id: ORG2, kind: 'work', ref: 'again' });
    expect(third.created).toBe(false);
    expect(third.id).toBe(second.id);
  });

  test('enqueue dedup — submitted also counts as in-flight', async () => {
    const sql = await openTestDb();
    const ORG2 = 'org:eq18';
    const first = await enqueueTask(sql, { org_id: ORG2, kind: 'work', ref: 'inflight' });
    await claimTask(sql, { id: first.id, worker_id: 'agent:a' });
    await deliverTask(sql, { id: first.id, worker_id: 'agent:a', output: 'ok' });
    const again = await enqueueTask(sql, { org_id: ORG2, kind: 'work', ref: 'inflight' });
    expect(again.created).toBe(false);
    expect(again.id).toBe(first.id);
  });

  // submitted is a task someone produced output for, so auto-completion does not sweep it up (only unfulfilled obligations with no producer are closed without acceptance).
  test('completeTasksDeterministic — leaves submitted alone', async () => {
    const sql = await openTestDb();
    const ORG2 = 'org:eq19';
    const { id } = await enqueueTask(sql, { org_id: ORG2, kind: 'active_dimension', ref: 'd19', mode: 'recluster' });
    await claimTask(sql, { id, worker_id: 'agent:a' });
    await submitTask(sql, { id, agent_id: 'agent:a', observations: [{ content: 'x' }] });
    expect(await completeTasksDeterministic(sql, { org_id: ORG2, ref: 'd19', mode: 'recluster' })).toBe(0);
    const [row] = await sql`SELECT status FROM execution_tasks WHERE id=${id}`;
    expect((row as { status: string }).status).toBe('submitted');
  });

  test('accept — an unsubmitted task cannot be accepted, and nothing is accepted twice', async () => {
    const sql = await openTestDb();
    const ORG2 = 'org:eq20';
    const { id } = await enqueueTask(sql, { org_id: ORG2, kind: 'work', ref: 'eq20' });
    const r0 = await acceptTask(sql, { id, actor: 'human:alice', decision: 'accepted' });
    expect(r0.ok).toBe(false);
    expect(!r0.ok && r0.reason).toBe('not_submitted');
    expect(!r0.ok && r0.status).toBe('pending');
    expect((await acceptTask(sql, { id: 'nope', actor: 'human:alice', decision: 'accepted' })).ok).toBe(false);
    await claimTask(sql, { id, worker_id: 'agent:a' });
    await deliverTask(sql, { id, worker_id: 'agent:a', output: 'x' });
    expect((await acceptTask(sql, { id, actor: 'human:alice', decision: 'accepted' })).ok).toBe(true);
    const again = await acceptTask(sql, { id, actor: 'human:bob', decision: 'accepted' });
    expect(again.ok).toBe(false);
    expect(!again.ok && again.reason).toBe('not_submitted');
    expect((await sql`SELECT count(*)::int AS c FROM task_acceptances WHERE task_id=${id}`)[0]!['c']).toBe(1);
  });

  // Accepting one's own output is recorded, not blocked — blocking would stall a one-person organization.
  test('accept — self_accepted is recorded (recorded, not blocked)', async () => {
    const sql = await openTestDb();
    const ORG2 = 'org:eq21';
    const { id } = await enqueueTask(sql, { org_id: ORG2, kind: 'work', ref: 'eq21' });
    await claimTask(sql, { id, worker_id: 'agent:solo' });
    await deliverTask(sql, { id, worker_id: 'agent:solo', output: 'x' });
    const r = await acceptTask(sql, { id, actor: 'agent:solo', decision: 'accepted' });
    expect(r.ok).toBe(true);
    expect(r.ok && r.self_accepted).toBe(true);
    const [ev] = await sql`SELECT self_accepted FROM task_acceptances WHERE task_id=${id}`;
    expect((ev as { self_accepted: boolean }).self_accepted).toBe(true);
    const a = await queryAudit(sql, { op: 'TASK_COMPLETED' });
    expect((a[0]!.meta_json as { self_completed: boolean }).self_completed).toBe(true);
  });
});
