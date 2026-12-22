import type { DB } from './db.ts';
import { encryptPrivate, decryptPrivate } from './orgkeys.ts';

export interface SlackInstall {
  slack_team_id: string;
  org_id: string;
  bot_token_enc: string;        // plaintext X — decrypt only with decryptBotToken
  bot_user_id: string | null;
  team_name: string | null;
  created_at: number;
}

/** The workspace is installed for another organization on this server. */
export class SlackTeamTakenError extends Error {}

export async function setSlackInstall(
  sql: DB,
  opts: {
    slack_team_id: string;
    org_id: string;
    bot_token: string;
    bot_user_id?: string | null;
    team_name?: string | null;
    kek: Buffer;
    ts: number;
  },
): Promise<void> {
  if (!opts.bot_token.startsWith('xoxb-')) {
    throw new Error("setSlackInstall: bot_token must start with 'xoxb-'");
  }
  const enc = encryptPrivate(opts.bot_token, opts.kek);
  // Reinstalling replaces the organization's own install; another organization's row is left as it is.
  const rows = await sql`
    INSERT INTO slack_installs (slack_team_id, org_id, bot_token_enc, bot_user_id, team_name, created_at)
    VALUES (${opts.slack_team_id}, ${opts.org_id}, ${enc}, ${opts.bot_user_id ?? null}, ${opts.team_name ?? null}, ${opts.ts})
    ON CONFLICT (slack_team_id) DO UPDATE SET
      bot_token_enc = ${enc},
      bot_user_id   = ${opts.bot_user_id ?? null},
      team_name     = ${opts.team_name ?? null},
      created_at    = ${opts.ts}
    WHERE slack_installs.org_id = ${opts.org_id}
    RETURNING slack_team_id
  `;
  if (rows.length === 0) {
    throw new SlackTeamTakenError(`Slack workspace ${opts.slack_team_id} is installed for another organization on this server — it has to be removed there first`);
  }
}

export async function getSlackInstall(sql: DB, teamId: string): Promise<SlackInstall | null> {
  const rows = await sql<SlackInstall[]>`
    SELECT slack_team_id, org_id, bot_token_enc, bot_user_id, team_name, created_at
    FROM slack_installs WHERE slack_team_id = ${teamId}
  `;
  return rows[0] ?? null;
}

/** One install per org is only an assumption, not enforced — with more than one this returns only the most recent, so use listSlackInstallsByOrg when you need all. */
export async function getSlackInstallByOrg(sql: DB, orgId: string): Promise<SlackInstall | null> {
  const rows = await sql<SlackInstall[]>`
    SELECT slack_team_id, org_id, bot_token_enc, bot_user_id, team_name, created_at
    FROM slack_installs WHERE org_id = ${orgId}
    ORDER BY created_at DESC, slack_team_id
    LIMIT 1
  `;
  return rows[0] ?? null;
}

export async function listSlackInstallsByOrg(sql: DB, orgId: string): Promise<SlackInstall[]> {
  return sql<SlackInstall[]>`
    SELECT slack_team_id, org_id, bot_token_enc, bot_user_id, team_name, created_at
    FROM slack_installs WHERE org_id = ${orgId}
    ORDER BY created_at DESC, slack_team_id
  `;
}

export async function deleteSlackInstallsByOrg(sql: DB, orgId: string): Promise<string[]> {
  const rows = await sql<Array<{ slack_team_id: string }>>`
    DELETE FROM slack_installs WHERE org_id = ${orgId} RETURNING slack_team_id
  `;
  return rows.map((r) => r.slack_team_id).sort();
}

export async function deleteSlackInstall(sql: DB, teamId: string): Promise<void> {
  await sql`DELETE FROM slack_installs WHERE slack_team_id = ${teamId}`;
}

export async function listSlackInstalls(sql: DB): Promise<SlackInstall[]> {
  return sql<SlackInstall[]>`
    SELECT slack_team_id, org_id, bot_token_enc, bot_user_id, team_name, created_at
    FROM slack_installs ORDER BY created_at
  `;
}

/** Use the returned token right away and discard it — never put it in logs, the DB, or error messages. Throws if tampered with. */
export function decryptBotToken(install: SlackInstall, kek: Buffer): string {
  return decryptPrivate(install.bot_token_enc, kek);
}

export interface SlackThread {
  channel_id: string;
  thread_ts: string;
  message_id: string;
  agent_id: string;
  org_id: string | null;
  created_at: number;
}

export async function recordSlackThread(
  sql: DB,
  opts: { channel_id: string; thread_ts: string; message_id: string; agent_id: string; org_id?: string | null; ts: number },
): Promise<void> {
  await sql`
    INSERT INTO slack_threads (channel_id, thread_ts, message_id, agent_id, org_id, created_at)
    VALUES (${opts.channel_id}, ${opts.thread_ts}, ${opts.message_id}, ${opts.agent_id}, ${opts.org_id ?? null}, ${opts.ts})
    ON CONFLICT (channel_id, thread_ts) DO UPDATE SET
      message_id = ${opts.message_id}, agent_id = ${opts.agent_id},
      org_id = ${opts.org_id ?? null}, created_at = ${opts.ts}
  `;
}

/** null means this is not the thread of a notification we posted — this table is the only basis for that judgement. */
export async function resolveSlackThread(
  sql: DB,
  channelId: string,
  threadTs: string,
): Promise<SlackThread | null> {
  const rows = await sql<SlackThread[]>`
    SELECT channel_id, thread_ts, message_id, agent_id, org_id, created_at
    FROM slack_threads WHERE channel_id = ${channelId} AND thread_ts = ${threadTs}
  `;
  return rows[0] ?? null;
}
