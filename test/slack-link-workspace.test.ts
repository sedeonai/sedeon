import { test, expect, describe, afterAll } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { ensureOrg, addOrgMember } from '../src/perms.ts';
import { sendMessage } from '../src/messages.ts';
import { setSlackInstall, deleteSlackInstall, recordSlackThread } from '../src/slack-install.ts';
import {
  issueLinkCode, redeemLinkCode, clearLinkCodesForTest, linkSlackUser, getAgentForSlackUser,
  handleSlashCommand, handleMessageEvent, handleBlockAction, SlackLinkWorkspaceError,
} from '../src/slack-inbound.ts';

// What a Slack link reads is shown in the workspace it is used from, and what it sends is typed there: a link acts for its organization only
// from a workspace that organization installed on this server, whichever workspace its code was entered in.

const A = 'org:slws-a', B = 'org:slws-b';
const X = 'user:slws-x', P = 'agent:slws-p', Q = 'agent:slws-q';
const U = 'U_SLWS';
const KEK = randomBytes(32);

afterAll(async () => { await closeTestDb(); });

async function setup() {
  const sql = await openTestDb();
  clearLinkCodesForTest();
  await ensureOrg(sql, A, A);
  await ensureOrg(sql, B, B);
  const t = now();
  for (const [id, kind, orgs] of [[X, 'human', [A, B]], [P, 'service', [A]], [Q, 'service', [B]]] as const) {
    await sql`INSERT INTO agents (agent_id, kind, status, org_id, created_at, updated_at) VALUES (${id}, ${kind}, 'active', ${orgs[0]}, ${t}, ${t})`;
    for (const o of orgs) await addOrgMember(sql, o, id);
  }
  await setSlackInstall(sql, { slack_team_id: 'T_SLWS_A', org_id: A, bot_token: 'xoxb-slws-a', kek: KEK, ts: t });
  await setSlackInstall(sql, { slack_team_id: 'T_SLWS_B', org_id: B, bot_token: 'xoxb-slws-b', kek: KEK, ts: t });
  const inA = await sendMessage(sql, { from_agent: P, to_agent: X, speech_act: 'INFORM', scope: 'work', org_id: A, subject: 'slws subject A' });
  const inB = await sendMessage(sql, { from_agent: Q, to_agent: X, speech_act: 'INFORM', scope: 'work', org_id: B, subject: 'slws subject B' });
  const slash = async (team: string | undefined, text: string) =>
    (await handleSlashCommand(sql, { user_id: U, ...(team ? { team_id: team } : {}), text })).text;
  return { sql, inA, inB, slash };
}

describe('a Slack link and the workspace it is used from', () => {
  test('a code links only in a workspace its organization installed, and is used up when it does not', async () => {
    const { sql, inB, slash } = await setup();
    // B's code in A's workspace, in a workspace nobody installed, and with no workspace in the request.
    for (const team of ['T_SLWS_A', 'T_SLWS_NONE', undefined]) {
      const code = issueLinkCode(X, B);
      expect(await slash(team, `link ${code}`), String(team)).toContain('not installed for the organization the code was issued in');
      expect(await getAgentForSlackUser(sql, U)).toBeNull();
      // Used up all the same: the right workspace does not take it afterwards.
      expect(await slash('T_SLWS_B', `link ${code}`)).toContain('invalid or has expired');
      expect(await getAgentForSlackUser(sql, U)).toBeNull();
    }
    // The function says why, so its caller can tell this from an invalid code.
    await expect(redeemLinkCode(sql, issueLinkCode(X, B), U, 'T_SLWS_A')).rejects.toBeInstanceOf(SlackLinkWorkspaceError);
    expect(await getAgentForSlackUser(sql, U)).toBeNull();

    expect(await slash('T_SLWS_B', `link ${issueLinkCode(X, B)}`)).toContain('Linked');
    expect(await getAgentForSlackUser(sql, U)).toMatchObject({ agent_id: X, org_id: B, slack_team_id: 'T_SLWS_B' });
    // It acts from there, also for a request that names no workspace (then the one the link was made in).
    expect(await slash(undefined, 'inbox')).toContain(inB);
    // A code with no organization (the org claim check turned off) has no organization to tell apart.
    expect(await slash('T_SLWS_NONE', `link ${issueLinkCode(X, null)}`)).toContain('Linked');
    expect(await getAgentForSlackUser(sql, U)).toMatchObject({ agent_id: X, org_id: null, slack_team_id: 'T_SLWS_NONE' });
  });

  test('the workspace of the request decides — a link acts nowhere its organization did not install', async () => {
    const { sql, inA, inB, slash } = await setup();
    // A link of B in a workspace A installed: B had installed it when the link was made, then removed it, and A installed it. One Slack user
    // can appear in several workspaces.
    await linkSlackUser(sql, U, 'T_SLWS_A', X, B, now());
    await recordSlackThread(sql, { channel_id: 'D_SLWS', thread_ts: '1700000000.000001', message_id: inB, agent_id: X, org_id: B, ts: now() });
    const button = (team: string) => handleBlockAction(sql, { user: { id: U }, team: { id: team }, actions: [{ action_id: `sedeon_ack_${inB}` }] });
    const threadReply = (team: string, text: string) =>
      handleMessageEvent(sql, { user: U, team, channel: 'D_SLWS', thread_ts: '1700000000.000001', text });
    const replies = async () => [...await sql<Array<{ org_id: string | null; reply_to: string }>>`SELECT org_id, reply_to FROM messages WHERE from_agent = ${X} ORDER BY ts`];
    const ackedB = async () => (await sql<Array<{ acked_at: string | null }>>`SELECT acked_at FROM messages WHERE id = ${inB}`)[0]!.acked_at !== null;

    // From A's workspace, and with no workspace in the request (then the one the link was made in): nothing is read, sent or acknowledged.
    for (const team of ['T_SLWS_A', undefined]) {
      for (const text of ['inbox', `reply ${inB} hello`, `ack ${inB}`]) {
        const r = await slash(team, text);
        expect(r, `${team} ${text}`).toContain(`this Slack workspace is not installed for ${B}`);
        expect(r).not.toContain('slws subject B');
      }
    }
    expect(await button('T_SLWS_A')).toEqual({ action: 'ignored', reason: 'link_refused' });
    expect(await threadReply('T_SLWS_A', 'hello')).toEqual({ action: 'ignored', reason: 'link_refused' });
    expect(await replies()).toEqual([]);
    expect(await ackedB()).toBe(false);

    // The same Slack user in B's workspace: the link acts there, on B's messages only.
    const box = await slash('T_SLWS_B', 'inbox');
    expect(box).toContain(inB);
    expect(box).not.toContain(inA);
    expect(await slash('T_SLWS_B', `reply ${inB} from B`)).toContain('Reply sent');
    expect((await threadReply('T_SLWS_B', 'again')).action).toBe('replied');
    expect(await replies()).toEqual([{ org_id: B, reply_to: inB }, { org_id: B, reply_to: inB }]);
    expect(await button('T_SLWS_B')).toEqual({ action: 'acked' });
    expect(await ackedB()).toBe(true);

    // Once B removes that install, not even there.
    await deleteSlackInstall(sql, 'T_SLWS_B');
    expect(await slash('T_SLWS_B', 'inbox')).toContain(`this Slack workspace is not installed for ${B}`);
  });
});
