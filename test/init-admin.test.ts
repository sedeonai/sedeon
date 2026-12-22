import { test, expect, describe, beforeEach, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { generateTestKeyPair } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

let keys: { priv: string; pub: string };

async function runInitAdmin(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', 'init-admin', ...args], {
    cwd: process.cwd(),
    env: { ...process.env, SEDEON_AUTH_PRIVATE_KEY_PEM: keys.priv, SEDEON_AUTH_PUBLIC_KEY_PEM: keys.pub },
    stdout: 'pipe', stderr: 'pipe',
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  return { code, stdout, stderr };
}

describe('Phase Q — sedeon init-admin', () => {
  beforeEach(async () => {
    await openTestDb();   // truncates oidc_identities + grants → fresh, no admin
    const kp = await generateTestKeyPair();
    keys = { priv: kp.privatePem, pub: kp.publicPem };
  });

  test('IA-1: fresh system → creates admin agent, links email, issues token', async () => {
    const { code, stdout } = await runInitAdmin([
      '--agent', 'agent:testroot', '--email', 'testroot@example.com', '--user', 'testws', '--json',
    ]);
    expect(code).toBe(0);
    const out = JSON.parse(stdout.trim().split('\n').pop()!) as { ok: boolean; agent_id: string; token: string | null; caps: string[] };
    expect(out.ok).toBe(true);
    expect(out.agent_id).toBe('agent:testroot');
    expect(out.caps).toContain('admin:*');
    // the founder must hold canon:ratify too — without it, with RATIFY_GATE=on, a pending canon cannot be ratified right after bootstrap.
    expect(out.caps).toContain('canon:promote');
    expect(out.caps).toContain('canon:ratify');
    expect(out.token).toBeTruthy();
  });

  test('DB state — oidc link and grant created', async () => {
    const r = await runInitAdmin(['--agent', 'agent:testroot', '--email', 'testroot@example.com', '--user', 'testws', '--json']);
    expect(r.code).toBe(0);
    // verify against the same DB (don't re-truncate)
    const { openDb } = await import('../src/db.ts');
    const sql = openDb();
    try {
      const id = await sql<Array<{ agent_id: string; caps: string[] }>>`
        SELECT agent_id, caps FROM oidc_identities WHERE email = 'testroot@example.com'`;
      expect(id[0]?.agent_id).toBe('agent:testroot');
      expect(id[0]?.caps).toContain('admin:*');
      const grant = await sql<Array<{ agent_id: string }>>`
        SELECT agent_id FROM user_agent_grants WHERE user_id = 'testws' AND agent_id = 'agent:testroot'`;
      expect(grant.length).toBe(1);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  test('the documented form (--org only) keeps the first admin\'s grant under that organization — the tenant the console lists grants by', async () => {
    const r = await runInitAdmin(['--agent', 'user:ia-doc', '--org', 'org:ia-doc', '--json']);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout.trim().split('\n').pop()!) as { org_id: string; user_id: string };
    expect(out.org_id).toBe('org:ia-doc');
    expect(out.user_id).toBe('org:ia-doc');
    const { openDb } = await import('../src/db.ts');
    const sql = openDb();
    try {
      const grants = await sql<Array<{ user_id: string }>>`SELECT user_id FROM user_agent_grants WHERE agent_id = 'user:ia-doc'`;
      expect(grants.map(g => g.user_id)).toEqual(['org:ia-doc']);
    } finally {
      await sql.end({ timeout: 2 });
    }
  });

  test('refuses when an admin already exists (exit 1), passes with --force', async () => {
    const first = await runInitAdmin(['--agent', 'agent:root1', '--email', 'a@example.com', '--org', 'org:ia-once', '--json']);
    expect(first.code).toBe(0);

    const second = await runInitAdmin(['--agent', 'agent:root2', '--email', 'b@example.com', '--json']);
    expect(second.code).toBe(1);
    expect(second.stderr).toMatch(/already exists/);

    const forced = await runInitAdmin(['--agent', 'agent:root2', '--email', 'b@example.com', '--force', '--json']);
    expect(forced.code).toBe(0);
  });

  test('D4: no key in the environment skips the token; a key that is set but unreadable fails and says so', async () => {
    const run = async (env: Record<string, string | undefined>) => {
      const base: Record<string, string | undefined> = { ...process.env };
      delete base['SEDEON_AUTH_PRIVATE_KEY_PEM'];
      delete base['SEDEON_AUTH_PUBLIC_KEY_PEM'];
      const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', 'init-admin', '--agent', 'agent:d4root', '--org', 'org:d4', '--force', '--json'], {
        cwd: process.cwd(), env: { ...base, ...env }, stdout: 'pipe', stderr: 'pipe',
      });
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code: await proc.exited, stdout, stderr };
    };
    const none = await run({});
    expect(none.code).toBe(0);
    expect(JSON.parse(none.stdout.trim().split('\n').pop()!).token).toBeNull();
    const broken = await run({ SEDEON_AUTH_PRIVATE_KEY_PEM: 'not a key', SEDEON_AUTH_PUBLIC_KEY_PEM: keys.pub });
    expect(broken.code).toBe(1);
    expect(broken.stderr).toContain('its token was not issued');
  });
});
