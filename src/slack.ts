import type { DB } from './db.ts';

export interface SlackHook { agent_id: string; webhook_url: string; created_at: number }

export async function getSlackHook(sql: DB, agentId: string): Promise<SlackHook | null> {
  const rows = await sql<SlackHook[]>`
    SELECT agent_id, webhook_url, created_at FROM slack_hooks WHERE agent_id = ${agentId}
  `;
  return rows[0] ?? null;
}

export async function setSlackHook(sql: DB, agentId: string, webhookUrl: string, ts: number): Promise<void> {
  await sql`
    INSERT INTO slack_hooks (agent_id, webhook_url, created_at)
    VALUES (${agentId}, ${webhookUrl}, ${ts})
    ON CONFLICT (agent_id) DO UPDATE SET webhook_url = ${webhookUrl}, created_at = ${ts}
  `;
}

export async function deleteSlackHook(sql: DB, agentId: string): Promise<void> {
  await sql`DELETE FROM slack_hooks WHERE agent_id = ${agentId}`;
}

/** The server POSTs to this URL, so it stays pinned to https hooks.slack.com — anything else would let a user aim requests at arbitrary hosts. */
export function isValidSlackWebhook(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'hooks.slack.com';
  } catch { return false; }
}

export interface NotifyInput {
  to_agent: string;
  from_agent: string;
  speech_act: string;
  subject: string | null;
  body?: string | null;
  message_id: string;
  appBaseUrl: string;
}

export function buildSlackPayload(input: NotifyInput): { text: string } {
  const link = `${input.appBaseUrl.replace(/\/$/, '')}/?msg=${encodeURIComponent(input.message_id)}`;
  const subject = input.subject?.trim() || '(no subject)';
  const lines = [
    `:envelope: *${input.from_agent}* sent you a *${input.speech_act}*`,
    `*${subject}*`,
  ];
  if (input.body && input.body.trim()) lines.push(input.body.trim());
  lines.push(`<${link}|Open in sedeon →>`);
  return { text: lines.join('\n') };
}

/** Never throws — a Slack failure must not affect message delivery. */
export async function notifyOnMessage(
  sql: DB,
  input: NotifyInput,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const hook = await getSlackHook(sql, input.to_agent);
    if (!hook) return false;
    const payload = buildSlackPayload(input);
    const res = await fetchImpl(hook.webhook_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return res.ok;
  } catch (err) {
    console.error('[slack] notify failed:', err instanceof Error ? err.message : err);
    return false;
  }
}
