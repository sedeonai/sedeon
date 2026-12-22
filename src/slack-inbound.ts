import { assertUnsealed } from './seal.ts';
import { createHmac, timingSafeEqual, randomInt } from 'node:crypto';
import type { DB } from './db.ts';
import { inboxWindow, inboxNote, sendMessage, ackMessage, getMessage } from './messages.ts';
import { resolveSlackThread, getSlackInstall } from './slack-install.ts';
import { isOrgMember } from './perms.ts';
import { messageOutsideOrg } from './org-scope.ts';
import { applyMask, predatesCutoff } from './auth.ts';
import { activeIsolationOf } from './member-isolation.ts';

/** Replay-protection window — blocks resending of a captured request. Slack recommends 5 minutes. */
export const SLACK_REPLAY_WINDOW_MS = 5 * 60 * 1000;

/** rawBody must be the raw text before parsing — re-serializing a parsed body breaks the signature. */
export function verifySlackSignature(
  rawBody: string,
  timestamp: string | number,
  signature: string,
  signingSecret: string,
  nowMs: number = Date.now(),
): boolean {
  if (!signingSecret || !signature || timestamp === '' || timestamp == null) return false;
  const tsSec = Number(timestamp);
  if (!Number.isFinite(tsSec)) return false;
  if (Math.abs(nowMs - tsSec * 1000) > SLACK_REPLAY_WINDOW_MS) return false;

  const expected = 'v0=' + createHmac('sha256', signingSecret)
    .update(`v0:${tsSec}:${rawBody}`)
    .digest('hex');
  // timingSafeEqual throws when lengths differ → check length first, then compare in constant time.
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface SlackUserBinding {
  slack_user_id: string;
  slack_team_id: string | null;
  agent_id: string;
  org_id: string | null;
  created_at: number;
}

/** On null the caller must refuse (default-deny). Trust only the agent_id and org_id returned here for identity, never the payload text. */
export async function getAgentForSlackUser(
  sql: DB,
  slackUserId: string,
): Promise<SlackUserBinding | null> {
  if (!slackUserId) return null;
  const rows = await sql<SlackUserBinding[]>`
    SELECT slack_user_id, slack_team_id, agent_id, org_id, created_at
    FROM slack_users WHERE slack_user_id = ${slackUserId}
  `;
  return rows[0] ?? null;
}

/**
 * Whether a Slack workspace may act for a link of an organization. What a link reads is shown in the workspace it is used from, and what it sends
 * is typed there, so the workspace must be one that organization installed on this server: a workspace another organization installed, or none
 * did, acts for no organization's link. A link or code with no organization (the org claim check turned off) has no organization to tell apart.
 */
export async function slackWorkspaceServesOrg(sql: DB, teamId: string | null | undefined, org: string | null): Promise<boolean> {
  if (org === null) return true;
  if (!teamId) return false;
  const install = await getSlackInstall(sql, teamId);
  return install !== null && install.org_id === org;
}

/**
 * The Slack paths act for the linked principal without a token, so they refuse what its token would be refused: a suspended principal, one no
 * longer in the organization the link was made in, a link made before the principal's tokens were cut off, and an action its isolation masks.
 * They also refuse a request from a workspace the link's organization did not install. teamId is the workspace Slack says the request came
 * from (one Slack user can appear in several workspaces); without it, the workspace the link was made in.
 */
export async function slackLinkRefusal(sql: DB, bind: SlackUserBinding, need: 'messages:read' | 'messages:send', teamId?: string | null): Promise<string | null> {
  if (!(await slackWorkspaceServesOrg(sql, teamId || bind.slack_team_id, bind.org_id))) return `this Slack workspace is not installed for ${bind.org_id} on this server`;
  const [a] = await sql<Array<{ status: string }>>`SELECT status FROM agents WHERE agent_id = ${bind.agent_id}`;
  if (a?.status === 'suspended') return `${bind.agent_id} is suspended`;
  if (bind.org_id && !(await isOrgMember(sql, bind.agent_id, bind.org_id))) return `${bind.agent_id} is no longer a member of ${bind.org_id}`;
  if (await predatesCutoff(sql as never, bind.agent_id, bind.created_at)) return `${bind.agent_id}'s tokens were cut off after this link was made — link Slack again`;
  const iso = await activeIsolationOf(sql, bind.agent_id);
  if (iso && applyMask([need], iso.mask).caps.length === 0) return `${bind.agent_id} is isolated, and ${need} is masked`;
  return null;
}

/** To a link, a message of another organization than the link's is one that does not exist — as a read by id is for a token of that organization. */
export async function messageOfOtherOrgThanLink(sql: DB, bind: SlackUserBinding, message_id: string): Promise<boolean> {
  return messageOutsideOrg(sql, message_id, bind.org_id);
}

/**
 * Whether a notice of an organization may go out through this link. The bot of a workspace can read what it posts, so the workspace must be one that
 * organization installed, and a link made in an organization carries that organization's notices only. A notice with no organization (a system
 * notice) goes through any link.
 */
export function slackLinkCarriesOrg(bind: Pick<SlackUserBinding, 'org_id'>, install: { org_id: string }, org: string | null): boolean {
  if (org === null) return true;
  return install.org_id === org && (bind.org_id === null || bind.org_id === org);
}

/** Does not check permissions — call only from an authenticated path (login + one-time code). */
export async function linkSlackUser(
  sql: DB,
  slackUserId: string,
  slackTeamId: string | null,
  agentId: string,
  orgId: string | null,
  ts: number,
): Promise<void> {
  await sql`
    INSERT INTO slack_users (slack_user_id, slack_team_id, agent_id, org_id, created_at)
    VALUES (${slackUserId}, ${slackTeamId}, ${agentId}, ${orgId}, ${ts})
    ON CONFLICT (slack_user_id) DO UPDATE SET
      slack_team_id = ${slackTeamId}, agent_id = ${agentId},
      org_id = ${orgId}, created_at = ${ts}
  `;
}

/** Does not check permissions — the caller verifies the requester is the member or an admin. */
export async function unlinkSlackUser(sql: DB, slackUserId: string): Promise<void> {
  await sql`DELETE FROM slack_users WHERE slack_user_id = ${slackUserId}`;
}

export async function slackUsersForAgent(sql: DB, agentId: string): Promise<SlackUserBinding[]> {
  return sql<SlackUserBinding[]>`
    SELECT slack_user_id, slack_team_id, agent_id, org_id, created_at
    FROM slack_users WHERE agent_id = ${agentId} ORDER BY created_at
  `;
}

// Codes live only in process memory — assumes a single node; a restart drops issued codes.

interface LinkCodeEntry { agent_id: string; org_id: string | null; issued_at: number; expires_at: number }
const LINK_CODES = new Map<string, LinkCodeEntry>();

/** Default code lifetime 10 minutes — time for a human to carry it over to Slack and type it. */
export const LINK_CODE_TTL_MS = 10 * 60 * 1000;

// 31 characters without the confusable ones (0 · O · 1 · I · L) — 6 characters give about 900 million codes, enough for a 10-minute, single-use code.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
function genCode(): string {
  let s = '';
  for (let i = 0; i < 6; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `MG-${s}`;
}

/** Call only from an authenticated context — the code carries the logged-in agent's identity. */
export function issueLinkCode(
  agentId: string,
  orgId: string | null,
  nowMs: number = Date.now(),
  ttlMs: number = LINK_CODE_TTL_MS,
): string {
  pruneExpiredLinkCodes(nowMs);
  const code = genCode();
  LINK_CODES.set(code, { agent_id: agentId, org_id: orgId, issued_at: nowMs, expires_at: nowMs + ttlMs });
  return code;
}

/** The code's organization has not installed the Slack workspace the code was entered in. The code is used up all the same. */
export class SlackLinkWorkspaceError extends Error {}

/** Null for a code that is unknown, used, expired or cut off; throws SlackLinkWorkspaceError for a workspace the code's organization did not install. */
export async function redeemLinkCode(
  sql: DB,
  code: string,
  slackUserId: string,
  slackTeamId: string | null,
  nowMs: number = Date.now(),
): Promise<SlackUserBinding | null> {
  const norm = (code ?? '').trim().toUpperCase();
  const entry = LINK_CODES.get(norm);
  if (!entry) return null;
  // Single use: remove at once on expiry or success (blocks guessing for reuse or retry).
  LINK_CODES.delete(norm);
  if (entry.expires_at < nowMs) return null;
  if (!slackUserId) return null;
  // A code issued before its person's tokens were cut off is cut off with them.
  const [cut] = await sql<Array<{ not_before: string | number }>>`SELECT not_before FROM subject_token_cutoffs WHERE sub = ${entry.agent_id}`;
  if (cut && entry.issued_at < Number(cut.not_before)) return null;
  if (!(await slackWorkspaceServesOrg(sql, slackTeamId, entry.org_id))) {
    throw new SlackLinkWorkspaceError('this Slack workspace is not installed for the organization the code was issued in');
  }
  await linkSlackUser(sql, slackUserId, slackTeamId, entry.agent_id, entry.org_id, nowMs);
  return {
    slack_user_id: slackUserId, slack_team_id: slackTeamId,
    agent_id: entry.agent_id, org_id: entry.org_id, created_at: nowMs,
  };
}

export function pruneExpiredLinkCodes(nowMs: number = Date.now()): void {
  for (const [code, e] of LINK_CODES) if (e.expires_at < nowMs) LINK_CODES.delete(code);
}

export function clearLinkCodesForTest(): void { assertUnsealed('clearLinkCodesForTest'); LINK_CODES.clear(); }

export interface SlackSlashPayload {
  user_id: string;          // 'Uxxxx' — the sender as verified by Slack (trusted)
  team_id?: string;
  command?: string;
  text: string;
}

export interface SlackResponse { response_type: 'ephemeral' | 'in_channel'; text: string }

function ephemeral(text: string): SlackResponse { return { response_type: 'ephemeral', text }; }

const SLACK_INBOX_LIMIT = 10;

const HELP = [
  '*sedeon* — usage:',
  '• `/sedeon link <code>` — link this Slack account with a code issued in agent-web',
  '• `/sedeon inbox` — show open messages (oldest first)',
  `• \`/sedeon inbox new\` — open messages, newest first (${SLACK_INBOX_LIMIT} at a time; the first line says how many are not shown)`,
  '• `/sedeon reply <id> <message>` — reply to a message',
  '• `/sedeon ack <id>` — acknowledge a message',
].join('\n');

export async function handleSlashCommand(
  sql: DB,
  p: SlackSlashPayload,
  nowMs: number = Date.now(),
): Promise<SlackResponse> {
  const parts = (p.text ?? '').trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] ?? '').toLowerCase();

  // link creates the binding, so it comes before the binding check — identity is proven by the user_id Slack verified and the one-time code.
  if (sub === 'link') {
    const code = parts[1];
    if (!code) return ephemeral('Usage: `/sedeon link <code>` (get a code in agent-web → Connect Slack)');
    let b: SlackUserBinding | null;
    try {
      b = await redeemLinkCode(sql, code, p.user_id, p.team_id ?? null, nowMs);
    } catch (err) {
      if (!(err instanceof SlackLinkWorkspaceError)) throw err;
      return ephemeral(':x: This Slack workspace is not installed for the organization the code was issued in. Link in a workspace that organization installed — get a new code in agent-web.');
    }
    if (!b) return ephemeral(':x: The code is invalid or has expired. Get a new code in agent-web.');
    return ephemeral(`:white_check_mark: Linked — this Slack account now acts as *${b.agent_id}*.`);
  }

  if (sub === '' || sub === 'help') return ephemeral(HELP);

  // Only commands below this line pass the binding check — put new commands below it.
  const bind = await getAgentForSlackUser(sql, p.user_id);
  if (!bind) {
    return ephemeral(':lock: No sedeon agent is linked. Get a code in agent-web and link first with `/sedeon link <code>`.');
  }
  if (sub === 'inbox' || sub === 'reply' || sub === 'ack') {
    const no = await slackLinkRefusal(sql, bind, sub === 'reply' ? 'messages:send' : 'messages:read', p.team_id);
    if (no) return ephemeral(`:lock: This Slack link cannot act for ${bind.agent_id} now — ${no}.`);
  }

  if (sub === 'inbox') {
    // The headline states the total open count, not the number shown — a truncated list must not look like the whole.
    const arg = (parts[1] ?? '').toLowerCase();
    if (arg !== '' && arg !== 'new') return ephemeral('Usage: `/sedeon inbox` (oldest first) · `/sedeon inbox new` (newest first)');
    const order = arg === 'new' ? 'newest' as const : 'oldest' as const;
    const { rows: msgs, window, newest_omitted_ts } = await inboxWindow(sql, { agent_id: bind.agent_id, limit: SLACK_INBOX_LIMIT, order, audit_actor: bind.agent_id, org: bind.org_id ?? null });
    if (msgs.length === 0) return ephemeral(':inbox_tray: No open messages.');
    const lines = msgs.map((m) =>
      `• \`${m.id}\` *${m.speech_act}* from ${m.from_agent}${m.to_agent !== bind.agent_id ? ' (cc)' : ''}${m.subject ? ` — ${m.subject}` : ''}`);
    return ephemeral([`:inbox_tray: ${inboxNote(window, newest_omitted_ts, 'slack')}`, ...lines,
      '_Reply: `/sedeon reply <id> <message>` · Acknowledge: `/sedeon ack <id>`_'].join('\n'));
  }

  if (sub === 'reply') {
    const id = parts[1];
    const text = parts.slice(2).join(' ');
    if (!id || !text) return ephemeral('Usage: `/sedeon reply <id> <message>`');
    const orig = await getMessage(sql, { id });
    if (!orig || await messageOfOtherOrgThanLink(sql, bind, id)) return ephemeral(`:x: Message \`${id}\` not found.`);
    if (orig.to_agent !== bind.agent_id && !(orig.cc_agents ?? []).includes(bind.agent_id)) {
      return ephemeral(':no_entry: You can only reply to messages addressed to you.');
    }
    try {
      await sendMessage(sql, {
        from_agent: bind.agent_id, to_agent: orig.from_agent, speech_act: 'INFORM',
        subject: orig.subject ? `Re: ${orig.subject}` : undefined,
        payload: { body: text }, reply_to: id, scope: 'slack:reply',
        ...(bind.org_id ? { org_id: bind.org_id } : {}), ts: nowMs,
      });
    } catch (err) {
      return ephemeral(`:x: Send failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    }
    return ephemeral(`:envelope_with_arrow: Reply sent to ${orig.from_agent}.`);
  }

  if (sub === 'ack') {
    const id = parts[1];
    if (!id) return ephemeral('Usage: `/sedeon ack <id>`');
    const orig = await getMessage(sql, { id });
    if (!orig || await messageOfOtherOrgThanLink(sql, bind, id)) return ephemeral(`:x: Message \`${id}\` not found.`);
    if (orig.to_agent !== bind.agent_id && !(orig.cc_agents ?? []).includes(bind.agent_id)) {
      return ephemeral(':no_entry: You can only acknowledge messages addressed to you.');
    }
    await ackMessage(sql, { message_id: id, actor: bind.agent_id, ts: nowMs });
    return ephemeral(`:white_check_mark: Acknowledged \`${id}\`.`);
  }

  return ephemeral(`Unknown command \`${sub}\`.\n${HELP}`);
}

export interface MessageEvent {
  user?: string;
  team?: string;
  channel?: string;
  thread_ts?: string;
  text?: string;
  bot_id?: string;
  subtype?: string;
}

export type DispatchResult =
  | { action: 'ignored'; reason: string }
  | { action: 'replied'; reply_id: string }
  | { action: 'acked'; reason?: 'already' };

export async function handleMessageEvent(
  sql: DB,
  event: MessageEvent,
  nowMs: number = Date.now(),
): Promise<DispatchResult> {
  // The bot's own messages → prevent an infinite loop (required).
  if (event.bot_id) return { action: 'ignored', reason: 'bot_message' };
  if (event.subtype) return { action: 'ignored', reason: 'subtype' };
  if (!event.user || !event.channel || !event.thread_ts || !event.text?.trim()) {
    return { action: 'ignored', reason: 'incomplete' };
  }
  const thread = await resolveSlackThread(sql, event.channel, event.thread_ts);
  if (!thread) return { action: 'ignored', reason: 'unknown_thread' };
  const bind = await getAgentForSlackUser(sql, event.user);
  if (!bind) return { action: 'ignored', reason: 'unmapped_user' };
  // Only the agent that received that notification may reply in its thread — blocks replies that barge into someone else's thread.
  if (bind.agent_id !== thread.agent_id) {
    return { action: 'ignored', reason: 'wrong_recipient' };
  }
  if (await slackLinkRefusal(sql, bind, 'messages:send', event.team)) return { action: 'ignored', reason: 'link_refused' };
  const orig = await getMessage(sql, { id: thread.message_id });
  if (!orig) return { action: 'ignored', reason: 'orig_gone' };
  if (await messageOfOtherOrgThanLink(sql, bind, thread.message_id)) return { action: 'ignored', reason: 'other_org' };

  const reply_id = await sendMessage(sql, {
    from_agent: bind.agent_id, to_agent: orig.from_agent, speech_act: 'INFORM',
    ...(orig.subject ? { subject: `Re: ${orig.subject}` } : {}),
    payload: { body: event.text.trim() },
    reply_to: thread.message_id, scope: 'slack:thread-reply',
    ...(bind.org_id ? { org_id: bind.org_id } : {}), ts: nowMs,
  });
  return { action: 'replied', reply_id };
}

export interface BlockActionPayload {
  user?: { id?: string };
  team?: { id?: string };
  channel?: { id?: string };
  actions?: Array<{ action_id?: string; value?: string }>;
}

export async function handleBlockAction(
  sql: DB,
  payload: BlockActionPayload,
  nowMs: number = Date.now(),
): Promise<DispatchResult> {
  const userId = payload.user?.id;
  const act = payload.actions?.[0];
  if (!userId || !act?.action_id) return { action: 'ignored', reason: 'incomplete' };

  // Buttons arrive on their own ingress, outside the slash and message paths — check the binding here too.
  const bind = await getAgentForSlackUser(sql, userId);
  if (!bind) return { action: 'ignored', reason: 'unmapped_user' };
  if (await slackLinkRefusal(sql, bind, 'messages:read', payload.team?.id)) return { action: 'ignored', reason: 'link_refused' };

  const m = act.action_id.match(/^sedeon_ack_(.+)$/);
  if (!m) return { action: 'ignored', reason: 'unknown_action' };
  const messageId = m[1]!;
  const orig = await getMessage(sql, { id: messageId });
  if (!orig) return { action: 'ignored', reason: 'message_gone' };
  if (await messageOfOtherOrgThanLink(sql, bind, messageId)) return { action: 'ignored', reason: 'other_org' };
  if (orig.to_agent !== bind.agent_id && !(orig.cc_agents ?? []).includes(bind.agent_id)) {
    return { action: 'ignored', reason: 'wrong_recipient' };
  }
  if (orig.acked_at) return { action: 'acked', reason: 'already' };
  await ackMessage(sql, { message_id: messageId, actor: bind.agent_id, ts: nowMs });
  return { action: 'acked' };
}

/** Change usage_hint together with the subcommands of handleSlashCommand and HELP. */
const SEDEON_SLASH = {
  command: '/sedeon',
  description: 'sedeon — inbox / reply / ack / link',
  usage_hint: '<inbox [new]|reply <id> <msg>|ack <id>|link <code>>',
  should_escape: false,
};

export interface ManifestOpts {
  appName?: string;
  socketMode?: boolean;
  requestUrl?: string;
}

export function buildSlackManifest(opts: ManifestOpts = {}): Record<string, unknown> {
  const socket = opts.socketMode ?? false;
  const name = opts.appName ?? 'sedeon';
  // Socket Mode ignores the url but the Slack schema requires it → placeholder.
  const slashUrl = socket ? 'https://sedeon.local/slack/commands' : (opts.requestUrl ?? '');
  if (!socket && !opts.requestUrl) {
    throw new Error('buildSlackManifest: HTTP mode (socketMode=false) requires requestUrl');
  }

  // HTTP mode receives only slash commands — reading thread replies and DMs, and event subscriptions, belong to Socket Mode only.
  const botScopes = socket
    ? ['app_mentions:read', 'chat:write', 'commands', 'channels:history', 'groups:history',
       'im:history', 'im:read', 'im:write', 'users:read', 'files:read', 'files:write']
    : ['commands', 'chat:write'];

  const settings: Record<string, unknown> = {
    interactivity: { is_enabled: true, ...(socket ? {} : { request_url: slashUrl }) },
    org_deploy_enabled: false,
    socket_mode_enabled: socket,
    token_rotation_enabled: false,
  };
  if (socket) {
    settings['event_subscriptions'] = {
      bot_events: ['app_mention', 'message.im', 'message.channels', 'message.groups'],
    };
  }

  return {
    display_information: { name },
    features: {
      bot_user: { display_name: name, always_online: true },
      slash_commands: [{ ...SEDEON_SLASH, url: slashUrl }],
      // The messages tab must be writable for a user to reply to the bot's DM — when off, nothing reaches handleMessageEvent.
      app_home: {
        home_tab_enabled: false,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
    },
    oauth_config: { scopes: { bot: botScopes } },
    settings,
  };
}
