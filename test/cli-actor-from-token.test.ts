// The CLI actor comes from the token — if a value claimed with --actor landed in the provenance field, the audited party would be writing the subject of the record.
// A string check cannot catch other paths, so pass an --actor that conflicts with the token and look at what landed in the record.
import { test, expect, describe, beforeEach, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { openTestDb, closeTestDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';

let sql: DB;
let keys: { priv: string; pub: string; privateKey: CryptoKey | Uint8Array };

// The subprocess CLI must use the same DB as the test process — if hard-coded, in a suite run against another test DB only the CLI would attach to a different DB.
const TEST_DB = process.env['SEDEON_DATABASE_URL']!;

beforeEach(async () => {
  sql = await openTestDb();
  const kp = await generateTestKeyPair();
  keys = { priv: kp.privatePem, pub: kp.publicPem, privateKey: kp.privateKey };
});
afterAll(async () => { await closeTestDb(); });

function runCli(args: string[], env: Record<string, string> = {}): { code: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync({
    cmd: ['bun', 'run', 'src/cli.ts', ...args],
    cwd: new URL('../', import.meta.url).pathname,
    env: { ...process.env, SEDEON_DATABASE_URL: TEST_DB,
      SEDEON_AUTH_PRIVATE_KEY_PEM: keys.priv, SEDEON_AUTH_PUBLIC_KEY_PEM: keys.pub, ...env },
  });
  return {
    code: proc.exitCode ?? -1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

async function mint(sub: string, caps: string[], org: string): Promise<string> {
  const r = await issueToken(sql, { sub, caps, org, ttl_sec: 600, privateKey: keys.privateKey });
  return r.token;
}

describe('CLI actor = token principal', () => {
  test('without a token, commands that record an action are refused', () => {
    // If a fallback (`--actor` · `'system:cli'`) were left, this command would succeed.
    const r = runCli(['canon', 'adopt', 'M0NOSUCHBELIEF'],
      // Make sure the default location (~/.sedeon/token) is empty too — if present, it is silently used.
      { SEDEON_AGENT_TOKEN: '', SEDEON_AGENT_TOKEN_FILE: '/nonexistent/sedeon-token', HOME: '/nonexistent-home' });
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/no capability token/);
  });

  test('even with `--actor`, without a token it is still refused (the flag is not a fallback)', () => {
    const r = runCli(['canon', 'adopt', 'M0NOSUCHBELIEF', '--actor', 'agent:claimed-by-caller'],
      { SEDEON_AGENT_TOKEN: '', SEDEON_AGENT_TOKEN_FILE: '/nonexistent/sedeon-token', HOME: '/nonexistent-home' });
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/no capability token/);
    expect(r.stderr).not.toMatch(/agent:claimed-by-caller/);
  });

  test('when the token and `--actor` conflict the token wins — what lands in the record is the token principal', async () => {
    const org = 'org:cliactor';
    await ensureOrg(sql, org, org);
    const token = await mint('agent:token-subject', ['admin:*', 'memory:read', 'memory:write'], org);

    const r = runCli(['keys', 'rotate', org, '--actor', 'agent:impostor'],
      { SEDEON_AGENT_TOKEN: token, SEDEON_KEK: Buffer.alloc(32, 7).toString('base64') });

    const rows = await sql<Array<{ actor: string }>>`
      SELECT actor FROM audit_log WHERE op = 'KEY_ROTATED' AND org_id = ${org} ORDER BY ts DESC LIMIT 1`;
    expect(rows.length, `keys rotate left no audit\n${r.stderr}`).toBe(1);
    expect(rows[0]!.actor).toBe('agent:token-subject');
    expect(rows[0]!.actor).not.toBe('agent:impostor');
  });

  test('a forged token is refused (signed with another key)', async () => {
    const other = await generateTestKeyPair();
    const forged = (await issueToken(sql, { sub: 'agent:forged', caps: ['admin:*'], org: 'org:x',
      ttl_sec: 600, privateKey: keys.privateKey })).token;
    const r = runCli(['canon', 'adopt', 'M0NOSUCHBELIEF'],
      { SEDEON_AGENT_TOKEN: forged, SEDEON_AUTH_PUBLIC_KEY_PEM: other.publicPem });
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/token rejected/);
  });

  test('no actor flag is left in the source (the audit query filter is the exception)', () => {
    const src = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
    const lines = src.split('\n');
    const offenders: string[] = [];
    lines.forEach((ln, i) => {
      if (/^\s*(\/\/|\*)/.test(ln)) return;
      if (!/(need|opt)\(flags, '(actor|by|from)'\)/.test(ln)) return;
      // The filter of the `audit` query is the target, not an actor — the only legitimate leftover.
      if (/queryAudit|actor: opt\(flags, 'actor'\)!/.test(ln)) return;
      offenders.push(`L${i + 1}: ${ln.trim()}`);
    });
    expect(offenders, `a place still reads the actor from a flag:\n${offenders.join('\n')}`).toEqual([]);
    const fallback = lines.filter((ln, _i) => !/^\s*(\/\/|\*)/.test(ln) && /'system:cli'/.test(ln));
    expect(fallback, `the 'system:cli' fallback is still there:\n${fallback.join('\n')}`).toEqual([]);
  });
});

describe('CLI send — the organization comes from the token', () => {
  test("the message is filed under the token's organization, as POST /api/messages files it, and a recipient outside it is refused", async () => {
    await ensureOrg(sql, 'org:cs1', 'org:cs1');
    for (const a of ['agent:cs-a', 'agent:cs-b']) await addOrgMember(sql, 'org:cs1', a);
    const token = await mint('agent:cs-a', ['messages:send'], 'org:cs1');
    const ok = runCli(['send', '--to', 'agent:cs-b', '--act', 'INFORM', '--scope', 'work', '--subject', 'hello', '--json'], { SEDEON_AGENT_TOKEN: token });
    expect(ok.code, ok.stderr).toBe(0);
    const id = String((JSON.parse(ok.stdout.trim().split('\n').pop()!) as { id: string }).id);
    const [row] = await sql<Array<{ org_id: string | null; from_agent: string }>>`SELECT org_id, from_agent FROM messages WHERE id = ${id}`;
    expect(row).toEqual({ org_id: 'org:cs1', from_agent: 'agent:cs-a' });
    const outside = runCli(['send', '--to', 'agent:cs-elsewhere', '--act', 'INFORM', '--scope', 'work', '--subject', 'hello', '--json'], { SEDEON_AGENT_TOKEN: token });
    expect(outside.code).not.toBe(0);
    expect(outside.stderr).toContain("recipient 'agent:cs-elsewhere' is not a member of org 'org:cs1'");
  }, 30_000);
});
