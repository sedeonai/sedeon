import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import {
  enqueueJob, listJobs, listJobsWindow, countJobs, runJobById, registerHandler, clearHandlersForTest, JOBS_LIST_ORDER,
} from '../src/jobs.ts';
import { scanForFailures, scanUnresolvedFailures, scanUnattributedFailures, DEFAULT_FAILED_WINDOW_MS } from '../src/watchdog.ts';
import { scanAttention } from '../src/attention.ts';
import { findStarvedTasks } from '../src/friction.ts';

afterAll(async () => { await closeTestDb(); });
beforeEach(() => { clearHandlersForTest(); });

const ORG = 'org:wt-jobs';
const H = 3_600_000;
type SQL = Awaited<ReturnType<typeof openTestDb>>;

async function seedJob(sql: SQL, id: string, o: {
  state?: string; kind?: string; payload?: object; orgCol?: string | null;
  createdAt?: number; startedAt?: number | null; finishedAt?: number | null;
}) {
  const created = o.createdAt ?? (o.finishedAt ?? now()) - 1000;
  await sql`
    INSERT INTO jobs (id, kind, payload, state, triggered_by, created_at, started_at, finished_at, error, org_id)
    VALUES (${id}, ${o.kind ?? 'refresh_metrics'}, ${sql.json((o.payload ?? { org_id: ORG }) as never)}, ${o.state ?? 'failed'}, 'cron',
            ${created}, ${o.startedAt === undefined ? created : o.startedAt}, ${o.finishedAt ?? null},
            ${(o.state ?? 'failed') === 'failed' ? 'boom' : null}, ${o.orgCol ?? null})`;
}
async function watchdogItem(sql: SQL, ref: string) {
  return (await sql<Array<{ state: string; meta_json: Record<string, unknown> }>>`
    SELECT state, meta_json FROM attention_items WHERE org_id = ${ORG} AND type = 'WATCHDOG' AND ref_id = ${ref}
     ORDER BY created_at DESC LIMIT 1`)[0];
}

describe('a failure stays open until the job leaves failed', () => {
  test('a failure outside the alert window (1h) also stays in attention · it is not closed even hours later · when the same work ends as done it is closed with a reason', async () => {
    const sql = await openTestDb();
    const t = now();
    await seedJob(sql, 'j-old-fail', { finishedAt: t - 2 * H });

    expect((await scanForFailures(sql, ORG, { ts: t })).failed.map(j => j.id)).toEqual([]);
    expect(2 * H).toBeGreaterThan(DEFAULT_FAILED_WINDOW_MS);
    expect((await scanUnresolvedFailures(sql, ORG, { ts: t })).failed.map(j => j.id)).toEqual(['j-old-fail']);

    await scanAttention(sql, ORG, { ts: t });
    expect((await watchdogItem(sql, 'j-old-fail'))?.state).toBe('open');
    await scanAttention(sql, ORG, { ts: t + 10 * H });
    expect((await watchdogItem(sql, 'j-old-fail'))?.state).not.toBe('closed');

    await seedJob(sql, 'j-redo', { state: 'done', createdAt: t, finishedAt: t });
    expect((await scanUnresolvedFailures(sql, ORG, { ts: t + 11 * H })).failed.map(j => j.id)).toEqual([]);
    await scanAttention(sql, ORG, { ts: t + 11 * H });
    const closed = await watchdogItem(sql, 'j-old-fail');
    expect(closed?.state).toBe('closed');
    expect(closed?.meta_json['close_reason']).toBe('superseded_by_success');
    expect(closed?.meta_json['superseded_by']).toBe('j-redo');
    expect(closed?.meta_json['closed_at']).toBe(t + 11 * H);
    expect(closed?.meta_json['closed_by']).toBe('system:attention');
  });

  test('when the job leaves failed (done) it is closed with job_done', async () => {
    const sql = await openTestDb();
    const t = now();
    await seedJob(sql, 'j-fixed', { finishedAt: t - 3 * H, payload: { org_id: ORG, n: 1 } });
    await scanAttention(sql, ORG, { ts: t });
    expect((await watchdogItem(sql, 'j-fixed'))?.state).toBe('open');
    await sql`UPDATE jobs SET state = 'done', error = NULL WHERE id = 'j-fixed'`;
    await scanAttention(sql, ORG, { ts: t + H });
    const c = await watchdogItem(sql, 'j-fixed');
    expect(c?.state).toBe('closed');
    expect(c?.meta_json['close_reason']).toBe('job_done');
    expect(c?.meta_json['superseded_by']).toBeUndefined();
  });

  test('when stuck is released it is job_done · when the job row disappears it is job_missing — the reason for closing is kept', async () => {
    const sql = await openTestDb();
    const t = now();
    await seedJob(sql, 'j-stuck-1', { state: 'running', payload: { org_id: ORG, n: 'stuck' }, createdAt: t - H, startedAt: t - H, finishedAt: null });
    await seedJob(sql, 'j-gone', { payload: { org_id: ORG, n: 'gone' }, finishedAt: t - 5 * H });
    await scanAttention(sql, ORG, { ts: t });
    expect((await watchdogItem(sql, 'j-stuck-1'))?.meta_json['failure']).toBe('stuck');
    expect((await watchdogItem(sql, 'j-gone'))?.state).toBe('open');

    await sql`UPDATE jobs SET state = 'done', finished_at = ${t + 1000} WHERE id = 'j-stuck-1'`;
    await sql`DELETE FROM jobs WHERE id = 'j-gone'`;
    await scanAttention(sql, ORG, { ts: t + 2000 });
    const s = await watchdogItem(sql, 'j-stuck-1');
    expect([s?.state, s?.meta_json['close_reason']]).toEqual(['closed', 'job_done']);
    const g = await watchdogItem(sql, 'j-gone');
    expect([g?.state, g?.meta_json['close_reason']]).toEqual(['closed', 'job_missing']);
  });
});

describe('the organization of a job is decided by the column · payload · the meeting/message it points at', () => {
  test('enqueueJob(opts.org_id) writes only to the column — the payload and the (kind, payload) dedup are unchanged', async () => {
    const sql = await openTestDb();
    const a = await enqueueJob(sql, 'generate_minutes', { meeting_id: 'm-1' }, 'cron', { org_id: ORG });
    const b = await enqueueJob(sql, 'generate_minutes', { meeting_id: 'm-1' }, 'manual', { org_id: ORG });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.id).toBe(a.id);
    const [row] = await sql<Array<{ org_id: string | null; payload: unknown }>>`SELECT org_id, payload FROM jobs WHERE id = ${a.id}`;
    expect(row!.org_id).toBe(ORG);
    expect(row!.payload).toEqual({ meeting_id: 'm-1' });
    const c = await enqueueJob(sql, 'refresh_metrics', { org_id: ORG }, 'cron');
    expect((await sql<Array<{ org_id: string | null }>>`SELECT org_id FROM jobs WHERE id = ${c.id}`)[0]!.org_id).toBe(ORG);
  });

  test('the alert · unresolved scan sees the failure of a minutes/proposal-handling job as belonging to that organization · failures that cannot be tied to any organization are collected separately', async () => {
    const sql = await openTestDb();
    const t = now();
    await sql`INSERT INTO meetings (id, org_id, topic, kind, convener, chair, state, created_at) VALUES
              ('mtg-mine', ${ORG}, 'weekly', 'decision', 'agent:c', 'agent:c', 'closed', ${t}),
              ('mtg-other', 'org:wt-other', 'weekly', 'decision', 'agent:c', 'agent:c', 'closed', ${t})`;
    await sql`INSERT INTO messages (id, ts, from_agent, to_agent, speech_act, scope, org_id)
              VALUES ('msg-mine', ${t}, 'agent:a', 'agent:b', 'PROPOSE', 'org', ${ORG})`;
    await seedJob(sql, 'j-col', { kind: 'generate_minutes', payload: { meeting_id: 'mtg-gone' }, orgCol: ORG, finishedAt: t });
    await seedJob(sql, 'j-mtg', { kind: 'generate_minutes', payload: { meeting_id: 'mtg-mine' }, finishedAt: t });
    await seedJob(sql, 'j-msg', { kind: 'process_proposal', payload: { message_id: 'msg-mine', reversible: false }, finishedAt: t });
    await seedJob(sql, 'j-other', { kind: 'generate_minutes', payload: { meeting_id: 'mtg-other' }, finishedAt: t });
    await seedJob(sql, 'j-none', { kind: 'suggest_meetings', payload: {}, finishedAt: t });
    await seedJob(sql, 'j-stuck', { state: 'running', kind: 'generate_minutes', payload: { meeting_id: 'mtg-gone-2' }, orgCol: ORG,
      createdAt: t - H, startedAt: t - H, finishedAt: null });

    const f = await scanForFailures(sql, ORG, { ts: t });
    expect(f.failed.map(j => j.id).sort()).toEqual(['j-col', 'j-msg', 'j-mtg']);
    expect(f.stuck.map(j => j.id)).toEqual(['j-stuck']);
    expect((await scanUnresolvedFailures(sql, ORG, { ts: t })).failed.map(j => j.id).sort()).toEqual(['j-col', 'j-msg', 'j-mtg']);
    expect((await scanForFailures(sql, 'org:wt-other', { ts: t })).failed.map(j => j.id)).toEqual(['j-other']);

    const u = await scanUnattributedFailures(sql, { ts: t });
    expect(u.failed.map(j => j.id)).toEqual(['j-none']);
    expect(u.stuck).toEqual([]);
  });

  test('unattributed failures — with window_ms null, those outside the alert window are also given', async () => {
    const sql = await openTestDb();
    const t = now();
    await seedJob(sql, 'j-none-old', { kind: 'suggest_meetings', payload: {}, finishedAt: t - 5 * H });
    expect((await scanUnattributedFailures(sql, { ts: t })).failed).toEqual([]);
    expect((await scanUnattributedFailures(sql, { ts: t, window_ms: null })).failed.map(j => j.id)).toEqual(['j-none-old']);
  });
});

describe('job list window · runs only the requested job', () => {
  test('listJobsWindow counts the total of the same condition · the same time is separated by id', async () => {
    const sql = await openTestDb();
    for (let i = 0; i < 5; i++) await enqueueJob(sql, 'refresh_metrics', { org_id: `org:wt-${i}` }, 'cron');
    const w = await listJobsWindow(sql, { limit: 2 });
    expect(w.rows.length).toBe(2);
    expect(w.window).toEqual({ shown: 2, total: 5, omitted: 3, more: true, limit: 2, order: JOBS_LIST_ORDER });
    expect(await countJobs(sql, { kind: 'refresh_metrics' })).toBe(5);
    expect(await countJobs(sql, { kind: 'refresh_metrics', state: 'done' })).toBe(0);
    expect((await listJobsWindow(sql, { kind: 'refresh_metrics' })).window.more).toBe(false);

    await seedJob(sql, 'j-tie-a', { state: 'done', kind: 'suggest_meetings', payload: { k: 'a' }, createdAt: 5000, finishedAt: 5000 });
    await seedJob(sql, 'j-tie-b', { state: 'done', kind: 'suggest_meetings', payload: { k: 'b' }, createdAt: 5000, finishedAt: 5000 });
    expect((await listJobs(sql, { kind: 'suggest_meetings' })).map(j => j.id)).toEqual(['j-tie-b', 'j-tie-a']);
  });

  test('the state condition is also counted with the same condition', async () => {
    const sql = await openTestDb();
    const t = now();
    for (let i = 0; i < 3; i++) await seedJob(sql, `j-f-${i}`, { payload: { org_id: ORG, i }, finishedAt: t - i });
    await seedJob(sql, 'j-ok', { state: 'done', payload: { org_id: ORG, i: 'ok' }, finishedAt: t });
    const w = await listJobsWindow(sql, { state: 'failed', limit: 1 });
    expect(w.window).toEqual({ shown: 1, total: 3, omitted: 2, more: true, limit: 1, order: JOBS_LIST_ORDER });
    expect(w.rows.map(j => j.state)).toEqual(['failed']);
  });

  test('runJobById runs only that job — it does not run other backed-up jobs instead', async () => {
    const sql = await openTestDb();
    const seen: string[] = [];
    registerHandler('suggest_meetings', () => { seen.push('suggest'); });
    registerHandler('generate_briefing', () => { seen.push('briefing'); });
    const older = await enqueueJob(sql, 'suggest_meetings', { org_id: ORG }, 'cron');
    const target = await enqueueJob(sql, 'generate_briefing', { user_id: ORG }, 'manual');

    expect(await runJobById(sql, target.id)).toEqual({ ran: true, state: 'done', error: null });
    expect(seen).toEqual(['briefing']);
    expect((await sql<Array<{ state: string }>>`SELECT state FROM jobs WHERE id = ${older.id}`)[0]!.state).toBe('pending');
    expect(await runJobById(sql, target.id)).toEqual({ ran: false, state: 'done', error: null });
    expect(await runJobById(sql, 'no-such-job')).toEqual({ ran: false, state: null, error: null });
    const nh = await enqueueJob(sql, 'consolidate_daily', { user_id: ORG }, 'manual');
    const r = await runJobById(sql, nh.id);
    expect(r.state).toBe('failed');
    expect(r.error).toContain('no handler registered');
  });
});

describe('derived friction task_starved — residents are all members · the verdict targets have no cap', () => {
  const DAY = 24 * H;
  async function seedOrgRow(sql: SQL) {
    await sql`INSERT INTO orgs (id, name, created_at) VALUES (${ORG}, ${ORG}, ${now()}) ON CONFLICT DO NOTHING`;
  }
  async function seedAgent(sql: SQL, agent_id: string, org_id: string | null, caps: string[], status = 'active') {
    await sql`INSERT INTO agents (agent_id, org_id, kind, status, execution_profile, created_at, updated_at)
              VALUES (${agent_id}, ${org_id}, 'service', ${status}, ${sql.json({ caps })}, ${now()}, ${now()})`;
  }

  test('even if agents.org_id is another organization, a member of this organization by org_members counts as a resident that can claim', async () => {
    const sql = await openTestDb();
    await seedOrgRow(sql);
    await seedAgent(sql, 'agent:shared', 'org:elsewhere', ['task:claim']);
    await seedAgent(sql, 'agent:gone', null, ['task:claim'], 'suspended');
    await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${ORG}, 'agent:shared', ${now()}), (${ORG}, 'agent:gone', ${now()})`;
    const created = now() - 2 * DAY;
    await sql`INSERT INTO execution_tasks (id, org_id, kind, ref, status, created_at, updated_at)
              VALUES ('t-starved', ${ORG}, 'probe', 'ref-starved', 'pending', ${created}, ${created})`;
    const r = await findStarvedTasks(sql, ORG);
    expect(r.found.map(f => f.subject_id)).toEqual(['t-starved']);
    expect(r.found[0]!.detail['eligible_residents']).toEqual(['agent:shared']);
  });

  test('even when there are more than 500 old claimable tasks, all of them are judged', async () => {
    const sql = await openTestDb();
    await seedOrgRow(sql);
    await seedAgent(sql, 'agent:w', ORG, ['task:claim']);
    const old = now() - 2 * DAY;
    await sql`INSERT INTO execution_tasks (id, org_id, kind, ref, status, created_at, updated_at)
              SELECT 'bulk-' || g, ${ORG}, 'probe', 'ref-bulk-' || g, 'pending', ${old}::bigint + g, ${old}::bigint + g FROM generate_series(1, 505) g`;
    const r = await findStarvedTasks(sql, ORG);
    expect(r.found.length).toBe(505);
    expect(r.undecidable).toBe(0);
  });
});
