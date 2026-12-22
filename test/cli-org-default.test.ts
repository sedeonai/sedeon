import { test, expect, describe, beforeEach, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { proposeMetric } from '../src/okr.ts';

// An operator command that works in one organization uses --org, or else the server's only organization. With several and
// no --org it stops and names them — written into an organization it guessed, the change would land where no one looks.

let sql: DB;
beforeEach(async () => { sql = await openTestDb(); });
afterAll(async () => { await closeTestDb(); });

async function cli(args: string[], extra: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: Record<string, string | undefined> = { ...process.env, ...extra };
  delete env['SEDEON_AUTH_PRIVATE_KEY_PEM'];
  delete env['SEDEON_AUTH_PUBLIC_KEY_PEM'];
  const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', ...args], { cwd: process.cwd(), env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}
const last = (s: string): Record<string, unknown> => JSON.parse(s.trim().split('\n').pop()!) as Record<string, unknown>;
const missionTenants = async (): Promise<string[]> =>
  (await sql<Array<{ user_id: string }>>`
    SELECT user_id FROM memories WHERE meta_json->>'kind' = 'mission' AND invalid_at IS NULL ORDER BY user_id`).map((r) => r.user_id);

describe('the organization of an operator command', () => {
  test('one organization on the server — the command works in it without --org', async () => {
    await ensureOrg(sql, 'org:cod-one', 'org:cod-one');
    const r = await cli(['set-mission', 'Ship the beta.', '--json']);
    expect(r.code).toBe(0);
    expect(last(r.stdout)['user_id']).toBe('org:cod-one');
    // A tenant setting left in the environment is not read — the command still works in the only organization.
    const leftover = await cli(['set-mission', 'Ship the beta.', '--json'], { SEDEON_API_USER_ID: 'org:cod-leftover' });
    expect(leftover.code).toBe(0);
    expect(last(leftover.stdout)['user_id']).toBe('org:cod-one');
    expect(await missionTenants()).toEqual(['org:cod-one']);
  }, 30_000);

  test('several organizations and no --org — the command stops, names them and writes nothing; --org (or the older --user) picks one', async () => {
    await ensureOrg(sql, 'org:cod-a', 'org:cod-a');
    await ensureOrg(sql, 'org:cod-b', 'org:cod-b');
    const none = await cli(['set-mission', 'Ship the beta.', '--json']);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain('org:cod-a, org:cod-b');
    expect(none.stderr).toContain('--org');
    expect(await missionTenants()).toEqual([]);
    expect((await cli(['set-mission', 'Ship the beta.', '--org', 'org:cod-b', '--json'])).code).toBe(0);
    expect((await cli(['set-mission', 'Ship the beta.', '--user', 'org:cod-a', '--json'])).code).toBe(0);
    expect(await missionTenants()).toEqual(['org:cod-a', 'org:cod-b']);
    // A subcommand that acts on an id needs no organization, so it runs without --org on the same server.
    const byId = await cli(['kr', 'history', 'kr:cod-none', '--json']);
    expect(byId.code).toBe(0);
    expect(JSON.parse(byId.stdout.trim().split('\n').pop()!)).toEqual([]);
  }, 30_000);

  test('no organization yet — a command says how to create one, and init-admin needs the name it creates', async () => {
    const early = await cli(['set-mission', 'Ship the beta.', '--json']);
    expect(early.code).toBe(2);
    expect(early.stderr).toContain('there is no organization yet');
    const nameless = await cli(['init-admin', '--agent', 'user:cod-admin', '--json']);
    expect(nameless.code).toBe(2);
    expect(nameless.stderr).toContain('name it with --org <id>');
    expect((await sql<Array<{ id: string }>>`SELECT id FROM orgs`).length).toBe(0);
    const named = await cli(['init-admin', '--agent', 'user:cod-admin', '--org', 'org:cod-new', '--json']);
    expect(named.code).toBe(0);
    expect(last(named.stdout)['org_id']).toBe('org:cod-new');
    const after = await cli(['set-mission', 'Ship the beta.', '--json']);
    expect(after.code).toBe(0);
    expect(await missionTenants()).toEqual(['org:cod-new']);
  }, 30_000);
});

/** A command that records an action takes its actor from a signed token. */
async function cliAs(args: string[], sub: string, org: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const kp = await generateTestKeyPair();
  const token = (await issueToken(sql, { sub, caps: ['admin:*'], org, privateKey: kp.privateKey, ttl_sec: 600 })).token;
  const env: Record<string, string | undefined> = {
    ...process.env, SEDEON_AUTH_PRIVATE_KEY_PEM: kp.privatePem, SEDEON_AUTH_PUBLIC_KEY_PEM: kp.publicPem, SEDEON_AGENT_TOKEN: token,
  };
  const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', ...args], { cwd: process.cwd(), env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}
const grantRows = async (): Promise<Array<{ user_id: string; agent_id: string; active: boolean }>> => [...(await sql<Array<{ user_id: string; agent_id: string; active: boolean }>>`
  SELECT user_id, agent_id, revoked_at IS NULL AS active FROM user_agent_grants ORDER BY user_id, agent_id`)];

describe('grant · revoke-grant — the organization of the grant', () => {
  test('one organization — grant and revoke-grant work in it without --org; revoking a grant that is not there says so instead of "revoke ok"', async () => {
    await ensureOrg(sql, 'org:cod-g', 'org:cod-g');
    const g = await cliAs(['grant', '--agent', 'ext:cod-partner', '--json'], 'user:cod-admin', 'org:cod-g');
    expect(g.code, g.stderr).toBe(0);
    expect(await grantRows()).toEqual([{ user_id: 'org:cod-g', agent_id: 'ext:cod-partner', active: true }]);
    const missing = await cliAs(['revoke-grant', '--agent', 'ext:cod-other'], 'user:cod-admin', 'org:cod-g');
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('no active grant org:cod-g → ext:cod-other — nothing was revoked');
    expect(missing.stdout).not.toContain('revoke ok');
    const r = await cliAs(['revoke-grant', '--agent', 'ext:cod-partner'], 'user:cod-admin', 'org:cod-g');
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('revoke ok');
    expect(await grantRows()).toEqual([{ user_id: 'org:cod-g', agent_id: 'ext:cod-partner', active: false }]);
  }, 30_000);

  test('several organizations — grant without --org stops and names them; --org (or the older --user) picks one', async () => {
    await ensureOrg(sql, 'org:cod-ga', 'org:cod-ga');
    await ensureOrg(sql, 'org:cod-gb', 'org:cod-gb');
    const none = await cliAs(['grant', '--agent', 'ext:cod-p'], 'user:cod-admin', 'org:cod-ga');
    expect(none.code).toBe(2);
    expect(none.stderr).toContain('org:cod-ga, org:cod-gb');
    expect(await grantRows()).toEqual([]);
    expect((await cliAs(['grant', '--agent', 'ext:cod-p', '--org', 'org:cod-gb'], 'user:cod-admin', 'org:cod-gb')).code).toBe(0);
    expect((await cliAs(['grant', '--agent', 'ext:cod-p', '--user', 'org:cod-ga'], 'user:cod-admin', 'org:cod-ga')).code).toBe(0);
    expect((await grantRows()).map((g) => g.user_id)).toEqual(['org:cod-ga', 'org:cod-gb']);
  }, 30_000);
});

describe('metric ratify — the organization of the decision', () => {
  test("a metric of one organization is ratified without --org on a server with several, and told in that organization; a metric with none needs --org, and stays proposed until it is given", async () => {
    await ensureOrg(sql, 'org:cod-ma', 'org:cod-ma');
    await ensureOrg(sql, 'org:cod-mb', 'org:cod-mb');
    await addOrgMember(sql, 'org:cod-mb', 'agent:cod-p');
    const prev = process.env['SEDEON_METRIC_GATE'];
    process.env['SEDEON_METRIC_GATE'] = 'on';
    let inOrg = '', orgless = '';
    try {
      inOrg = await proposeMetric(sql, { org_id: 'org:cod-mb', name: 'cod-latency', proposed_by: 'agent:cod-p' });
      orgless = await proposeMetric(sql, { name: 'cod-orgless', proposed_by: 'agent:cod-p' });
    } finally { if (prev === undefined) delete process.env['SEDEON_METRIC_GATE']; else process.env['SEDEON_METRIC_GATE'] = prev; }
    const status = async (id: string): Promise<string> => (await sql<Array<{ status: string }>>`SELECT status FROM metrics WHERE id = ${id}`)[0]!.status;
    expect(await status(inOrg)).toBe('proposed');
    const r = await cliAs(['metric', 'ratify', inOrg], 'user:cod-r', 'org:cod-ma');
    expect(r.code, r.stderr).toBe(0);
    expect(await status(inOrg)).toBe('active');
    const told = await sql<Array<{ org_id: string | null }>>`SELECT org_id FROM messages WHERE to_agent = 'agent:cod-p' AND speech_act = 'DECIDE'`;
    expect(told.map((m) => m.org_id)).toEqual(['org:cod-mb']);
    const none = await cliAs(['metric', 'ratify', orgless], 'user:cod-r', 'org:cod-mb');
    expect(none.code).toBe(2);
    expect(none.stderr).toContain('org:cod-ma, org:cod-mb');
    expect(await status(orgless)).toBe('proposed');
    expect((await cliAs(['metric', 'ratify', orgless, '--org', 'org:cod-mb'], 'user:cod-r', 'org:cod-mb')).code).toBe(0);
    expect(await status(orgless)).toBe('active');
    const missing = await cliAs(['metric', 'ratify', 'metric:cod-none'], 'user:cod-r', 'org:cod-mb');
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('no metric metric:cod-none');
  }, 60_000);
});
