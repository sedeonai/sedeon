import { test, expect, describe, afterAll } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { ensureOrg } from '../src/perms.ts';
import { getSlackInstall, decryptBotToken } from '../src/slack-install.ts';

// Installing a Slack bot learns its workspace from Slack, and does not take a workspace another organization installed.

const A = 'org:slinst-a', B = 'org:slinst-b';
const KEK = randomBytes(32);
const SAVED = process.env['SEDEON_API_REQUIRE_TOKEN'];

afterAll(async () => {
  if (SAVED === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = SAVED;
  await closeTestDb();
});

describe('Slack install', () => {
  test('the workspace comes from Slack\'s answer for the bot token, and another organization\'s workspace is not taken', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, A, A);
    await ensureOrg(sql, B, B);
    const keys = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    // Slack, as far as this test goes: the workspace each bot token belongs to.
    const teams: Record<string, { team_id: string; team: string; user_id: string }> = {
      'xoxb-a-1': { team_id: 'T_SLINST_A', team: 'A Inc', user_id: 'U_BOT_A' },
      'xoxb-a-2': { team_id: 'T_SLINST_A', team: 'A Inc', user_id: 'U_BOT_A2' },
      'xoxb-b-of-a': { team_id: 'T_SLINST_A', team: 'A Inc', user_id: 'U_BOT_B' },
    };
    const asked: string[] = [];
    const fakeSlackFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      asked.push(String(url));
      const token = ((init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '').replace(/^Bearer /, '');
      if (token === 'xoxb-unreachable') throw new Error('connect ECONNREFUSED');
      const t = teams[token];
      return new Response(JSON.stringify(t ? { ok: true, ...t } : { ok: false, error: 'invalid_auth' }));
    }) as unknown as typeof fetch;
    const handle = await startServer({ sql, publicKey: keys.publicKey, port: 0, kek: KEK, slackFetch: fakeSlackFetch });
    const base = `http://localhost:${handle.server.port}`;
    const install = async (org: string, body: Record<string, unknown>) => {
      const tok = (await issueToken(sql, { sub: `user:slinst-admin-${org.slice(-1)}`, caps: ['admin:write', 'admin:read'], org, privateKey: keys.privateKey })).token;
      const r = await fetch(`${base}/api/orgs/${encodeURIComponent(org)}/slack/install`, {
        method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() as { error?: string; slack_team_id?: string } };
    };
    try {
      // The request names one workspace, Slack another for the token.
      const wrong = await install(A, { slack_team_id: 'T_OTHER', bot_token: 'xoxb-a-1' });
      expect([wrong.status, wrong.body.error]).toEqual([400, expect.stringContaining('belongs to Slack workspace T_SLINST_A')]);
      expect(asked).toEqual(['https://slack.com/api/auth.test']);
      const ok = await install(A, { bot_token: 'xoxb-a-1' });
      expect([ok.status, ok.body.slack_team_id]).toEqual([200, 'T_SLINST_A']);
      const row = await getSlackInstall(sql, 'T_SLINST_A');
      expect([row!.org_id, row!.bot_user_id, row!.team_name]).toEqual([A, 'U_BOT_A', 'A Inc']);
      // B holds a bot token of A's workspace: refused, and A's install stays as it was.
      const taken = await install(B, { bot_token: 'xoxb-b-of-a' });
      expect([taken.status, taken.body.error]).toEqual([409, expect.stringContaining('installed for another organization')]);
      const still = await getSlackInstall(sql, 'T_SLINST_A');
      expect([still!.org_id, decryptBotToken(still!, KEK), still!.bot_user_id]).toEqual([A, 'xoxb-a-1', 'U_BOT_A']);
      // A installs its own workspace again with a new token.
      expect((await install(A, { bot_token: 'xoxb-a-2' })).status).toBe(200);
      expect(decryptBotToken((await getSlackInstall(sql, 'T_SLINST_A'))!, KEK)).toBe('xoxb-a-2');
      // Slack refuses the token, or cannot be reached: nothing is stored.
      const refused = await install(A, { bot_token: 'xoxb-revoked' });
      expect([refused.status, refused.body.error]).toEqual([400, expect.stringContaining('invalid_auth')]);
      expect((await install(A, { bot_token: 'xoxb-unreachable' })).status).toBe(502);
      expect(decryptBotToken((await getSlackInstall(sql, 'T_SLINST_A'))!, KEK)).toBe('xoxb-a-2');
    } finally { await handle.stop(); }
  });
});
