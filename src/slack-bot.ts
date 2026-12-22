import type { SlackInstall } from './slack-install.ts';
import { decryptBotToken } from './slack-install.ts';
import { clipWithMarker } from './list-window.ts';

export interface SlackBotNotifyInput {
  install: SlackInstall;
  kek: Buffer;
  /** chat.postMessage opens a DM with that person when given a user id as channel. */
  to_slack_user_id: string;
  from_agent: string;
  speech_act: string;
  subject: string | null;
  body: string | null;
  message_id: string;
  appBaseUrl: string;
}

export interface BlockKitPayload {
  text: string;
  blocks: Array<Record<string, unknown>>;
  channel: string;
}

/** Block Kit section text limit (Slack rejects sections over 3000 chars with invalid_blocks) — leaves room for the marker. */
export const SLACK_SECTION_MAX_CHARS = 2900;
/** Limit for the top-level text (notification and search fallback) — Slack truncates text over 40,000 chars. */
export const SLACK_TEXT_MAX_CHARS = 39_000;
const SLACK_CLIP_HOW = 'open in sedeon (button below) for the full text';

export function buildNotificationPayload(input: SlackBotNotifyInput): BlockKitPayload {
  const link = `${input.appBaseUrl.replace(/\/$/, '')}/?msg=${encodeURIComponent(input.message_id)}`;
  const subject = input.subject?.trim() || '(no subject)';
  // text is used for push notifications and the search fallback, so it carries the full body — a block section may be truncated.
  const textLines = [
    `:envelope: *${input.from_agent}* sent you a *${input.speech_act}*`,
    `*${subject}*`,
  ];
  if (input.body?.trim()) textLines.push(input.body.trim());
  const text = clipWithMarker(textLines.join('\n'), SLACK_TEXT_MAX_CHARS, SLACK_CLIP_HOW);

  // The action_id format 'sedeon_ack_<message_id>' is parsed by handleBlockAction in slack-inbound — change them together.
  const blocks: BlockKitPayload['blocks'] = [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `:envelope: *${input.from_agent}* sent you a *${input.speech_act}*` },
    },
    { type: 'section', text: { type: 'mrkdwn', text: `*${clipWithMarker(subject, SLACK_SECTION_MAX_CHARS - 2, SLACK_CLIP_HOW)}*` } },
  ];
  if (input.body?.trim()) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: clipWithMarker(input.body.trim(), SLACK_SECTION_MAX_CHARS, SLACK_CLIP_HOW) } });
  }
  blocks.push({
    type: 'actions',
    elements: [
      {
        type: 'button',
        text: { type: 'plain_text', text: 'Ack', emoji: false },
        style: 'primary',
        action_id: `sedeon_ack_${input.message_id}`,
        value: input.message_id,
      },
      {
        type: 'button',
        text: { type: 'plain_text', text: 'Open in sedeon', emoji: false },
        url: link,
      },
    ],
  });
  blocks.push({
    type: 'context',
    elements: [
      { type: 'mrkdwn', text: '_Reply in this message\'s thread._' },
    ],
  });

  return { text, blocks, channel: input.to_slack_user_id };
}

export interface PostResult {
  ok: boolean;
  channel?: string;
  ts?: string;
  error?: string;
}

/** Never throws on failure; returns ok:false with an error code. */
export async function postBotNotification(
  input: SlackBotNotifyInput,
  fetchImpl: typeof fetch = fetch,
): Promise<PostResult> {
  const payload = buildNotificationPayload(input);
  let token: string;
  try { token = decryptBotToken(input.install, input.kek); }
  catch (err) {
    return { ok: false, error: 'decrypt_failed' };
  }
  try {
    const res = await fetchImpl('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json() as { ok: boolean; channel?: string; ts?: string; error?: string };
    if (!data.ok) return { ok: false, error: data.error ?? 'unknown' };
    return { ok: true, channel: data.channel, ts: data.ts };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'fetch_failed' };
  }
}

/** Sends text only, with no buttons or thread record — an event notification is not a message, so a reply to it does not become a message. */
export async function postBotText(
  input: { install: SlackInstall; kek: Buffer; to_slack_user_id: string; text: string },
  fetchImpl: typeof fetch = fetch,
): Promise<PostResult> {
  let token: string;
  try { token = decryptBotToken(input.install, input.kek); }
  catch { return { ok: false, error: 'decrypt_failed' }; }
  try {
    const res = await fetchImpl('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ channel: input.to_slack_user_id, text: clipWithMarker(input.text, SLACK_TEXT_MAX_CHARS, 'open the External page for the rest'), unfurl_links: false }),
    });
    const data = await res.json() as { ok: boolean; channel?: string; ts?: string; error?: string };
    if (!data.ok) return { ok: false, error: data.error ?? 'unknown' };
    return { ok: true, ...(data.channel ? { channel: data.channel } : {}), ...(data.ts ? { ts: data.ts } : {}) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'fetch_failed' };
  }
}
