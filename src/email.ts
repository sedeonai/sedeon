import type { DB } from './db.ts';

export interface AgentEmail { agent_id: string; email: string; created_at: number }

export async function getAgentEmail(sql: DB, agentId: string): Promise<AgentEmail | null> {
  const rows = await sql<AgentEmail[]>`SELECT agent_id, email, created_at FROM agent_emails WHERE agent_id = ${agentId}`;
  return rows[0] ?? null;
}

export async function setAgentEmail(sql: DB, agentId: string, email: string, ts: number): Promise<void> {
  await sql`
    INSERT INTO agent_emails (agent_id, email, created_at)
    VALUES (${agentId}, ${email}, ${ts})
    ON CONFLICT (agent_id) DO UPDATE SET email = ${email}, created_at = ${ts}
  `;
}

export async function deleteAgentEmail(sql: DB, agentId: string): Promise<void> {
  await sql`DELETE FROM agent_emails WHERE agent_id = ${agentId}`;
}

export function isValidEmail(s: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

/** The sender may resend after the lease expires — carry idempotency_key so the receiver can drop duplicates. */
export type EmailTransport = (msg: { to: string; subject: string; text: string; idempotency_key?: string }) => Promise<boolean>;

export function makeWebhookTransport(webhookUrl: string | undefined, fetchImpl: typeof fetch = fetch): EmailTransport {
  if (!webhookUrl) return async () => false;
  return async ({ to, subject, text, idempotency_key }) => {
    try {
      const res = await fetchImpl(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(idempotency_key ? { 'Idempotency-Key': idempotency_key } : {}) },
        body: JSON.stringify({ to, subject, text, ...(idempotency_key ? { idempotency_key } : {}) }),
      });
      return res.ok;
    } catch (err) {
      console.error('[email] send failed:', err instanceof Error ? err.message : err);
      return false;
    }
  };
}

export interface EmailNotifyInput {
  to_agent: string;
  cc_agents?: string[];
  from_agent: string;
  speech_act: string;
  subject: string | null;
  body?: string | null;
  message_id: string;
  appBaseUrl: string;
}

export function buildEmailSubject(input: EmailNotifyInput): string {
  return `[sedeon] ${input.from_agent} · ${input.speech_act}${input.subject ? `: ${input.subject}` : ''}`;
}

export function buildEmailText(input: EmailNotifyInput, recipientIsCc: boolean): string {
  const link = `${input.appBaseUrl.replace(/\/$/, '')}/?msg=${encodeURIComponent(input.message_id)}`;
  const lines = [
    `${input.from_agent} sent ${recipientIsCc ? 'a message you were Cc’d on' : 'you a message'} (${input.speech_act}).`,
    '',
    input.subject ? `Subject: ${input.subject}` : '(no subject)',
  ];
  if (input.body?.trim()) { lines.push('', input.body.trim()); }
  lines.push('', `Open in sedeon: ${link}`);
  return lines.join('\n');
}

export async function notifyEmailOnMessage(sql: DB, input: EmailNotifyInput, transport: EmailTransport): Promise<number> {
  const recipients: Array<{ agent: string; cc: boolean }> = [
    { agent: input.to_agent, cc: false },
    ...((input.cc_agents ?? []).map(a => ({ agent: a, cc: true }))),
  ];
  let sent = 0;
  for (const r of recipients) {
    try {
      const addr = await getAgentEmail(sql, r.agent);
      if (!addr) continue;
      const ok = await transport({ to: addr.email, subject: buildEmailSubject(input), text: buildEmailText(input, r.cc) });
      if (ok) sent++;
    } catch (err) {
      console.error('[email] notify failed:', err instanceof Error ? err.message : err);
    }
  }
  return sent;
}
