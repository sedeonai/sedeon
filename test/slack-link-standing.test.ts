import { test, expect, describe, afterAll } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { generateTestKeyPair, issueToken, cutOffSubjectTokens } from '../src/auth.ts';
import { ensureOrg, addOrgMember, removeOrgMember } from '../src/perms.ts';
import { sendMessage } from '../src/messages.ts';
import { linkSlackUser, issueLinkCode, handleSlashCommand, handleMessageEvent, handleBlockAction } from '../src/slack-inbound.ts';
import { recordSlackThread, setSlackInstall } from '../src/slack-install.ts';

// A Slack link acts for its person without a token: it stops where a token of the person would be refused, and it acts only on messages of
// the organization it was made in.

const A = 'org:sllink-a', B = 'org:sllink-b';
const X = 'user:sllink-x', P = 'agent:sllink-p', Q = 'agent:sllink-q', ADMIN = 'user:sllink-admin';
const U = 'U_SLLINK';
const SAVED = process.env['SEDEON_API_REQUIRE_TOKEN'];

afterAll(async () => {
  if (SAVED === undefined) delete process.env['SEDEON_API_REQUIRE_TOKEN']; else process.env['SEDEON_API_REQUIRE_TOKEN'] = SAVED;
  await closeTestDb();
});

async function member(sql: DB, id: string, kind: 'human' | 'service', orgs: string[]): Promise<void> {
  const t = now();
  await sql`INSERT INTO agents (agent_id, kind, status, org_id, created_at, updated_at) VALUES (${id}, ${kind}, 'active', ${orgs[0]!}, ${t}, ${t})`;
  for (const o of orgs) await addOrgMember(sql, o, id);
}

async function setup() {
  const sql = await openTestDb();
  await ensureOrg(sql, A, A);
  await ensureOrg(sql, B, B);
  await member(sql, X, 'human', [A, B]);
  await member(sql, P, 'service', [A]);
  await member(sql, Q, 'service', [B]);
  await setSlackInstall(sql, { slack_team_id: 'T_SLLINK', org_id: A, bot_token: 'xoxb-sllink', kek: randomBytes(32), ts: now() });
  await linkSlackUser(sql, U, 'T_SLLINK', X, A, now() - 60_000);
  const inA = await sendMessage(sql, { from_agent: P, to_agent: X, speech_act: 'INFORM', scope: 'work', org_id: A, subject: 'sllink A' });
  const inB = await sendMessage(sql, { from_agent: Q, to_agent: X, speech_act: 'INFORM', scope: 'work', org_id: B, subject: 'sllink B' });
  let n = 0;
  const slash = async (text: string) => (await handleSlashCommand(sql, { user_id: U, team_id: 'T_SLLINK', text })).text;
  const ackButton = (id: string) => handleBlockAction(sql, { user: { id: U }, actions: [{ action_id: `sedeon_ack_${id}` }] });
  // A reply in the Slack thread the server opened for a message.
  const threadReply = async (message_id: string, text: string) => {
    const thread_ts = `1700000000.${String(++n).padStart(6, '0')}`;
    await recordSlackThread(sql, { channel_id: 'D_SLLINK', thread_ts, message_id, agent_id: X, org_id: A, ts: now() });
    return handleMessageEvent(sql, { user: U, channel: 'D_SLLINK', thread_ts, text });
  };
  const repliesFromX = async () => [...await sql<Array<{ org_id: string | null; reply_to: string }>>`SELECT org_id, reply_to FROM messages WHERE from_agent = ${X} ORDER BY ts`];
  return { sql, inA, inB, slash, ackButton, threadReply, repliesFromX };
}

describe('a Slack link', () => {
  test('acts on messages of its organization only — another organization\'s message is one that does not exist', async () => {
    const s = await setup();
    expect(await s.slash(`reply ${s.inB} hello`)).toContain('not found');
    expect(await s.slash(`ack ${s.inB}`)).toContain('not found');
    expect(await s.ackButton(s.inB)).toEqual({ action: 'ignored', reason: 'other_org' });
    expect(await s.threadReply(s.inB, 'hello')).toEqual({ action: 'ignored', reason: 'other_org' });
    const [b] = await s.sql<Array<{ acked_at: string | null }>>`SELECT acked_at FROM messages WHERE id = ${s.inB}`;
    expect(b!.acked_at).toBeNull();
    expect(await s.repliesFromX()).toEqual([]);
    // Its own organization's message: answered in that organization.
    expect(await s.slash(`reply ${s.inA} hello`)).toContain('Reply sent');
    expect((await s.threadReply(s.inA, 'again')).action).toBe('replied');
    expect(await s.repliesFromX()).toEqual([{ org_id: A, reply_to: s.inA }, { org_id: A, reply_to: s.inA }]);
    expect(await s.ackButton(s.inA)).toEqual({ action: 'acked' });
  });

  test('stops while its person is suspended, once the person is removed from the organization, and after the person\'s tokens are cut off', async () => {
    const s = await setup();
    await s.sql`UPDATE agents SET status = 'suspended' WHERE agent_id = ${X}`;
    expect(await s.slash('inbox')).toContain(`${X} is suspended`);
    expect(await s.ackButton(s.inA)).toEqual({ action: 'ignored', reason: 'link_refused' });
    expect(await s.threadReply(s.inA, 'hi')).toEqual({ action: 'ignored', reason: 'link_refused' });
    await s.sql`UPDATE agents SET status = 'active' WHERE agent_id = ${X}`;
    expect(await s.slash('inbox')).toContain(s.inA);

    const before = issueLinkCode(X, A, now() - 1_000);
    await cutOffSubjectTokens(s.sql, { sub: X, actor: ADMIN });
    expect(await s.slash('inbox')).toContain('cut off after this link was made');
    // A code issued before the cut-off is cut off with the tokens; linking again after it makes the link act again.
    expect((await handleSlashCommand(s.sql, { user_id: 'U_SLLINK_2', text: `link ${before}` })).text).toContain('invalid or has expired');
    expect(await s.slash(`link ${issueLinkCode(X, A, now() + 1)}`)).toContain('Linked');
    expect(await s.slash('inbox')).toContain(s.inA);

    await removeOrgMember(s.sql, A, X, ADMIN);
    expect(await s.slash('inbox')).toContain(`no longer a member of ${A}`);
    expect(await s.slash(`ack ${s.inA}`)).toContain(':lock:');
    expect(await s.repliesFromX()).toEqual([]);
  });

  test('an isolation that masks sending stops replies, not reading', async () => {
    const s = await setup();
    const t = now();
    await s.sql`INSERT INTO member_isolations (id, org_id, agent_id, mask, state, executors, reason, last_reviewed_at, created_at, updated_at)
                VALUES ('iso-sllink', ${A}, ${X}, ${['messages:send']}, 'active', ${[ADMIN]}, 'test', ${t}, ${t}, ${t})`;
    expect(await s.slash('inbox')).toContain(s.inA);
    expect(await s.slash(`reply ${s.inA} hello`)).toContain('messages:send is masked');
    expect(await s.threadReply(s.inA, 'hello')).toEqual({ action: 'ignored', reason: 'link_refused' });
    expect(await s.repliesFromX()).toEqual([]);
    expect(await s.ackButton(s.inA)).toEqual({ action: 'acked' });
  });

  test('is made only with a token that reads and sends, and not with one an MCP client holds', async () => {
    const s = await setup();
    const keys = await generateTestKeyPair();
    process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
    const handle = await startServer({ sql: s.sql, publicKey: keys.publicKey, port: 0, kek: null });
    const ask = async (caps: string[], extra: Partial<Parameters<typeof issueToken>[1]> = {}) => {
      const tok = (await issueToken(s.sql, { sub: X, caps, org: A, privateKey: keys.privateKey, ...extra })).token;
      const r = await fetch(`http://localhost:${handle.server.port}/api/me/slack/link`, { method: 'POST', headers: { Authorization: `Bearer ${tok}` } });
      return { status: r.status, body: await r.json() as { code?: string; error?: string } };
    };
    try {
      for (const caps of [['messages:read'], ['messages:send']]) {
        const r = await ask(caps);
        expect([r.status, r.body.error]).toEqual([403, expect.stringContaining('needs messages:read and messages:send')]);
      }
      expect((await ask(['messages:read', 'messages:send'])).body.code).toMatch(/^MG-/);
      // An MCP client's connection, live, with the same capabilities.
      const t = now();
      await s.sql`INSERT INTO oauth_grants (id, client_id, client_name, subject, org_id, approver, caps, created_at, last_used_at, expires_at)
                  VALUES ('grant-sllink', 'client-sllink', 'c', ${X}, ${A}, ${X}, ${['messages:read', 'messages:send']}, ${t}, ${t}, ${t + 3_600_000})`;
      const conn = await ask(['messages:read', 'messages:send'], { grant: 'grant-sllink', issuer_kind: 'oauth', aud: 'rest', actor: X });
      expect([conn.status, conn.body.error]).toEqual([403, expect.stringContaining('own sign-in to the app')]);
    } finally { await handle.stop(); }
  });
});
