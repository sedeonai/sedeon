import { wsProtocols } from './_ws.ts';
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { generateTestKeyPair, issueToken, verifyToken, maxTokenTtlSec, maxHumanTokenTtlSec } from '../src/auth.ts';
import { registerAgent } from '../src/principals.ts';
import {
  createProcessBackend, registerBackend, unregisterBackend, superviseStandingAgents, setAgentStanding, WORKER_TOKEN_ROTATE_MARGIN_MS,
  type StandingAgent,
} from '../src/execution-backend.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { startServer } from '../src/server.ts';

afterAll(async () => { await closeTestDb(); });

const ORG = 'org:ct';
const DAY = 86_400;
async function fresh(): Promise<DB> {
  const sql = await openTestDb();
  await ensureOrg(sql, ORG, ORG);
  for (const a of ['agent:a', 'agent:admin']) await addOrgMember(sql, ORG, a);
  return sql;
}
const bearer = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });
const payloadOf = (token: string): Record<string, unknown> => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'));
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const prev = Object.keys(vars).map(k => [k, process.env[k]] as const);
  Object.assign(process.env, vars);
  try { return await fn(); } finally { for (const [k, v] of prev) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

async function withKeyedServer<T>(sql: DB, pem: { privatePem: string; publicPem: string }, fn: (base: string, port: number) => Promise<T>): Promise<T> {
  const keys = ['SEDEON_AUTH_PRIVATE_KEY_PEM', 'SEDEON_AUTH_PUBLIC_KEY_PEM', 'SEDEON_API_REQUIRE_TOKEN'] as const;
  const prev = keys.map(k => process.env[k]);
  process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] = pem.privatePem;
  process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'] = pem.publicPem;
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const port = 23000 + Math.floor(Math.random() * 2000);
  const handle = await startServer({ sql, port, kek: null });
  try { return await fn(`http://localhost:${port}`, port); } finally {
    await handle.stop();
    keys.forEach((k, i) => { if (prev[i] === undefined) delete process.env[k]; else process.env[k] = prev[i]; });
  }
}

describe('maximum lifetime', () => {
  test('a request over 90 days is cut to 90 days — recorded in the response and audit, unchanged if not over, configurable by environment', async () => {
    const sql = await fresh();
    const { privateKey } = await generateTestKeyPair();
    expect(maxTokenTtlSec({})).toBe(90 * DAY);
    const long = await issueToken(sql, { sub: 'agent:a', caps: [], privateKey, ttl_sec: 365 * DAY });
    const p = payloadOf(long.token);
    expect(Number(p['exp']) - Number(p['iat'])).toBe(90 * DAY);
    expect(long.clamped_from).toBe(365 * DAY);
    const [a] = await sql<Array<{ meta_json: { ttl_clamped_from?: number } }>>`SELECT meta_json FROM audit_log WHERE op = 'TOKEN_ISSUED' AND target_id = ${long.jti}`;
    expect(a!.meta_json.ttl_clamped_from).toBe(365 * DAY);
    const week = await issueToken(sql, { sub: 'agent:a', caps: [], privateKey, ttl_sec: 7 * DAY });
    expect(week.clamped_from).toBeUndefined();
    const prev = process.env['SEDEON_TOKEN_MAX_TTL_SEC'];
    process.env['SEDEON_TOKEN_MAX_TTL_SEC'] = '3600';
    try {
      const short = await issueToken(sql, { sub: 'agent:a', caps: [], privateKey, ttl_sec: 7200 });
      expect(Number(payloadOf(short.token)['exp']) - Number(payloadOf(short.token)['iat'])).toBe(3600);
    } finally { if (prev === undefined) delete process.env['SEDEON_TOKEN_MAX_TTL_SEC']; else process.env['SEDEON_TOKEN_MAX_TTL_SEC'] = prev; }
  });

  test('member issuance (REST) is shortened by the same function — the response exp is the real value and reports that it was shortened', async () => {
    const sql = await fresh();
    const pem = await generateTestKeyPair();
    await registerAgent(sql, { agent_id: 'agent:a', org_id: ORG, execution_profile: { caps: ['memory:read'] } });
    const issuer = await issueToken(sql, { sub: 'agent:admin', caps: ['token:write'], privateKey: pem.privateKey, org: ORG });
    await withKeyedServer(sql, pem, async (base) => {
      const r = await fetch(`${base}/api/tokens`, { method: 'POST', headers: bearer(issuer.token),
        body: JSON.stringify({ sub: 'agent:a', caps: ['memory:read'], ttl_sec: 400 * DAY, org: ORG }) });
      expect(r.status).toBe(200);
      const body = await r.json() as { token: string; exp: number; ttl_clamped_from?: number };
      expect(body.ttl_clamped_from).toBe(400 * DAY);
      expect(Number(payloadOf(body.token)['exp'])).toBe(body.exp);
    });
  });

  test('a human (kind human) token is capped at 7 days — services and unregistered subjects are unchanged, configurable by environment, and a shorter global cap wins', async () => {
    const sql = await fresh();
    const { privateKey } = await generateTestKeyPair();
    expect(maxHumanTokenTtlSec({})).toBe(7 * DAY);
    await registerAgent(sql, { agent_id: 'user:p', kind: 'human', org_id: ORG });
    await registerAgent(sql, { agent_id: 'agent:s', kind: 'service', org_id: ORG });
    const life = (t: { token: string }): number => Number(payloadOf(t.token)['exp']) - Number(payloadOf(t.token)['iat']);
    const issue = (sub: string, ttl_sec: number) => issueToken(sql, { sub, caps: [], privateKey, ttl_sec });

    const person = await issue('user:p', 30 * DAY);
    expect(life(person)).toBe(7 * DAY);
    expect(person.clamped_from).toBe(30 * DAY);
    const [a] = await sql<Array<{ meta_json: { ttl_clamped_from?: number } }>>`SELECT meta_json FROM audit_log WHERE op = 'TOKEN_ISSUED' AND target_id = ${person.jti}`;
    expect(a!.meta_json.ttl_clamped_from).toBe(30 * DAY);
    expect((await issue('user:p', 7 * DAY)).clamped_from).toBeUndefined();
    for (const sub of ['agent:s', 'agent:nobody']) {
      const t = await issue(sub, 30 * DAY);
      expect(`${sub} ${life(t)} ${t.clamped_from ?? '-'}`).toBe(`${sub} ${30 * DAY} -`);
    }

    await withEnv({ SEDEON_HUMAN_TOKEN_MAX_TTL_SEC: '3600' }, async () => {
      expect(life(await issue('user:p', 7200))).toBe(3600);
      expect(life(await issue('agent:s', 7200))).toBe(7200);
    });
    await withEnv({ SEDEON_HUMAN_TOKEN_MAX_TTL_SEC: String(30 * DAY), SEDEON_TOKEN_MAX_TTL_SEC: String(DAY) }, async () => {
      expect(life(await issue('user:p', 30 * DAY))).toBe(DAY);
    });
  });

  test('the supervisor replaces a worker token before it expires — restarts with a new token when expiry is within the margin, leaves it alone when far', async () => {
    const sql = await fresh();
    const spawned: string[] = [];
    const live = new Map<string, { dead: boolean }>();
    const be = createProcessBackend((a: StandingAgent) => {
      spawned.push(a.agent_id);
      const st = { dead: false }; live.set(a.agent_id, st);
      return { pid: 1, kill: () => { st.dead = true; }, alive: () => !st.dead };
    });
    registerBackend(be);
    try {
      await registerAgent(sql, { agent_id: 'agent:w', kind: 'service', org_id: ORG, execution_profile: { caps: ['memory:read'] } });
      await setAgentStanding(sql, { agent_id: 'agent:w', standing: true, actor: 'op' });
      const t = now();
      let exp = t + 23 * 3_600_000;
      const tokenExpiresAt = (id: string) => (id === 'agent:w' ? exp : undefined);
      expect((await superviseStandingAgents(sql, { org_id: ORG, tokenExpiresAt, t })).started).toEqual(['agent:w']);
      const far = await superviseStandingAgents(sql, { org_id: ORG, tokenExpiresAt, t });
      expect(far.rotated).toEqual([]);
      exp = t + WORKER_TOKEN_ROTATE_MARGIN_MS - 1;
      const near = await superviseStandingAgents(sql, { org_id: ORG, tokenExpiresAt, t });
      expect(near.rotated).toEqual(['agent:w']);
      expect(spawned).toEqual(['agent:w', 'agent:w']);
      expect(near.started).toEqual([]);
    } finally { unregisterBackend('process'); }
  });
});

describe('C0-11 audience', () => {
  test('the server accepts only rest — an mcp token gets 401 (wrong_audience); rest, both, and old tokens without an audience pass', async () => {
    const sql = await fresh();
    const pem = await generateTestKeyPair();
    const tok = (aud?: 'rest' | 'mcp' | Array<'rest' | 'mcp'>) =>
      issueToken(sql, { sub: 'agent:a', caps: ['memory:read'], privateKey: pem.privateKey, org: ORG, ...(aud ? { aud } : {}) });
    const mcp = await tok('mcp'), rest = await tok('rest'), both = await tok(['rest', 'mcp']), legacy = await tok();
    expect(payloadOf(legacy.token)['aud']).toBeUndefined();
    await withKeyedServer(sql, pem, async (base, port) => {
      const me = (t: string) => fetch(`${base}/api/me`, { headers: bearer(t) });
      const r = await me(mcp.token);
      expect(r.status).toBe(401);
      expect(await r.text()).toContain('wrong_audience');
      for (const t of [rest, both, legacy]) expect((await me(t.token)).status).toBe(200);
      const ws = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(mcp.token));
      const closed = await new Promise<string>((res) => { ws.onopen = () => res('open'); ws.onerror = () => res('error'); ws.onclose = () => res('closed'); });
      expect(closed).not.toBe('open');
    });
  });

  test('a resident\'s direct MCP accepts only mcp — a rest token is refused; mcp and old tokens pass', async () => {
    const sql = await fresh();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const tok = async (aud?: 'rest' | 'mcp') => (await issueToken(sql, { sub: 'agent:a', caps: ['memory:read'], privateKey, org: ORG, ...(aud ? { aud } : {}) })).token;
    await expect(buildMcpServer({ sql, apiToken: await tok('rest'), userId: ORG, publicKey })).rejects.toThrow(/wrong_audience/);
    for (const t of [await tok('mcp'), await tok()]) {
      const server = await buildMcpServer({ sql, apiToken: t, userId: ORG, publicKey });
      expect(server).toBeTruthy();
    }
  });

  test('member issuance (REST) defaults to rest — mcp can be chosen, an unknown value gives 400', async () => {
    const sql = await fresh();
    const pem = await generateTestKeyPair();
    await registerAgent(sql, { agent_id: 'agent:a', org_id: ORG, execution_profile: { caps: ['memory:read'] } });
    const issuer = await issueToken(sql, { sub: 'agent:admin', caps: ['token:write'], privateKey: pem.privateKey, org: ORG });
    await withKeyedServer(sql, pem, async (base) => {
      const mint = (extra: Record<string, unknown>) => fetch(`${base}/api/tokens`, { method: 'POST', headers: bearer(issuer.token),
        body: JSON.stringify({ sub: 'agent:a', caps: ['memory:read'], ttl_sec: 600, org: ORG, ...extra }) });
      const d = await (await mint({})).json() as { token: string; aud: string[] };
      expect(payloadOf(d.token)['aud']).toEqual(['rest']);
      const m = await (await mint({ aud: 'mcp' })).json() as { token: string };
      expect(payloadOf(m.token)['aud']).toEqual(['mcp']);
      expect((await mint({ aud: 'ws' })).status).toBe(400);
    });
  });

  test('a verification with no stated recipient (CLI) does not look at the audience, and no token is issued for an unknown audience', async () => {
    const sql = await fresh();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const m = await issueToken(sql, { sub: 'agent:a', caps: [], privateKey, aud: 'mcp' });
    expect((await verifyToken(sql, m.token, { publicKey })).ok).toBe(true);
    expect(await verifyToken(sql, m.token, { publicKey, expectedAud: 'rest' })).toMatchObject({ ok: false, reason: 'wrong_audience' });
    await expect(issueToken(sql, { sub: 'agent:a', caps: [], privateKey, aud: 'ws' as never })).rejects.toThrow(/aud must be/);
  });
});
