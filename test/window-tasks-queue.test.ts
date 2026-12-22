import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import {
  enqueueTask, claimTask, claimTaskDetailed, deliverTask, acceptTask, submitTask, cancelTask, reclaimStaleTasks, rejectTask,
  listAvailableTasks, listAvailableTasksWindow, claimNextForAgent, claimableTaskIds,
  encodeAvailableCursor, decodeAvailableCursor,
  listAwaitingAcceptance, listAwaitingAcceptanceWindow, countAwaitingAcceptance,
  getTaskDetail, listMyTasks, listMyTasksBounded, listMyTasksWindow, listTasksWindow,
  taskStateDetail, taskSummary, CLAIM_REASON_DETAIL, TASK_STATUSES, CLAIM_TIMEOUT_MS,
  AVAILABLE_ORDER_PLAIN, AVAILABLE_ORDER_RANKED, AWAITING_ACCEPTANCE_ORDER, MY_OPEN_ORDER, MY_CLOSED_ORDER,
  type EnqueueTaskInput,
} from '../src/execqueue.ts';
import { rankTasks } from '../src/routing.ts';
import { audit } from '../src/perms.ts';
import { setObjective } from '../src/okr.ts';
import { createOrgNode, endorseObjective, addNodeMember } from '../src/org-node.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

describe('claimable list — rank before the cap · the window is the total of the same condition', () => {
  test('the newest relevant task is not pushed past the cap · the window states the total and the order · claim-next claims it', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-rank';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await addNodeMember(sql, node, 'a');
    const mine = await setObjective(sql, { org_id: ORG, objective_ref: 'MINE', title: 'my goal' });
    await endorseObjective(sql, node, mine);
    for (let i = 0; i < 3; i++) await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: `old-${i}` }, 1000 + i);
    const rel = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'rel', objective_id: mine, execution_purpose: 'OBJECTIVE' }, 5000);

    const top = await listAvailableTasks(sql, { org_id: ORG }, { ts: 9000, limit: 2, rank_for_agent: 'a' });
    expect(top.length).toBe(2);
    expect(top[0]!.id).toBe(rel.id);

    const ranked = await listAvailableTasksWindow(sql, { org_id: ORG }, { ts: 9000, limit: 2, rank_for_agent: 'a' });
    expect(ranked.window).toEqual({ shown: 2, total: 4, omitted: 2, more: true, limit: 2, order: AVAILABLE_ORDER_RANKED });

    const plain = await listAvailableTasksWindow(sql, { org_id: ORG }, { ts: 9000, limit: 10 });
    expect(plain.window).toEqual({ shown: 4, total: 4, omitted: 0, more: false, limit: 10, order: AVAILABLE_ORDER_PLAIN });
    expect(plain.rows.map(r => r.ref)).toEqual(['old-0', 'old-1', 'old-2', 'rel']);
    expect(plain.rows[0]!.created_at).toBe(1000);

    const claimed = await claimNextForAgent(sql, 'a', { org_id: ORG }, { ts: 9000, limit: 2 });
    expect(claimed?.id).toBe(rel.id);
  });

  test('the next page is read by next_cursor — in rank order as it is · the last page has more=false · a wrong cursor is refused', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-cursor';
    await seedOrg(sql, ORG, ['c']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await addNodeMember(sql, node, 'c');
    const mine = await setObjective(sql, { org_id: ORG, objective_ref: 'MINE', title: 'my goal' });
    await endorseObjective(sql, node, mine);
    for (let i = 0; i < 3; i++) await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: `u-${i}` }, 1000 + i);
    await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'rel', objective_id: mine, execution_purpose: 'OBJECTIVE' }, 5000);
    const opts = { ts: 9000, limit: 2, rank_for_agent: 'c' };
    const p1 = await listAvailableTasksWindow(sql, { org_id: ORG }, opts);
    expect(p1.rows.map(r => r.ref)).toEqual(['rel', 'u-0']);
    expect(p1.next_cursor).not.toBeNull();
    expect(p1.total_all).toBe(4);
    expect(p1.note).toBe(`showing 2 of 4 claimable tasks (${AVAILABLE_ORDER_RANKED}) — 2 not shown; pass after:"${p1.next_cursor}" for the next 2`);
    const p2 = await listAvailableTasksWindow(sql, { org_id: ORG }, { ...opts, after: p1.next_cursor! });
    expect(p2.rows.map(r => r.ref)).toEqual(['u-1', 'u-2']);
    // the window of a cursor page counts what is after the cursor — so that "everything was shown" on the last page is not a lie counted up to the earlier pages. The total is total_all.
    expect(p2.window).toEqual({ shown: 2, total: 2, omitted: 0, more: false, limit: 2, order: AVAILABLE_ORDER_RANKED });
    expect(p2.total_all).toBe(4);
    expect(p2.next_cursor).toBeNull();
    expect(p2.note).toBe(`2 claimable tasks after the cursor, of 4 in all (all shown · ${AVAILABLE_ORDER_RANKED})`);
    const p3 = await listAvailableTasksWindow(sql, { org_id: ORG }, { ...opts, after: `3.${Number.MAX_SAFE_INTEGER}.ZZZ` });
    expect(p3.rows).toEqual([]);
    expect([p3.window.total, p3.total_all]).toEqual([0, 4]);
    await expect(listAvailableTasksWindow(sql, { org_id: ORG }, { ...opts, after: 'garbage' })).rejects.toThrow(/invalid cursor/);
  });

  test('claim-next claims the rest one after another regardless of page size (limit), and returns null when all are claimed', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-page';
    await seedOrg(sql, ORG, ['b']);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: `p-${i}` }, 1000 + i)).id);
    const got: string[] = [];
    for (let i = 0; i < 3; i++) got.push((await claimNextForAgent(sql, 'b', { org_id: ORG }, { ts: 9000, limit: 1 }))!.id);
    expect(got).toEqual(ids);
    expect(await claimNextForAgent(sql, 'b', { org_id: ORG }, { ts: 9000, limit: 1 })).toBeNull();
  });

  test('the SQL rank is in the same order as rankTasks in routing.ts (objective 2 + domain 1 · ties by oldest first)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-parity';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await addNodeMember(sql, node, 'a');
    const mine = await setObjective(sql, { org_id: ORG, objective_ref: 'MINE', title: 'my goal' });
    const other = await setObjective(sql, { org_id: ORG, objective_ref: 'OTHER', title: 'not my goal' });
    await endorseObjective(sql, node, mine);
    const mk = async (ref: string, ts: number, extra: Partial<EnqueueTaskInput>) => (await enqueueTask(sql, { org_id: ORG, kind: 'k', ref, ...extra }, ts)).id;
    // created in reverse rank order — so that oldest-first order and rank order diverge
    const none = await mk('none', 1000, {});
    const otherOps = await mk('other-ops', 1500, { objective_id: other, execution_purpose: 'OBJECTIVE', domain: 'ops' });
    const domOnly = await mk('dom-only', 2000, { domain: 'ml' });
    const relOnly = await mk('rel-only', 3000, { objective_id: mine, execution_purpose: 'OBJECTIVE' });
    const both = await mk('rel-dom', 4000, { objective_id: mine, execution_purpose: 'OBJECTIVE', domain: 'ml' });
    const worker = { org_id: ORG, domains: ['ml'] };
    const ts = 10_000_000;   // outside the specialist reservation window (15 minutes) — other domain tasks are also visible
    const plain = await listAvailableTasks(sql, worker, { ts });
    expect(plain.map(r => r.id)).toEqual([none, otherOps, domOnly, relOnly, both]);
    const viaRouting = await rankTasks(sql, 'a', plain, { domains: worker.domains });
    const viaSql = await listAvailableTasks(sql, worker, { ts, rank_for_agent: 'a' });
    expect(viaSql.map(r => r.id)).toEqual(viaRouting.map(r => r.id));
    expect(viaSql.map(r => r.id)).toEqual([both, relOnly, domOnly, none, otherOps]);
  });

  test('the cursor string round-trips — even with a dot in the id · a malformed one is refused', () => {
    const c = { rank_key: 2, created_at: 1_700_000_000_123, id: 'task.with.dots' };
    expect(decodeAvailableCursor(encodeAvailableCursor(c))).toEqual(c);
    expect(() => decodeAvailableCursor('4.1.x')).toThrow(/invalid cursor/);
    expect(() => decodeAvailableCursor('1.-5.x')).toThrow(/invalid cursor/);
    expect(() => decodeAvailableCursor('1.5.')).toThrow(/invalid cursor/);
  });

  test('when claimableTaskIds is given the verdict targets (ids), it judges all of them without a cap', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-ids';
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: `c-${i}` }, 1000 + i)).id);
    expect((await claimableTaskIds(sql, { org_id: ORG }, { ts: 9000, limit: 1 })).length).toBe(1);
    expect((await claimableTaskIds(sql, { org_id: ORG }, { ts: 9000, limit: 1, ids })).sort()).toEqual([...ids].sort());
    expect(await claimableTaskIds(sql, { org_id: ORG }, { ts: 9000, ids: [ids[1]!] })).toEqual([ids[1]!]);
  });
});

describe('organization scope — what can be claimed can be read', () => {
  test('an organization resident neither sees nor claims global (org NULL) tasks · a claimed task is readable in detail · mine · acceptance queue', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-scope';
    const glob = await enqueueTask(sql, { kind: 'k', ref: 'global' });
    const own = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'own' });
    const resident = { org_id: ORG, agent_id: 'agent:s' };

    const listed = (await listAvailableTasks(sql, resident)).map(r => r.id);
    expect(listed).toContain(own.id);
    expect(listed).not.toContain(glob.id);
    expect(await claimTask(sql, { id: glob.id, worker_id: 'agent:s', grants: resident })).toBeNull();
    // outside my organization (global included) answers like a row that does not exist — the same answer as the 404 of the detail (GET /api/tasks/:id).
    expect((await claimTaskDetailed(sql, { id: glob.id, worker_id: 'agent:s', grants: resident })).reason).toBe('not_found');
    expect((await listAvailableTasks(sql, {})).map(r => r.id)).toContain(glob.id);

    expect((await claimTask(sql, { id: own.id, worker_id: 'agent:s', grants: resident }))?.id).toBe(own.id);
    expect(await getTaskDetail(sql, { id: own.id, org_id: ORG })).not.toBeNull();
    expect((await listMyTasks(sql, { actor: 'agent:s', org_id: ORG })).map(r => r.id)).toContain(own.id);
    await deliverTask(sql, { id: own.id, worker_id: 'agent:s', output: 'done' });
    expect((await listAwaitingAcceptance(sql, { org_id: ORG })).map(r => r.id)).toContain(own.id);
  });
});

describe('withdrawal · reclaim are described as they are', () => {
  test('the claim of a withdrawn task is already_cancelled — it carries who · why and does not say pending', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-cancel';
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'wd', producer: 'agent:p' });
    expect((await cancelTask(sql, { id: t.id, actor: 'agent:p', reason: 'duplicate of another task' })).ok).toBe(true);

    const r = await claimTaskDetailed(sql, { id: t.id, worker_id: 'agent:w', grants: { org_id: ORG } });
    expect(r.task).toBeNull();
    expect(r.reason).toBe('already_cancelled');
    expect(r.cancelled_by).toBe('agent:p');
    expect(r.cancel_reason).toBe('duplicate of another task');
    expect(r.detail).toContain('status=cancelled');
    expect(r.detail).toContain('agent:p');
    expect(r.detail).toContain('duplicate of another task');
    expect(r.detail).not.toContain('status=pending');

    const s = await taskStateDetail(sql, t.id);
    expect(s).toContain('withdrawn (status=cancelled)');
    expect(s).not.toContain('pending');
    expect((await claimTaskDetailed(sql, { id: 'nope', worker_id: 'agent:w' })).detail).toBe(CLAIM_REASON_DETAIL.not_found);
    // only describes — prevents putting instructions in the reason sentence.
    expect(CLAIM_REASON_DETAIL.already_cancelled).not.toMatch(/\b(go (straight )?to|read it with|re-read|use task\.|instead of|pass your|pick a different)\b/i);
    expect(TASK_STATUSES).toContain('cancelled');
  });

  test('a task reclaimed by claim timeout stays in the mine of the previous holder and carries the fact of the reclaim · the status description also says it', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-reclaim';
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'held-long', producer: 'agent:p' }, 1000);
    const T0 = 10_000_000;
    expect((await claimTask(sql, { id: t.id, worker_id: 'agent:w', ts: T0 }))?.id).toBe(t.id);
    const at = T0 + CLAIM_TIMEOUT_MS + 1000;
    expect(await reclaimStaleTasks(sql, { ts: at })).toBe(1);

    const row = (await listMyTasks(sql, { actor: 'agent:w', org_id: ORG })).find(r => r.id === t.id);
    expect(row).toBeDefined();
    expect(row!.status).toBe('pending');
    expect(row!.reclaimed_from_you).toEqual({ at, timeout_ms: CLAIM_TIMEOUT_MS });
    expect(taskSummary(row as unknown as Record<string, unknown>)['reclaimed_from_you']).toEqual({ at, timeout_ms: CLAIM_TIMEOUT_MS });
    const b = await listMyTasksBounded(sql, { actor: 'agent:w', org_id: ORG, closed_limit: 10 });
    expect(b.rows.map(r => r.id)).toContain(t.id);
    expect(b.open_total).toBe(1);
    expect((await listMyTasks(sql, { actor: 'agent:x', org_id: ORG })).length).toBe(0);
    expect((await listMyTasks(sql, { actor: 'agent:p', org_id: ORG }))[0]!.reclaimed_from_you).toBeUndefined();

    expect(await taskStateDetail(sql, t.id, { actor: 'agent:w' })).toContain('your claim was returned to the queue by the claim timeout (60 min)');
    expect(await taskStateDetail(sql, t.id)).toContain("agent:w's claim was returned to the queue");

    await claimTask(sql, { id: t.id, worker_id: 'agent:w', ts: at + 1000 });
    const again = (await listMyTasks(sql, { actor: 'agent:w', org_id: ORG })).find(r => r.id === t.id);
    expect(again?.status).toBe('claimed');
    expect(again?.reclaimed_from_you).toBeUndefined();
  });

  test('counting also counts reclaimed tasks · when a return by another resident after the reclaim is the last, the status description does not mention the reclaim', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-reclaim2';
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: 'held-then-returned', producer: 'agent:p' }, 1000);
    const T0 = 10_000_000;
    await claimTask(sql, { id: t.id, worker_id: 'agent:w', ts: T0 });
    const at = T0 + CLAIM_TIMEOUT_MS + 1000;
    expect(await reclaimStaleTasks(sql, { ts: at })).toBe(1);
    const w = await listMyTasksWindow(sql, { actor: 'agent:w', org_id: ORG, limit: 1 });
    expect(w.rows.map(r => r.id)).toEqual([t.id]);
    expect(w.window).toEqual({ shown: 1, total: 1, omitted: 0, more: false, limit: 1, order: MY_CLOSED_ORDER });
    const b = await listMyTasksBounded(sql, { actor: 'agent:w', org_id: ORG, closed_limit: 5, open_limit: 1 });
    expect([b.open_total, b.omitted_open]).toEqual([1, 0]);

    await claimTask(sql, { id: t.id, worker_id: 'agent:v', ts: at + 1000 });
    expect(await rejectTask(sql, { id: t.id, worker_id: 'agent:v', reason: 'quota_exhausted', ts: at + 2000 })).toBe(true);
    expect(await taskStateDetail(sql, t.id, { actor: 'agent:w' })).toBe(`task ${t.id} is unclaimed (status=pending).`);
  });
});

describe('mine — also counts open ones · an unknown status is refused · the old path and the raw list also have a window', () => {
  test('when open_limit is hit, the one that waited longest is kept and the number left out is stated', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-open';
    for (const [i, ts] of [1000, 2000, 3000].entries()) await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: `o-${i}`, producer: 'agent:me' }, ts);
    const b = await listMyTasksBounded(sql, { actor: 'agent:me', org_id: ORG, closed_limit: 5, open_limit: 2 });
    expect(b.rows.map(r => r.ref)).toEqual(['o-1', 'o-0']);
    expect(b.omitted_open).toBe(1);
    expect(b.open_total).toBe(3);
    expect(b.open_window).toEqual({ shown: 2, total: 3, omitted: 1, more: true, limit: 2, order: MY_OPEN_ORDER });
    expect(b.closed_window).toEqual({ shown: 0, total: 0, omitted: 0, more: false, limit: 5, order: MY_CLOSED_ORDER });
    expect((await listMyTasksBounded(sql, { actor: 'agent:me', org_id: ORG, closed_limit: 5 })).omitted_open).toBe(0);
  });

  test('an unknown status is refused with the list of valid values (not an empty list + omitted 0)', async () => {
    const sql = await openTestDb();
    await expect(listMyTasksBounded(sql, { actor: 'agent:me', status: 'open', closed_limit: 10 }))
      .rejects.toThrow('unknown task status "open" — valid statuses: pending, claimed, submitted, done, expired, cancelled');
    await expect(listTasksWindow(sql, { status: 'active' })).rejects.toThrow(/unknown task status "active"/);
    await expect(listMyTasksWindow(sql, { actor: 'agent:me', status: 'in_progress' as never })).rejects.toThrow(/unknown task status/);
    expect((await listMyTasksBounded(sql, { actor: 'agent:me', status: 'cancelled', closed_limit: 10 })).omitted_closed).toBe(0);
  });

  test('the raw list · the old path of mine give the total · order · paging', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-raw';
    for (let i = 0; i < 3; i++) await enqueueTask(sql, { org_id: ORG, kind: 'k', ref: `r-${i}`, producer: 'agent:me' }, 1000 + i);
    await enqueueTask(sql, { org_id: 'org:wt-other', kind: 'k', ref: 'elsewhere' }, 5000);
    const p1 = await listTasksWindow(sql, { org_id: ORG, limit: 2 });
    expect(p1.rows.map(r => r['ref'])).toEqual(['r-2', 'r-1']);
    expect(p1.window).toEqual({ shown: 2, total: 3, omitted: 1, more: true, limit: 2, order: MY_CLOSED_ORDER });
    expect(p1.note).toBe(`showing 2 of 3 tasks (${MY_CLOSED_ORDER}) — 1 not shown; pass offset=2 for the next page`);
    const p2 = await listTasksWindow(sql, { org_id: ORG, limit: 2, offset: 2 });
    expect(p2.rows.map(r => r['ref'])).toEqual(['r-0']);
    expect(p2.window).toEqual({ shown: 1, total: 1, omitted: 0, more: false, limit: 2, order: MY_CLOSED_ORDER });
    expect([p2.offset, p2.total_all]).toEqual([2, 3]);
    expect(p2.note).toBe(`1 tasks after the first 2, of 3 in all (all shown · ${MY_CLOSED_ORDER})`);
    const m = await listMyTasksWindow(sql, { actor: 'agent:me', org_id: ORG, limit: 2 });
    expect(m.rows.map(r => r.ref)).toEqual(['r-2', 'r-1']);
    expect(m.window).toEqual({ shown: 2, total: 3, omitted: 1, more: true, limit: 2, order: MY_CLOSED_ORDER });
  });

  test('when a ref has several finished tasks, counts per status and the newest done are given together (it does not hide behind the newest one)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-prior';
    const a = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'same' }, 1000);
    await claimTask(sql, { id: a.id, worker_id: 'agent:a' });
    await deliverTask(sql, { id: a.id, worker_id: 'agent:a', output: 'ok' });
    await acceptTask(sql, { id: a.id, actor: 'human:h', decision: 'accepted' });
    const b = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'same', producer: 'agent:p' }, 2000);
    expect(b.prior_closed?.id).toBe(a.id);
    expect(b.prior_done).toBeUndefined();
    expect((await cancelTask(sql, { id: b.id, actor: 'agent:p', reason: 'not needed' })).ok).toBe(true);
    const c = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'same' }, 3000);
    expect(c.created).toBe(true);
    expect(c.prior_closed?.id).toBe(b.id);
    expect(c.prior_closed?.status).toBe('cancelled');
    expect(c.prior_closed_counts).toEqual({ done: 1, expired: 0, cancelled: 1 });
    expect(c.prior_done?.id).toBe(a.id);
  });
});

describe('acceptance queue — the count is COUNT · the excerpt is the round to judge now · material with none missing', () => {
  test('the window counts the total of the same condition · the array function is unchanged', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-await';
    for (let i = 0; i < 3; i++) {
      const t = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: `s-${i}` });
      await claimTask(sql, { id: t.id, worker_id: 'agent:m' });
      await deliverTask(sql, { id: t.id, worker_id: 'agent:m', output: `out ${i}`, ts: 1000 + i });
    }
    const w = await listAwaitingAcceptanceWindow(sql, { org_id: ORG, limit: 2 });
    expect(w.rows.map(r => r.ref)).toEqual(['s-0', 's-1']);
    expect(w.window).toEqual({ shown: 2, total: 3, omitted: 1, more: true, limit: 2, order: AWAITING_ACCEPTANCE_ORDER });
    expect(w.note).toBe(`showing 2 of 3 submitted tasks awaiting acceptance (${AWAITING_ACCEPTANCE_ORDER}) — 1 not shown; `
      + 'the newest submissions are the ones not shown; they come up as the ones shown are decided');
    expect(await countAwaitingAcceptance(sql, { org_id: ORG })).toBe(3);
    expect(await countAwaitingAcceptance(sql, { org_id: 'org:wt-nobody' })).toBe(0);
    expect((await listAwaitingAcceptance(sql, { org_id: ORG, limit: 2 })).length).toBe(2);
    expect((await listAwaitingAcceptanceWindow(sql, { org_id: ORG })).window.more).toBe(false);
  });

  test('after a resubmission the excerpt is the new round · count and number left out · the detail has all rounds with round marks · the quote check is also the new round', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-obs';
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'obs-rounds', mode: 'external_probe' });
    await claimTask(sql, { id: t.id, worker_id: 'agent:probe' });
    await submitTask(sql, { id: t.id, agent_id: 'agent:probe', ts: 1000, observations: [{ content: 'round one first' }, { content: 'round one second' }] });
    await acceptTask(sql, { id: t.id, actor: 'human:h', decision: 'rework', note: 'sources missing', ts: 2000 });
    await submitTask(sql, { id: t.id, agent_id: 'agent:probe', ts: 3000, observations: [
      { content: 'round two a' }, { content: 'round two b' }, { content: 'round two c' }, { content: 'round two d beyond the excerpts' },
    ] });

    const [row] = await listAwaitingAcceptance(sql, { org_id: ORG });
    expect(row!.observation_excerpts).toEqual(['round two a', 'round two b', 'round two c']);
    expect(row!.observations).toBe(4);
    expect(row!.output_source).toBeNull();
    expect(row!.observations_total).toBe(4);
    expect(row!.observation_excerpts_shown).toBe(3);
    expect(row!.observation_excerpts_omitted).toBe(1);
    expect(row!.observation_note).toBe(`showing 3 of 4 observations in the latest submission (oldest first) — 1 not shown; task.get ${t.id} returns them all`);

    const d = await getTaskDetail(sql, { id: t.id, org_id: ORG });
    expect(d!.observations.map(o => o.content)).toEqual([
      'round one first', 'round one second', 'round two a', 'round two b', 'round two c', 'round two d beyond the excerpts']);
    expect(d!.observations.map(o => o.round)).toEqual([1, 1, 2, 2, 2, 2]);
    expect(d!.observations.map(o => o.latest_submission)).toEqual([false, false, true, true, true, true]);
    expect(d!.observations_latest_submission).toBe(4);

    const stale = await acceptTask(sql, { id: t.id, actor: 'human:h', decision: 'rework', note: 'x', quotes: ['round one first'], ts: 4000 });
    expect(stale).toMatchObject({ ok: false, reason: 'quote_not_found' });
    const fresh = await acceptTask(sql, { id: t.id, actor: 'human:h', decision: 'rework', note: 'fix d', quotes: ['beyond the excerpts'], ts: 5000 });
    expect(fresh.ok).toBe(true);
  });

  test('an old observation from before round marks: the one recorded after the last rework verdict is the latest round', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-legacy-obs';
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'dimension', ref: 'legacy-obs' });
    await sql`UPDATE execution_tasks SET status = 'submitted', submitted_by = 'agent:old', submitted_at = 2600 WHERE id = ${t.id}`;
    await sql`INSERT INTO task_acceptances (id, org_id, task_id, decision, actor, submitted_by, self_accepted, note, created_at)
              VALUES ('ta-legacy', ${ORG}, ${t.id}, 'rework', 'human:h', 'agent:old', false, 'redo', 2000)`;
    await sql`INSERT INTO events (id, ts, recorded_at, agent_id, user_id, org_id, kind, content, content_hash, meta_json) VALUES
              ('ev-legacy-1', 1500, 1500, 'agent:old', ${ORG}, ${ORG}, 'observation', 'legacy first round', 'h-legacy-1', ${sql.json({ execution_task_id: t.id })}),
              ('ev-legacy-2', 2500, 2500, 'agent:old', ${ORG}, ${ORG}, 'observation', 'legacy second round', 'h-legacy-2', ${sql.json({ execution_task_id: t.id })})`;
    const [row] = await listAwaitingAcceptance(sql, { org_id: ORG });
    expect(row!.observation_excerpts).toEqual(['legacy second round']);
    expect(row!.observations_total).toBe(1);
    const d = await getTaskDetail(sql, { id: t.id });
    expect(d!.observations.map(o => [o.content, o.round, o.latest_submission])).toEqual([
      ['legacy first round', null, false], ['legacy second round', null, true]]);
  });

  test('prior carries the points picked out (quotes) · things to keep (keep) of the previous rework', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-prior-q';
    const t = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'prior-q' });
    await claimTask(sql, { id: t.id, worker_id: 'agent:m' });
    await deliverTask(sql, { id: t.id, worker_id: 'agent:m', output: 'alpha beta gamma', ts: 1000 });
    await acceptTask(sql, { id: t.id, actor: 'human:h', decision: 'rework', note: 'beta is wrong', quotes: ['beta'], keep: 'gamma stays', ts: 2000 });
    await deliverTask(sql, { id: t.id, worker_id: 'agent:m', output: 'alpha delta gamma', ts: 3000 });
    const [row] = await listAwaitingAcceptance(sql, { org_id: ORG });
    expect(row!.prior.length).toBe(1);
    expect(row!.prior[0]!.note).toBe('beta is wrong');
    expect(row!.prior[0]!.quotes).toEqual(['beta']);
    expect(row!.prior[0]!.keep).toBe('gamma stays');
    expect(row!.output_truncated).toBe(false);
    expect(row!.output_source).toBe('deliverable');
    expect(row!.observation_note).toBeNull();
  });

  test('the 500-character audit copy of an old row is marked as truncated · a short copy stays as it is · the quote check uses the same material', async () => {
    const sql = await openTestDb();
    const ORG = 'org:wt-legacy-out';
    const long = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'legacy-long' });
    const short = await enqueueTask(sql, { org_id: ORG, kind: 'work', ref: 'legacy-short' });
    for (const [t, out, ts] of [[long.id, 'x'.repeat(500), 1000], [short.id, 'short audit copy', 1001]] as const) {
      await sql`UPDATE execution_tasks SET status = 'submitted', submitted_by = 'agent:old', submitted_at = ${ts}, submitted_output = NULL WHERE id = ${t}`;
      await audit(sql, { actor: 'agent:old', op: 'TASK_SUBMITTED', target_kind: 'execution_task', target_id: t, ts, org_id: ORG,
        meta: { output: out, self_submitted: true } });
    }
    const rows = await listAwaitingAcceptance(sql, { org_id: ORG });
    const l = rows.find(r => r.id === long.id)!;
    expect(l.output_truncated).toBe(true);
    expect(l.output_source).toBe('audit_copy');
    expect(l.output!.startsWith('x'.repeat(500))).toBe(true);
    expect(l.output).toContain('[audit copy cut at 500 chars when it was submitted — the full text was not stored]');
    const s = rows.find(r => r.id === short.id)!;
    expect(s.output_truncated).toBe(false);
    expect(s.output_source).toBe('audit_copy');
    expect(s.output).toBe('short audit copy');
    expect((await acceptTask(sql, { id: short.id, actor: 'human:h', decision: 'rework', note: 'expand', quotes: ['audit copy'] })).ok).toBe(true);
  });
});
