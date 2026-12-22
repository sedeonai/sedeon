import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { registerAgent, getAgent } from '../src/principals.ts';
import { humanOwners } from '../src/urgent-reports.ts';
import { seedOrg, startTestServer, makeKeys, mintToken, type Keys } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const PERSON_CAPS = [
  'messages:read', 'messages:send', 'memory:read', 'mission:write', 'okr:write', 'okr:ratify',
  'canon:propose', 'canon:promote', 'canon:ratify', 'canon:revoke', 'task:complete', 'task:cancel',
  'dimension:veto', 'reality:mutate', 'agent:suspend', 'agent:resume', 'meeting:convene',
];

async function initAdmin(keys: Keys, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['bun', 'run', 'src/cli.ts', 'init-admin', ...args], {
    cwd: process.cwd(),
    env: { ...process.env, SEDEON_AUTH_PRIVATE_KEY_PEM: keys.privatePem, SEDEON_AUTH_PUBLIC_KEY_PEM: keys.publicPem },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}
const lastJson = (s: string): Record<string, unknown> => JSON.parse(s.trim().split('\n').pop()!) as Record<string, unknown>;
const secondsLeft = (iso: unknown): number => (Date.parse(String(iso)) - Date.now()) / 1000;
const capsOf = (profile: Record<string, unknown> | null | undefined): string[] =>
  [...((profile?.['caps'] as string[] | undefined) ?? [])].sort();

describe('first admin path', () => {
  test('new install — registered as a human (capability source · organization), one human owner · token lasts 1 week', async () => {
    const sql = await openTestDb();
    const keys = await makeKeys();
    const r = await initAdmin(keys, ['--agent', 'user:fa-admin', '--org', 'org:fa', '--json']);
    expect(r.code).toBe(0);
    const out = lastJson(r.stdout);
    expect(out['registered_person']).toBe(true);
    expect(out['token']).toBeTruthy();
    const left = secondsLeft(out['expires_at']);
    expect(left).toBeGreaterThan(7 * 86_400 - 600);
    expect(left).toBeLessThanOrEqual(7 * 86_400 + 60);
    const a = await getAgent(sql, 'user:fa-admin');
    expect(a?.kind).toBe('human');
    expect(a?.org_id).toBe('org:fa');
    expect(capsOf(a?.execution_profile)).toEqual([...PERSON_CAPS].sort());
    expect(capsOf(a?.execution_profile)).not.toContain('admin:*');
    expect(await humanOwners(sql, 'org:fa')).toEqual(['user:fa-admin']);
  }, 60_000);

  test('the default token carries suspend · release · urgent convening and names reading and sending — token = operations authority + the whole capability source of a human', async () => {
    await openTestDb();
    const keys = await makeKeys();
    const r = await initAdmin(keys, ['--agent', 'user:fa-caps', '--org', 'org:fa-caps', '--json']);
    expect(r.code).toBe(0);
    const out = lastJson(r.stdout);
    // Named, not left to admin:* — what passes on to a connection or a token issued from this one is named caps only.
    expect([...(out['caps'] as string[])].sort()).toEqual(['admin:*', ...PERSON_CAPS].sort());
    // Do not look only at the printed list — check that the issued token carries them.
    const claims = JSON.parse(Buffer.from(String(out['token']).split('.')[1]!, 'base64url').toString()) as { caps?: string[] };
    expect(claims.caps).toEqual(expect.arrayContaining(['admin:*', 'messages:read', 'messages:send', 'memory:read', 'agent:suspend', 'agent:resume', 'meeting:convene']));
    await openTestDb();
    const c = await initAdmin(keys, ['--agent', 'user:fa-caps2', '--org', 'org:fa-caps2', '--caps', 'admin:*,okr:write', '--json']);
    expect(c.code).toBe(0);
    expect(lastJson(c.stdout)['caps']).toEqual(['admin:*', 'okr:write']);
  }, 60_000);

  test('--ttl overrides the default lifetime · the text output shows the expiry time', async () => {
    await openTestDb();
    const keys = await makeKeys();
    const j = await initAdmin(keys, ['--agent', 'user:fa-ttl', '--org', 'org:fa-ttl', '--ttl', '3600', '--json']);
    expect(j.code).toBe(0);
    const left = secondsLeft(lastJson(j.stdout)['expires_at']);
    expect(left).toBeGreaterThan(3600 - 600);
    expect(left).toBeLessThanOrEqual(3600 + 60);
    await openTestDb();
    const t = await initAdmin(keys, ['--agent', 'user:fa-text', '--org', 'org:fa-text']);
    expect(t.code).toBe(0);
    expect(t.stdout).toContain('registered as a person');
    expect(t.stdout).toMatch(/\(expires \d{4}-\d{2}-\d{2}T/);
  }, 60_000);

  test('an already registered id is left as is — kind and capability source are not overwritten, and it says so when the id is not a human', async () => {
    const sql = await openTestDb();
    const keys = await makeKeys();
    await registerAgent(sql, { agent_id: 'agent:fa-svc', kind: 'service', org_id: 'org:fa3', execution_profile: { caps: ['memory:read'] } });
    const s = await initAdmin(keys, ['--agent', 'agent:fa-svc', '--org', 'org:fa3', '--json']);
    expect(s.code).toBe(0);
    expect(lastJson(s.stdout)['registered_person']).toBe(false);
    expect(s.stderr).toContain('note: agent:fa-svc is already registered as service');
    const svc = await getAgent(sql, 'agent:fa-svc');
    expect(svc?.kind).toBe('service');
    expect(capsOf(svc?.execution_profile)).toEqual(['memory:read']);

    await registerAgent(sql, { agent_id: 'user:fa-h', kind: 'human', org_id: 'org:fa3', execution_profile: { caps: ['memory:read'] } });
    const h = await initAdmin(keys, ['--agent', 'user:fa-h', '--org', 'org:fa3', '--json']);
    expect(h.code).toBe(0);
    expect(lastJson(h.stdout)['registered_person']).toBe(false);
    expect(h.stderr).not.toContain('note:');
    const hum = await getAgent(sql, 'user:fa-h');
    expect(hum?.kind).toBe('human');
    expect(capsOf(hum?.execution_profile)).toEqual(['memory:read']);
  }, 60_000);

  test('registerAgent — re-registering without kind keeps a human a human · a new id is service · an explicit kind changes it', async () => {
    const sql = await openTestDb();
    await registerAgent(sql, { agent_id: 'user:fa-p', kind: 'human', org_id: 'org:fa4' });
    await registerAgent(sql, { agent_id: 'user:fa-p', display_name: 'Renamed', execution_profile: { caps: ['memory:read'] } });
    const p = await getAgent(sql, 'user:fa-p');
    expect(p?.kind).toBe('human');
    expect(p?.display_name).toBe('Renamed');
    await registerAgent(sql, { agent_id: 'agent:fa-new', org_id: 'org:fa4' });
    expect((await getAgent(sql, 'agent:fa-new'))?.kind).toBe('service');
    await registerAgent(sql, { agent_id: 'user:fa-p', kind: 'service' });
    expect((await getAgent(sql, 'user:fa-p'))?.kind).toBe('service');
  });

  test('POST /api/service-agents — re-registering with only the name and permissions changed does not reduce the human owners', async () => {
    const sql = await openTestDb();
    const ORG = 'org:fa5';
    await seedOrg(sql, ORG, ['user:fa5-admin', 'user:fa5-p']);
    const keys = await makeKeys();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, keys.publicKey);
    try {
      const adm = await mintToken(sql, keys, { sub: 'user:fa5-admin', org: ORG, caps: ['admin:read', 'admin:write'] });
      const post = async (body: unknown): Promise<{ status: number; json: { agent?: { kind?: string; display_name?: string } } }> => {
        const res = await fetch(base + '/api/service-agents', { method: 'POST', headers: { authorization: `Bearer ${adm}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: res.status, json: await res.json() as { agent?: { kind?: string; display_name?: string } } };
      };
      const first = await post({ agent_id: 'user:fa5-p', kind: 'human', execution_profile: { caps: ['memory:read'] } });
      expect(first.status).toBe(200);
      expect(await humanOwners(sql, ORG)).toEqual(['user:fa5-p']);
      const again = await post({ agent_id: 'user:fa5-p', display_name: 'Renamed', execution_profile: { caps: ['memory:read', 'messages:read'] } });
      expect(again.status).toBe(200);
      expect(again.json.agent?.kind).toBe('human');
      expect(again.json.agent?.display_name).toBe('Renamed');
      expect(await humanOwners(sql, ORG)).toEqual(['user:fa5-p']);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});
