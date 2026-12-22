import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { createHmac, randomBytes } from 'node:crypto';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { startServer } from '../src/server.ts';
import {
  verifySlackSignature, SLACK_REPLAY_WINDOW_MS,
  getAgentForSlackUser, linkSlackUser, unlinkSlackUser, slackUsersForAgent,
  issueLinkCode, redeemLinkCode, clearLinkCodesForTest, LINK_CODE_TTL_MS,
  handleSlashCommand, buildSlackManifest,
  handleMessageEvent, handleBlockAction,
} from '../src/slack-inbound.ts';
import { sendMessage, inbox, ackMessage } from '../src/messages.ts';
import { recordSlackThread, setSlackInstall } from '../src/slack-install.ts';

afterAll(async () => { await closeTestDb(); });

const SECRET = 'shhh-signing-secret';

// A code of an organization links only in a Slack workspace that organization installed.
const KEK = randomBytes(32);
const installFor = (sql: Awaited<ReturnType<typeof openTestDb>>, team: string, org: string) =>
  setSlackInstall(sql, { slack_team_id: team, org_id: org, bot_token: 'xoxb-test', kek: KEK, ts: now() });

function sign(rawBody: string, tsSec: number, secret = SECRET): string {
  return 'v0=' + createHmac('sha256', secret).update(`v0:${tsSec}:${rawBody}`).digest('hex');
}

describe('Phase U — G1 verifySlackSignature', () => {
  const body = 'token=x&user_id=U1&command=/sedeon';
  const ts = Math.floor(Date.now() / 1000);
  const nowMs = ts * 1000;

  test('valid signature + fresh timestamp → true', () => {
    expect(verifySlackSignature(body, ts, sign(body, ts), SECRET, nowMs)).toBe(true);
  });

  test('signature mismatch (wrong secret) → false', () => {
    expect(verifySlackSignature(body, ts, sign(body, ts, 'wrong'), SECRET, nowMs)).toBe(false);
  });

  test('tampered body → false (HMAC broken)', () => {
    const good = sign(body, ts);
    expect(verifySlackSignature(body + 'TAMPER', ts, good, SECRET, nowMs)).toBe(false);
  });

  test('replay — timestamp outside the window → false', () => {
    const oldTs = ts - (SLACK_REPLAY_WINDOW_MS / 1000) - 60;
    expect(verifySlackSignature(body, oldTs, sign(body, oldTs), SECRET, nowMs)).toBe(false);
  });

  test('inside the window boundary (4 minutes ago) → true', () => {
    const recentTs = ts - 4 * 60;
    expect(verifySlackSignature(body, recentTs, sign(body, recentTs), SECRET, nowMs)).toBe(true);
  });

  test('malformed input (empty signature · empty secret · NaN ts) → false', () => {
    expect(verifySlackSignature(body, ts, '', SECRET, nowMs)).toBe(false);
    expect(verifySlackSignature(body, ts, sign(body, ts), '', nowMs)).toBe(false);
    expect(verifySlackSignature(body, 'abc', sign(body, ts), SECRET, nowMs)).toBe(false);
  });

  test('signature of a different length → false (timingSafeEqual does not throw)', () => {
    expect(verifySlackSignature(body, ts, 'v0=short', SECRET, nowMs)).toBe(false);
  });
});

describe('slack_users binding', () => {
  beforeEach(async () => { await openTestDb(); });

  test('unmapped Slack user → null (default-deny)', async () => {
    const sql = await openTestDb();
    expect(await getAgentForSlackUser(sql, 'U_UNKNOWN')).toBeNull();
    expect(await getAgentForSlackUser(sql, '')).toBeNull();
  });

  test('lookup after link → returns agent_id/org_id', async () => {
    const sql = await openTestDb();
    await linkSlackUser(sql, 'U01ERIN', 'T_ACME', 'agent:erin', 'org:acme', now());
    const b = await getAgentForSlackUser(sql, 'U01ERIN');
    expect(b?.agent_id).toBe('agent:erin');
    expect(b?.org_id).toBe('org:acme');
    expect(b?.slack_team_id).toBe('T_ACME');
  });

  test('link is an upsert — rebinding replaces the agent', async () => {
    const sql = await openTestDb();
    await linkSlackUser(sql, 'U01X', 'T1', 'agent:old', 'org:a', now());
    await linkSlackUser(sql, 'U01X', 'T1', 'agent:new', 'org:a', now());
    const b = await getAgentForSlackUser(sql, 'U01X');
    expect(b?.agent_id).toBe('agent:new');
    const all = await sql`SELECT count(*)::int AS n FROM slack_users WHERE slack_user_id='U01X'`;
    expect((all[0] as { n: number }).n).toBe(1);
  });

  test('inbound refused after unlink (null)', async () => {
    const sql = await openTestDb();
    await linkSlackUser(sql, 'U01Z', 'T1', 'agent:z', 'org:z', now());
    await unlinkSlackUser(sql, 'U01Z');
    expect(await getAgentForSlackUser(sql, 'U01Z')).toBeNull();
  });

  test('slackUsersForAgent — list of users bound to the agent', async () => {
    const sql = await openTestDb();
    await linkSlackUser(sql, 'U_A', 'T1', 'agent:pat', 'org:a', now());
    await linkSlackUser(sql, 'U_B', 'T2', 'agent:pat', 'org:a', now() + 1);
    await linkSlackUser(sql, 'U_C', 'T1', 'agent:erin', 'org:a', now());
    const pat = await slackUsersForAgent(sql, 'agent:pat');
    expect(pat.map((u) => u.slack_user_id).sort()).toEqual(['U_A', 'U_B']);
  });
});

describe('link code (one-time bridge)', () => {
  beforeEach(async () => { await openTestDb(); clearLinkCodesForTest(); });

  test('issued code format MG-XXXXXX (confusable characters excluded)', () => {
    const code = issueLinkCode('agent:erin', 'org:acme');
    expect(code).toMatch(/^MG-[2-9A-HJKMNP-Z]{6}$/);
  });

  test('issue → exchange → creates a slack_users binding', async () => {
    const sql = await openTestDb();
    await installFor(sql, 'T_ACME', 'org:acme');
    const t = Date.now();
    const code = issueLinkCode('agent:erin', 'org:acme', t);
    const b = await redeemLinkCode(sql, code, 'U01ERIN', 'T_ACME', t + 1000);
    expect(b?.agent_id).toBe('agent:erin');
    expect(b?.org_id).toBe('org:acme');
    expect((await getAgentForSlackUser(sql, 'U01ERIN'))?.agent_id).toBe('agent:erin');
  });

  test('single use — exchanging the same code again → null', async () => {
    const sql = await openTestDb();
    await installFor(sql, 'T1', 'org:acme');
    const t = Date.now();
    const code = issueLinkCode('agent:pat', 'org:acme', t);
    expect(await redeemLinkCode(sql, code, 'U_PAT', 'T1', t)).not.toBeNull();
    expect(await redeemLinkCode(sql, code, 'U_HACKER', 'T1', t)).toBeNull();
  });

  test('expired code → null, no binding', async () => {
    const sql = await openTestDb();
    const t = Date.now();
    const code = issueLinkCode('agent:pat', 'org:acme', t, LINK_CODE_TTL_MS);
    const b = await redeemLinkCode(sql, code, 'U_LATE', 'T1', t + LINK_CODE_TTL_MS + 1);
    expect(b).toBeNull();
    expect(await getAgentForSlackUser(sql, 'U_LATE')).toBeNull();
  });

  test('wrong code / case and whitespace normalization', async () => {
    const sql = await openTestDb();
    await installFor(sql, 'T1', 'org:acme');
    const t = Date.now();
    expect(await redeemLinkCode(sql, 'MG-NOPE99', 'U1', 'T1', t)).toBeNull();
    const code = issueLinkCode('agent:sam', 'org:acme', t);
    const b = await redeemLinkCode(sql, `  ${code.toLowerCase()} `, 'U_SAM', 'T1', t);
    expect(b?.agent_id).toBe('agent:sam');
  });
});

describe('slash command dispatcher', () => {
  beforeEach(async () => { await openTestDb(); clearLinkCodesForTest(); });

  async function seedMsgToErin(sql: Awaited<ReturnType<typeof openTestDb>>, subject: string): Promise<string> {
    return sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin', speech_act: 'ASK',
      subject, scope: 'test', ts: now(),
    });
  }

  test('link command → success message', async () => {
    const sql = await openTestDb();
    await installFor(sql, 'T_ACME', 'org:acme');
    const code = issueLinkCode('agent:erin', 'org:acme');
    const r = await handleSlashCommand(sql, { user_id: 'U01ERIN', team_id: 'T_ACME', text: `link ${code}` });
    expect(r.text).toContain('Linked');
    expect(r.text).toContain('agent:erin');
    expect((await getAgentForSlackUser(sql, 'U01ERIN'))?.agent_id).toBe('agent:erin');
  });

  test('unmapped user runs inbox → refused by the binding check (lock)', async () => {
    const sql = await openTestDb();
    const r = await handleSlashCommand(sql, { user_id: 'U_STRANGER', text: 'inbox' });
    expect(r.text).toContain(':lock:');
    expect(r.text).toContain('link');
  });

  test('inbox → lists the bound agent\'s unacknowledged messages', async () => {
    const sql = await openTestDb();
    await seedMsgToErin(sql, 'feasibility?');
    await linkSlackUser(sql, 'U01ERIN', 'T_ACME', 'agent:erin', null, now());
    const r = await handleSlashCommand(sql, { user_id: 'U01ERIN', text: 'inbox' });
    expect(r.text).toContain('feasibility?');
    expect(r.text).toContain('agent:pat');
  });

  test('reply → the reply arrives in the original sender\'s inbox (reply_to linked)', async () => {
    const sql = await openTestDb();
    const id = await seedMsgToErin(sql, 'feasibility?');
    await linkSlackUser(sql, 'U01ERIN', 'T_ACME', 'agent:erin', null, now());
    const r = await handleSlashCommand(sql, { user_id: 'U01ERIN', text: `reply ${id} ship by Q3` });
    expect(r.text).toContain('Reply sent');
    const patInbox = await inbox(sql, { agent_id: 'agent:pat' });
    expect(patInbox.length).toBe(1);
    expect(patInbox[0]!.from_agent).toBe('agent:erin');
    expect(patInbox[0]!.reply_to).toBe(id);
    expect((patInbox[0]!.payload as { body: string }).body).toBe('ship by Q3');
  });

  test('reply to someone else\'s message → refused by the recipient binding', async () => {
    const sql = await openTestDb();
    const id = await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:sam', speech_act: 'ASK', subject: 'x', scope: 'test', ts: now(),
    });
    await linkSlackUser(sql, 'U01ERIN', 'T_ACME', 'agent:erin', null, now());
    const r = await handleSlashCommand(sql, { user_id: 'U01ERIN', text: `reply ${id} nope` });
    expect(r.text).toContain(':no_entry:');
    expect((await inbox(sql, { agent_id: 'agent:pat' })).length).toBe(0);
  });

  test('ack → acknowledges one\'s own message', async () => {
    const sql = await openTestDb();
    const id = await seedMsgToErin(sql, 'feasibility?');
    await linkSlackUser(sql, 'U01ERIN', 'T_ACME', 'agent:erin', null, now());
    const r = await handleSlashCommand(sql, { user_id: 'U01ERIN', text: `ack ${id}` });
    expect(r.text).toContain('Acknowledged');
    expect((await inbox(sql, { agent_id: 'agent:erin' })).length).toBe(0);
  });

  test('empty / help / unknown command → usage', async () => {
    const sql = await openTestDb();
    expect((await handleSlashCommand(sql, { user_id: 'U1', text: '' })).text).toContain('usage:');
    expect((await handleSlashCommand(sql, { user_id: 'U1', text: 'help' })).text).toContain('usage:');
    await linkSlackUser(sql, 'U1', 'T', 'agent:x', null, now());
    expect((await handleSlashCommand(sql, { user_id: 'U1', text: 'frobnicate' })).text).toContain('Unknown command');
  });
});

describe('manifest generation', () => {
  test('Socket Mode manifest — socket_mode_enabled + event subscription + placeholder url', () => {
    const m = buildSlackManifest({ socketMode: true }) as any;
    expect(m.settings.socket_mode_enabled).toBe(true);
    expect(m.settings.event_subscriptions.bot_events).toContain('message.im');
    expect(m.features.slash_commands[0].command).toBe('/sedeon');
    expect(m.oauth_config.scopes.bot).toContain('chat:write');
    // without app_home turned on, writing a bot DM is blocked with 'messaging this app is turned off'.
    expect(m.features.app_home.messages_tab_enabled).toBe(true);
    expect(m.features.app_home.messages_tab_read_only_enabled).toBe(false);
  });

  test('HTTP mode — requestUrl set, socket false, no event subscription', () => {
    const url = 'https://acme.example/api/slack/commands';
    const m = buildSlackManifest({ requestUrl: url }) as any;
    expect(m.settings.socket_mode_enabled).toBe(false);
    expect(m.settings.event_subscriptions).toBeUndefined();
    expect(m.features.slash_commands[0].url).toBe(url);
    expect(m.settings.interactivity.request_url).toBe(url);
  });

  test('HTTP mode without requestUrl throws', () => {
    expect(() => buildSlackManifest({ socketMode: false })).toThrow(/requestUrl/);
  });
});

describe('inbound handler (Socket Mode messages / buttons)', () => {
  beforeEach(async () => { await openTestDb(); clearLinkCodesForTest(); });

  async function seedThread(sql: Awaited<ReturnType<typeof openTestDb>>) {
    const id = await sendMessage(sql, {
      from_agent: 'agent:pat', to_agent: 'agent:erin', speech_act: 'ASK',
      subject: 'feasibility?', scope: 'test', ts: now(),
    });
    await linkSlackUser(sql, 'U_ERIN', 'T_ACME', 'agent:erin', null, now());
    await recordSlackThread(sql, {
      channel_id: 'C1', thread_ts: '1700000000.000100',
      message_id: id, agent_id: 'agent:erin', ts: now(),
    });
    return id;
  }

  test('reply in our thread + binding check passed → creates a reply (arrives in the original sender\'s inbox)', async () => {
    const sql = await openTestDb();
    const id = await seedThread(sql);
    const r = await handleMessageEvent(sql, {
      user: 'U_ERIN', channel: 'C1', thread_ts: '1700000000.000100', text: 'ship by Q3',
    });
    expect(r.action).toBe('replied');
    const patInbox = await inbox(sql, { agent_id: 'agent:pat' });
    expect(patInbox.length).toBe(1);
    expect(patInbox[0]!.from_agent).toBe('agent:erin');
    expect(patInbox[0]!.reply_to).toBe(id);
    expect((patInbox[0]!.payload as { body: string }).body).toBe('ship by Q3');
  });

  test('the bot\'s own message (bot_id) → ignored (prevents an infinite loop)', async () => {
    const sql = await openTestDb();
    await seedThread(sql);
    const r = await handleMessageEvent(sql, {
      bot_id: 'B_SELF', user: 'U_BOT', channel: 'C1', thread_ts: '1700000000.000100', text: 'hi',
    });
    expect(r).toEqual({ action: 'ignored', reason: 'bot_message' });
  });

  test('unknown thread (not posted by us) → ignored', async () => {
    const sql = await openTestDb();
    await seedThread(sql);
    const r = await handleMessageEvent(sql, {
      user: 'U_ERIN', channel: 'C1', thread_ts: '9999.9999', text: 'hi',
    });
    expect(r).toEqual({ action: 'ignored', reason: 'unknown_thread' });
  });

  test('unmapped user → ignored (default-deny) — cannot act as anyone', async () => {
    const sql = await openTestDb();
    await seedThread(sql);
    const r = await handleMessageEvent(sql, {
      user: 'U_STRANGER', channel: 'C1', thread_ts: '1700000000.000100', text: 'hi',
    });
    expect(r).toEqual({ action: 'ignored', reason: 'unmapped_user' });
  });

  test('initiator binding — a mapped user who is *not a recipient of that thread* → ignored', async () => {
    const sql = await openTestDb();
    await seedThread(sql);
    await linkSlackUser(sql, 'U_SAM', 'T1', 'agent:sam', null, now());
    const r = await handleMessageEvent(sql, {
      user: 'U_SAM', channel: 'C1', thread_ts: '1700000000.000100', text: 'meddling',
    });
    expect(r).toEqual({ action: 'ignored', reason: 'wrong_recipient' });
    expect((await inbox(sql, { agent_id: 'agent:pat' })).length).toBe(0);
  });

  test('has a subtype (edit/delete) → ignored', async () => {
    const sql = await openTestDb();
    await seedThread(sql);
    const r = await handleMessageEvent(sql, {
      user: 'U_ERIN', channel: 'C1', thread_ts: '1700000000.000100', text: 'edited',
      subtype: 'message_changed',
    });
    expect(r.action).toBe('ignored');
  });

  test('Ack button + binding check + the recipient themself → acks the message', async () => {
    const sql = await openTestDb();
    const id = await seedThread(sql);
    const r = await handleBlockAction(sql, {
      user: { id: 'U_ERIN' }, channel: { id: 'C1' },
      actions: [{ action_id: `sedeon_ack_${id}` }],
    });
    expect(r.action).toBe('acked');
    expect((await inbox(sql, { agent_id: 'agent:erin' })).length).toBe(0);
  });

  test('button click by an unmapped user → ignored (a separate ingress is re-checked)', async () => {
    const sql = await openTestDb();
    const id = await seedThread(sql);
    const r = await handleBlockAction(sql, {
      user: { id: 'U_HACKER' }, actions: [{ action_id: `sedeon_ack_${id}` }],
    });
    expect(r).toEqual({ action: 'ignored', reason: 'unmapped_user' });
  });

  test('mapped user clicking ack on *someone else\'s message* → refused (sedeon initiator binding)', async () => {
    const sql = await openTestDb();
    const id = await seedThread(sql);
    await linkSlackUser(sql, 'U_SAM', 'T1', 'agent:sam', null, now());
    const r = await handleBlockAction(sql, {
      user: { id: 'U_SAM' }, actions: [{ action_id: `sedeon_ack_${id}` }],
    });
    expect(r).toEqual({ action: 'ignored', reason: 'wrong_recipient' });
  });

  test('already acked → no-op + reason=already (idempotent)', async () => {
    const sql = await openTestDb();
    const id = await seedThread(sql);
    await ackMessage(sql, { message_id: id, actor: 'agent:erin', ts: now() });
    const r = await handleBlockAction(sql, {
      user: { id: 'U_ERIN' }, actions: [{ action_id: `sedeon_ack_${id}` }],
    });
    expect(r).toEqual({ action: 'acked', reason: 'already' });
  });

  test('unknown action_id → ignored', async () => {
    const sql = await openTestDb();
    await seedThread(sql);
    const r = await handleBlockAction(sql, {
      user: { id: 'U_ERIN' }, actions: [{ action_id: 'something_else' }],
    });
    expect(r).toEqual({ action: 'ignored', reason: 'unknown_action' });
  });
});

describe('HTTP transport routes', () => {
  function randomPort(): number { return 19800 + Math.floor(Math.random() * 199); }
  function slackSign(body: string, tsSec: number, secret: string): string {
    return 'v0=' + createHmac('sha256', secret).update(`v0:${tsSec}:${body}`).digest('hex');
  }

  beforeEach(() => { clearRevokedForTest(); clearLinkCodesForTest(); });

  test('signing secret not set → POST /api/slack/commands 503', async () => {
    const sql = await openTestDb();
    const { publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port });
    try {
      const res = await fetch(`http://localhost:${port}/api/slack/commands`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'user_id=U1&text=help',
      });
      expect(res.status).toBe(503);
    } finally { await handle.stop(); }
  });

  test('wrong signature → 401', async () => {
    const sql = await openTestDb();
    const { publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const handle = await startServer({ sql, publicKey, port, slackSigningSecret: 'test-secret' });
    try {
      const body = 'user_id=U1&text=help';
      const ts = Math.floor(Date.now() / 1000);
      const res = await fetch(`http://localhost:${port}/api/slack/commands`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'x-slack-signature': 'v0=deadbeef',
          'x-slack-request-timestamp': String(ts),
        }, body,
      });
      expect(res.status).toBe(401);
    } finally { await handle.stop(); }
  });

  test('valid signature + link command → 200 + binding created', async () => {
    const sql = await openTestDb();
    await installFor(sql, 'T_ACME', 'org:acme');
    const { publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const SECRET = 'test-secret';
    const handle = await startServer({ sql, publicKey, port, slackSigningSecret: SECRET });
    try {
      const code = issueLinkCode('agent:erin', 'org:acme');
      const body = `user_id=U01ERIN&team_id=T_ACME&text=${encodeURIComponent('link ' + code)}`;
      const ts = Math.floor(Date.now() / 1000);
      const res = await fetch(`http://localhost:${port}/api/slack/commands`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'x-slack-signature': slackSign(body, ts, SECRET),
          'x-slack-request-timestamp': String(ts),
        }, body,
      });
      expect(res.status).toBe(200);
      const j = await res.json() as { text: string };
      expect(j.text).toContain('Linked');
      expect((await getAgentForSlackUser(sql, 'U01ERIN'))?.agent_id).toBe('agent:erin');
    } finally { await handle.stop(); }
  });

  test('POST /api/me/slack/link (authenticated) → issues a code, redeemable at once', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const SECRET = 'test-secret';
    const handle = await startServer({ sql, publicKey, port, slackSigningSecret: SECRET });
    try {
      const tok = await issueToken(sql, { sub: 'agent:pat', caps: ['messages:read', 'messages:send'], privateKey });
      const issueRes = await fetch(`http://localhost:${port}/api/me/slack/link`, {
        method: 'POST', headers: { Authorization: `Bearer ${tok.token}` },
      });
      expect(issueRes.status).toBe(200);
      const { code } = await issueRes.json() as { code: string };
      expect(code).toMatch(/^MG-/);
      const body = `user_id=U_PAT&team_id=T1&text=${encodeURIComponent('link ' + code)}`;
      const ts = Math.floor(Date.now() / 1000);
      const slashRes = await fetch(`http://localhost:${port}/api/slack/commands`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'x-slack-signature': slackSign(body, ts, SECRET),
          'x-slack-request-timestamp': String(ts),
        }, body,
      });
      expect(slashRes.status).toBe(200);
      expect((await getAgentForSlackUser(sql, 'U_PAT'))?.agent_id).toBe('agent:pat');
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });

  test('GET /api/me/slack/bindings — lists only one\'s own bindings', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      await linkSlackUser(sql, 'U_PAT', 'T1', 'agent:pat', null, now());
      await linkSlackUser(sql, 'U_ERIN', 'T1', 'agent:erin', null, now());
      const tok = await issueToken(sql, { sub: 'agent:pat', caps: ['messages:read'], privateKey });
      const res = await fetch(`http://localhost:${port}/api/me/slack/bindings`, {
        headers: { Authorization: `Bearer ${tok.token}` },
      });
      const j = await res.json() as { bindings: Array<{ slack_user_id: string }> };
      expect(j.bindings.map((b) => b.slack_user_id)).toEqual(['U_PAT']);
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });

  test('DELETE binding — only one\'s own, someone else\'s is 403', async () => {
    const sql = await openTestDb();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql, publicKey, port });
    try {
      await linkSlackUser(sql, 'U_PAT', 'T1', 'agent:pat', null, now());
      await linkSlackUser(sql, 'U_ERIN', 'T1', 'agent:erin', null, now());
      const patTok = await issueToken(sql, { sub: 'agent:pat', caps: ['messages:send'], privateKey });
      const denied = await fetch(`http://localhost:${port}/api/me/slack/bindings/U_ERIN`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${patTok.token}` },
      });
      expect(denied.status).toBe(403);
      expect((await getAgentForSlackUser(sql, 'U_ERIN'))?.agent_id).toBe('agent:erin');
      const ok = await fetch(`http://localhost:${port}/api/me/slack/bindings/U_PAT`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${patTok.token}` },
      });
      expect(ok.status).toBe(200);
      expect(await getAgentForSlackUser(sql, 'U_PAT')).toBeNull();
    } finally {
      delete process.env['SEDEON_API_REQUIRE_TOKEN'];
      await handle.stop();
    }
  });
});
