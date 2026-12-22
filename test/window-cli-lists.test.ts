import { test, expect, describe, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTestDb, closeTestDb, connString, now } from '../src/db.ts';
import { sendMessage, inboxWindow, inboxNote, INBOX_ORDER_TEXT } from '../src/messages.ts';
import { proposeKR, ratifyKR, retireKR } from '../src/okr.ts';
import { enqueueJob } from '../src/jobs.ts';
import { audit, addOrgMember } from '../src/perms.ts';
import { createWakeIntent, listWakeIntentsWindow, wakeListNote } from '../src/wake-intents.ts';
import { listIsolationsWindow, isolationListNote } from '../src/member-isolation.ts';
import { requestSuspension } from '../src/agent-suspension.ts';
import { FilesBackend } from '../src/files.ts';
import { cliCommand } from '../src/cli-hint.ts';
import { seedOrg, insertFact } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

// A subprocess CLI must pin the test DB with --db — otherwise it sees another DB.
const ROOT = new URL('../', import.meta.url).pathname;
const DB_URL = connString();
function cli(args: string[], env: Record<string, string> = {}): { code: number; out: string; err: string } {
  const p = Bun.spawnSync({
    cmd: [process.execPath, 'run', 'src/cli.ts', ...args, '--db', DB_URL],
    cwd: ROOT,
    env: { ...process.env, SEDEON_DATABASE_URL: DB_URL, ...env },
  });
  return { code: p.exitCode ?? -1, out: p.stdout.toString(), err: p.stderr.toString() };
}
const lines = (s: string): string[] => s.split('\n').filter(l => l.length > 0);
const firstToken = (l: string): string => l.trim().split(/\s+/)[0]!;
const lastToken = (l: string): string => l.trim().split(/\s+/).at(-1)!;
const T = 60_000;

describe('inbox', () => {
  test('the first line gives the open count · order · hidden count — a truncated length is not presented as the open count · cc marker · --order · limit · two JSON shapes', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cw1', ME = 'agent:me', PEER = 'agent:peer', BOSS = 'user:boss';
    await seedOrg(sql, ORG, [ME, PEER, BOSS]);
    const t0 = now() - 1_000_000;
    const to: string[] = [];
    for (let i = 0; i < 4; i++) to.push(await sendMessage(sql, { from_agent: PEER, to_agent: ME, speech_act: 'INFORM', subject: `to-${i}`, scope: 'work', ts: t0 + i * 10 }));
    const cc = await sendMessage(sql, { from_agent: BOSS, to_agent: PEER, cc_agents: [ME], speech_act: 'INFORM', subject: 'cc-0', scope: 'work', ts: t0 + 100 });

    const w = await inboxWindow(sql, { agent_id: ME, limit: 2 });
    const r = cli(['inbox', '--agent', ME, '--limit', '2']);
    expect(r.code, r.err).toBe(0);
    const ls = lines(r.out);
    expect(ls[0]).toBe(`inbox(${ME}) — ${inboxNote(w.window, w.newest_omitted_ts, 'cli')}`);
    expect(ls[0]).toContain(`showing 2 of 5 open messages (${INBOX_ORDER_TEXT.oldest}) — 3 not shown`);
    expect(ls[0]).toContain(cliCommand('ack <id>', { token: true }));   // the child inherits this process's env, so the same form
    expect(ls[0]).toContain('--order newest');
    expect(ls.slice(1).map(firstToken)).toEqual(to.slice(0, 2));

    const all = lines(cli(['inbox', '--agent', ME]).out);
    expect(all[0]).toBe(`inbox(${ME}) — 5 open messages (all shown · ${INBOX_ORDER_TEXT.oldest})`);
    expect(all.filter(l => l.endsWith('  (cc)')).map(firstToken)).toEqual([cc]);
    expect(all.length).toBe(6);

    const nw = lines(cli(['inbox', '--agent', ME, '--order', 'newest', '--limit', '2']).out);
    expect(nw[0]).toContain(`(${INBOX_ORDER_TEXT.newest})`);
    expect(nw[0]).toContain('--order oldest');
    expect(firstToken(nw[1]!)).toBe(cc);

    expect(lines(cli(['inbox', '--agent', ME, '--limit', '500']).out)[1]).toBe('(limit 100 applied — max 100)');

    const arr = JSON.parse(cli(['inbox', '--agent', ME, '--json', '--limit', '2']).out) as Array<{ id: string }>;
    expect(arr.map(m => m.id)).toEqual(to.slice(0, 2));
    const envl = JSON.parse(cli(['inbox', '--agent', ME, '--json-envelope', '--limit', '2']).out) as {
      note: string; rows: unknown[]; window: unknown; newest_omitted_ts: number | null;
    };
    expect(envl.window).toEqual({ shown: 2, total: 5, omitted: 3, more: true, limit: 2, order: INBOX_ORDER_TEXT.oldest });
    expect(envl.newest_omitted_ts).toBe(t0 + 100);
    expect(envl.note).toBe(inboxNote(w.window, w.newest_omitted_ts, 'cli'));
    expect(envl.rows.length).toBe(2);

    expect(cli(['inbox', '--agent', ME, '--limit', 'x']).code).toBe(2);
    expect(cli(['inbox', '--agent', ME, '--order', 'sideways']).code).toBe(2);
  }, T);
});

describe('kr list', () => {
  test('a view of active only reports the excluded counts by state — in an organization with only proposals it is not "(no KRs)" · --all · --json unchanged', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cw2';
    await seedOrg(sql, ORG, ['agent:b1']);
    const p1 = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O1', description: 'still proposed one', kr_type: 'learning' });
    const p2 = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O1', description: 'still proposed two', kr_type: 'learning' });
    expect(cli(['kr', 'list', '--user', ORG]).out.trim()).toBe('(no active KRs — 2 proposed, 0 retired, 0 rejected, 0 withdrawn; kr list --all)');

    const a = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O2', description: 'active one', kr_type: 'learning' });
    expect(await ratifyKR(sql, a.id, { org_id: ORG })).toBe(true);
    const b = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O2', description: 'retired one', kr_type: 'learning' });
    expect(await ratifyKR(sql, b.id, { org_id: ORG })).toBe(true);
    expect(await retireKR(sql, b.id, 'user:auth', { reason: 'quarter ended' })).toBe(true);
    const mixed = lines(cli(['kr', 'list', '--user', ORG]).out);
    expect(mixed[0]).toBe('active KRs — 1');
    expect(mixed[1]).toBe('[unresolved] O2 :: active one');
    expect(mixed.at(-1)).toBe('(not listed: 2 proposed, 1 retired, 0 rejected, 0 withdrawn; kr list --all)');
    expect((JSON.parse(cli(['kr', 'list', '--json', '--user', ORG]).out) as Array<{ id: string }>).map(k => k.id)).toEqual([a.id]);

    await sql`UPDATE key_results SET review_status = 'rejected' WHERE id = ${p2.id}`;
    const all = cli(['kr', 'list', '--all', '--user', ORG]).out;
    expect(lines(all)[0]).toBe('KRs (active, proposed, retired) — 3');
    expect(all).toContain(`[proposed] O1 :: still proposed one  id=${p1.id}`);
    expect(all).toContain(`[active] O2 :: active one  id=${a.id}`);
    expect(all).toContain(`[retired] O2 :: retired one  id=${b.id}`);
    expect(all).not.toContain('still proposed two');
    expect(all).toContain('(1 rejected, 0 withdrawn not listed — they are in the KR proposals list');
  }, T);
});

describe('jobs', () => {
  test('total and hidden counts · failures and stalls not tied to an organization are listed separately — failures of an organization are not among them', async () => {
    const sql = await openTestDb();
    for (let i = 0; i < 5; i++) await enqueueJob(sql, 'org_heartbeat', { org_id: 'org:cw3', n: i }, 'cron');
    const orgFailed = (await enqueueJob(sql, 'org_heartbeat', { org_id: 'org:cw3', n: 99 }, 'cron')).id;
    await sql`UPDATE jobs SET state = 'failed', finished_at = ${now()}, error = 'org boom' WHERE id = ${orgFailed}`;
    const lostFailed = (await enqueueJob(sql, 'suggest_meetings', { probe: 'x' }, 'manual')).id;
    await sql`UPDATE jobs SET state = 'failed', finished_at = ${now()}, error = 'boom' WHERE id = ${lostFailed}`;
    const lostStuck = (await enqueueJob(sql, 'suggest_meetings', { probe: 'y' }, 'manual')).id;
    await sql`UPDATE jobs SET state = 'running', started_at = ${now() - 3_600_000} WHERE id = ${lostStuck}`;

    const r = cli(['jobs', '--limit', '3']);
    expect(r.code, r.err).toBe(0);
    expect(lines(r.out)[0]).toBe('showing 3 of 8 jobs (newest first) — 5 not shown; pass --limit N to see more');
    const at = r.out.indexOf('1 failed / 1 stuck jobs belong to no organization — no org alert covers them:');
    expect(at).toBeGreaterThan(-1);
    const block = r.out.slice(at);
    expect(block).toContain(`  ${lostFailed}  suggest_meetings failed err=boom`);
    expect(block).toContain(`  ${lostStuck}  suggest_meetings running (since `);
    expect(block).not.toContain(orgFailed);

    expect(lines(cli(['jobs', '--state', 'done']).out)).toEqual(['0 jobs (all shown · newest first)', '(no jobs)']);
    const j = JSON.parse(cli(['jobs', '--state', 'failed', '--json']).out) as {
      note: string; window: unknown; rows: Array<{ id: string }>; unattributed: { failed: Array<{ id: string }>; stuck: unknown[] };
    };
    expect(j.note).toBe('2 jobs (all shown · newest first)');
    expect(j.window).toEqual({ shown: 2, total: 2, omitted: 0, more: false, limit: 100, order: 'newest first' });
    expect(j.rows.map(x => x.id).sort()).toEqual([orgFailed, lostFailed].sort());
    expect(j.unattributed.failed.map(f => f.id)).toEqual([lostFailed]);
    expect(j.unattributed.stuck).toEqual([]);
    expect(cli(['jobs', '--kind', 'org_heartbeat']).out).not.toContain('belong to no organization');
    expect(cli(['jobs', '--state', 'nope']).code).toBe(2);
    expect(cli(['jobs', '--limit', '0']).code).toBe(2);
  }, T);
});

describe('audit', () => {
  test('newest first · total for the same condition · next page by cursor · --org · --asc · limit 500 · a cursor error exits 2 · --json = auditResponse', async () => {
    const sql = await openTestDb();
    const t0 = now() - 100_000;
    for (let i = 0; i < 7; i++) await audit(sql, { actor: 'agent:aud', op: 'READ', target_kind: 'message', target_id: `m${i}`, ts: t0 + i, org_id: 'org:cw4' });
    await audit(sql, { actor: 'agent:aud', op: 'READ', target_kind: 'message', target_id: 'm-else', ts: t0 + 50, org_id: 'org:else' });

    const p1 = lines(cli(['audit', '--actor', 'agent:aud', '--limit', '3']).out);
    expect(p1[0]).toMatch(/^showing 3 of 8 audit rows \(newest first\) — 5 not shown; pass cursor "\d+:\S+" for the next page$/);
    expect(p1.slice(1, 4).map(lastToken)).toEqual(['message:m-else', 'message:m6', 'message:m5']);
    expect(p1[4]).toStartWith('  next page: --cursor ');
    const cursor = p1[4]!.trim().split(/\s+/).at(-1)!;
    const p2 = lines(cli(['audit', '--actor', 'agent:aud', '--limit', '3', '--cursor', cursor]).out);
    expect(p2[0]).toStartWith('showing 3 of 5 audit rows (newest first) — 2 not shown');
    expect(p2.slice(1, 4).map(lastToken)).toEqual(['message:m4', 'message:m3', 'message:m2']);

    expect(lines(cli(['audit', '--actor', 'agent:aud', '--limit', '3', '--org', 'org:cw4']).out)[0]).toStartWith('showing 3 of 7 audit rows (newest first)');
    const asc = lines(cli(['audit', '--actor', 'agent:aud', '--asc', '--limit', '2']).out);
    expect(asc[0]).toStartWith('showing 2 of 8 audit rows (oldest first)');
    expect(lastToken(asc[1]!)).toBe('message:m0');
    const big = lines(cli(['audit', '--actor', 'agent:aud', '--limit', '900']).out);
    expect(big.slice(0, 2)).toEqual(['8 audit rows (all shown · newest first)', '(limit 500 applied — max 500)']);
    expect(cli(['audit', '--actor', 'agent:aud', '--cursor', 'bad']).code).toBe(2);

    const j = JSON.parse(cli(['audit', '--actor', 'agent:aud', '--json', '--limit', '2']).out) as {
      note: string; window: { total: number }; next_cursor: string | null; total: number; rows: Array<{ target_id: string }>;
    };
    expect(Object.keys(j).sort()).toEqual(['next_cursor', 'note', 'rows', 'total', 'window']);
    expect([j.total, j.window.total]).toEqual([8, 8]);
    expect(j.rows.map(x => x.target_id)).toEqual(['m-else', 'm6']);
    expect(j.next_cursor).not.toBeNull();
  }, T);
});

describe('declassify-requests', () => {
  test('operator default (all states · newest first) · count · cursor · pending is oldest first · all · an unknown state and cursor exit 2 · remaining count for the example ids', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cw5';
    const t0 = now() - 10_000_000;
    const req = (id: string, state: string, at: number) => sql`
      INSERT INTO declassify_requests (id, org_id, belief_memory_id, to_resources, req_key, requested_by, reason, state, created_at, updated_at)
      VALUES (${id}, ${ORG}, ${'B-' + id}, ${sql.json([])}, ${id}, 'agent:maker', 'reason', ${state}, ${at}, ${at})`;
    for (let i = 0; i < 7; i++) await req(`P${i}`, 'pending', t0 + i);
    for (let i = 0; i < 3; i++) await req(`A${i}`, 'approved', t0 + 100 + i);

    const p1 = lines(cli(['declassify-requests', '--org', ORG, '--limit', '2']).out);
    expect(p1[0]).toBe(`showing 2 of 10 declassify requests (all states) (newest first) — 8 not shown; next page: cursor "${t0 + 101}.A1"`);
    expect(p1.filter(l => /^\S+ [A-Z]\d /.test(l)).map(l => l.split(/\s+/)[1])).toEqual(['A2', 'A1']);
    expect(p1).toContain(`  next page: --cursor ${t0 + 101}.A1`);
    const p2 = lines(cli(['declassify-requests', '--org', ORG, '--limit', '2', '--cursor', `${t0 + 101}.A1`]).out);
    expect(p2[0]).toStartWith('showing 2 of 8 declassify requests (all states) (newest first) — 6 not shown');
    expect(p2.filter(l => /^\S+ [A-Z]\d /.test(l)).map(l => l.split(/\s+/)[1])).toEqual(['A0', 'P6']);

    const pend = cli(['declassify-requests', '--org', ORG, '--state', 'pending', '--limit', '3']).out;
    expect(lines(pend)[0]).toStartWith('showing 3 of 7 pending declassify requests (oldest first) — 4 not shown');
    expect(lines(pend).filter(l => /^\S+ [A-Z]\d /.test(l)).map(l => l.split(/\s+/)[1])).toEqual(['P0', 'P1', 'P2']);
    expect(pend).toContain('(P0, P1, P2, P3, P4 … +2 more — listed by --state pending)');

    expect(lines(cli(['declassify-requests', '--org', ORG, '--state', 'all']).out)[0]).toBe('10 declassify requests (all states) (all shown · newest first)');
    const bogus = cli(['declassify-requests', '--org', ORG, '--state', 'bogus']);
    expect([bogus.code, bogus.err.includes("unknown state 'bogus'")]).toEqual([2, true]);
    expect(cli(['declassify-requests', '--org', ORG, '--cursor', 'bad']).code).toBe(2);

    const j = JSON.parse(cli(['declassify-requests', '--org', ORG, '--json', '--limit', '2']).out) as {
      note: string; window: { total: number }; rows: Array<{ id: string }>; next_cursor: string | null; total_matching: number; health: unknown;
    };
    expect(Object.keys(j).sort()).toEqual(['health', 'next_cursor', 'note', 'rows', 'total_matching', 'window']);
    expect([j.window.total, j.total_matching, j.next_cursor]).toEqual([10, 10, `${t0 + 101}.A1`]);
  }, T);
});

describe('wake list', () => {
  test('default = pending · claim (the order the runner takes) — history only when chosen · count · cursor · limit 1000 · an unknown state exits 2', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cw6';
    const t0 = now() - 100_000;
    for (let i = 0; i < 3; i++) await createWakeIntent(sql, { org_id: ORG, agent_id: 'agent:a', reason: 'urgent_report', source_kind: 'urgent_report', source_id: `R${i}`, t: t0 + i });
    for (let i = 0; i < 4; i++) {
      const w = await createWakeIntent(sql, { org_id: ORG, agent_id: 'agent:b', reason: 'urgent_report', source_kind: 'urgent_report', source_id: `H${i}`, t: t0 - 50_000 + i });
      await sql`UPDATE wake_intents SET state = 'expired', expired_at = ${now()} WHERE id = ${w.id}`;
    }
    const page = await listWakeIntentsWindow(sql, { org_id: ORG, limit: 2 });
    const r = lines(cli(['wake', 'list', '--org', ORG, '--limit', '2']).out);
    expect(r[0]).toBe(wakeListNote(page));
    expect(r[0]).toStartWith('showing 2 of 3 pending or claimed wake intents (oldest first');
    expect(r.slice(1, 3).map(lastToken)).toEqual(['urgent_report:R0', 'urgent_report:R1']);
    expect(r.join('\n')).not.toContain(':H0');
    expect(r.at(-1)).toBe(`  next page: --cursor ${page.next_cursor}`);
    const r2 = lines(cli(['wake', 'list', '--org', ORG, '--limit', '2', '--cursor', page.next_cursor!]).out);
    expect(r2.filter(l => !l.startsWith(' ') && l.includes('urgent_report:')).map(lastToken)).toEqual(['urgent_report:R2']);

    const hist = lines(cli(['wake', 'list', '--org', ORG, '--state', 'expired']).out);
    expect(hist[0]).toBe('4 expired wake intents (all shown · newest first)');
    expect(lastToken(hist[1]!)).toBe('urgent_report:H3');
    expect(cli(['wake', 'list', '--org', ORG, '--state', 'nope']).code).toBe(2);
    expect(lines(cli(['wake', 'list', '--org', ORG, '--limit', '5000']).out)[1]).toBe('(limit 1000 applied — max 1000)');

    const j = JSON.parse(cli(['wake', 'list', '--org', ORG, '--json', '--limit', '1']).out) as {
      note: string; rows: unknown[]; window: { total: number; shown: number }; next_cursor: string | null; state: string;
    };
    expect(Object.keys(j).sort()).toEqual(['next_cursor', 'note', 'rows', 'state', 'window']);
    expect([j.state, j.window.shown, j.window.total, j.next_cursor !== null]).toEqual(['open', 1, 3, true]);
  }, T);
});

describe('isolation list', () => {
  test('active first (an old active one does not sink beneath released isolations) · count · cursor · --json = page · a malformed cursor exits 2', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cw7';
    const t = now();
    const iso = (id: string, agent: string, state: string, at: number) => sql`
      INSERT INTO member_isolations (id, org_id, agent_id, mask, state, executors, reason, last_reviewed_at, created_at, updated_at)
      VALUES (${id}, ${ORG}, ${agent}, ${['*']}, ${state}, ${['agent:holder']}, 'r', ${at}, ${at}, ${at})`;
    await iso('I-old-active', 'agent:x1', 'active', t - 100_000);
    for (let i = 2; i <= 4; i++) await iso(`I-rel-${i}`, `agent:x${i}`, 'released', t - 1000 + i);

    const page = await listIsolationsWindow(sql, { org_id: ORG, limit: 2 });
    const r = lines(cli(['isolation', 'list', '--org', ORG, '--limit', '2']).out);
    expect(r[0]).toBe(isolationListNote(page.window, undefined, page.next_cursor));
    expect(r[0]).toStartWith('showing 2 of 4 member isolations (active first, then newest first) — 2 not shown');
    expect(r.slice(1, 3).map(firstToken)).toEqual(['I-old-active', 'I-rel-4']);
    expect(r.at(-1)).toBe(`  next page: --cursor ${page.next_cursor}`);
    const r2 = lines(cli(['isolation', 'list', '--org', ORG, '--limit', '2', '--cursor', page.next_cursor!]).out);
    expect(r2.filter(l => l.startsWith('I-')).map(firstToken)).toEqual(['I-rel-3', 'I-rel-2']);
    expect(cli(['isolation', 'list', '--org', ORG, '--cursor', 'bad']).code).toBe(2);

    const j = JSON.parse(cli(['isolation', 'list', '--org', ORG, '--json', '--limit', '1']).out) as {
      note: string; rows: Array<{ id: string }>; window: { total: number }; next_cursor: string | null;
    };
    expect(Object.keys(j).sort()).toEqual(['next_cursor', 'note', 'rows', 'window']);
    expect([j.rows.map(x => x.id), j.window.total]).toEqual([['I-old-active'], 4]);
  }, T);
});

describe('suspension-review', () => {
  test('request count is the total for the same condition · says so when truncated · signal window · threshold · partial isolation and masked cap', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cw8';
    await seedOrg(sql, ORG, []);
    for (const a of ['user:h', 'agent:holder', 'agent:a', 'agent:b', 'agent:c']) {
      await sql`INSERT INTO agents (agent_id, kind, execution_profile, status, org_id, created_at, updated_at)
                VALUES (${a}, ${a.startsWith('user:') ? 'human' : 'service'}, NULL, 'active', ${ORG}, ${now()}, ${now()})
                ON CONFLICT (agent_id) DO NOTHING`;
      await addOrgMember(sql, ORG, a, 'system:test');
    }
    const t = now();
    await sql`INSERT INTO member_isolations (id, org_id, agent_id, mask, state, executors, reason, last_reviewed_at, created_at, updated_at)
              VALUES ('I-cw8', ${ORG}, 'agent:a', ${['task:claim']}, 'active', ${['agent:holder']}, 'claims tasks it cannot finish', ${t}, ${t}, ${t})`;
    for (const who of ['agent:b', 'agent:c', 'agent:holder']) await requestSuspension(sql, { org_id: ORG, agent_id: who, requested_by: 'user:h', reason: 'review' });

    const r = cli(['suspension-review', '--org', ORG, '--limit', '2']);
    expect(r.code, r.err).toBe(0);
    const ls = lines(r.out);
    expect(ls).toContain('① System signals (Risk Engine observations, last 24h · N3 and above) — 0 (0 of 0 observed residents are below the threshold and not listed)');
    expect(ls).toContain('② Raised review requests (pending) — 3');
    expect(ls).toContain('  showing 2 of 3 pending requests (newest first) — 1 not shown; raise --limit');
    expect(ls).toContain('③ Suspended and partially isolated residents — 1 (suspended 0 · partially isolated 1)');
    expect(ls.some(l => l.startsWith('  agent:a  [partial — masked task:claim]'))).toBe(true);

    const j = JSON.parse(cli(['suspension-review', '--org', ORG, '--json']).out) as {
      requests_window: { total: number; shown: number }; partial_isolations: string; signals_scope: { min_level: string };
    };
    expect([j.requests_window.total, j.requests_window.shown, j.partial_isolations, j.signals_scope.min_level]).toEqual([3, 3, 'included', 'N3']);
  }, T);
});

describe('recall — PG', () => {
  test('says so when more visible items exist past the limit (it is a search, so no total is counted) · --json is the array as is + one stderr line', async () => {
    const sql = await openTestDb();
    const U = 'org:cw9';
    for (let i = 0; i < 4; i++) await insertFact(sql, { org_id: U, topic: `zebra crossing note ${i}` });
    const r = lines(cli(['recall', 'zebra', '--user', U, '--limit', '2']).out);
    expect(r[0]).toBe('showing 2 memories (most relevant first) — more exist; raise --limit for lower-ranked matches, or narrow the query');
    expect(r.filter(l => l.startsWith('[')).length).toBe(2);
    expect(lines(cli(['recall', 'zebra', '--user', U, '--limit', '10']).out)[0]).toBe('4 memories (all shown · most relevant first)');
    const j = cli(['recall', 'zebra', '--user', U, '--limit', '2', '--json']);
    expect((JSON.parse(j.out) as unknown[]).length).toBe(2);
    expect(j.err).toContain('showing 2 memories (most relevant first) — more exist');
  }, T);
});

describe('recall — --storage files', () => {
  test('newest first · total of matching lines — previously the oldest limit lines were printed as if they were everything', () => {
    const root = mkdtempSync(join(tmpdir(), 'cw10-files-'));
    try {
      const fb = new FilesBackend(root);
      const T0 = Date.parse('2026-11-01T00:00:00Z');
      for (const [i, line] of ['alpha one', 'alpha two', 'beta', 'alpha three'].entries()) fb.remember(line, { user_id: 'u1', agent_id: 'a1', ts: T0 + i * 1000 });
      const r = lines(cli(['recall', 'alpha', '--storage', 'files', '--root', root, '--limit', '2']).out);
      expect(r[0]).toBe('showing 2 of 3 lines (newest first) — 1 not shown; raise --limit');
      expect(r[1]).toEndWith('alpha three');
      expect(r[2]).toEndWith('alpha two');
      const j = cli(['recall', 'alpha', '--storage', 'files', '--root', root, '--limit', '2', '--json']);
      expect((JSON.parse(j.out) as Array<{ line: string }>).map(h => h.line.split('] ').at(-1))).toEqual(['alpha three', 'alpha two']);
      expect(j.err).toContain('showing 2 of 3 lines (newest first)');
      expect(lines(cli(['recall', 'zzz', '--storage', 'files', '--root', root]).out)).toEqual(['0 lines (all shown · newest first)', '(no hits)']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, T);
});
