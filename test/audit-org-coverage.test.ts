import { test, expect, describe, afterAll } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { sendMessage, inbox, ackMessage, getMessage } from '../src/messages.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';

afterAll(async () => { await closeTestDb(); });

const root = new URL('..', import.meta.url).pathname;
function walk(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(root + dir)) {
    const rel = `${dir}/${e}`;
    if (statSync(root + rel).isDirectory()) walk(rel, acc); else if (rel.endsWith('.ts')) acc.push(rel);
  }
  return acc;
}

// Audit events where having no org is correct — the key is file:OP:target_kind ('?' when OP is a variable). Do not list anything not yet fixed here; fix it.
const NO_ORG: Record<string, string> = {
  'src/auth.ts:TOKEN_VERIFY_FAILED:token': 'an org claim from a token that failed verification cannot be trusted — writing it into the org column would let a forged token insert a row into the audit log of another org',
  'src/oauth.ts:OAUTH:oauth_client': 'an MCP client registers before anyone signs in — a registered client holds nothing and belongs to no org until a person of one consents (the connection then carries that org)',
  'src/cli.ts:KEY_PRUNED:org_key': 'pruneRetiredKeys cleans up the retired keys of every org at once (global job) — it belongs to no single org',
  'src/extension-installs.ts:?:?': 'single writer of the extension install ledger — install, enable/disable and refusal audit are deployment-wide (the pointer tables adapter_packages, connector_packages and pack_packages have no org column). op and target_kind vary with the kind (adapter, connector, pack)',
  'src/execution-backend.ts:AGENT_STANDING_SET:agent': 'an agent is a platform principal — one agent can be a member of several orgs, so standing belongs to no single org',
  'src/perms.ts:GRANT:grant': 'the user_agent_grants / agent_resource_grants layer uses the user_id tenant model — moving it to org is tied to the tenant rename, and a partial rename is forbidden',
  'src/perms.ts:REVOKE:grant': 'same as above',
};

function auditCallsWithoutOrg(): Array<{ key: string; where: string }> {
  const out: Array<{ key: string; where: string }> = [];
  for (const f of walk('src')) {
    const s = readFileSync(root + f, 'utf8');
    for (const m of s.matchAll(/\baudit(?:In)?\(\s*[a-zA-Z_!]+\s*,\s*\{/g)) {
      if (/function\s+audit/.test(s.slice(Math.max(0, m.index! - 20), m.index!))) continue;
      let i = m.index! + m[0].length, d = 1;
      while (d > 0 && i < s.length) { if (s[i] === '{') d++; else if (s[i] === '}') d--; i++; }
      // Strip comments before checking — an org_id in a comment would let the guard pass.
      const body = s.slice(m.index!, i).replace(/\/\/.*$/gm, '');
      // Ways of passing the org: org_id directly · the route helper auditOrg(c) · *OrgAudit() looked up from the row · opts passed by the caller
      if (/org_id|auditOrg\(|OrgAudit\(|\.\.\.opts\b/.test(body)) continue;
      const op = /op: '([A-Z_]+)'/.exec(body)?.[1] ?? '?';
      const tk = /target_kind: '([a-z_]+)'/.exec(body)?.[1] ?? '?';
      out.push({ key: `${f}:${op}:${tk}`, where: `${f}:${s.slice(0, m.index!).split('\n').length}` });
    }
  }
  return out;
}

/** Raw INSERT INTO audit_log statements without an org_id column — the guard above only sees audit()/auditIn() calls. */
function rawAuditInsertsWithoutOrg(): string[] {
  const out: string[] = [];
  for (const f of walk('src')) {
    const s = readFileSync(root + f, 'utf8');
    for (const m of s.matchAll(/INSERT INTO audit_log\s*\(([^)]*)\)/g)) {
      if (!/\borg_id\b/.test(m[1]!)) out.push(`${f}:${s.slice(0, m.index!).split('\n').length}`);
    }
  }
  return out;
}

describe('org in audit records', () => {
  test('static — raw INSERT INTO audit_log also uses the org_id column', () => {
    const all = walk('src').flatMap(f => [...readFileSync(root + f, 'utf8').matchAll(/INSERT INTO audit_log\s*\(/g)]);
    expect(all.length).toBeGreaterThan(3);   // so the parser cannot silently find zero
    expect(rawAuditInsertsWithoutOrg()).toEqual([]);
  });

  test('behaviour — the audit row of a belief write (KR-definition belief · resident belief) carries the org, and when the holder is an org the actual author is kept', async () => {
    const sql = await openTestDb();
    const ORG = `org:audit-belief-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:resident']);
    const { proposeKR } = await import('../src/okr.ts');
    const { believe } = await import('../src/memory.ts');
    await proposeKR(sql, { relation: 'new', proposed_by: 'agent:resident', org_id: ORG, objective_ref: 'O1', description: '정의 belief 를 남기는 KR', kr_type: 'aspirational' });
    const rows = await sql<Array<{ actor: string; org_id: string | null; meta_json: { writer?: string } }>>`
      SELECT actor, org_id, meta_json FROM audit_log WHERE reason = 'belief' AND actor = ${ORG}
        AND target_id IN (SELECT id FROM memories WHERE org_id = ${ORG} AND kind = 'belief')`;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(r => r.org_id === ORG)).toBe(true);
    expect(rows.every(r => r.meta_json.writer === 'agent:resident')).toBe(true);

    const id = await believe(sql, { user_id: ORG, org_id: ORG, holder: 'agent:resident', parent_id: (await sql<Array<{ id: string }>>`SELECT parent_id AS id FROM memories WHERE org_id = ${ORG} AND kind = 'belief' LIMIT 1`)[0]!.id, content: '좌석 belief', confidence: 0.9 });
    const [own] = await sql<Array<{ org_id: string | null; meta_json: { writer?: string } }>>`SELECT org_id, meta_json FROM audit_log WHERE target_id = ${id} AND reason = 'belief'`;
    expect(own!.org_id).toBe(ORG);
    expect(own!.meta_json.writer).toBeUndefined();
  });


  test('static — audit() either passes the org or has a stated reason why none is correct', () => {
    const missing = auditCallsWithoutOrg();
    expect(missing.length).toBeGreaterThan(0);   // so the parser cannot silently find zero (the declared ones really exist)
    expect(missing.filter(m => !NO_ORG[m.key]).map(m => `${m.where}  ${m.key}`)).toEqual([]);
  });

  test('declarations do not go stale — once the org is passed, the entry is removed', () => {
    const keys = new Set(auditCallsWithoutOrg().map(m => m.key));
    expect(Object.keys(NO_ORG).filter(k => !keys.has(k))).toEqual([]);
  });

  test('message — the audit rows of send, inbox, read and ack carry the message org', async () => {
    const sql = await openTestDb();
    const ORG = `org:audit-msg-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:a', 'agent:b']);
    const id = await sendMessage(sql, { from_agent: 'agent:a', to_agent: 'agent:b', speech_act: 'INFORM', subject: 's', payload: { text: 'hi' }, scope: 'test:audit-org', org_id: ORG });
    await inbox(sql, { agent_id: 'agent:b', audit_actor: 'agent:b' });
    await getMessage(sql, { id, audit_actor: 'agent:b' });
    await ackMessage(sql, { message_id: id, actor: 'agent:b' });
    const rows = await sql<Array<{ op: string; org_id: string | null }>>`
      SELECT op, org_id FROM audit_log WHERE target_kind = 'message' AND target_id = ${id} ORDER BY ts, op`;
    expect(rows.map(r => r.op).sort()).toEqual(['READ', 'READ', 'READ', 'WRITE']);
    expect(rows.every(r => r.org_id === ORG)).toBe(true);
  });

  test('REST write — the token org lands in the audit row (e.g. proposing an objective)', async () => {
    const sql = await openTestDb();
    const ORG = `org:audit-rest-${Date.now()}`;
    await seedOrg(sql, ORG, ['agent:resident']);
    const { privateKey, publicKey } = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const { handle, base } = await startTestServer(sql, publicKey);
    try {
      const tok = (await issueToken(sql, { sub: 'agent:resident', caps: ['planning:propose'], org: ORG, privateKey })).token;
      const r = await (await fetch(`${base}/api/planning/objectives/propose`, { method: 'POST',
        headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify({ objective_ref: 'O1', title: 't' }) })).json() as { id: string };
      const [row] = await sql<Array<{ org_id: string | null }>>`SELECT org_id FROM audit_log WHERE target_kind = 'objective' AND target_id = ${r.id}`;
      expect(row!.org_id).toBe(ORG);
      const issued = await sql<Array<{ org_id: string | null }>>`SELECT org_id FROM audit_log WHERE op = 'TOKEN_ISSUED' AND meta_json->>'sub' = 'agent:resident' AND meta_json->>'org' = ${ORG}`;
      expect(issued.length).toBeGreaterThan(0);
      expect(issued.every(x => x.org_id === ORG)).toBe(true);
    } finally { await handle.stop(); delete process.env['SEDEON_API_REQUIRE_TOKEN']; }
  });
});
