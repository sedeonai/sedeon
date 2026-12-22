// The suite default has the organization-claim requirement off (test/_env.ts) — this file turns it on.
import { test, expect, describe, afterAll, afterEach } from 'bun:test';
import { join } from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { generateTestKeyPair } from '../src/auth.ts';
import { startServer } from '../src/server.ts';
import { linkIdentity } from '../src/oidc.ts';
import { isOrgMember } from '../src/perms.ts';
import { registerAgent } from '../src/principals.ts';
import { superviseStandingAgents, createProcessBackend, registerBackend, unregisterBackend } from '../src/execution-backend.ts';
import { seedOrg, startTestServer, makeKeys, mintToken } from './adversarial/_helpers.ts';

const ROOT = join(import.meta.dir, '..');
type KP = Awaited<ReturnType<typeof generateTestKeyPair>>;
/** Runs the real entry point (CLI) as a child process — the suite's off setting is not inherited; it is passed only when given through extra. */
const cli = (args: string[], kp: KP, extra: Record<string, string> = {}) => {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), SEDEON_AUTH_PRIVATE_KEY_PEM: kp.privatePem, SEDEON_AUTH_PUBLIC_KEY_PEM: kp.publicPem };
  delete env['SEDEON_REQUIRE_ORG_CLAIM'];
  const p = Bun.spawnSync(['bun', 'run', 'src/cli.ts', ...args], { cwd: ROOT, env: { ...env, ...extra }, stdout: 'pipe', stderr: 'pipe' });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};
const lastJson = <T>(out: string): T => JSON.parse(out.trim().split('\n').pop()!) as T;
const claimsOf = (tok: string) => JSON.parse(Buffer.from(tok.split('.')[1]!, 'base64url').toString()) as { sub: string; org?: string };

const ORG = 'org:claim';
const KEPT = ['SEDEON_REQUIRE_ORG_CLAIM', 'SEDEON_AUTH_PRIVATE_KEY_PEM', 'SEDEON_AUTH_PUBLIC_KEY_PEM'] as const;
const prev = Object.fromEntries(KEPT.map((k) => [k, process.env[k]]));
afterEach(() => { for (const k of KEPT) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; } });
afterAll(async () => { await closeTestDb(); });

async function setup(mode: 'on' | 'off' | 'unset') {
  if (mode === 'unset') delete process.env['SEDEON_REQUIRE_ORG_CLAIM']; else process.env['SEDEON_REQUIRE_ORG_CLAIM'] = mode;
  const sql = await openTestDb();
  await seedOrg(sql, ORG, ['agent:a']);
  const keys = await makeKeys();
  const s = await startTestServer(sql, keys.publicKey);
  const withOrg = await mintToken(sql, keys, { sub: 'agent:a', caps: ['memory:read'], org: ORG });
  const noOrg = await mintToken(sql, keys, { sub: 'agent:a', caps: ['memory:read'] });
  return { s, withOrg, noOrg };
}
const me = async (base: string, tok: string) => fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${tok}` } });

describe('organization claim required', () => {
  test('when on, REST refuses a token without an organization claim · a token with one passes', async () => {
    const { s, withOrg, noOrg } = await setup('on');
    try {
      const bad = await me(s.base, noOrg);
      expect(bad.status).toBe(401);
      expect(String((await bad.json() as { error?: string }).error)).toContain('no_org_claim');
      expect((await me(s.base, withOrg)).status).toBe(200);
    } finally { s.handle.server.stop(true); }
  });

  test('when on, WebSocket refuses the same way', async () => {
    const { s, noOrg } = await setup('on');
    try {
      const r = await fetch(`${s.base}/ws`, { headers: { authorization: `Bearer ${noOrg}`, upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' } });
      expect(r.status).toBe(401);
      expect(await r.text()).toContain('no_org_claim');
    } finally { s.handle.server.stop(true); }
  });

  test('when off, tokens pass as before (operator diagnostic)', async () => {
    const { s, noOrg } = await setup('off');
    try { expect((await me(s.base, noOrg)).status).toBe(200); } finally { s.handle.server.stop(true); }
  });

  test('when the env var is unset, it is on (the product default)', async () => {
    const { s, noOrg } = await setup('unset');
    try { expect((await me(s.base, noOrg)).status).toBe(401); } finally { s.handle.server.stop(true); }
  });

  test('first admin (init-admin) — creates the organization and becomes a member, the token carries that organization · a server with the requirement on accepts it', async () => {
    const sql = await openTestDb();
    const kp = await generateTestKeyPair();
    const r = cli(['init-admin', '--agent', 'user:first', '--user', 'org:first', '--json'], kp);
    expect(r.code).toBe(0);
    const out = lastJson<{ token: string; org_id: string }>(r.out);
    expect(out.org_id).toBe('org:first');
    expect(claimsOf(out.token).org).toBe('org:first');
    expect(await isOrgMember(sql, 'user:first', 'org:first')).toBe(true);
    delete process.env['SEDEON_REQUIRE_ORG_CLAIM'];
    const s = await startTestServer(sql, kp.publicKey);
    try { expect((await me(s.base, out.token)).status).toBe(200); } finally { s.handle.server.stop(true); }
  });

  test('CLI issuance — without --org the token carries the principal\'s organization · stops if it cannot be determined, for direct MCP too · with the diagnostic off, works as before', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, ORG, ['agent:a']);
    const kp = await generateTestKeyPair();
    const ok = cli(['token', 'issue', '--sub', 'agent:a', '--caps', 'memory:read', '--json'], kp);
    expect(ok.code).toBe(0);
    expect(claimsOf(lastJson<{ token: string }>(ok.out).token).org).toBe(ORG);
    const none = cli(['token', 'issue', '--sub', 'agent:nobody', '--caps', 'memory:read', '--json'], kp);
    expect(none.code).toBe(2);
    expect(none.err).toContain('belongs to no single organization');
    const diag = cli(['token', 'issue', '--sub', 'agent:nobody', '--caps', 'memory:read', '--json'], kp, { SEDEON_REQUIRE_ORG_CLAIM: 'off' });
    expect(diag.code).toBe(0);
    expect(claimsOf(lastJson<{ token: string }>(diag.out).token).org).toBeUndefined();
    // Direct MCP keeps memories under the token's organization as well, so a direct-MCP token without one is not issued either.
    const mcpOnly = cli(['token', 'issue', '--sub', 'mcp-local', '--caps', 'memory:read', '--aud', 'mcp', '--json'], kp);
    expect(mcpOnly.code).toBe(2);
    expect(mcpOnly.err).toContain('belongs to no single organization');
  });

  test('Google login — a principal added to an organization after linking also carries it · without an organization, 403 with the reason', async () => {
    delete process.env['SEDEON_REQUIRE_ORG_CLAIM'];
    const sql = await openTestDb();
    const kp = await generateTestKeyPair();
    process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] = kp.privatePem;
    process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] = kp.publicPem;
    const handle = await startServer({ sql, port: 0, googleVerifier: async () => ({ email: 'lone@x.test', email_verified: true, sub: 'g-lone', hd: 'x.test' }) });
    const base = `http://localhost:${handle.server.port}`;
    const login = () => fetch(`${base}/api/auth/google`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id_token: 'fake' }) });
    try {
      await linkIdentity(sql, 'lone@x.test', 'user:lone', ['memory:read'], Date.now());
      const r1 = await login();
      expect(r1.status).toBe(403);
      expect((await r1.json() as { error: string }).error).toContain('belongs to no organization');
      await seedOrg(sql, ORG, ['user:lone']);                                                       // Added to the organization after linking — the organization on the identity row is empty.
      const r2 = await login();
      expect(r2.status).toBe(200);
      const { token } = await r2.json() as { token: string };
      expect(claimsOf(token).org).toBe(ORG);
      expect((await me(base, token)).status).toBe(200);
    } finally { await handle.stop(); }
  });

  test('supervision — a principal without an organization is not started and the reason is recorded · with the diagnostic off, it is started', async () => {
    delete process.env['SEDEON_REQUIRE_ORG_CLAIM'];
    const sql = await openTestDb();
    await registerAgent(sql, { agent_id: 'agent:orgless', kind: 'service', execution_profile: { tools: [] }, created_by: 'op' });
    await sql`UPDATE agents SET standing = TRUE, backend = 'process' WHERE agent_id = 'agent:orgless'`;
    let spawned = 0;
    registerBackend(createProcessBackend(() => { spawned++; return { pid: 1, kill: () => {}, alive: () => true }; }));
    try {
      const r = await superviseStandingAgents(sql, {});
      expect(r.failed.find((f) => f.agent_id === 'agent:orgless')?.error).toContain('belongs to no organization');
      expect(spawned).toBe(0);
      process.env['SEDEON_REQUIRE_ORG_CLAIM'] = 'off';
      expect((await superviseStandingAgents(sql, {})).started).toContain('agent:orgless');
    } finally { unregisterBackend('process'); }
  });
});
