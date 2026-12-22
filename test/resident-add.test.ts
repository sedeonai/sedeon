import { test, expect, describe, afterAll } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { registerAgent } from '../src/principals.ts';
import { residentAdd, residentAddInputError, formatResidentAdd, DEFAULT_RESIDENT_CAPS } from '../src/resident-add.ts';

const ROOT = join(import.meta.dir, '..');
const ORG = 'org:residentadd', OTHER = 'org:residentadd-other';
afterAll(async () => { await closeTestDb(); });

async function withServer(fn: (ctx: { sql: DB; api: string; tok: (caps: string[], org?: string) => Promise<string> }) => Promise<void>): Promise<void> {
  const sql = await openTestDb();
  const { generateTestKeyPair, issueToken, clearRevokedForTest } = await import('../src/auth.ts');
  const { startServer, clearConnectionsForTest } = await import('../src/server.ts');
  clearRevokedForTest(); clearConnectionsForTest();
  const { privateKey, publicKey } = await generateTestKeyPair();
  const port = 19100 + Math.floor(Math.random() * 300);
  const prevRequire = process.env['SEDEON_API_REQUIRE_TOKEN'];
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const handle = await startServer({ sql, publicKey, port });
  try {
    await ensureOrg(sql, ORG, ORG, 1_000);
    await ensureOrg(sql, OTHER, OTHER, 2_000);
    await addOrgMember(sql, ORG, 'agent:op', 'test');
    const tok = async (caps: string[], org = ORG) => (await issueToken(sql, { sub: 'agent:op', caps, org, privateKey, aud: 'rest' })).token;
    await fn({ sql, api: `http://localhost:${port}`, tok });
  } finally {
    await handle.stop();
    if (prevRequire === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = prevRequire;
  }
}

const agentRow = async (sql: DB, id: string) => (await sql<Array<{ kind: string; org_id: string | null; display_name: string | null; execution_profile: Record<string, unknown> | null; standing: boolean; backend: string | null }>>`
  SELECT kind, org_id, display_name, execution_profile, standing, backend FROM agents WHERE agent_id = ${id}`)[0];

describe('SA sedeon resident add', () => {
  test('new resident — registration · member · standing docker declaration · no token in the result', async () => {
    await withServer(async ({ sql, api, tok }) => {
      const token = await tok(['admin:write', 'admin:read']);
      const r = await residentAdd({ apiUrl: api, token, agent_id: 'agent:helper', system_prompt: 'You answer questions about the roadmap.', directory_role: 'Helper', purpose: 'answers roadmap questions' });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r).toMatchObject({ org: ORG, agent_id: 'agent:helper', created: true, standing: true });
      expect(r.steps.map((s) => `${s.step}:${s.status}`)).toEqual(['whoami:200', 'lookup:200', 'register:200', 'member:200', 'standing:200']);
      expect(JSON.stringify(r)).not.toContain(token);
      const row = await agentRow(sql, 'agent:helper');
      expect(row).toMatchObject({ kind: 'service', org_id: ORG, display_name: 'helper', standing: true, backend: 'docker' });
      expect(row!.execution_profile).toEqual({ harness: 'claude-cli', caps: [...DEFAULT_RESIDENT_CAPS], system_prompt: 'You answer questions about the roadmap.' });
      const [m] = await sql<Array<{ directory_role: string | null }>>`SELECT directory_role FROM org_members WHERE org_id = ${ORG} AND agent_id = 'agent:helper'`;
      expect(m?.directory_role).toBe('Helper');
      const text = formatResidentAdd(r);
      expect(text).toContain("✓ resident agent:helper added to organization 'org:residentadd'");
      expect(text).toContain('SEDEON_RESIDENT_RUNTIME_CREDENTIAL_ORGS');
      expect(text).not.toContain('roadmap');
    });
  });

  test('running again fixes only the given fields — capabilities and model stay', async () => {
    await withServer(async ({ sql, api, tok }) => {
      const token = await tok(['admin:write', 'admin:read']);
      const first = await residentAdd({ apiUrl: api, token, agent_id: 'agent:helper', system_prompt: 'v1', model: 'model-x', caps: ['memory:read', 'messages:read', 'messages:send'] });
      expect(first.ok).toBe(true);
      const again = await residentAdd({ apiUrl: api, token, agent_id: 'agent:helper', system_prompt: 'v2' });
      expect(again).toMatchObject({ ok: true, created: false });
      const row = await agentRow(sql, 'agent:helper');
      expect(row!.execution_profile).toEqual({ harness: 'claude-cli', caps: ['memory:read', 'messages:read', 'messages:send'], system_prompt: 'v2', model: 'model-x' });
      expect(row).toMatchObject({ standing: true, backend: 'docker', display_name: 'helper' });
      expect(Number((await sql`SELECT count(*)::int AS n FROM org_members WHERE agent_id = 'agent:helper'`)[0]!['n'])).toBe(1);
    });
  });

  test('a human or a non-resident worker with the same id is not overwritten', async () => {
    await withServer(async ({ sql, api, tok }) => {
      await registerAgent(sql, { agent_id: 'agent:alex', kind: 'human', org_id: ORG, created_by: 'op' });
      await registerAgent(sql, { agent_id: 'agent:explorer', kind: 'service', org_id: ORG, execution_profile: { tools: [] }, created_by: 'op' });
      const token = await tok(['admin:write', 'admin:read']);
      const h = await residentAdd({ apiUrl: api, token, agent_id: 'agent:alex' });
      expect(h).toMatchObject({ ok: false, exitCode: 2 });
      if (!h.ok) { expect(h.error).toContain('already exists'); expect(h.error).toContain('human'); expect(h.steps.map((s) => s.step)).toEqual(['whoami', 'lookup']); }
      const w = await residentAdd({ apiUrl: api, token, agent_id: 'agent:explorer' });
      expect(w).toMatchObject({ ok: false, exitCode: 2 });
      if (!w.ok) expect(w.error).toContain('not a resident');
      expect((await agentRow(sql, 'agent:alex'))!.kind).toBe('human');
      expect((await agentRow(sql, 'agent:explorer'))!.execution_profile).toEqual({ tools: [] });
    });
  });

  test('the server keeps the capability and organization boundaries — 403 without admin:write · 409 for an id of another organization', async () => {
    await withServer(async ({ sql, api, tok }) => {
      const ro = await residentAdd({ apiUrl: api, token: await tok(['admin:read']), agent_id: 'agent:helper' });
      expect(ro).toMatchObject({ ok: false, exitCode: 1 });
      if (!ro.ok) { expect(ro.error).toContain('(403)'); expect(ro.error).toContain('needs admin:write'); expect(ro.steps.map((s) => `${s.step}:${s.status}`)).toEqual(['whoami:200', 'lookup:200', 'register:403']); }
      expect(await agentRow(sql, 'agent:helper')).toBeUndefined();
      await registerAgent(sql, { agent_id: 'agent:theirs', kind: 'service', org_id: OTHER, execution_profile: { harness: 'claude-cli' }, created_by: 'op' });
      await sql`INSERT INTO org_members (org_id, agent_id, joined_at) VALUES (${OTHER}, 'agent:theirs', 1)`;
      const cross = await residentAdd({ apiUrl: api, token: await tok(['admin:write', 'admin:read']), agent_id: 'agent:theirs', system_prompt: 'mine now' });
      expect(cross).toMatchObject({ ok: false, exitCode: 1 });
      if (!cross.ok) expect(cross.error).toContain('(409)');
      expect((await agentRow(sql, 'agent:theirs'))).toMatchObject({ org_id: OTHER, execution_profile: { harness: 'claude-cli' } });
    });
  });

  test('inputs refused before reaching the server', async () => {
    expect(residentAddInputError({ agent_id: 'helper' })).toContain("agent:<name>");
    expect(residentAddInputError({ agent_id: 'agent:' })).toContain("agent:<name>");
    expect(residentAddInputError({ agent_id: 'agent:a b' })).toContain("agent:<name>");
    expect(residentAddInputError({ agent_id: 'agent:ok', key_ref: 'ANTHROPIC_API_KEY' })).toContain('vault reference');
    expect(residentAddInputError({ agent_id: 'agent:ok', key_ref: 'file:/run/key' })).toContain('vault reference');
    expect(residentAddInputError({ agent_id: 'agent:ok', key_ref: 'infisical:prod/agents/ok/KEY' })).toBeNull();
    expect(residentAddInputError({ agent_id: 'agent:ok', credential_kind: 'password' })).toContain('api_key or oauth');
    expect(residentAddInputError({ agent_id: 'agent:ok', caps: [] })).toContain('--caps');
    expect(residentAddInputError({ agent_id: 'agent:ok', caps: ['memory read'] })).toContain('--caps');
    expect(residentAddInputError({ agent_id: 'agent:ok', caps: ['memory:read', 'org:key:rotate', 'admin:*'] })).toBeNull();
    let called = 0;
    const r = await residentAdd({ apiUrl: 'http://x', token: 't', agent_id: 'helper' }, (async () => { called++; return new Response('{}'); }) as unknown as typeof fetch);
    expect(r).toMatchObject({ ok: false, exitCode: 2 });
    expect(called).toBe(0);
  });

  test('a token without an organization · no server · a mid-way failure says how far it got', async () => {
    const fake = (routes: Record<string, [number, unknown]>) => (async (url: string | URL | Request, init?: RequestInit) => {
      const key = `${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`;
      const [status, body] = routes[key] ?? [404, { error: 'not found' }];
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    const noOrg = await residentAdd({ apiUrl: 'http://h', token: 't', agent_id: 'agent:a' }, fake({ 'GET /api/me': [200, { sub: 'agent:op', org: null }] }));
    expect(noOrg).toMatchObject({ ok: false, exitCode: 2 });
    if (!noOrg.ok) expect(noOrg.error).toContain('no organization');
    const down = await residentAdd({ apiUrl: 'http://h', token: 't', agent_id: 'agent:a' }, (async () => { throw new Error('connect ECONNREFUSED'); }) as unknown as typeof fetch);
    expect(down).toMatchObject({ ok: false, exitCode: 1 });
    if (!down.ok) { expect(down.error).toContain('cannot reach the server'); expect(down.error).toContain('SEDEON_API_URL'); }
    const half = await residentAdd({ apiUrl: 'http://h', token: 't', agent_id: 'agent:a' }, fake({
      'GET /api/me': [200, { sub: 'agent:op', org: 'org:x' }], 'GET /api/service-agents': [200, { rows: [] }],
      'POST /api/service-agents': [200, { ok: true }], 'POST /api/orgs/org%3Ax/members': [200, { ok: true }],
      'POST /api/service-agents/agent%3Aa/standing': [500, { error: 'boom' }],
    }));
    expect(half).toMatchObject({ ok: false, exitCode: 1 });
    if (!half.ok) { expect(half.error).toContain('declaring the resident standing failed (500): boom'); expect(half.error).toContain('already done: register, member'); }
  });

  test('the real entry point — does not open the DB · exits 2 without a token', async () => {
    await withServer(async ({ sql, api, tok }) => {
      const home = mkdtempSync(join(tmpdir(), 'resident-add-home-'));
      const promptFile = join(home, 'prompt.md');
      writeFileSync(promptFile, 'You keep the release notes.');
      const base = { PATH: process.env['PATH'] ?? '', HOME: home, SEDEON_API_URL: api, SEDEON_DATABASE_URL: 'postgres://nobody@127.0.0.1:1/nowhere' };
      const token = await tok(['admin:write', 'admin:read']);
      // start it asynchronously — the server is inside this process, so spawnSync would wait for the CLI with the server stopped.
      const run = async (args: string[], env: Record<string, string>) => {
        const p = Bun.spawn(['bun', 'src/cli.ts', 'resident', 'add', ...args], { cwd: ROOT, env, stdout: 'pipe', stderr: 'pipe' });
        const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
        return { exitCode: await p.exited, stdout, stderr };
      };
      const ok = await run(['agent:notes', '--prompt-file', promptFile, '--role', 'Notes', '--json'], { ...base, SEDEON_AGENT_TOKEN: token });
      expect(ok.stderr).toBe('');
      expect(ok.exitCode).toBe(0);
      const out = JSON.parse(ok.stdout.trim()) as { ok: boolean; created: boolean; profile: Record<string, unknown> };
      expect(out).toMatchObject({ ok: true, created: true });
      expect(out.profile['system_prompt']).toBe('(27 characters)');
      expect(ok.stdout).not.toContain(token);
      expect((await agentRow(sql, 'agent:notes'))).toMatchObject({ standing: true, backend: 'docker', execution_profile: { system_prompt: 'You keep the release notes.' } });
      const none = await run(['agent:notes2'], base);
      expect(none.exitCode).toBe(2);
      expect(none.stderr).toContain('no token');
      const bad = await run(['notes3'], { ...base, SEDEON_AGENT_TOKEN: token });
      expect(bad.exitCode).toBe(2);
      expect(bad.stderr).toContain('agent:<name>');
    });
  }, 120_000);
});
