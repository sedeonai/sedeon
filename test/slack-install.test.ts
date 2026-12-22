import { waitFor, settle } from './_wait.ts';
import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { startServer } from '../src/server.ts';
import {
  setSlackInstall, getSlackInstall, getSlackInstallByOrg, deleteSlackInstall,
  listSlackInstalls, decryptBotToken,
  recordSlackThread, resolveSlackThread,
  type SlackInstall,
} from '../src/slack-install.ts';
import { buildNotificationPayload, postBotNotification } from '../src/slack-bot.ts';
import { linkSlackUser } from '../src/slack-inbound.ts';

afterAll(async () => { await closeTestDb(); });

const KEK = randomBytes(32);
const KEK2 = randomBytes(32);

describe('Phase U-C1 — slack_installs (workspace bot token)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('setSlackInstall stores the plaintext token *encrypted* — no plaintext in the DB row', async () => {
    const sql = await openTestDb();
    await setSlackInstall(sql, {
      slack_team_id: 'T_ACME', org_id: 'org:acme',
      bot_token: 'xoxb-secret-1234', bot_user_id: 'U_BOT', team_name: 'Acme', kek: KEK, ts: now(),
    });
    const rows = await sql<Array<{ bot_token_enc: string }>>`SELECT bot_token_enc FROM slack_installs WHERE slack_team_id='T_ACME'`;
    expect(rows[0]?.bot_token_enc).toBeTruthy();
    expect(rows[0]?.bot_token_enc).not.toContain('xoxb-');
    expect(rows[0]?.bot_token_enc).not.toContain('secret-1234');
  });

  test('decryptBotToken — round-trip decryption with the same KEK is exact', async () => {
    const sql = await openTestDb();
    await setSlackInstall(sql, {
      slack_team_id: 'T1', org_id: 'org:a', bot_token: 'xoxb-rt-ABCDEF', kek: KEK, ts: now(),
    });
    const install = await getSlackInstall(sql, 'T1');
    expect(decryptBotToken(install!, KEK)).toBe('xoxb-rt-ABCDEF');
  });

  test('wrong KEK → decrypt throws (GCM auth failure = tamper detection)', async () => {
    const sql = await openTestDb();
    await setSlackInstall(sql, {
      slack_team_id: 'T1', org_id: 'org:a', bot_token: 'xoxb-secret', kek: KEK, ts: now(),
    });
    const install = await getSlackInstall(sql, 'T1');
    expect(() => decryptBotToken(install!, KEK2)).toThrow();
  });

  test('xoxb- prefix check — a malformed token is rejected', async () => {
    const sql = await openTestDb();
    await expect(setSlackInstall(sql, {
      slack_team_id: 'T1', org_id: 'org:a', bot_token: 'oauth-not-bot', kek: KEK, ts: now(),
    })).rejects.toThrow(/xoxb-/);
  });

  test('upsert — a reinstall updates token and metadata; the PK is team_id', async () => {
    const sql = await openTestDb();
    await setSlackInstall(sql, { slack_team_id: 'T1', org_id: 'org:a', bot_token: 'xoxb-old', kek: KEK, ts: now() });
    await setSlackInstall(sql, { slack_team_id: 'T1', org_id: 'org:a', bot_token: 'xoxb-new', bot_user_id: 'U_BOT', team_name: 'Acme', kek: KEK, ts: now() + 100 });
    const install = await getSlackInstall(sql, 'T1');
    expect(decryptBotToken(install!, KEK)).toBe('xoxb-new');
    expect(install?.bot_user_id).toBe('U_BOT');
    const all = await sql`SELECT count(*)::int AS n FROM slack_installs WHERE slack_team_id='T1'`;
    expect((all[0] as { n: number }).n).toBe(1);
  });

  test('getSlackInstallByOrg, deleteSlackInstall and listSlackInstalls', async () => {
    const sql = await openTestDb();
    await setSlackInstall(sql, { slack_team_id: 'T_A', org_id: 'org:a', bot_token: 'xoxb-a', kek: KEK, ts: now() });
    await setSlackInstall(sql, { slack_team_id: 'T_B', org_id: 'org:b', bot_token: 'xoxb-b', kek: KEK, ts: now() });
    expect((await getSlackInstallByOrg(sql, 'org:a'))?.slack_team_id).toBe('T_A');
    expect((await listSlackInstalls(sql)).length).toBe(2);
    await deleteSlackInstall(sql, 'T_A');
    expect(await getSlackInstall(sql, 'T_A')).toBeNull();
  });
});

describe('Phase U-C1 — slack_threads (ts ↔ message_id)', () => {
  beforeEach(async () => { await openTestDb(); });

  test('after recording the posted ts mapping, the original is traced back by (channel, ts)', async () => {
    const sql = await openTestDb();
    await recordSlackThread(sql, {
      channel_id: 'C123', thread_ts: '1700000000.000100',
      message_id: 'MSG_X', agent_id: 'agent:erin', org_id: 'org:acme', ts: now(),
    });
    const r = await resolveSlackThread(sql, 'C123', '1700000000.000100');
    expect(r?.message_id).toBe('MSG_X');
    expect(r?.agent_id).toBe('agent:erin');
  });

  test('unmapped (channel, ts) → null (not posted by us — not trusted)', async () => {
    const sql = await openTestDb();
    expect(await resolveSlackThread(sql, 'C999', '0.0')).toBeNull();
  });

  test('recording the same (channel, ts) again → upsert (updates the same row)', async () => {
    const sql = await openTestDb();
    await recordSlackThread(sql, { channel_id: 'C1', thread_ts: 'T1', message_id: 'M1', agent_id: 'agent:a', ts: now() });
    await recordSlackThread(sql, { channel_id: 'C1', thread_ts: 'T1', message_id: 'M2', agent_id: 'agent:b', ts: now() + 10 });
    const r = await resolveSlackThread(sql, 'C1', 'T1');
    expect(r?.message_id).toBe('M2');
    expect(r?.agent_id).toBe('agent:b');
  });
});

describe('Phase U-C3 — bot token outbound (chat.postMessage)', () => {
  function fakeInstall(): SlackInstall {
    return { slack_team_id: 'T1', org_id: 'org:a', bot_token_enc: 'placeholder', bot_user_id: 'U_BOT', team_name: 'A', created_at: 0 };
  }
  const baseInput = {
    install: fakeInstall(), kek: KEK,
    to_slack_user_id: 'U01ERIN',
    from_agent: 'agent:pat', speech_act: 'ASK',
    subject: 'feasibility?', body: 'ship by Q3?', message_id: 'MSG_X',
    appBaseUrl: 'http://localhost:5174',
  };

  test('buildNotificationPayload — includes text, blocks and the [Ack] button (action_id)', () => {
    const p = buildNotificationPayload(baseInput);
    expect(p.channel).toBe('U01ERIN');
    expect(p.text).toContain('agent:pat');
    expect(p.text).toContain('feasibility?');
    expect(p.text).toContain('ship by Q3?');
    const json = JSON.stringify(p.blocks);
    expect(json).toContain('"action_id":"sedeon_ack_MSG_X"');
    expect(json).toContain('"value":"MSG_X"');
    expect(json).toContain('http://localhost:5174/?msg=MSG_X');
    expect(json).toContain('thread');
  });

  test('no body → the body section is omitted', () => {
    const p = buildNotificationPayload({ ...baseInput, body: null });
    expect(p.text).not.toContain('ship by Q3');
  });

  test('postBotNotification — calls chat.postMessage with the bot token and returns ts', async () => {
    const sql = await openTestDb();
    await setSlackInstall(sql, { slack_team_id: 'T1', org_id: 'org:a', bot_token: 'xoxb-real-1234', kek: KEK, ts: now() });
    const install = (await getSlackInstall(sql, 'T1'))!;

    const calls: Array<{ url: string; auth: string; body: any }> = [];
    const fake = (async (url: string | URL | Request, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '';
      calls.push({ url: String(url), auth, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ ok: true, channel: 'D_ERIN', ts: '1700000000.000100' }), { status: 200 });
    }) as unknown as typeof fetch;

    const r = await postBotNotification({ ...baseInput, install, kek: KEK }, fake);
    expect(r).toEqual({ ok: true, channel: 'D_ERIN', ts: '1700000000.000100' });
    expect(calls[0]!.url).toBe('https://slack.com/api/chat.postMessage');
    expect(calls[0]!.auth).toBe('Bearer xoxb-real-1234');
    expect(calls[0]!.body.channel).toBe('U01ERIN');
  });

  test('Slack API ok:false → ok:false with the error propagated (no throw)', async () => {
    const sql = await openTestDb();
    await setSlackInstall(sql, { slack_team_id: 'T2', org_id: 'org:a', bot_token: 'xoxb-x', kek: KEK, ts: now() });
    const install = (await getSlackInstall(sql, 'T2'))!;
    const fake = (async () => new Response(JSON.stringify({ ok: false, error: 'channel_not_found' }))) as unknown as typeof fetch;
    const r = await postBotNotification({ ...baseInput, install, kek: KEK }, fake);
    expect(r).toEqual({ ok: false, error: 'channel_not_found' });
  });

  test('wrong KEK → ok:false + decrypt_failed (token value not exposed)', async () => {
    const sql = await openTestDb();
    await setSlackInstall(sql, { slack_team_id: 'T3', org_id: 'org:a', bot_token: 'xoxb-secret', kek: KEK, ts: now() });
    const install = (await getSlackInstall(sql, 'T3'))!;
    const calls: number[] = [];
    const fake = (async () => { calls.push(1); return new Response('{}'); }) as unknown as typeof fetch;
    const r = await postBotNotification({ ...baseInput, install, kek: KEK2 }, fake);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('decrypt_failed');
    expect(calls.length).toBe(0);  // no fetch call after a decryption failure (token not exposed)
  });
});

describe('Phase U-C5 — REST org install (/api/orgs/:id/slack/install)', () => {
  function randomPort(): number { return 19500 + Math.floor(Math.random() * 199); }
  beforeEach(() => { clearRevokedForTest(); });

  test('no KEK + POST → 503 (server KEK not configured)', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:acme', 'Acme', now());
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port, kek: null });
    try {
      const tok = await issueToken(sql, { sub: 'agent:admin', caps: ['admin:write'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/orgs/org:acme/slack/install`, {
        method: 'POST', headers: { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slack_team_id: 'T_ACME', bot_token: 'xoxb-x' }),
      });
      expect(res.status).toBe(503);
    } finally { delete process.env['SEDEON_API_REQUIRE_TOKEN']; await handle.stop(); }
  });

  test('insufficient capability (no admin:write) → 403', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:acme', 'Acme', now());
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port, kek: KEK });
    try {
      const tok = await issueToken(sql, { sub: 'agent:erin', caps: ['messages:send'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/orgs/org:acme/slack/install`, {
        method: 'POST', headers: { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slack_team_id: 'T_ACME', bot_token: 'xoxb-x' }),
      });
      expect(res.status).toBe(403);
    } finally { delete process.env['SEDEON_API_REQUIRE_TOKEN']; await handle.stop(); }
  });

  test('successful install → GET returns metadata only (token never exposed), DELETE is idempotent', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:acme', 'Acme', now());
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    // The workspace, its name and the bot user come from Slack's auth.test answer for the token.
    const fakeSlackFetch = (async () => new Response(JSON.stringify({
      ok: true, team: 'Acme Inc', team_id: 'T_ACME', user: 'sedeon_bot', user_id: 'U_BOT',
    }))) as unknown as typeof fetch;
    const handle = await startServer({ sql, publicKey, port, kek: KEK, slackFetch: fakeSlackFetch });
    try {
      const tok = await issueToken(sql, { sub: 'agent:admin', caps: ['admin:write', 'admin:read'], privateKey });
      const post = await fetch(`http://localhost:${port}/api/orgs/org:acme/slack/install`, {
        method: 'POST', headers: { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slack_team_id: 'T_ACME', bot_token: 'xoxb-secret-789' }),
      });
      expect(post.status).toBe(200);
      const get = await fetch(`http://localhost:${port}/api/orgs/org:acme/slack/install`, {
        headers: { Authorization: `Bearer ${tok.token}` },
      });
      const meta = await get.json() as { installed: boolean; slack_team_id: string; team_name: string; bot_user_id: string };
      expect(meta.installed).toBe(true);
      expect(meta.slack_team_id).toBe('T_ACME');
      expect(meta.team_name).toBe('Acme Inc');
      expect(meta.bot_user_id).toBe('U_BOT');
      expect(JSON.stringify(meta)).not.toContain('xoxb-');
      const install = await getSlackInstallByOrg(sql, 'org:acme');
      expect(decryptBotToken(install!, KEK)).toBe('xoxb-secret-789');
      const del1 = await fetch(`http://localhost:${port}/api/orgs/org:acme/slack/install`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${tok.token}` },
      });
      expect(del1.status).toBe(200);
      const del2 = await fetch(`http://localhost:${port}/api/orgs/org:acme/slack/install`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${tok.token}` },
      });
      expect(del2.status).toBe(200);
    } finally { delete process.env['SEDEON_API_REQUIRE_TOKEN']; await handle.stop(); }
  });

  test('malformed token format (not xoxb-) → 400', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:acme', 'Acme', now());
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port, kek: KEK });
    try {
      const tok = await issueToken(sql, { sub: 'agent:admin', caps: ['admin:write'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/orgs/org:acme/slack/install`, {
        method: 'POST', headers: { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slack_team_id: 'T1', bot_token: 'oauth-not-bot' }),
      });
      expect(res.status).toBe(400);
    } finally { delete process.env['SEDEON_API_REQUIRE_TOKEN']; await handle.stop(); }
  });

  test('/install/verify — extracts team/bot metadata from the Slack auth.test response, stores nothing', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:acme', 'Acme', now());
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const calls: Array<{ url: string; auth: string }> = [];
    const fakeSlackFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '';
      calls.push({ url: String(url), auth });
      return new Response(JSON.stringify({
        ok: true, url: 'https://acme.slack.com/', team: 'Acme Inc', team_id: 'T_ACME', user: 'sedeon_bot', user_id: 'U_BOT',
      }));
    }) as unknown as typeof fetch;
    const handle = await startServer({ sql, publicKey, port, kek: KEK, slackFetch: fakeSlackFetch });
    try {
      const tok = await issueToken(sql, { sub: 'agent:admin', caps: ['admin:write'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/orgs/org:acme/slack/install/verify`, {
        method: 'POST', headers: { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ bot_token: 'xoxb-verify-1234' }),
      });
      expect(res.status).toBe(200);
      const j = await res.json() as { ok: boolean; slack_team_id: string; team_name: string; bot_user_id: string };
      expect(j.ok).toBe(true);
      expect(j.slack_team_id).toBe('T_ACME');
      expect(j.team_name).toBe('Acme Inc');
      expect(j.bot_user_id).toBe('U_BOT');
      expect(calls[0]!.url).toBe('https://slack.com/api/auth.test');
      expect(calls[0]!.auth).toBe('Bearer xoxb-verify-1234');
      expect(await getSlackInstallByOrg(sql, 'org:acme')).toBeNull();
    } finally { delete process.env['SEDEON_API_REQUIRE_TOKEN']; await handle.stop(); }
  });

  test('/install/verify — Slack answers invalid_auth → ok:false with the error propagated (nothing stored)', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:acme', 'Acme', now());
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const fakeSlackFetch = (async () =>
      new Response(JSON.stringify({ ok: false, error: 'invalid_auth' }))) as unknown as typeof fetch;
    const handle = await startServer({ sql, publicKey, port, kek: KEK, slackFetch: fakeSlackFetch });
    try {
      const tok = await issueToken(sql, { sub: 'agent:admin', caps: ['admin:write'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/orgs/org:acme/slack/install/verify`, {
        method: 'POST', headers: { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ bot_token: 'xoxb-bogus' }),
      });
      const j = await res.json() as { ok: boolean; error: string };
      expect(j.ok).toBe(false);
      expect(j.error).toBe('invalid_auth');
    } finally { delete process.env['SEDEON_API_REQUIRE_TOKEN']; await handle.stop(); }
  });

  test('/install/verify — a token without the xoxb- prefix → 400 (Slack is not called)', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:acme', 'Acme', now());
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const calls: number[] = [];
    const fakeSlackFetch = (async () => { calls.push(1); return new Response('{}'); }) as unknown as typeof fetch;
    const handle = await startServer({ sql, publicKey, port, kek: KEK, slackFetch: fakeSlackFetch });
    try {
      const tok = await issueToken(sql, { sub: 'agent:admin', caps: ['admin:write'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/orgs/org:acme/slack/install/verify`, {
        method: 'POST', headers: { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ bot_token: 'not-xoxb' }),
      });
      expect(res.status).toBe(400);
      expect(calls.length).toBe(0);
    } finally { delete process.env['SEDEON_API_REQUIRE_TOKEN']; await handle.stop(); }
  });
});

describe('sendMessage → fireSlack integration: bot path first, webhook fallback', () => {
  function randomPort(): number { return 19700 + Math.floor(Math.random() * 199); }
  beforeEach(() => { clearRevokedForTest(); });

  test('binding + install present → chat.postMessage is called and slack_threads is recorded (webhook not called)', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:acme', 'Acme', now());
    await setSlackInstall(sql, { slack_team_id: 'T_ACME', org_id: 'org:acme', bot_token: 'xoxb-bot-real', kek: KEK, ts: now() });
    await linkSlackUser(sql, 'U_ERIN', 'T_ACME', 'agent:erin', 'org:acme', now());
    // A link is made by a member of its organization — one of someone outside it carries nothing (slackLinkRefusal).
    await addOrgMember(sql, 'org:acme', 'agent:erin');

    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';

    const slackCalls: Array<{ url: string; body: any }> = [];
    const fakeSlackFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      slackCalls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify({ ok: true, channel: 'D_ERIN', ts: '1700000000.000111' }));
    }) as unknown as typeof fetch;

    const handle = await startServer({ sql, publicKey, port, kek: KEK, slackFetch: fakeSlackFetch });
    try {
      const tok = await issueToken(sql, { sub: 'agent:pat', caps: ['messages:send'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ to_agent: 'agent:erin', speech_act: 'ASK', scope: 'work', subject: 'feasibility?', body: 'ship by Q3?' }),
      });
      const sent = await res.json() as { id: string };
      // Fire-and-forget, so wait for the call to arrive (a fixed sleep is too short under load).
      await waitFor(() => slackCalls.some((c) => c.url === 'https://slack.com/api/chat.postMessage'),
        { label: 'chat.postMessage call arrived' });

      const chatPost = slackCalls.find((c) => c.url === 'https://slack.com/api/chat.postMessage');
      expect(chatPost).toBeTruthy();
      expect(chatPost!.body.channel).toBe('U_ERIN');
      const blocksJson = JSON.stringify(chatPost!.body.blocks);
      expect(blocksJson).toContain(`sedeon_ack_${sent.id}`);
      expect(slackCalls.some((c) => c.url.includes('hooks.slack.com'))).toBe(false);

      // The thread is recorded after Slack answers the post, so wait for the record too — the call arriving is not enough.
      await waitFor(async () => (await resolveSlackThread(sql, 'D_ERIN', '1700000000.000111')) != null,
        { label: 'slack_threads row recorded' });
      const t = await resolveSlackThread(sql, 'D_ERIN', '1700000000.000111');
      expect(t?.message_id).toBe(sent.id);
      expect(t?.agent_id).toBe('agent:erin');
    } finally { delete process.env['SEDEON_API_REQUIRE_TOKEN']; await handle.stop(); }
  });

  test('no bot install + webhook present → falls back to calling hooks.slack.com', async () => {
    const { setSlackHook } = await import('../src/slack.ts');
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:acme', 'Acme', now());
    await setSlackHook(sql, 'agent:erin', 'https://hooks.slack.com/services/T/B/secret', now());
    // A slack_users binding exists but no slack_installs row — the bot path is skipped and the webhook is used.
    await linkSlackUser(sql, 'U_ERIN', 'T_ACME', 'agent:erin', 'org:acme', now());

    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const slackCalls: string[] = [];
    const fakeSlackFetch = (async (url: string | URL | Request) => {
      slackCalls.push(String(url));
      return new Response('ok');
    }) as unknown as typeof fetch;
    const handle = await startServer({ sql, publicKey, port, kek: KEK, slackFetch: fakeSlackFetch });
    try {
      const tok = await issueToken(sql, { sub: 'agent:pat', caps: ['messages:send'], privateKey });
      await fetch(`http://localhost:${port}/api/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ to_agent: 'agent:erin', speech_act: 'INFORM', scope: 'work', subject: 'hi' }),
      });
      await waitFor(() => slackCalls.some((u) => u.includes('hooks.slack.com')),
        { label: 'webhook call arrived' });

      expect(slackCalls.some((u) => u.includes('hooks.slack.com'))).toBe(true);
      expect(slackCalls.some((u) => u === 'https://slack.com/api/chat.postMessage')).toBe(false);
    } finally { delete process.env['SEDEON_API_REQUIRE_TOKEN']; await handle.stop(); }
  });

  test('no binding → neither is called (silently ignored)', async () => {
    const sql = await openTestDb();
    await ensureOrg(sql, 'org:acme', 'Acme', now());
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const slackCalls: string[] = [];
    const fakeSlackFetch = (async (url: string | URL | Request) => { slackCalls.push(String(url)); return new Response('ok'); }) as unknown as typeof fetch;
    const handle = await startServer({ sql, publicKey, port, kek: KEK, slackFetch: fakeSlackFetch });
    try {
      const tok = await issueToken(sql, { sub: 'agent:pat', caps: ['messages:send'], privateKey });
      await fetch(`http://localhost:${port}/api/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ to_agent: 'agent:erin', speech_act: 'INFORM', scope: 'work' }),
      });
      // This checks that nothing arrives, so polling is pointless — too short a wait gives a false pass.
      await settle(200, 'no Slack call may happen under this condition');
      expect(slackCalls.length).toBe(0);
    } finally { delete process.env['SEDEON_API_REQUIRE_TOKEN']; await handle.stop(); }
  });
});
