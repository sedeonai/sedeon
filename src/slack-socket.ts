import { assertUnsealed } from './seal.ts';
import type { DB } from './db.ts';
import { handleSlashCommand, handleMessageEvent, handleBlockAction } from './slack-inbound.ts';

export interface SlackSocketLike {
  on(event: string, listener: (...args: any[]) => void): unknown;
  start(): Promise<unknown>;
  disconnect(): Promise<unknown>;
}

/** Keep only one socket per process — with two, each receives the same event and handles it twice. */
let activeClient: SlackSocketLike | null = null;

/** The library (@slack/socket-mode 2.x) puts the payload in ctx.body, and emits events_api events under the inner name ('message' etc.). */
export function wireSocketClient(sql: DB, client: SlackSocketLike): void {
  client.on('slash_commands', async (ctx: { ack: (resp?: any) => Promise<void>; body: any }) => {
    try {
      const p = ctx.body ?? {};
      const resp = await handleSlashCommand(sql, {
        user_id: p.user_id ?? '',
        ...(p.team_id ? { team_id: p.team_id } : {}),
        ...(p.command ? { command: p.command } : {}),
        text: p.text ?? '',
      });
      await ctx.ack(resp);
    } catch (err) {
      console.error('[slack-socket] slash error:', err instanceof Error ? err.message : err);
      try { await ctx.ack({ response_type: 'ephemeral', text: 'Internal error processing command.' }); } catch { /* ack itself failed — ignore */ }
    }
  });

  client.on('message', async (ctx: { ack: () => Promise<void>; event?: any; body?: any }) => {
    try { await ctx.ack(); } catch { }
    const event = ctx.event ?? ctx.body?.event ?? ctx.body;
    if (event?.type !== 'message') return;
    try {
      await handleMessageEvent(sql, {
        ...(event.user ? { user: event.user } : {}),
        ...(event.team ? { team: event.team } : {}),
        ...(event.channel ? { channel: event.channel } : {}),
        ...(event.thread_ts ? { thread_ts: event.thread_ts } : {}),
        ...(event.text ? { text: event.text } : {}),
        ...(event.bot_id ? { bot_id: event.bot_id } : {}),
        ...(event.subtype ? { subtype: event.subtype } : {}),
      });
    } catch (err) {
      console.error('[slack-socket] message handler error:', err instanceof Error ? err.message : err);
    }
  });

  client.on('interactive', async (ctx: { ack: () => Promise<void>; body: any }) => {
    try { await ctx.ack(); } catch { }
    const body = ctx.body;
    if (body?.type !== 'block_actions') return;
    try {
      await handleBlockAction(sql, {
        ...(body.user ? { user: body.user } : {}),
        ...(body.team ? { team: body.team } : {}),
        ...(body.channel ? { channel: body.channel } : {}),
        ...(body.actions ? { actions: body.actions } : {}),
      });
    } catch (err) {
      console.error('[slack-socket] block action error:', err instanceof Error ? err.message : err);
    }
  });

  client.on('error', (err: unknown) => {
    console.error('[slack-socket] error:', err instanceof Error ? err.message : err);
  });
}

export async function startSlackSocket(opts: {
  sql: DB; appToken: string;
  clientFactory?: (appToken: string) => SlackSocketLike;
}): Promise<{ stop(): Promise<void> }> {
  if (activeClient) {
    try { await activeClient.disconnect(); } catch { }
    activeClient = null;
  }
  const client: SlackSocketLike = opts.clientFactory
    ? opts.clientFactory(opts.appToken)
    : await loadRealSocketClient(opts.appToken);
  activeClient = client;
  wireSocketClient(opts.sql, client);
  await client.start();
  return {
    async stop() {
      if (activeClient === client) activeClient = null;
      try { await client.disconnect(); } catch { }
    },
  };
}

async function loadRealSocketClient(appToken: string): Promise<SlackSocketLike> {
  const { SocketModeClient } = await import('@slack/socket-mode');
  return new SocketModeClient({ appToken }) as unknown as SlackSocketLike;
}

export function clearSlackSocketForTest(): void { assertUnsealed('clearSlackSocketForTest'); activeClient = null; }
