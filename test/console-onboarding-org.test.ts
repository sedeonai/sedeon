// There is no screen regression test — this pins the REST order and fields the screen expects.
import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { registerAgent } from '../src/principals.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { startServer } from '../src/server.ts';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url).pathname, 'utf8');
afterAll(async () => { await closeTestDb(); });

const ORG = 'org:onboard';
const ADMIN = 'user:onboard-admin';
const PERSON_CAPS = ['messages:read', 'messages:send', 'memory:read'];

type Call = (method: string, path: string, body?: unknown, token?: string) => Promise<{ status: number; body: Record<string, unknown> }>;

async function withServer(fn: (ctx: { sql: DB; call: Call; privateKey: CryptoKey | Uint8Array }) => Promise<void>): Promise<void> {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  await registerAgent(sql, { agent_id: ADMIN, org_id: ORG, kind: 'human' });
  await addOrgMember(sql, ORG, ADMIN, 'test');   // same as init-admin — the admin is a member of its own org
  const { privateKey, privatePem, publicPem } = await generateTestKeyPair();
  const prev = { priv: process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'], pub: process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'], req: process.env['SEDEON_API_REQUIRE_TOKEN'] };
  process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] = privatePem;
  process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] = publicPem;
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const port = 23100 + Math.floor(Math.random() * 1500);
  const handle = await startServer({ sql, port, kek: null });
  try {
    const admin = (await issueToken(sql, { sub: ADMIN, caps: ['admin:read', 'admin:write'], org: ORG, privateKey, aud: 'rest' })).token;
    const call: Call = async (method, path, body, token = admin) => {
      const r = await fetch(`http://localhost:${port}${path}`, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await r.text();
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { parsed = { raw: text }; }
      return { status: r.status, body: parsed };
    };
    await fn({ sql, call, privateKey });
  } finally {
    await handle.stop();
    for (const [k, v] of [['SEDEON_AUTH_PRIVATE_KEY_PEM', prev.priv], ['SEDEON_AUTH_PUBLIC_KEY_PEM', prev.pub], ['SEDEON_API_REQUIRE_TOKEN', prev.req]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

async function grantAndDeclare(call: Call, agent_id: string): Promise<void> {
  // The wizard names only the agent: the server keeps the grant under the organization in the token.
  const grant = await call('POST', '/api/grants/uag', { agent_id });
  expect(grant.status).toBe(200);
  expect(grant.body['user_id']).toBe(ORG);
  const list = await call('GET', '/api/service-agents');
  expect(list.status).toBe(200);
  const reg = await call('POST', '/api/service-agents', { agent_id, kind: 'human', execution_profile: { caps: PERSON_CAPS } });
  expect(reg.status).toBe(200);
}

// The cap strings of the list that starts at `start` in a source file.
const capLiterals = (src: string, start: string): string[] => {
  const i = src.indexOf(start);
  if (i < 0) throw new Error(`not found: ${start}`);
  return [...src.slice(i + start.length, src.indexOf(']', i + start.length)).matchAll(/'([a-z]+:[a-z*]+)'/g)].map(m => m[1]!);
};

const controlFailures = async (sql: DB): Promise<number> =>
  (await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM audit_log WHERE op = 'CONTROL_FAILURE' AND target_id = ${ADMIN}`)[0]!.n;

describe('admin console — registration and issuance path of an organization admin', () => {
  test('the wizard order (grant → source → member → org issuance) works, and the issued token is usable in that org', async () => {
    await withServer(async ({ sql, call }) => {
      const me = await call('GET', '/api/me');
      expect(me.status).toBe(200);
      expect(me.body['org']).toBe(ORG);

      await grantAndDeclare(call, 'alice');
      const join = await call('POST', `/api/orgs/${encodeURIComponent(ORG)}/members`, { agent_id: 'alice' });
      expect(join.status).toBe(200);
      const mint = await call('POST', '/api/tokens', { sub: 'alice', caps: PERSON_CAPS, ttl_sec: 86400, org: ORG });
      expect(mint.status).toBe(200);
      expect(mint.body['org']).toBe(ORG);
      expect(mint.body['caps']).toEqual(PERSON_CAPS);

      const hers = await call('GET', '/api/me', undefined, mint.body['token'] as string);
      expect(hers.status).toBe(200);
      expect(hers.body).toMatchObject({ sub: 'alice', org: ORG });

      expect((await call('POST', `/api/orgs/${encodeURIComponent(ORG)}/members`, { agent_id: 'alice' })).status).toBe(200);
      const members = await call('GET', `/api/orgs/${encodeURIComponent(ORG)}/members`);
      expect((members.body['rows'] as Array<{ agent_id: string }>).filter((r) => r.agent_id === 'alice')).toHaveLength(1);

      expect(await controlFailures(sql)).toBe(0);
    });
  });

  test('negative — sending without an org gives 403 (org boundary; recorded as a control failure), sending an org without adding the member gives 409', async () => {
    await withServer(async ({ sql, call }) => {
      await grantAndDeclare(call, 'bob');
      const before = await controlFailures(sql);
      const noOrg = await call('POST', '/api/tokens', { sub: 'bob', caps: PERSON_CAPS, ttl_sec: 86400 });
      expect(noOrg.status).toBe(403);
      expect(String(noOrg.body['error'])).toContain('organization boundary');
      expect(await controlFailures(sql)).toBe(before + 1);

      await grantAndDeclare(call, 'carol');
      const notMember = await call('POST', '/api/tokens', { sub: 'carol', caps: PERSON_CAPS, ttl_sec: 86400, org: ORG });
      expect(notMember.status).toBe(409);
      expect(String(notMember.body['error'])).toContain(`'carol' is not a member of org '${ORG}'`);
    });
  });

  test('OB-5: the CEO role — the first admin (init-admin caps) issues every CEO cap through the wizard calls', async () => {
    await withServer(async ({ sql, call, privateKey }) => {
      const firstAdmin = (await issueToken(sql, {
        sub: ADMIN, caps: capLiterals(read('src/cli.ts'), 'const FIRST_ADMIN_DEFAULT_CAPS = ['), org: ORG, privateKey, aud: 'rest',
      })).token;
      const ceo = capLiterals(read('web/src/components/OnboardingWizard.tsx'), 'CEO: [');
      expect(ceo).toEqual(expect.arrayContaining(['canon:revoke', 'task:cancel', 'agent:suspend', 'agent:resume']));
      const caps = [...new Set([...PERSON_CAPS, ...ceo])];   // effectiveCaps: the caps picked plus the role's
      expect((await call('POST', '/api/grants/uag', { agent_id: 'dana' }, firstAdmin)).status).toBe(200);
      expect((await call('POST', '/api/service-agents', { agent_id: 'dana', kind: 'human', execution_profile: { caps } }, firstAdmin)).status).toBe(200);
      expect((await call('POST', `/api/orgs/${encodeURIComponent(ORG)}/members`, { agent_id: 'dana' }, firstAdmin)).status).toBe(200);
      const mint = await call('POST', '/api/tokens', { sub: 'dana', caps, ttl_sec: 86400, org: ORG }, firstAdmin);
      expect(mint.status).toBe(200);
      expect(mint.body['caps']).toEqual(caps);
      expect(await controlFailures(sql)).toBe(0);
    });
  });

  test('OB-6: the CEO role — an admin without agent:suspend and agent:resume is refused at the cap source, and nothing is minted', async () => {
    await withServer(async ({ sql, call }) => {
      // The wizard reads the caller's caps from /api/me to warn before writing anything.
      const me = await call('GET', '/api/me');
      expect(me.status).toBe(200);
      expect(me.body['caps']).toEqual(['admin:read', 'admin:write']);
      const ceo = capLiterals(read('web/src/components/OnboardingWizard.tsx'), 'CEO: [');
      const caps = [...new Set([...PERSON_CAPS, ...ceo])];
      const before = await controlFailures(sql);
      expect((await call('POST', '/api/grants/uag', { agent_id: 'erin' })).status).toBe(200);
      const declare = await call('POST', '/api/service-agents', { agent_id: 'erin', kind: 'human', execution_profile: { caps } });
      expect(declare.status).toBe(403);
      expect(String(declare.body['error'])).toContain('cannot add agent:resume, agent:suspend');
      expect(await controlFailures(sql)).toBe(before + 1);
      const [row] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM agents WHERE agent_id = 'erin'`;
      expect(row!.n).toBe(0);
      const mint = await call('POST', '/api/tokens', { sub: 'erin', caps, ttl_sec: 86400, org: ORG });
      expect(mint.status).not.toBe(200);
    });
  });

  test('screen source — the wizard declares a source → adds a member → issues with the org, and the token screen sends its own org', () => {
    const w = read('web/src/components/OnboardingWizard.tsx');
    const declare = w.indexOf('await declareCapSource(');
    const join = w.indexOf('/members`', declare);
    const mint = w.indexOf("'/api/tokens'", declare);
    expect(declare).toBeGreaterThan(0);
    expect(join).toBeGreaterThan(declare);
    expect(mint).toBeGreaterThan(join);
    expect(w.slice(mint, mint + 300)).toContain('...(org ? { org } : {})');
    expect(w).toContain("const org = me?.org ?? null;");

    const t = read('web/src/pages/Tokens.tsx');
    expect(t).toContain("body: myOrg ? { ...body, org: myOrg } : body");
    expect(t).toContain("const myOrg = me?.org ?? null;");
  });

  test('screen source — the next-step commands name the agent just created and its caps, not an example id', () => {
    const w = read('web/src/components/OnboardingWizard.tsx');
    const commands = w.split('\n').filter((l) => /cliLine\(cli, /.test(l));
    expect(commands.some((l) => l.includes('token issue --sub ${created.agentId}') && l.includes("${created.caps.join(',')}"))).toBe(true);
    expect(commands.some((l) => l.includes('revoke-grant --org ${org ?? \'<org>\'} --agent ${created.agentId}'))).toBe(true);
    for (const l of commands) expect(l).not.toMatch(/(ext|agent):(audit-q4|pat)\b/);
    expect(w).toContain('typeMeta.nextSteps(cli, org, { agentId: agent_id, caps: effectiveCaps(state.caps, state.govRole), ttlSec: state.ttl_sec })');
  });
});
