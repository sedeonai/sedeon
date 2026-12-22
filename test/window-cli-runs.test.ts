import { test, expect, describe, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTestDb, closeTestDb, connString, now, ulid } from '../src/db.ts';
import { enqueueJob } from '../src/jobs.ts';
import { remember } from '../src/memory.ts';
import { proposeKR, ratifyKR, registerMetric } from '../src/okr.ts';
import { audit } from '../src/perms.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { FilesBackend } from '../src/files.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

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
const T = 60_000;
type Sql = Awaited<ReturnType<typeof openTestDb>>;
const jobState = async (sql: Sql, id: string): Promise<{ kind: string; state: string } | undefined> =>
  (await sql<Array<{ kind: string; state: string }>>`SELECT kind, state FROM jobs WHERE id = ${id}`)[0];

describe('brief · reflect', () => {
  test('runs the job that was enqueued — other backlogged jobs stay · if already running, it does not run and reports the status · JSON · --enqueue-only', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cw11';
    const older = (await enqueueJob(sql, 'suggest_meetings', { probe: 'older' }, 'manual')).id;
    await sql`UPDATE jobs SET created_at = created_at - 100000 WHERE id = ${older}`;

    const b = cli(['brief', '--user', ORG, '--agent', 'agent:me']);
    expect(b.code, b.err).toBe(0);
    const bm = /^brief → (\S+): done$/.exec(b.out.trim());
    expect(bm, b.out).not.toBeNull();
    expect(await jobState(sql, bm![1]!)).toEqual({ kind: 'generate_briefing', state: 'done' });

    const rf = cli(['reflect', '--user', ORG, '--agent', 'agent:me', '--session', 's1']);
    expect(rf.code, rf.err).toBe(0);
    const rm = /^reflect → (\S+): done$/.exec(rf.out.trim());
    expect(rm, rf.out).not.toBeNull();
    expect(await jobState(sql, rm![1]!)).toEqual({ kind: 'consolidate_session', state: 'done' });
    expect((await jobState(sql, older))!.state).toBe('pending');

    const dup = (await enqueueJob(sql, 'generate_briefing', { user_id: ORG, agent_id: 'agent:you' }, 'manual')).id;
    await sql`UPDATE jobs SET state = 'running', started_at = ${now()} WHERE id = ${dup}`;
    expect(cli(['brief', '--user', ORG, '--agent', 'agent:you']).out.trim()).toBe(`brief → ${dup}: running (not run here — it is running)`);
    expect((await jobState(sql, dup))!.state).toBe('running');
    expect((await jobState(sql, older))!.state).toBe('pending');

    const j = JSON.parse(cli(['brief', '--user', ORG, '--agent', 'agent:json', '--json']).out) as { enqueued: boolean; id: string; run: unknown };
    expect([j.enqueued, j.run]).toEqual([true, { ran: true, state: 'done', error: null }]);
    expect((await jobState(sql, j.id))!.state).toBe('done');

    const eo = cli(['brief', '--user', ORG, '--agent', 'agent:eo', '--enqueue-only']).out.trim();
    const em = /^brief → enqueued (\S+) \(worker not run\)$/.exec(eo);
    expect(em, eo).not.toBeNull();
    expect((await jobState(sql, em![1]!))!.state).toBe('pending');
  }, T);
});

describe('compress — enqueue path', () => {
  test('runs only the enqueued jobs — the results of other backlogged jobs are not counted as the result of this command', async () => {
    const sql = await openTestDb();
    const older = (await enqueueJob(sql, 'suggest_meetings', { probe: 'older-c' }, 'manual')).id;
    await sql`UPDATE jobs SET created_at = created_at - 100000 WHERE id = ${older}`;
    await remember(sql, 'we decided to ship the parser on friday', { user_id: 'org:cw12', agent_id: 'agent:c', session_id: 's-c' });
    await remember(sql, 'and to freeze the schema until then', { user_id: 'org:cw12', agent_id: 'agent:c', session_id: 's-c' });
    const r = cli(['compress', '--user', 'org:cw12']);
    expect(r.code, r.err).toBe(0);
    expect(r.out.trim()).toBe('enqueued 1 → done 1, failed 0');
    expect((await jobState(sql, older))!.state).toBe('pending');
  }, T);
});

describe('run-jobs --tick', () => {
  test('prints how many expired PROPOSE items remain outside the scan window (100) — JSON has the same value', async () => {
    const sql = await openTestDb();
    const t = now() - 60_000;
    for (let i = 0; i < 102; i++) {
      await sql`INSERT INTO messages (id, ts, from_agent, to_agent, speech_act, subject, payload, default_action_at, scope)
                VALUES (${ulid(t + i)}, ${t + i}, 'agent:p', 'agent:q', 'PROPOSE', ${'p' + i}, ${sql.json({ reversible: false } as never)}, ${t + i}, 'work')`;
    }
    // Other tick branches are off — this test looks only at the proposal scan line (--limit 0: the worker runs nothing)
    const env = {
      SEDEON_TRIGGER_PROPOSAL_TIMER: 'on', SEDEON_TRIGGER_IDLE_MINUTES: '-1', SEDEON_TRIGGER_EXPLORATION: 'off',
      SEDEON_PROBE_QUEUE: 'off', SEDEON_MEETING_SWEEP: 'off',
    };
    const r = cli(['run-jobs', '--tick', '--limit', '0'], env);
    expect(r.code, r.err).toBe(0);
    expect(lines(r.out)[0]).toEndWith(', proposals enqueued 100, proposals due left 2');
    const j = JSON.parse(cli(['run-jobs', '--tick', '--limit', '0', '--json'], env).out) as { tick: { proposals_due_left: number; enqueued_proposals: number } };
    expect([j.tick.enqueued_proposals, j.tick.proposals_due_left]).toEqual([0, 2]);
  }, T);
});

describe('objective set --end', () => {
  test('a deadline that is not a date exits 2 (no row is created) · a datetime is stored as a date', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cw14';
    await seedOrg(sql, ORG, []);
    const bad = cli(['objective', 'set', 'O1', 'Title', '--end', '2026-q4', '--user', ORG]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('error: end_date must be a calendar date');
    expect((await sql`SELECT 1 FROM objectives WHERE org_id = ${ORG}`).length).toBe(0);
    const ok = cli(['objective', 'set', 'O1', 'Title', '--end', '2026-11-30T23:59:59Z', '--user', ORG, '--json']);
    expect(ok.code, ok.err).toBe(0);
    const [o] = await sql<Array<{ end_date: string | null }>>`SELECT end_date FROM objectives WHERE org_id = ${ORG} AND objective_ref = 'O1'`;
    expect(o!.end_date).toBe('2026-11-30');
  }, T);
});

describe('access-regressions', () => {
  test('when it stops at the limit, "no shrinkage" is stated as about the compared range · count of uncompared pairs · --max-rows · count of hidden explained shrinkages', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cw15';
    const t = now() - 1_000_000;
    const u = (e: string) => ({ type: 'user', emailAddress: e });
    const snap = (res: string, s: unknown[], ts: number) => sql`
      INSERT INTO access_observations (id, provider, resource_id, org_id, snapshot, observed_at, source, confidence, created_at)
      VALUES (${ulid(ts)}, 'google', ${res}, ${ORG}, ${sql.json(s as never)}, ${ts}, 'live', 1, ${ts})`;
    // r0 = growth (not shrinkage), so it is compared first in the ordering · r1 and r2 = one shrinkage each
    await snap('google:document:r0', [u('alice@x.com')], t);
    await snap('google:document:r0', [u('alice@x.com'), u('bob@x.com')], t + 10);
    for (const [i, res] of ['google:document:r1', 'google:document:r2'].entries()) {
      await snap(res, [u('alice@x.com'), u('bob@x.com')], t + 100 + i * 100);
      await snap(res, [u('alice@x.com')], t + 150 + i * 100);
    }
    const env = { SEDEON_ACCESS_PROVIDER: 'on' };

    const capped = cli(['access-regressions', '--org', ORG, '--max-rows', '1'], env);
    expect(capped.code, capped.err).toBe(0);
    expect(capped.out).toContain('no reductions (within the range compared — see the limit line below)');
    expect(capped.out).toContain('scanned 6 observation row(s) · compared 1 pair(s) that changed from the previous snapshot');
    expect(capped.out).toContain('stopped at the limit of 1 pair(s) — 2 changed pair(s) not compared');
    const two = cli(['access-regressions', '--org', ORG, '--max-rows', '2'], env).out;
    expect(two).toContain('google:document:r1  lost=bob@x.com');
    expect(two).not.toContain('google:document:r2');
    expect(two).toContain('stopped at the limit of 2 pair(s) — 1 changed pair(s) not compared');
    const full = cli(['access-regressions', '--org', ORG], env).out;
    expect(full).toContain('google:document:r2  lost=bob@x.com');
    expect(full).not.toContain('stopped at the limit');
    expect(cli(['access-regressions', '--org', ORG, '--max-rows', '0'], env).code).toBe(2);
    const j = JSON.parse(cli(['access-regressions', '--org', ORG, '--json', '--max-rows', '1'], env).out) as { blind: Record<string, unknown> };
    expect(j.blind).toMatchObject({ truncated: true, not_scanned: 2, max_rows: 1, compared_pairs: 1, scanned_rows: 6 });

    await sql`INSERT INTO identity_bindings (id, agent_id, provider, subject, status, bound_at, revoked_at, org_id)
              VALUES ('IB-cw15', 'agent:carol', 'google', 'carol@x.com', 'revoked', ${t}, ${t + 450}, ${ORG})`;
    await snap('google:document:r3', [u('alice@x.com'), u('carol@x.com')], t + 400);
    await audit(sql, { actor: 'user:owner', op: 'IDENTITY_REVOKED', target_kind: 'agent', target_id: 'agent:carol', ts: t + 450, org_id: ORG });
    await snap('google:document:r3', [u('alice@x.com')], t + 500);
    const def = cli(['access-regressions', '--org', ORG], env).out;
    expect(def).toContain('(1 explained reduction(s) hidden — --all shows everything)');
    expect(def).not.toContain('google:document:r3');
    const all = cli(['access-regressions', '--org', ORG, '--all'], env).out;
    expect(all).toContain('explained: carol@x.com←IDENTITY_REVOKED by user:owner');
    expect(all).not.toContain('explained reduction(s) hidden');
  }, T);
});

describe('metric deprecate — sentence for the blocking KR', () => {
  test('cut at 60 chars it adds a marker · remaining character count · where to see the full text (kr history)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cw16';
    await seedOrg(sql, ORG, ['agent:op', 'agent:b1']);
    const kp = await generateTestKeyPair();
    const mid = await registerMetric(sql, { org_id: ORG, name: 'cw16_metric' });
    const long = 'raise weekly active usage of the parser by twenty percent across every pilot team before the quarter closes';
    const k = await proposeKR(sql, { relation: 'new', proposed_by: 'agent:b1', org_id: ORG, objective_ref: 'O1', description: long, kr_type: 'learning' });
    expect(await ratifyKR(sql, k.id, { org_id: ORG })).toBe(true);
    await sql`UPDATE key_results SET metric_id = ${mid} WHERE id = ${k.id}`;
    const token = (await issueToken(sql, { sub: 'agent:op', caps: ['okr:write'], org: ORG, ttl_sec: 600, privateKey: kp.privateKey })).token;
    const r = cli(['metric', 'deprecate', mid, '--user', ORG],
      { SEDEON_AGENT_TOKEN: token, SEDEON_AUTH_PUBLIC_KEY_PEM: kp.publicPem, SEDEON_AUTH_PRIVATE_KEY_PEM: kp.privatePem });
    expect(r.code, r.err).toBe(1);
    expect(r.err).toContain(`${k.id} ${long.slice(0, 60)}… [+${long.length - 60} chars — kr history <id>]`);
  }, T);
});

describe('migrate — per-file lines', () => {
  test('over 20 files, it says the lines are not included and where to see them', () => {
    const root = mkdtempSync(join(tmpdir(), 'cw17-files-'));
    try {
      const fb = new FilesBackend(root);
      for (let i = 0; i < 22; i++) fb.remember(`line ${i}`, { user_id: `u${i}`, agent_id: 'a1', ts: Date.parse('2026-11-01T00:00:00Z') + i });
      const r = cli(['migrate', '--root', root, '--dry-run']);
      expect(r.code, r.err).toBe(0);
      expect(lines(r.out)).toContain('  per file: 22 files — not listed here (more than 20); --json prints every file');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, T);
});
