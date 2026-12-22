import { assertUnsealed } from './seal.ts';
import { Hono, type Context } from 'hono';
import { seesConfidentialCaps } from './visibility.ts';
import type { ServerWebSocket } from 'bun';
import type { DB } from './db.ts';
import { openDb } from './db.ts';
import { verifyToken, loadKeysFromEnv, generateTestKeyPair, issueToken, revokeWithAudit, keyFingerprint, cutOffSubjectTokens, predatesCutoff, tokenStanding, TokenRefusedError } from './auth.ts';
import { loadKek, rotateOrgKey, getActiveSigningKey, getVerifyKey, listOrgKeys, pruneRetiredKeys } from './orgkeys.ts';
import {
  createMeeting, getMeeting, listParticipants, postTurn,
  adjournMeeting, reconveneMeeting, closeMeeting, addParticipant,
  awaitingMeetingsForAgent, resumeIfReady, spawnDecisionMeeting,
  getVisibleTurns, revealMeeting, listMeetings, listCalls,
  type MeetingKind, type MeetingOutcome, type Criticality,
} from './meetings.ts';
import { enqueueJob } from './jobs.ts';
import { observeTriggerFromEnv, turnModuloThresholdFromEnv } from './triggers.ts';
import type { NoiseClassifier } from './noise.ts';
import { grantUserAgent, revokeUserAgent, grantBeliefRead, revokeBeliefRead, getSharedBeliefs, isBeliefHolder, holderShareRefusal } from './perms.ts';
import { audit } from './perms.ts';
import { ensureOrg, renameOrg, addOrgMember, removeOrgMember, StandingResidentRemovalError, isOrgMember, listOrgs, listOrgMembers, belongsToOrg } from './perms.ts';
import { now } from './db.ts';
import { sendMessage, ackMessage, getMessage, setPostSendNotifyHook } from './messages.ts';
import type { ExecutionPurpose } from './execution.ts';
import { getSlackHook, setSlackHook, deleteSlackHook, isValidSlackWebhook, notifyOnMessage } from './slack.ts';
import { verifySlackSignature, handleSlashCommand, issueLinkCode, slackUsersForAgent, slackLinkCarriesOrg, slackLinkRefusal, unlinkSlackUser, getAgentForSlackUser, LINK_CODE_TTL_MS } from './slack-inbound.ts';
import { verifyGithubSignature, handleGithubWebhook } from './github-webhook.ts';
import { setSlackInstall, getSlackInstall, recordSlackThread, SlackTeamTakenError } from './slack-install.ts';
import { postBotNotification, postBotText } from './slack-bot.ts';
import { getAgentEmail, setAgentEmail, deleteAgentEmail, isValidEmail, makeWebhookTransport, buildEmailSubject, buildEmailText, type EmailTransport } from './email.ts';
import { drainOutbox, drainEventOutbox, renderEventDigest, type OutboxRow, type OutboxMessage, type OutboxDeliverResult, type EventBatch } from './message-outbox.ts';
import { putAttachment, getAttachment, canDownload, attachmentInOrg, attachmentsForSend, MAX_ATTACHMENT_BYTES, UnsentAttachmentLimitError, type AttachmentRef } from './attachments.ts';
import { getIdentityByEmail, linkIdentity, unlinkIdentity, listIdentities, loginOrgOf, IdentityLinkedElsewhereError, makeGoogleVerifier, googleVouchesFor, bindGoogleAccount, type GoogleVerifier } from './oidc.ts';
import { getActiveOrgMemories, getOrgPreamble, setOrgMemory, revokeCanon, getCanonBeliefs, setCanonConfidential } from './org.ts';
import { isServerSenderId, ReservedAgentIdError } from './server-senders.ts';
import { AGENT_KINDS, AgentIdTakenError, registerAgent, getAgent, listAgents, bindIdentity, ratifyIdentityBinding, proposedBindingAuthor, revokeIdentity, listIdentityBindings } from './principals.ts';
import { inCallerOrg, agentInCallerOrg, agentOpenToOrg, outsideOrgText, targetOrg, messageOutsideOrg, type OrgScopedKind } from './org-scope.ts';
import type { SpeechAct } from './types.ts';
import type { ResourceAmount } from './resource-consumption.ts';
import type { CryptoKey } from 'jose';
import type { PubSubPublisher, PubSubSubscriber } from './pubsub.ts';
import { CapGrantRefusedError } from './cap-source.ts';
import { countedWindow, probeWindow, windowNote, type ListWindow } from './list-window.ts';
import { streamSSE } from 'hono/streaming';
import { bodyLimit } from 'hono/body-limit';
import { AGENT_EVENTS_CHANNEL, CONTROL_CHANNEL, readAgentEvents, resumePoint, eventCursor, markDelivered, markReturned, eventSummary, lastAgentEventSeq, pruneAgentEvents, eventOfOtherOrg,
  EXCLUSIVE_CONSUMERS, HOLDER_RE, acquireStreamLease, renewStreamLease, releaseStreamLease } from './agent-events.ts';
import { startEventListen, type ListenHealth } from './event-listen.ts';
import { startPeriodic, periodicIntervalMs, runJobsChild, type PeriodicHealth, type RunResult } from './periodic.ts';
import { switchOn } from './switches.ts';
import { cliPrefix } from './cli-hint.ts';

export interface ConnectionData {
  agent_id: string;
  caps: readonly string[];
  jti: string;
  connected_at: number;
  org_id?: string;
  // A connection can outlive its token — carry the token so its state is rechecked on every message.
  iss: string; iat: number; iat_ms?: number; exp: number;
  /** The MCP client connection the token belongs to — ending it closes this socket. */
  grant?: string;
}

export const connections = new Map<string, Set<ServerWebSocket<ConnectionData>>>();
/** A WebSocket carries messages (read, send, acknowledge), meeting turns and organization updates — a token with none of these capabilities has no use for one. */
const WS_CAPS = ['admin:read', 'admin:write', 'messages:read', 'messages:send', 'meeting:convene', 'memory:read'];
/** At most this many open WebSockets per subject — a screen in a browser tab holds one. */
export const WS_CONNECTIONS_PER_SUBJECT = 10;

/** Idle limit (seconds) for one POST /api/memories/ask request — Bun's default 10 s closes the connection mid reader loop. Bun's maximum is 255. */
const ASK_REQUEST_TIMEOUT_S = 240;

export function getConnectionCount(): number {
  let total = 0;
  for (const set of connections.values()) total += set.size;
  return total;
}

export function getConnectionsForAgent(agent_id: string): Set<ServerWebSocket<ConnectionData>> | undefined {
  return connections.get(agent_id);
}

/** Close open connections of a revoked token (jti) or of a principal (sub) whose cutoff moved up — revocation must reach connections that are already open. */
export function closeConnectionsFor(o: { jti?: string; sub?: string; grant?: string; reason: string }): number {
  let n = 0;
  for (const [agent, set] of connections) {
    for (const ws of set) {
      if ((o.sub && agent === o.sub) || (o.jti && ws.data.jti === o.jti) || (o.grant && ws.data.grant === o.grant)) {
        try { ws.close(4401, o.reason.slice(0, 100)); n++; } catch { /* already closed */ }
      }
    }
  }
  return n;
}

export function clearConnectionsForTest(): void { assertUnsealed('clearConnectionsForTest');
  for (const set of connections.values()) {
    for (const ws of set) {
      try { ws.close(1000, 'test cleanup'); } catch { /* may already be closed */ }
    }
  }
  connections.clear();
}

export interface ServerOpts {
  port?: number;
  periodic?: { intervalMs?: number; run?: () => Promise<RunResult> };
  /** Enable only the product entry point — tests rewrite the registry in the same process. */
  sealExtensions?: boolean;
  sql?: DB;
  publicKey?: CryptoKey | Uint8Array;
  /** The private half of publicKey — without it a server given publicKey verifies tokens but issues none (POST /api/tokens, OAuth). */
  privateKey?: CryptoKey | Uint8Array;
  /** null starts without a KEK — unlike omitting it (undefined), it does not look at env SEDEON_KEK. */
  kek?: Buffer | null;
  expectedIss?: string;
  publisher?: PubSubPublisher;
  subscriber?: PubSubSubscriber;
  agentAppUrl?: string;
  webDirs?: { console?: string; app?: string };
  slackFetch?: typeof fetch;
  slackSigningSecret?: string;
  emailTransport?: EmailTransport;
  googleClientId?: string;
  googleVerifier?: GoogleVerifier;
  /** The address clients use (SEDEON_PUBLIC_URL) — default http://localhost:<port>. */
  publicUrl?: string;
  /** Limits of the MCP entrance over HTTP (src/mcp-http.ts) — tests shorten them. */
  mcpHttp?: Partial<Pick<import('./mcp-http.ts').McpHttpOpts, 'sessionsPerSubject' | 'maxSessions' | 'idleMs' | 'minTokenLifeSec' | 'waitMarginMs'>>;
  /** OAuth lifetimes and limits (src/oauth.ts) — the environment sets them; tests shorten them here. */
  oauth?: Partial<import('./oauth.ts').OAuthConfig>;
  /** The proxy whose forwarded client address is believed (a name or an address) — the environment sets it (SEDEON_TRUSTED_PROXY); tests set it here. */
  trustedProxy?: string;
}

export interface ServerHandle {
  server: ReturnType<typeof Bun.serve>;
  stop(): Promise<void>;
}

/** Support and dissent have different costs of a false positive (a dissent false positive buries legitimate dissent), so each side can be tuned separately. */
function resolveNearDupThreshold(sideEnvKey: string): number | undefined {
  const side = Number(process.env[sideEnvKey]);
  if (Number.isFinite(side)) return side;
  const shared = Number(process.env['SEDEON_NEAR_DUP_THRESHOLD']);
  return Number.isFinite(shared) ? shared : undefined;
}

type AppEnv = {
  /** Set by the HTTP server for each request (absent for calls made inside the process). */
  Bindings: { ip?: string | null };
  Variables: { actor: string; caps: readonly string[]; org_id: string; jti: string;
  /** Carried so a long-lived response (the event stream) rechecks the token state every minute. */
  token: { jti: string; iss: string; sub: string; iat: number; iat_ms?: number; exp: number; grant?: string } } };
type AppCtx = Context<AppEnv>;

/** The largest request body /api accepts, except an upload (one file of MAX_ATTACHMENT_BYTES) and GitHub's webhook deliveries. */
export const MAX_API_BODY_BYTES = 2 * 1024 * 1024;

export async function startServer(opts: ServerOpts = {}): Promise<ServerHandle> {
  const sql = opts.sql ?? openDb();
  // Read the send gate config before the packages — before package code in the same process can change env.
  if (opts.sealExtensions === true) { const { announceSendGate } = await import('./send-gate/gate.ts'); await announceSendGate({ probe: true }); }
  { const { registerExtensions } = await import('./extension-bootstrap.ts'); await registerExtensions(sql, 'serve', { seal: opts.sealExtensions === true }); }
  // The send gate is off by default (it holds an external judging API key), so it notifies instead of blocking — the tool count changes with the install, so count it on every /health call.
  const gateState = (await (await import('./send-gate/config.ts')).sendGateConfig()).state;
  const { installedWriteTools } = await import('./adapter-tools.ts');
  const sendGateHealth = () => { const w = installedWriteTools().length; return { state: gateState, external_write_tools: w, unchecked_external_writes: gateState !== 'on' && w > 0 }; };
  { const h = sendGateHealth(); if (h.unchecked_external_writes) console.error(`[send-gate] WARNING: ${h.external_write_tools} external write tool(s) installed and the send check is ${h.state} — residents write to external systems without it (doc/configuration.md §5 Send gate)`); }
  const port = opts.port ?? Number(process.env['SEDEON_SERVE_PORT'] ?? '8787');
  // No PEM keys configured: generate an ephemeral key pair so REST, /health and POST /api/tokens work without JWT setup.
  const hasPemKeys = !!process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'];
  const keyPair = opts.publicKey
    ? { publicKey: opts.publicKey, privateKey: opts.privateKey as CryptoKey | Uint8Array | undefined }
    : hasPemKeys
      ? await loadKeysFromEnv()
      : await generateTestKeyPair();
  const publicKey = keyPair.publicKey;
  const privateKey = ('privateKey' in keyPair ? keyPair.privateKey : undefined) ?? undefined;
  const globalKeyFp = await keyFingerprint(publicKey);

  // Do not merge null and undefined with ?? — if null leaked into env, the 'no KEK' test would depend on the developer's env.
  const kek = opts.kek === null ? null : (opts.kek ?? loadKek());
  const keyResolver = async (kid: string) => {
    const vk = await getVerifyKey(sql, kid);
    return vk ? { publicKey: vk.publicKey, org_id: vk.org_id } : null;
  };

  const app = new Hono<AppEnv>();

  // ok means the process responds — events still arrive through the periodic re-read when the notification connection drops, so events_listen reports that state separately.
  // last_error is not included — this is an unauthenticated surface and a DB error message can contain a host or user name.
  let listenHealth: (() => ListenHealth) | null = null;
  let periodicHealth: (() => PeriodicHealth) | null = null;
  // Tokens without an org claim are refused — they would open a path that ignores the organization. Both verification points, REST and WebSocket, check this.
  const requireOrgClaim = (await import('./token-policy.ts')).orgClaimRequired();
  const NO_ORG_CLAIM = 'no_org_claim — a token used against this server must name its organization (operator diagnostics: SEDEON_REQUIRE_ORG_CLAIM=off)';
  // Unauthenticated surface, so only counts are included, no ids — the refresh is woken by requests without a timer, so the first request may see null.
  let readiness: (Awaited<ReturnType<typeof import('./org-readiness.ts').readinessSummary>> & { at: number }) | null = null;
  let readinessBusy = false;
  const readinessHealth = () => {
    if (!readinessBusy && (!readiness || now() - readiness.at > 300_000)) {
      readinessBusy = true;
      void import('./org-readiness.ts').then((m) => m.readinessSummary(sql)).then((s) => { readiness = { ...s, at: now() }; })
        .catch(() => { /* a failed check does not break /health */ }).finally(() => { readinessBusy = false; });
    }
    return readiness;
  };
  app.get('/health', (c) => c.json({ ok: true, connections: getConnectionCount(),
    ...(listenHealth ? { events_listen: (({ last_error: _omit, ...h }) => h)(listenHealth()) } : {}),
    ...(periodicHealth ? { periodic: periodicHealth() } : {}),
    send_gate: sendGateHealth(), org_readiness: readinessHealth() }));

  // Paths are written as strings — the route surface test (test/mcp-surface-coverage.test.ts) reads the unauthenticated routes from these lines (registering them in a loop would hide them).
  {
    const { defaultWebMounts, serveWebMount, landingPage } = await import('./web-static.ts');
    const mounts = defaultWebMounts(opts.webDirs);
    const consoleMount = mounts.find((m) => m.prefix === '/console')!, appMount = mounts.find((m) => m.prefix === '/app')!;
    app.get('/console', (c) => serveWebMount(consoleMount, new URL(c.req.url)));
    app.get('/console/*', (c) => serveWebMount(consoleMount, new URL(c.req.url)));
    app.get('/app', (c) => serveWebMount(appMount, new URL(c.req.url)));
    app.get('/app/*', (c) => serveWebMount(appMount, new URL(c.req.url)));
    app.get('/', () => landingPage(mounts));
  }

  // Links in notifications follow the public address when one is set (behind the HTTPS proxy), else this port on localhost.
  // An empty value is no value (a line left blank in .env).
  const configuredPublicUrl = (opts.publicUrl ?? process.env['SEDEON_PUBLIC_URL']) || undefined;
  const agentAppUrl = opts.agentAppUrl ?? process.env['SEDEON_AGENT_APP_URL'] ?? (configuredPublicUrl ? `${configuredPublicUrl.replace(/\/$/, '')}/app` : `http://localhost:${port}/app`);
  const clientAddress = (await import('./client-address.ts')).makeClientAddress(opts.trustedProxy ?? process.env['SEDEON_TRUSTED_PROXY']);
  let warnedPublicUrl = false;
  const slackFetch = opts.slackFetch ?? fetch;
  const slackSigningSecret = opts.slackSigningSecret ?? process.env['SEDEON_SLACK_SIGNING_SECRET'] ?? null;
  const googleClientId = opts.googleClientId ?? process.env['GOOGLE_CLIENT_ID'] ?? null;
  const googleVerifier: GoogleVerifier | null =
    opts.googleVerifier ?? (googleClientId ? makeGoogleVerifier(googleClientId) : null);
  const emailTransport = opts.emailTransport ?? makeWebhookTransport(process.env['SEDEON_EMAIL_WEBHOOK']);
  const emailConfigured = !!opts.emailTransport || !!process.env['SEDEON_EMAIL_WEBHOOK'];
  // Without config the result is skipped; a failed send throws — it must throw so the outbox retries.
  // The recipient was looked at again before this (drainOutbox). A channel set, or a Slack link made, before the recipient's tokens were cut off is
  // not used: whoever held the token that was cut off may have set it. The person sets it again from the app.
  const deliverOutbox = async (row: OutboxRow, m: OutboxMessage): Promise<OutboxDeliverResult> => {
    if (row.channel === 'slack') {
      let botTried = false;
      let linkRefused = false;
      const botErrors: string[] = [];
      if (kek) {
        const already = await sql`SELECT 1 FROM slack_threads WHERE message_id = ${m.id} AND agent_id = ${row.recipient} LIMIT 1`;
        if (already.length > 0) return 'sent';
        let posted = false;
        for (const bind of await slackUsersForAgent(sql, row.recipient)) {
          if (!bind.slack_team_id) continue;
          const install = await getSlackInstall(sql, bind.slack_team_id);
          if (!install) continue;
          if (!slackLinkCarriesOrg(bind, install, m.org_id)) continue;   // another organization's workspace never carries this message
          if (await slackLinkRefusal(sql, bind, 'messages:read')) { linkRefused = true; continue; }   // what the link's inbound side refuses, it does not carry out
          botTried = true;
          const res = await postBotNotification({
            install, kek, to_slack_user_id: bind.slack_user_id,
            from_agent: m.from_agent, speech_act: m.speech_act, subject: m.subject, body: m.body,
            message_id: m.id, appBaseUrl: agentAppUrl,
          }, slackFetch);
          if (!res.ok) botErrors.push(res.error ?? 'unknown');
          if (res.ok && res.channel && res.ts) {
            // This records the path from a thread reply back to the message, and keeps a send re-claimed after its lease ended from going out twice.
            await recordSlackThread(sql, {
              channel_id: res.channel, thread_ts: res.ts, message_id: m.id, agent_id: row.recipient,
              ...(bind.org_id ? { org_id: bind.org_id } : {}), ts: now(),
            });
            posted = true;
          }
        }
        if (posted) return 'sent';   // went out through the bot -> skip the webhook (prevents a double notification)
      }
      const hook = await getSlackHook(sql, row.recipient);
      const staleHook = !!hook && await predatesCutoff(sql, row.recipient, hook.created_at);
      if (!hook || staleHook) {
        if (botTried) throw new Error(`slack bot post failed (no webhook fallback): ${botErrors.join(', ') || 'no result'}`);
        return staleHook ? { skipped: 'channel_set_before_cutoff' } : linkRefused ? { skipped: 'channel_refused' } : 'skipped';
      }
      const ok = await notifyOnMessage(sql, {
        to_agent: row.recipient, from_agent: m.from_agent, speech_act: m.speech_act,
        subject: m.subject, body: m.body, message_id: m.id, appBaseUrl: agentAppUrl,
      }, slackFetch);
      if (!ok) throw new Error('slack webhook post failed');
      return 'sent';
    }
    if (!emailConfigured) return 'skipped';
    const addr = await getAgentEmail(sql, row.recipient);
    if (!addr) return 'skipped';
    if (await predatesCutoff(sql, row.recipient, addr.created_at)) return { skipped: 'channel_set_before_cutoff' };
    const input = {
      to_agent: m.to_agent, cc_agents: m.cc_agents, from_agent: m.from_agent, speech_act: m.speech_act,
      subject: m.subject, body: m.body, message_id: m.id, appBaseUrl: agentAppUrl,
    };
    const ok = await emailTransport({
      to: addr.email, subject: buildEmailSubject(input), text: buildEmailText(input, row.role === 'cc'),
      idempotency_key: row.idem_key,
    });
    if (!ok) throw new Error('email transport failed');
    return 'sent';
  };
  // Sends only the server-built event line, the reason received and the console link (no token), and carries no outside text — an event notification is not a message and has no thread record.
  // No channel gives no_channel; a failed send throws (it is retried).
  const deliverEventBatch = async (b: EventBatch): Promise<'sent' | 'no_channel'> => {
    const digest = renderEventDigest(b.rows, { appBaseUrl: agentAppUrl, kind: b.kind });
    if (b.channel === 'slack') {
      const text = `${digest.subject.replace(/^\[sedeon\] /, '*')}*\n${digest.text}`;
      let botTried = false;
      const botErrors: string[] = [];
      if (kek) {
        for (const bind of await slackUsersForAgent(sql, b.recipient)) {
          if (!bind.slack_team_id) continue;
          const install = await getSlackInstall(sql, bind.slack_team_id);
          if (!install) continue;
          if (!slackLinkCarriesOrg(bind, install, b.org_id)) continue;   // a batch is one organization's events (drainEventOutbox)
          if (await slackLinkRefusal(sql, bind, 'messages:read')) continue;   // the same rule as a message (deliverOutbox)
          botTried = true;
          const res = await postBotText({ install, kek, to_slack_user_id: bind.slack_user_id, text }, slackFetch);
          if (res.ok) return 'sent';
          botErrors.push(res.error ?? 'unknown');
        }
      }
      const hook = await getSlackHook(sql, b.recipient);
      if (!hook || await predatesCutoff(sql, b.recipient, hook.created_at)) {
        if (botTried) throw new Error(`slack bot post failed (no webhook fallback): ${botErrors.join(', ') || 'no result'}`);
        return 'no_channel';
      }
      const res = await slackFetch(hook.webhook_url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
      if (!res.ok) throw new Error(`slack webhook post failed (${res.status})`);
      return 'sent';
    }
    if (!emailConfigured) return 'no_channel';
    const addr = await getAgentEmail(sql, b.recipient);
    if (!addr || await predatesCutoff(sql, b.recipient, addr.created_at)) return 'no_channel';
    const ok = await emailTransport({ to: addr.email, subject: digest.subject, text: digest.text, idempotency_key: `batch:${b.id}` });
    if (!ok) throw new Error('email transport failed');
    return 'sent';
  };
  const eventDrainDeps = {
    settings: async (org_id: string | null) => {
      const { externalSettings, DEFAULT_EXTERNAL_SETTINGS } = await import('./external-changes.ts');
      const x = org_id ? await externalSettings(sql, org_id) : DEFAULT_EXTERNAL_SETTINGS;
      return { digest_minutes: x.human_digest_minutes, hourly_cap: x.human_hourly_cap, urgent_hourly_cap: x.human_urgent_hourly_cap, urgent_merge_minutes: x.human_urgent_merge_minutes };
    },
    // Eligibility to receive is checked again at send time — the same function as event stream delivery.
    check: async (recipient: string, ev: { kind: string; org_id: string | null; group_key: string }) => (await import('./external-changes.ts')).eventDelivery(sql, recipient, ev),
    send: deliverEventBatch,
  };
  // Draining periodically is the default and the hook only speeds it up — the outbox row is the truth, so the next period sends even if the hook is missed.
  const outboxPollMs = Number(process.env['SEDEON_OUTBOX_POLL_MS'] ?? 2000);
  let outboxDraining: Promise<void> | null = null;
  let outboxAgain = false;
  let outboxStopped = false;
  const kickOutbox = (): void => {
    if (outboxStopped) return;
    if (outboxDraining) { outboxAgain = true; return; }
    outboxDraining = (async () => {
      try {
        do {
          outboxAgain = false;
          const r = await drainOutbox(sql, deliverOutbox, { limit: 20 });
          if (r.sent + r.skipped + r.retry + r.failed >= 20) outboxAgain = true;   // there may be more left
          const e = await drainEventOutbox(sql, eventDrainDeps, { limit: 20 });
          if (e.batches + e.deferred >= 20) outboxAgain = true;
        } while (outboxAgain && !outboxStopped);
      } catch (err) {
        console.error('[outbox] drain failed:', err instanceof Error ? err.message : err);
      } finally {
        outboxDraining = null;
      }
    })();
  };
  const outboxTimer = setInterval(kickOutbox, outboxPollMs);
  // The row is the fact and the notification is the delivery — if the creator dies during notification, it is sent here. This is an emergency path, so there is no switch to turn it on or off.
  const urgentSweepMs = Number(process.env['SEDEON_URGENT_SWEEP_MS'] ?? 60_000);
  let urgentSweeping: Promise<void> | null = null;
  const kickUrgentSweep = (): void => {
    if (outboxStopped || urgentSweeping) return;
    urgentSweeping = (async () => {
      // Each step is guarded separately — one step failing does not skip the later steps.
      const steps: Array<[string, () => Promise<unknown>]> = [
        ['urgent reports', async () => (await import('./urgent-reports.ts')).sweepUrgentReports(sql)],
        ['urgent ladder', async () => (await import('./urgent-reports.ts')).sweepUrgentLadder(sql)],
        ['stop cords', async () => (await import('./stop-cords.ts')).sweepStopCords(sql)],
        ['isolations', async () => (await import('./member-isolation.ts')).sweepIsolations(sql)],
        ['meeting calls', async () => (await import('./meetings.ts')).sweepMeetingCalls(sql)],
        ['meeting deadlines', async () => (await import('./meetings.ts')).sweepMeetingDeadlines(sql)],
      ];
      try {
        for (const [name, run] of steps) {
          try { await run(); } catch (err) { console.error(`[urgent] ${name} sweep failed:`, err instanceof Error ? err.message : err); }
        }
      } finally {
        urgentSweeping = null;
      }
    })();
  };
  const urgentTimer = setInterval(kickUrgentSweep, urgentSweepMs);
  const externalTickMs = Number(process.env['SEDEON_EXTERNAL_TICK_MS'] ?? 15_000);
  let externalTicking: Promise<void> | null = null;
  const kickExternal = (): void => {
    if (outboxStopped || externalTicking) return;
    externalTicking = (async () => {
      try {
        const ext = await import('./external-changes.ts');
        try { await ext.pullDueSources(sql, { holder: `serve-${process.pid}` }); } catch (err) { console.error('[external] pull failed:', err instanceof Error ? err.message : err); }
        try { await ext.sweepExternalItems(sql); } catch (err) { console.error('[external] sweep failed:', err instanceof Error ? err.message : err); }
      } finally { externalTicking = null; }
    })();
  };
  const externalTimer = setInterval(kickExternal, externalTickMs);
  // The per-message check cannot see a quiet connection that only receives — periodically recheck connections of tokens revoked or expired in another process, and close them.
  const wsRecheckMs = Number(process.env['SEDEON_WS_RECHECK_MS'] ?? 60_000);
  let wsRechecking = false;
  const wsRecheckTimer = setInterval(() => {
    if (outboxStopped || wsRechecking) return;
    wsRechecking = true;
    (async () => {
      for (const set of connections.values()) {
        for (const ws of [...set]) {
          const why = await tokenStanding(sql, {
            jti: ws.data.jti, iss: ws.data.iss, sub: ws.data.agent_id, iat: ws.data.iat, exp: ws.data.exp,
            ...(ws.data.iat_ms !== undefined ? { iat_ms: ws.data.iat_ms } : {}), ...(ws.data.grant ? { grant: ws.data.grant } : {}),
          });
          if (why) { try { ws.close(4401, `token ${why}`); } catch { /* already closed */ } }
        }
      }
    })().catch((err) => console.error('[ws] token recheck failed:', err instanceof Error ? err.message : err))
      .finally(() => { wsRechecking = false; });
  }, wsRecheckMs);

  // LISTEN is set up first when the server starts — the stream's first query comes after it is registered in the table, so commits in between also arrive as signals (LISTEN after the query would miss them).
  // A missed signal is made up by the periodic re-read — the truth is the DB.
  interface EventStream {
    agent: string; consumer: string;
    token: { jti: string; iss: string; sub: string; iat: number; iat_ms?: number; exp: number; grant?: string };
    kick(): void; close(reason: string): void;
    /** Resolves only after the handler and the remaining DB work (delivery, lease renewal) have finished — server shutdown waits for this. */
    finished: Promise<void>;
  }
  const eventStreams = new Map<string, Set<EventStream>>();
  const closeEventStreams = (o: { jti?: string; sub?: string; grant?: string; reason: string }): number => {
    let n = 0;
    for (const [agent, set] of eventStreams) {
      for (const s of [...set]) if ((o.sub && agent === o.sub) || (o.jti && s.token.jti === o.jti) || (o.grant && s.token.grant === o.grant)) { s.close(o.reason); n++; }
    }
    return n;
  };
  // When the listener is (re)attached, make every open stream re-read — signals may have been lost while it was down.
  const eventListen = await startEventListen({
    sql,
    channels: {
      [AGENT_EVENTS_CHANNEL]: (agent) => { for (const s of eventStreams.get(agent) ?? []) s.kick(); },
      // Revocation, bulk revocation and suspension arrive on this channel from whichever process they happen in — close WS connections and event streams together.
      [CONTROL_CHANNEL]: (payload) => {
        try {
          const o = JSON.parse(payload) as { jti?: unknown; sub?: unknown; grant?: unknown; reason?: unknown };
          const target = { ...(typeof o.jti === 'string' ? { jti: o.jti } : {}), ...(typeof o.sub === 'string' ? { sub: o.sub } : {}),
            ...(typeof o.grant === 'string' ? { grant: o.grant } : {}),
            reason: typeof o.reason === 'string' ? o.reason.slice(0, 100) : 'access withdrawn' };
          if (target.jti || target.sub || target.grant) { closeConnectionsFor(target); closeEventStreams(target); }
        } catch { /* a malformed notification is discarded — the 1-minute recheck is the safety net */ }
      },
    },
    onListen: () => { for (const set of eventStreams.values()) for (const s of set) s.kick(); },
  });
  listenHealth = () => eventListen.health();
  const eventPollTimer = setInterval(() => {
    for (const set of eventStreams.values()) for (const s of set) s.kick();
  }, Number(process.env['SEDEON_EVENT_POLL_MS'] ?? 30_000));
  // Recheck periodically so even a long-lived stream does not outlive its token — a safety net for a missed control signal.
  const eventRecheckTimer = setInterval(() => {
    (async () => {
      for (const set of eventStreams.values()) {
        for (const s of [...set]) {
          const why = await tokenStanding(sql, s.token);
          if (why) s.close(`token ${why}`);
        }
      }
    })().catch((err) => console.error('[events] token recheck failed:', err instanceof Error ? err.message : err));
  }, wsRecheckMs);
  // The server only enqueues per-organization work and a child process does the processing — no LLM is called inside the server process.
  const periodic = startPeriodic({
    sql,
    intervalMs: opts.periodic?.intervalMs ?? periodicIntervalMs(),
    orgs: async () => (await sql<Array<{ id: string }>>`SELECT id FROM orgs ORDER BY id`).map((r) => r.id),
    run: opts.periodic?.run ?? runJobsChild({ cliPath: new URL('./cli.ts', import.meta.url).pathname }),
  });
  periodicHealth = () => periodic.health();
  const eventPruneTimer = setInterval(() => {
    pruneAgentEvents(sql, now()).catch((err) => console.error('[events] prune failed:', err instanceof Error ? err.message : err));
  }, 86_400_000);
  // Another organization's connections are not told: the kind and time of a governance change are that organization's. A connection with no
  // organization is server-level, and an update with none (one organization, no org claims) goes to every connection.
  const broadcastOrgUpdate = (kind: 'mission' | 'okr' | 'canon' | 'resolution' | 'objective' | 'org_node', org: string | null): void => {
    const payload = JSON.stringify({ type: 'org_context_updated', kind, ts: now() });
    for (const set of connections.values()) {
      for (const w of set) {
        if (org && w.data.org_id && w.data.org_id !== org) continue;
        try { w.send(payload); } catch { /* ignore individual ws errors */ }
      }
    }
  };
  const agentOnline = (agent_id: string): boolean => (connections.get(agent_id)?.size ?? 0) > 0;
  // A meeting signal goes to a participant's connections of the meeting's organization whose token may read meetings — as the message push does.
  const pushToMeeting = (meeting_id: string, payload: Record<string, unknown>): void => {
    void (async () => {
      const parts = await listParticipants(sql, meeting_id);
      const meeting = await getMeeting(sql, meeting_id);
      const msg = JSON.stringify({ type: 'meeting', ...payload });
      for (const p of parts) {
        for (const w of connections.get(p.agent_id) ?? []) {
          if (!anyCap(w.data.caps, 'admin:read', 'admin:write', 'meeting:convene', 'memory:read')) continue;
          if (w.data.org_id && meeting?.org_id && w.data.org_id !== meeting.org_id) continue;
          try { w.send(msg); } catch { /* one dead socket must not stop the push to the rest */ }
        }
      }
    })().catch(() => { /* fire-and-forget: a failed lookup must not become an unhandled rejection */ });
  };
  // Even if DECIDE references a belief it is not promoted to canon — only the exposure (grounds for promotion) is recorded, and adoption goes through canon.propose followed by canon.adopt from another resident.
  const maybePromoteOnDecide = async (actor: string, speechAct: string, beliefIds: string[] | undefined, caps: readonly string[], org_id?: string): Promise<void> => {
    if (speechAct !== 'DECIDE' || !beliefIds?.length || !caps.includes('canon:promote')) return;
    const { recordCanonExposure } = await import('./canon-exposure.ts');
    for (const bid of beliefIds) {
      // Always pass org_id — an exposure with org_id NULL cannot be read by canonReadiness, which filters by org.
      await recordCanonExposure(sql, { canon_id: bid, event: 'USED_BY_DECISION', source: actor,
        ...(org_id ? { org_id } : {}) }).catch(() => {});
    }
  };
  // Token verification is on by default — turning it off makes every request an anonymous caller holding admin:*, so it is off only when SEDEON_API_REQUIRE_TOKEN=off is set explicitly.
  // This middleware only verifies the token and sets actor, caps and org — the capability check is done per route.
  const requireToken = process.env['SEDEON_API_REQUIRE_TOKEN'] !== 'off';
  const expectedIss = opts.expectedIss ?? process.env['SEDEON_AUTH_ISSUER'] ?? undefined;

  // No token stands in front of these routes, so each reads a body only up to what it takes — refused before anything looks at it.
  {
    const tooLarge = (c: Context) => c.json({ error: 'payload too large' }, 413);
    const { MAX_PUSH_BODY } = await import('./external-changes.ts');
    app.use('/api/inbound/*', bodyLimit({ maxSize: MAX_PUSH_BODY, onError: tooLarge }));
    app.use('/api/webhooks/github', bodyLimit({ maxSize: 25 * 1024 * 1024, onError: tooLarge }));   // GitHub caps a delivery at 25 MB
    app.use('/api/slack/commands', bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }));
    app.use('/api/auth/google', bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }));
    app.use('/oauth/*', bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }));
    // Every other request body under /api — the JSON of REST calls and of MCP calls on /api/mcp — is at most MAX_API_BODY_BYTES. An upload
    // (/api/files) is one file of up to MAX_ATTACHMENT_BYTES under the server's whole-request limit, and GitHub's deliveries keep theirs.
    const apiBodyLimit = bodyLimit({ maxSize: MAX_API_BODY_BYTES, onError: tooLarge });
    app.use('/api/*', (c, next) => (c.req.path === '/api/files' || c.req.path === '/api/webhooks/github' ? next() : apiBodyLimit(c, next)));
  }

  app.use('/api/*', async (c, next) => {
    c.header('Access-Control-Allow-Origin', '*');
    c.header('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (c.req.method === 'OPTIONS') return c.body(null, 204);

    // Google login endpoints are pre-auth (you have no sedeon token yet).
    if (c.req.path.startsWith('/api/auth/google')) { await next(); return; }

    // The login screen prints a CLI command (create the first admin) before anyone holds a token — the route says only how this server's CLI is run.
    if (c.req.method === 'GET' && c.req.path === '/api/cli') { await next(); return; }

    // Slack slash commands come from Slack, not a token holder — the handler verifies the signing-secret HMAC instead.
    if (c.req.path === '/api/slack/commands') { await next(); return; }

    // The requester is GitHub, so there is no sedeon JWT — the handler checks authenticity with the X-Hub-Signature-256 HMAC over the raw body, and on failure returns 401 without parsing it.
    if (c.req.path === '/api/webhooks/github') { await next(); return; }

    // The requester is an external system, so there is no sedeon JWT — the handler checks authenticity with the HMAC declared on the source, and the body is not passed to the adapter before verification.
    if (c.req.path.startsWith('/api/inbound/')) { await next(); return; }

    // A verifier fetches an organization's public keys before it holds any token of ours — the route returns public keys only.
    if (c.req.method === 'GET' && /^\/api\/orgs\/[^/]+\/jwks$/.test(c.req.path)) { await next(); return; }

    // The MCP entrance verifies every request itself, with the same check — it answers 401 with the challenge an MCP client needs to find the login (src/mcp-http.ts).
    if (c.req.path === '/api/mcp') { await next(); return; }

    if (!requireToken) {
      c.set('actor', 'anonymous');
      c.set('caps', ['admin:*']);
      await next();
      return;
    }
    const auth = c.req.header('Authorization');
    if (!auth?.startsWith('Bearer ')) {
      return c.json({ error: 'token required' }, 401);
    }
    const token = auth.slice('Bearer '.length).trim();
    // Only tokens whose audience is 'rest' are accepted — tokens for the resident MCP do not work here (an old token without an audience passes).
    // Pass the surface so attempts by a revoked token or a suspended member are recorded as control failures.
    const result = await verifyToken(sql, token, {
      publicKey, keyResolver, ...(expectedIss ? { expectedIss } : {}), expectedAud: 'rest',
      surface: 'rest', surfaceDetail: { method: c.req.method, path: c.req.path },
    });
    if (!result.ok) {
      return c.json({ error: `token rejected: ${result.reason}` }, 401);
    }
    if (requireOrgClaim && !result.claims.org) return c.json({ error: `token rejected: ${NO_ORG_CLAIM}` }, 401);
    c.set('actor', result.claims.sub);
    c.set('caps', result.claims.caps);
    // The jti is kept in the ledger as the basis for an operator statement (local extension install) — open mode has none.
    c.set('jti', result.claims.jti);
    c.set('token', { jti: result.claims.jti, iss: result.claims.iss, sub: result.claims.sub, iat: result.claims.iat, exp: result.claims.exp,
      ...(result.claims.iat_ms !== undefined ? { iat_ms: result.claims.iat_ms } : {}), ...(result.claims.grant ? { grant: result.claims.grant } : {}) });
    // The org comes only from the token claim (a signed source).
    if (result.claims.org) c.set('org_id', result.claims.org);
    {
      const { recordCapSighting } = await import('./declassify-queue.ts');
      await recordCapSighting(sql, {
        ...(result.claims.org ? { org_id: result.claims.org } : {}),
        agent_id: result.claims.sub, caps: result.claims.caps,
      });
    }
    await next();
  });

  // The address clients use — issuer, resource and metadata URLs are made from it, never from the request's Host header.
  const publicUrl = (): string => (configuredPublicUrl ?? `http://localhost:${server.port}`).replace(/\/$/, '');
  const mcpHttp = (await import('./mcp-http.ts')).createMcpHttp({
    verify: async (token, detail) => {
      const result = await verifyToken(sql, token, {
        publicKey, keyResolver, ...(expectedIss ? { expectedIss } : {}), expectedAud: 'rest', surface: 'mcp_http', surfaceDetail: detail,
      });
      if (!result.ok) return { ok: false, reason: result.reason };
      if (requireOrgClaim && !result.claims.org) return { ok: false, reason: NO_ORG_CLAIM };
      return result;
    },
    // Tools call REST in the same process — the request still passes the /api/* token check.
    fetch: (req) => Promise.resolve(app.fetch(req)),
    publicUrl,
    keepOpen: (req) => { server.timeout(req, 0); },
    events: process.env['SEDEON_EVENT_FEED'] === 'off' ? 'off' : 'stream',
    ...opts.mcpHttp,
  });
  // MCP over HTTP: one entrance for every client — a request without a verified token is refused before it reaches any session.
  const mcpEntrance = async (c: AppCtx): Promise<Response> => {
    if (!requireToken) return c.json({ error: 'the MCP entrance needs token verification — SEDEON_API_REQUIRE_TOKEN=off is set' }, 403);
    return mcpHttp.handle(c.req.raw);
  };
  app.post('/api/mcp', mcpEntrance);
  app.get('/api/mcp', mcpEntrance);
  app.delete('/api/mcp', mcpEntrance);

  // OAuth for MCP clients (src/oauth.ts): discovery, registration, consent in the people's app, tokens and revocation.
  // A registered client holds nothing — a connection exists only after a person consents, and its tokens are ordinary signed tokens.
  const oauth = await import('./oauth.ts');
  const oauthCfg = { ...oauth.oauthConfig(), ...opts.oauth };
  const oauthLimiter = oauth.makeRateLimiter(oauthCfg.registerPerIpPerHour);
  const oauthSigner: import('./oauth.ts').OAuthSigner = async (org) => {
    const iss = expectedIss ?? 'sedeon-auth';
    // The organization's own key when it has one — the same choice as POST /api/tokens.
    if (kek) { const ak = await getActiveSigningKey(sql, org, kek); if (ak) return { privateKey: ak.privateKey, iss, kid: ak.kid }; }
    return privateKey ? { privateKey, iss, key_fp: globalKeyFp } : null;
  };
  const oauthOut = (c: AppCtx, o: { status: number; body: Record<string, unknown> }): Response =>
    c.json(o.body, o.status as 200, { 'Cache-Control': 'no-store', Pragma: 'no-cache' });
  // The people's app reads `error` as the sentence to show — the OAuth error code moves to `code`.
  const oauthApiOut = (c: AppCtx, o: { status: number; body: Record<string, unknown> }): Response =>
    o.status >= 400 ? c.json({ error: String(o.body['error_description'] ?? o.body['error']), code: o.body['error'] }, o.status as 400) : c.json(o.body, o.status as 200);
  const oauthForm = async (c: AppCtx): Promise<URLSearchParams | null> =>
    (c.req.header('content-type') ?? '').toLowerCase().includes('application/x-www-form-urlencoded') ? new URLSearchParams(await c.req.text()) : null;
  const notForm = { status: 400, body: { error: 'invalid_request', error_description: 'send the parameters as application/x-www-form-urlencoded' } };
  const escapeHtml = (t: string): string => t.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
  // Discovery and the token endpoints carry no cookie and no ambient authority, so a browser-based client may read them from any origin.
  app.use('/.well-known/*', async (c, next) => { await next(); c.header('Access-Control-Allow-Origin', '*'); });
  app.use('/oauth/*', async (c, next) => {
    if (c.req.path === '/oauth/authorize') { await next(); return; }
    c.header('Access-Control-Allow-Origin', '*');
    c.header('Access-Control-Allow-Headers', 'Content-Type');
    c.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
    if (c.req.method === 'OPTIONS') return c.body(null, 204);
    await next();
  });
  app.get('/.well-known/oauth-protected-resource', (c) => c.json(oauth.protectedResourceMetadata(publicUrl())));
  app.get('/.well-known/oauth-protected-resource/api/mcp', (c) => c.json(oauth.protectedResourceMetadata(publicUrl())));
  app.get('/.well-known/oauth-authorization-server', (c) => c.json(oauth.authorizationServerMetadata(publicUrl())));
  app.post('/oauth/register', async (c) => {
    let body: unknown;
    try { body = await c.req.json(); } catch { return oauthOut(c, { status: 400, body: { error: 'invalid_client_metadata', error_description: 'the body must be JSON' } }); }
    return oauthOut(c, await oauth.createClient(sql, body, { ip: c.env?.ip ?? null, cfg: oauthCfg, limiter: oauthLimiter }));
  });
  app.get('/oauth/authorize', async (c) => {
    const out = await oauth.startAuthorization(sql, new URL(c.req.url).searchParams, { base: publicUrl(), cfg: oauthCfg });
    if (out.kind === 'redirect') return c.redirect(out.to, 302);
    return c.html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>sedeon — connection</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>`
      + `<body style="font-family: system-ui, sans-serif; max-width: 36rem; margin: 3rem auto; line-height: 1.5"><h1>Cannot continue</h1><p>${escapeHtml(out.message)}</p></body></html>`,
      out.status as 400, { 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store' });
  });
  app.post('/oauth/token', async (c) => {
    const form = await oauthForm(c);
    if (!form) return oauthOut(c, notForm);
    try { return oauthOut(c, await oauth.tokenRequest(sql, form, { base: publicUrl(), cfg: oauthCfg, signer: oauthSigner })); } catch (e) {
      return oauthOut(c, { status: 500, body: { error: 'server_error', error_description: (e as Error).message.slice(0, 200) } });
    }
  });
  app.post('/oauth/revoke', async (c) => {
    const form = await oauthForm(c);
    if (!form) return oauthOut(c, notForm);
    return oauthOut(c, await oauth.revokeRequest(sql, form));
  });
  // The consent screen and the connection lists call these with the person's own token.
  const viewerOf = (c: AppCtx): import('./oauth.ts').Viewer => ({ sub: actorOf(c), caps: capsOf(c),
    ...(orgOf(c) ? { org: orgOf(c)! } : {}), ...(c.get('jti') ? { jti: c.get('jti') } : {}), ...(c.get('token') ? { exp: c.get('token').exp } : {}),
    ...(c.get('token')?.grant ? { grant: c.get('token').grant } : {}) });
  app.get('/api/oauth/requests/:id', async (c) => oauthApiOut(c, await oauth.describeRequest(sql, c.req.param('id'), viewerOf(c), oauthCfg)));
  app.post('/api/oauth/requests/:id/approve', async (c) => {
    let b: { as?: unknown } = {};
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const as = typeof b.as === 'string' && b.as ? b.as : actorOf(c);
    return oauthApiOut(c, await oauth.approveRequest(sql, c.req.param('id'), viewerOf(c), as, { base: publicUrl(), cfg: oauthCfg }));
  });
  app.post('/api/oauth/requests/:id/deny', async (c) => oauthApiOut(c, await oauth.denyRequest(sql, c.req.param('id'), viewerOf(c), { base: publicUrl() })));
  app.get('/api/oauth/grants', async (c) => {
    const scope = c.req.query('scope') === 'org' ? 'org' : 'mine';
    if (scope === 'org' && !anyCap(capsOf(c), 'token:write', 'admin:write', 'admin:read')) return c.json({ error: 'missing capability token:write or admin:read — the organization\'s connections are listed for those who manage tokens' }, 403);
    const out = await oauth.listGrants(sql, { viewer: actorOf(c), scope, ...(orgOf(c) ? { org: orgOf(c)! } : {}) });
    return c.json({ ...out, scope, limit: oauth.GRANT_LIST_LIMIT });
  });
  app.post('/api/oauth/grants/:id/revoke', async (c) => oauthApiOut(c, await oauth.revokeGrantBy(sql, c.req.param('id'), viewerOf(c))));

  /**
   * A header carries Latin-1 only, and a stored name may hold any character — Korean, emoji, a line break. The real name goes in RFC 5987 form,
   * with an ASCII stand-in for clients that do not read it.
   */
  function attachmentDisposition(stored: string): string {
    const name = stored.replace(/[\x00-\x1f\x7f]/g, '') || 'file';
    const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
    let encoded: string;
    try { encoded = encodeURIComponent(name); } catch { encoded = encodeURIComponent(ascii); }   // a lone surrogate cannot be encoded
    encoded = encoded.replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
  }
  function actorOf(c: { get(key: 'actor'): string | undefined }): string {
    return c.get('actor') ?? 'anonymous';
  }
  function orgOf(c: { get(key: 'org_id'): string | undefined }): string | undefined {
    return c.get('org_id');
  }
  /** The tenant a request's memories are kept and found under: the organization in the token. The organization's own records
   *  (minutes, observations, reality beliefs) are written under the organization's id too, so every member finds them.
   *  Undefined only for a token that names no organization (the org claim check turned off). */
  function tenantOf(c: { get(key: 'org_id'): string | undefined }): string | undefined {
    return orgOf(c);
  }
  /** Who a list of other members' beliefs (challenge evidence, anomaly cases, dimension samples) is shown to — the same fields as a memory read. */
  function readerOf(c: { get(key: 'actor'): string | undefined; get(key: 'org_id'): string | undefined; get(key: 'caps'): readonly string[] | undefined }) {
    return { viewer_agent_id: actorOf(c), user_id: tenantOf(c), sees_confidential: seesConfidentialCaps(capsOf(c)) };
  }
  const NO_TENANT_WHY = 'no tenant: the token names no organization';
  /** Gives the same 404 and the same sentence for a row outside the caller's organization and for a missing row — so existence, state and assignee do not leak. */
  async function outsideOrg(c: { get(key: 'org_id'): string | undefined; json: AppCtx['json'] }, kind: OrgScopedKind, id: string | null | undefined): Promise<Response | null> {
    if (!id) return null;   // with no id, the route's own validation (400) answers
    if (await inCallerOrg(sql, kind, id, orgOf(c))) return null;
    return c.json({ error: outsideOrgText(kind, id) }, 404);
  }
  async function outsideOrgAgent(c: { get(key: 'org_id'): string | undefined; json: AppCtx['json'] }, agent_id: string | null | undefined): Promise<Response | null> {
    if (!agent_id) return null;
    if (await agentInCallerOrg(sql, agent_id, orgOf(c))) return null;
    return c.json({ error: `no member ${agent_id} in this organization` }, 404);
  }
  /** requireInOrg throws — use this only inside wrappers (orgNodeWrite and the like) that turn it into a 404. */
  class OrgScopeMiss extends Error {}
  async function requireInOrg(c: { get(key: 'org_id'): string | undefined }, kind: OrgScopedKind, id: string | null | undefined): Promise<void> {
    if (!id) return;
    if (!(await inCallerOrg(sql, kind, id, orgOf(c)))) throw new OrgScopeMiss(outsideOrgText(kind, id));
  }
  /** A message of another organization than the caller's is 'not found' — an empty org field is left to the participant check (messageOutsideOrg). */
  async function messageOfOtherOrg(c: { get(key: 'org_id'): string | undefined }, id: string): Promise<boolean> {
    return messageOutsideOrg(sql, id, orgOf(c));
  }
  type SendBody = {
    to_agent?: string; cc_agents?: string[]; speech_act?: string; subject?: string; body?: string; reply_to?: string; scope?: string;
    default_action_at?: number; belief_ids?: string[]; attachments?: unknown[];
  };
  /**
   * What a message must pass before it is stored, the same on REST and on the WebSocket — a second way to send must not skip the checks of the first.
   * Returns the refusal, or null.
   */
  async function sendRefusal(a: { caps: readonly string[]; from: string; org: string | undefined; body: SendBody }): Promise<{ status: 400 | 403; error: string; detail?: string } | null> {
    if (!anyCap(a.caps, 'admin:write', 'messages:send')) return { status: 403, error: 'missing capability messages:send' };
    const b = a.body;
    if (!b.to_agent || !b.speech_act || !b.scope) return { status: 400, error: 'to_agent, speech_act, scope required' };
    // sendMessage refuses these by throwing, and an uncaught throw reaches the caller only as a bare 500.
    const { SPEECH_ACTS, isSpeechAct, isEmptyMessage, EMPTY_MESSAGE_TEXT } = await import('./messages.ts');
    if (!isSpeechAct(b.speech_act)) return { status: 400, error: `unknown speech_act '${b.speech_act}' — one of: ${SPEECH_ACTS.join(', ')}` };
    if (b.default_action_at != null && b.speech_act !== 'PROPOSE') {
      return { status: 400, error: `default_action_at is allowed only with speech_act PROPOSE (got ${b.speech_act})` };
    }
    if (b.reply_to && (await messageOfOtherOrg({ get: () => a.org }, b.reply_to) || !(await targetOrg(sql, 'message', b.reply_to)).found)) {
      return { status: 400, error: `no message ${b.reply_to} to reply to` };
    }
    if (isEmptyMessage(b)) return { status: 400, error: 'empty_message', detail: EMPTY_MESSAGE_TEXT };
    // sendMessage does not check that the recipient exists, so a nonexistent id would also succeed — check it against the roster.
    // An empty roster (bootstrap) checks nothing — do not block with a rule that does not exist yet.
    const { listOrgDirectory } = await import('./perms.ts');
    const dir = await listOrgDirectory(sql, { org_id: a.org ?? 'root', viewer: a.from });
    const known = new Set(dir.map(m => m.agent_id));
    const unknown = [b.to_agent, ...(b.cc_agents ?? [])].filter(x => x && !known.has(x));
    if (dir.length > 0 && unknown.length > 0) {
      return { status: 400, error: `unknown recipient: ${unknown.join(', ')} — not an id in this organization\'s directory.`
        + ` The directory of ${dir.length} members is at org.directory (GET /api/agents/directory) and is also in the org.context preamble.` };
    }
    return null;
  }
  function outsideOrgParam(c: { get(key: 'org_id'): string | undefined; json: AppCtx['json'] }, org_id: string | null | undefined): Response | null {
    const mine = orgOf(c);
    if (!mine || !org_id || org_id === mine) return null;
    return c.json({ error: `org '${org_id}' not found` }, 404);
  }
  /** An extension applies to the whole server — only the platform organization (SEDEON_PLATFORM_ORG, or the one organization of a single-organization server) may install or turn it on/off. */
  async function platformOrgRefusal(c: { get(key: 'org_id'): string | undefined; json: AppCtx['json'] }): Promise<Response | null> {
    const mine = orgOf(c);
    if (!mine) return null;   // an install with the org claim turned off (operator diagnosis) has no organization to tell apart
    const { platformOrg } = await import('./platform-org.ts');
    const p = await platformOrg(sql);
    if (p.pinned) return mine === p.id ? null : c.json({ error: `server-wide extensions are installed and switched only by the platform organization (${p.id})` }, 403);
    if (p.orgs === 0 || p.id === mine) return null;
    return c.json({ error: 'this server hosts more than one organization — set SEDEON_PLATFORM_ORG to the organization whose operators install and switch server-wide extensions' }, 403);
  }
  /** A view across every organization is the platform organization's — another organization's admin sees its own rows only. */
  async function allOrgsRefusal(c: { get(key: 'org_id'): string | undefined; json: AppCtx['json'] }): Promise<Response | null> {
    const mine = orgOf(c);
    if (!mine) return null;   // an install with the org claim turned off (operator diagnosis) has no organization to tell apart
    const { platformOrg } = await import('./platform-org.ts');
    const p = await platformOrg(sql);
    if (p.id === mine) return null;
    return c.json({ error: p.id
      ? `all_orgs=1 lists every organization's rows — only the platform organization (${p.id}) may ask for it`
      : 'all_orgs=1 lists every organization\'s rows — set SEDEON_PLATFORM_ORG to the organization whose operators may ask for it' }, 403);
  }
  /** Uses only the token's org claim — with no claim, leave it empty and do not put the tenant fallback id into the org field. */
  function auditOrg(c: { get(key: 'org_id'): string | undefined }): { org_id?: string } {
    const o = c.get('org_id');
    return o ? { org_id: o } : {};
  }
  function capsOf(c: { get(key: 'caps'): readonly string[] | undefined }): readonly string[] {
    return c.get('caps') ?? [];
  }
  /** The source write transaction was rolled back by the refusal — the control failure record must be written outside it, or it disappears with the rollback. */
  async function capGrantRefused(c: Context<AppEnv>, e: CapGrantRefusedError): Promise<Response> {
    const { recordControlFailure } = await import('./control-failures.ts');
    await recordControlFailure(sql, {
      kind: 'issue_scope', subject: e.attempt.actor, org_id: orgOf(c) ?? null, surface: 'cap_source',
      detail: { rule: 'grant_guarded_cap', target: e.attempt.target, caps: e.attempt.caps },
    });
    return c.json({ error: e.message }, 403);
  }
  function anyCap(caps: readonly string[], ...needed: string[]): boolean {
    if (caps.includes('admin:*')) return true;
    for (const cap of needed) if (caps.includes(cap)) return true;
    return false;
  }
  // Never silently drop or clamp a query limit or page number — an unreadable value is a 400, and the limit that was applied is stated in the response's window.limit.
  function intQuery(c: AppCtx, name: string, min = 1): number | undefined | { bad: string } {
    const raw = c.req.query(name);
    if (raw === undefined || raw === '') return undefined;
    const n = Number(raw);
    return Number.isInteger(n) && n >= min ? n : { bad: `${name} must be an integer >= ${min} (got "${raw}")` };
  }
  function numQuery(c: AppCtx, name: string): number | undefined | { bad: string } {
    const raw = c.req.query(name);
    if (raw === undefined || raw === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : { bad: `${name} must be a number (got "${raw}")` };
  }
  /** Returns only the errors where a domain function refused the input (cursor, state name) as a 400 message — anything else (DB and so on) is rethrown (a 500 is right). */
  function inputError(e: unknown, re: RegExp): string {
    const m = e instanceof Error ? e.message : String(e);
    if (!re.test(m)) throw e;
    return m;
  }

  // No cap gate on purpose: any authenticated holder may learn who they are.
  app.get('/api/me', (c) => {
    return c.json({ sub: actorOf(c), caps: capsOf(c), org: orgOf(c) ?? null });
  });

  app.get('/api/org/context', async (c) => {
    if (!anyCap(capsOf(c), 'messages:send', 'messages:read', 'memory:read', 'admin:read')) {
      return c.json({ error: 'missing capability' }, 403);
    }
    // Use the token's org if present, else fall back to the tenant (1:1 backfill: org_id == user_id).
    const govKey = orgOf(c) ?? 'root';
    const seeConf = seesConfidential(c);
    const mems = (await getActiveOrgMemories(sql, govKey)).filter(m => seeConf || !m.confidential);
    const mission = mems.find(m => m.kind === 'mission') ?? null;
    const okr = mems.find(m => m.kind === 'okr') ?? null;
    const tokenOrg = orgOf(c) ?? null;
    const [orgRow] = tokenOrg
      ? await sql<Array<{ id: string; name: string }>>`SELECT id, name FROM orgs WHERE id = ${tokenOrg}`
      : [];
    const sinceStr = c.req.query('since');
    let narrative: string | undefined;
    let changelog_count: number | undefined;
    let changes_window: ListWindow | undefined;
    let changes_next_since: number | undefined;
    if (sinceStr) {
      const since = Number(sinceStr);
      if (!Number.isFinite(since)) return c.json({ error: 'since must be a number' }, 400);
      // The count is for the whole window, not the length of the truncated list — passing next_since straight in as the next since leaves neither gaps nor overlap.
      const { getChangelogWindow, formatChangelogPage } = await import('./changelog.ts');
      const page = await getChangelogWindow(sql, { org_id: govKey, since, confidential: seeConf, viewer: actorOf(c) });
      narrative = formatChangelogPage(page);
      changelog_count = page.window.total ?? page.items.length;
      changes_window = page.window;
      changes_next_since = page.next_since;
    }
    // getCanonBeliefs does not return proposals waiting for ratification — the count is carried separately so the console does not read it as 'none'.
    const { countPendingCanon } = await import('./org.ts');
    const canon_pending_count = await countPendingCanon(sql, govKey, { confidential: seeConf });
    return c.json({
      org: tokenOrg ? { id: tokenOrg, name: orgRow?.name ?? tokenOrg } : null,
      mission: mission ? { content: mission.content, confidential: mission.confidential } : null,
      okr: okr ? { content: okr.content, quarter: okr.quarter, confidential: okr.confidential } : null,
      canon: (await getCanonBeliefs(sql, govKey)).filter(b => seeConf || !b.confidential).map(b => ({ id: b.id, text: b.text, holder: b.holder, confidential: b.confidential, canon_type: b.canon_type, volatility: b.volatility, stakes: b.stakes, authority_level: b.authority_level })),
      preamble: await getOrgPreamble(sql, govKey, { confidential: seeConf, agent_id: actorOf(c) }),
      canon_pending_count,
      ...(narrative !== undefined ? { changes_narrative: narrative, changes_count: changelog_count, changes_window, changes_next_since } : {}),
    });
  });

  // Governance gates use strict membership: admin:* is platform ops, not org authority, so it does not pass (the CLI stays the operator break-glass).
  const hasGovCap = (c: Parameters<typeof actorOf>[0] & { get(key: 'caps'): readonly string[] | undefined }, cap: string): boolean =>
    capsOf(c).includes(cap);
  // A governance gate that accepts either of two must still be strict — using anyCap would let admin:* cross the authority boundary.
  const anyGovCap = (c: Parameters<typeof actorOf>[0] & { get(key: 'caps'): readonly string[] | undefined }, ...caps: string[]): boolean =>
    caps.some(cap => capsOf(c).includes(cap));
  const seesConfidential = (c: { get(key: 'caps'): readonly string[] | undefined }): boolean => seesConfidentialCaps(capsOf(c));

  app.put('/api/org/mission', async (c) => {
    if (!hasGovCap(c, 'mission:write')) return c.json({ error: 'missing capability mission:write (admin:* does not grant org authority)' }, 403);
    let body: { content?: string; confidential?: boolean };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.content?.trim()) return c.json({ error: 'content required' }, 400);
    const ws = tenantOf(c) ?? 'root';
    const id = await setOrgMemory(sql, { user_id: ws, org_id: orgOf(c), kind: 'mission', content: body.content, ...(body.confidential ? { confidential: true } : {}) });
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: id, meta: { org: 'mission', confidential: !!body.confidential } });
    broadcastOrgUpdate('mission', orgOf(c) ?? null);
    return c.json({ ok: true, id });
  });

  app.put('/api/org/okr', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (admin:* does not grant org authority)' }, 403);
    let body: { content?: string; quarter?: string; confidential?: boolean };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.content?.trim()) return c.json({ error: 'content required' }, 400);
    const ws = tenantOf(c) ?? 'root';
    const id = await setOrgMemory(sql, { user_id: ws, org_id: orgOf(c), kind: 'okr', content: body.content, ...(body.quarter ? { quarter: body.quarter } : {}), ...(body.confidential ? { confidential: true } : {}) });
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: id, meta: { org: 'okr', ...(body.quarter ? { quarter: body.quarter } : {}), confidential: !!body.confidential } });
    broadcastOrgUpdate('okr', orgOf(c) ?? null);
    return c.json({ ok: true, id });
  });

  app.get('/api/objectives', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const { getObjectives } = await import('./okr.ts');
    const objectives = await getObjectives(sql, orgOf(c) ?? 'root', { activeOnly: c.req.query('all') !== '1' });
    return c.json({ objectives });
  });

  app.get('/api/objectives/superseded', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'planning:propose', 'okr:write', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const { getSupersededObjectives } = await import('./okr.ts');
    return c.json({ objectives: await getSupersededObjectives(sql, orgOf(c) ?? 'root') });
  });

  app.post('/api/objectives', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (admin:* does not grant org authority)' }, 403);
    let body: { objective_ref?: string; title?: string; description?: string; quarter?: string; start_date?: string; end_date?: string; status?: string; supersedes_objective_id?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.objective_ref?.trim()) return c.json({ error: 'objective_ref required' }, 400);
    if (!body.title?.trim()) return c.json({ error: 'title required' }, 400);
    { const o = await outsideOrg(c, 'objective', body.supersedes_objective_id); if (o) return o; }
    const { setObjective } = await import('./okr.ts');
    let id: string;
    try {
      id = await setObjective(sql, {
        org_id: orgOf(c) ?? 'root', objective_ref: body.objective_ref, title: body.title,
        description: body.description ?? null, quarter: body.quarter ?? null,
        start_date: body.start_date ?? null, end_date: body.end_date ?? null,
        ...(body.status ? { status: body.status as 'draft' | 'proposed' | 'active' | 'closed' | 'archived' } : {}),
        ...(body.supersedes_objective_id ? { supersedes_objective_id: body.supersedes_objective_id } : {}),
      });
    } catch (e) {
      const m = (e as Error).message;
      if (m.startsWith('end_date must be')) return c.json({ error: m }, 400);
      throw e;
    }
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: id, meta: { objective_ref: body.objective_ref } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true, id });
  });

  app.get('/api/objectives/:id/alignment', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const { getObjectiveAlignmentView } = await import('./okr.ts');
    const view = await getObjectiveAlignmentView(sql, orgOf(c) ?? 'root', c.req.param('id'));
    if (!view) return c.json({ error: 'objective not found' }, 404);
    return c.json(view);
  });

  app.post('/api/objectives/:id/alignment', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (admin:* does not grant org authority)' }, 403);
    let b: { parent_objective_id?: string };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!b.parent_objective_id) return c.json({ error: 'parent_objective_id required' }, 400);
    { const o = await outsideOrg(c, 'objective', c.req.param('id')) ?? await outsideOrg(c, 'objective', b.parent_objective_id); if (o) return o; }
    const { alignObjective } = await import('./okr.ts');
    try {
      await alignObjective(sql, c.req.param('id'), b.parent_objective_id);
      return c.json({ ok: true, child_objective_id: c.req.param('id'), parent_objective_id: b.parent_objective_id });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.delete('/api/objectives/:id/alignment', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (admin:* does not grant org authority)' }, 403);
    const parent = c.req.query('parent_objective_id');
    { const o = await outsideOrg(c, 'objective', c.req.param('id')) ?? await outsideOrg(c, 'objective', parent); if (o) return o; }
    const { unalignObjective } = await import('./okr.ts');
    const removed = await unalignObjective(sql, c.req.param('id'), ...(parent ? [parent] as const : [] as const));
    return c.json({ ok: true, removed });
  });

  app.post('/api/objectives/status', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (admin:* does not grant org authority)' }, 403);
    let body: { objective_ref?: string; status?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.objective_ref?.trim()) return c.json({ error: 'objective_ref required' }, 400);
    if (!body.status || !['draft', 'proposed', 'active', 'closed', 'archived'].includes(body.status)) return c.json({ error: "status must be draft|proposed|active|closed|archived" }, 400);
    const { setObjectiveStatus } = await import('./okr.ts');
    const ok = await setObjectiveStatus(sql, orgOf(c) ?? 'root', body.objective_ref, body.status as 'draft' | 'proposed' | 'active' | 'closed' | 'archived');
    if (!ok) return c.json({ error: 'objective not found' }, 404);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: body.objective_ref, meta: { status: body.status } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  // A proposal is a low door — it enters as proposed and is not visible in the preamble; it becomes active only when the Authority endorses it.
  app.post('/api/planning/objectives/propose', async (c) => {
    if (!anyCap(capsOf(c), 'planning:propose', 'okr:write')) return c.json({ error: 'missing capability planning:propose' }, 403);
    let body: { objective_ref?: string; title?: string; description?: string; quarter?: string; supersedes_objective_id?: string;
      derived_from?: Array<{ source_objective_id?: string; derivation_note?: string }>; mission_rationale?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.objective_ref?.trim()) return c.json({ error: 'objective_ref required' }, 400);
    if (!body.title?.trim()) return c.json({ error: 'title required' }, 400);
    { const o = await outsideOrg(c, 'objective', body.supersedes_objective_id); if (o) return o; }
    // Omitting derived_from keeps it, [] withdraws it — merging them with a falsy check would turn a withdrawal into keeping it.
    if (body.derived_from !== undefined && !Array.isArray(body.derived_from)) return c.json({ error: 'derived_from must be an array (omit it to keep the previous declaration, [] to withdraw it)' }, 400);
    if (body.mission_rationale !== undefined && typeof body.mission_rationale !== 'string') return c.json({ error: 'mission_rationale must be a string' }, 400);
    const { proposeObjective } = await import('./okr.ts');
    let r: Awaited<ReturnType<typeof proposeObjective>>;
    try {
      r = await proposeObjective(sql, {
        org_id: orgOf(c) ?? 'root', objective_ref: body.objective_ref, title: body.title,
        description: body.description ?? null, quarter: body.quarter ?? null, proposed_by: actorOf(c),
        ...(body.supersedes_objective_id ? { supersedes_objective_id: body.supersedes_objective_id } : {}),
        ...(body.derived_from !== undefined ? { derived_from: body.derived_from.map(d => ({ source_objective_id: String(d?.source_objective_id ?? ''), derivation_note: String(d?.derivation_note ?? '') })) } : {}),
        ...(body.mission_rationale !== undefined ? { mission_rationale: body.mission_rationale } : {}),
      });
    } catch (e) {
      const msg = (e as Error).message;
      if (/^(derived_from|proposeObjective):/.test(msg)) return c.json({ error: msg }, 400);
      throw e;
    }
    // A re-proposal overwrites the same row — the previous body must go into the audit record so it shows what changed.
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: r.id,
      meta: { propose: body.objective_ref, status: r.status, created: r.created, revised: r.revised,
        revision: r.revision, static: r.static_review.verdict, declarations: r.declarations,
        ...(body.derived_from !== undefined ? { derived_from: body.derived_from.map(d => d?.source_objective_id) } : {}),
        ...(r.previous_status ? { previous_status: r.previous_status, previous_title: r.previous_title, previous_description: r.previous_description } : {}) } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true, id: r.id, status: r.status, created: r.created, revised: r.revised, revision: r.revision, previous_status: r.previous_status, static_review: r.static_review, declarations: r.declarations });
  });

  // A review is advice — it does not change the proposal's state.
  app.get('/api/planning/objectives/proposals', async (c) => {
    if (!anyCap(capsOf(c), 'planning:review', 'planning:propose', 'okr:write', 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const { getObjectiveProposals } = await import('./planning.ts');
    return c.json({ proposals: await getObjectiveProposals(sql, orgOf(c) ?? 'root') });
  });
  // The reason is sent as a message — a resident has no admin:read and cannot read audit_log.
  // If the proposer is unknown, send it to every resident of the organization — reaching them matters more than precision.
  async function notifyProposer(objective_ref: string, org: string, actor: string,
    kind: 'rejected' | 'endorsed', reason: string | null, ts: number = now()): Promise<string[]> {
    const [row] = await sql<Array<{ proposed_by: string | null; title: string }>>`
      SELECT proposed_by, title FROM objectives WHERE org_id = ${org} AND objective_ref = ${objective_ref}`;
    let to: string[] = row?.proposed_by ? [row.proposed_by] : [];
    if (!to.length) {
      const members = await sql<Array<{ agent_id: string }>>`
        SELECT agent_id FROM org_members WHERE org_id = ${org} AND agent_id LIKE 'agent:%'`;
      to = members.map(m => m.agent_id);
    }
    const sent: string[] = [];
    for (const t of to) {
      if (t === actor) continue;
      try {
        await sendMessage(sql, {
          from_agent: actor, to_agent: t, speech_act: 'DECIDE', scope: 'planning', org_id: org, ts,
          subject: kind === 'rejected'
            ? `Proposal ${objective_ref} rejected — address the reason below and propose again`
            : `Proposal ${objective_ref} adopted (→ active)`,
          payload: {
            kind: `objective_${kind}`, objective_ref, title: row?.title ?? null,
            ...(reason ? { reason } : {}),
            ...(kind === 'rejected'
              ? { next: 'Read the review (attached in planning.list_proposals) together with the reason above, fix what was pointed out, and propose again with the same objective_ref. If you have already asked about it, do not ask again.' }
              : {}),
          },
        });
        sent.push(t);
      } catch { /* best-effort — a failed notification does not undo the decision */ }
    }
    return sent;
  }

  app.post('/api/planning/objectives/:ref/reject', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (rejecting is also an Authority act)' }, 403);
    const ref = c.req.param('ref');
    let body: { reason?: string };
    try { body = await c.req.json() as { reason?: string }; } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.reason?.trim()) return c.json({ error: 'reason required — without a reason the proposer does not know what to fix' }, 400);
    const org = orgOf(c) ?? 'root';
    const [cur] = await sql<Array<{ id: string; status: string }>>`
      SELECT id, status FROM objectives WHERE org_id = ${org} AND objective_ref = ${ref}`;
    if (!cur) return c.json({ error: 'objective not found' }, 404);
    if (cur.status !== 'proposed') return c.json({ error: `only a proposed objective can be rejected (now: ${cur.status})` }, 409);
    const { setObjectiveStatus } = await import('./okr.ts');
    await setObjectiveStatus(sql, org, ref, 'rejected', now(), { reason: body.reason, actor: actorOf(c) });
    const notified = await notifyProposer(ref, org, actorOf(c), 'rejected', body.reason);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: ref,
      meta: { status: 'rejected', reason: body.reason, notified } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true, objective_ref: ref, status: 'rejected', notified });
  });

  app.post('/api/planning/reviews', async (c) => {
    if (!anyCap(capsOf(c), 'planning:review', 'okr:write')) return c.json({ error: 'missing capability planning:review' }, 403);
    let body: { target_id?: string; target_kind?: string; severity?: string; sections?: unknown };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.target_id?.trim()) return c.json({ error: 'target_id required' }, 400);
    if (!Array.isArray(body.sections)) return c.json({ error: 'sections[] required' }, 400);
    const { submitPlanningReview } = await import('./planning.ts');
    const id = await submitPlanningReview(sql, {
      org_id: orgOf(c) ?? 'root', target_id: body.target_id, author: actorOf(c),
      ...(body.target_kind ? { target_kind: body.target_kind as 'objective' | 'kr' } : {}),
      ...(body.severity ? { severity: body.severity as 'info' | 'warn' | 'critical' } : {}),
      sections: body.sections as { kind: string; note: string; pattern_ref?: string }[],
    });
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: body.target_id, meta: { planning_review: id, severity: body.severity ?? 'info' } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true, id });
  });
  // A reply is the proposer's own act, so it opens without the review capability — target is inherited from the parent review so it cannot attach to an unrelated proposal.
  app.post('/api/planning/reviews/:id/reply', async (c) => {
    if (!anyCap(capsOf(c), 'planning:propose', 'planning:review', 'okr:write')) return c.json({ error: 'missing capability planning:propose' }, 403);
    let body: { sections?: unknown; severity?: string; note?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const sections = Array.isArray(body.sections) ? body.sections as { kind: string; note: string }[]
      : body.note?.trim() ? [{ kind: 'answer', note: body.note }] : null;
    if (!sections?.length) return c.json({ error: 'sections[] or note required' }, 400);
    const org = orgOf(c) ?? 'root';
    const { submitPlanningReview } = await import('./planning.ts');
    let id: string;
    try {
      id = await submitPlanningReview(sql, {
        org_id: org, author: actorOf(c), reply_to: c.req.param('id'),
        ...(body.severity ? { severity: body.severity as 'info' | 'warn' | 'critical' } : {}),
        sections,
      });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
    await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: c.req.param('id'), org_id: org,
      meta: { planning_review_reply: id, reply_to: c.req.param('id') } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true, id, reply_to: c.req.param('id') });
  });
  app.get('/api/planning/objectives/:id/reviews', async (c) => {
    // A proposer who can reply (planning:propose) must also be able to read what they reply to.
    if (!anyCap(capsOf(c), 'memory:read', 'planning:review', 'planning:propose', 'okr:write', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const { getPlanningReviews, getReviewConversation } = await import('./planning.ts');
    const org = orgOf(c) ?? 'root';
    const target_id = c.req.param('id');
    // reviews stays as it is for the existing consumer (agent-web) and conversation is added.
    return c.json({
      reviews: await getPlanningReviews(sql, { org_id: org, target_id }),
      conversation: await getReviewConversation(sql, { org_id: org, target_id }),
    });
  });

  /** Review records are not deleted (immutable history) — only a notification is sent, and a failed notification does not undo a withdrawal that is already committed. */
  async function notifyKRReviewers(
    sqlc: typeof sql,
    o: { org_id: string; kr_id: string; actor: string; objective_ref: string; reason: string; superseded_by?: string },
  ): Promise<{ notified: string[]; unreached: Array<{ agent: string; why: string }> }> {
    const reviewers = await sqlc<Array<{ author: string }>>`
      SELECT DISTINCT author FROM planning_reviews
       WHERE org_id = ${o.org_id} AND target_kind = 'kr' AND target_id = ${o.kr_id}`;
    const notified: string[] = [];
    const unreached: Array<{ agent: string; why: string }> = [];
    for (const { author } of reviewers) {
      if (author === o.actor) continue;
      try {
        await sendMessage(sqlc, {
          from_agent: o.actor, to_agent: author, speech_act: 'DECIDE', scope: 'planning', org_id: o.org_id, ts: now(),
          subject: `KR proposal withdrawn (${o.objective_ref}) — a proposal your review was attached to`,
          payload: {
            kind: 'kr_withdrawn', kr_id: o.kr_id, objective_ref: o.objective_ref, reason: o.reason,
            ...(o.superseded_by ? { superseded_by: o.superseded_by } : {}),
          },
        });
        notified.push(author);
      } catch (e) {
        // best-effort means it does not undo the withdrawal, not that it hides the failure — the response carries the reviewers who could not be reached and why.
        unreached.push({ agent: author, why: (e as Error).message });
      }
    }
    return { notified, unreached };
  }

  const templateRefOf = (b: { template_pack?: string; template_version?: string; template_id?: string; template_use?: string }) =>
    b.template_use === 'none' ? { use: 'none' as const }
      : (b.template_use === 'used' || b.template_use === 'modified') && b.template_pack && b.template_id
        ? { pack: b.template_pack, ...(b.template_version ? { version: b.template_version } : {}), template_id: b.template_id, use: b.template_use as 'used' | 'modified' }
        : undefined;
  app.post('/api/planning/krs/propose', async (c) => {
    if (!anyCap(capsOf(c), 'planning:propose', 'okr:write')) return c.json({ error: 'missing capability planning:propose' }, 403);
    let body: { objective_ref?: string; description?: string; metric?: string; target?: number; direction?: string; baseline?: number; deadline?: string; kr_type?: string;
      relation?: string; supersedes?: string; supersede_reason?: string;
      template_pack?: string; template_version?: string; template_id?: string; template_use?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.objective_ref?.trim()) return c.json({ error: 'objective_ref required' }, 400);
    if (!body.description?.trim()) return c.json({ error: 'description required' }, 400);
    const org = orgOf(c) ?? 'root';
    const { proposeKR, myPendingKRs, KRProposeError } = await import('./okr.ts');

    // relation is required — if it were optional nobody would declare the relation, and the superseded old version would stay proposed.
    // With supersedes, the old version is withdrawn in the same transaction.
    let relation: 'new' | { supersedes: string; reason: string };
    if (body.relation === 'new') {
      relation = 'new';
    } else if (body.relation === 'supersedes' || body.supersedes) {
      if (!body.supersedes?.trim()) return c.json({ error: "supersedes required when relation is 'supersedes'" }, 400);
      if (!body.supersede_reason?.trim()) {
        return c.json({ error: 'supersede_reason required — what did you change? Only the proposer knows how the versions differ' }, 400);
      }
      relation = { supersedes: body.supersedes, reason: body.supersede_reason };
    } else {
      const pending = await myPendingKRs(sql, { org_id: org, objective_ref: body.objective_ref, proposed_by: actorOf(c) });
      return c.json({
        error: "relation required — 'new' (a KR that stands alone) or 'supersedes' with supersedes + supersede_reason (replaces your own pending version)",
        your_pending: pending,
      }, 400);
    }

    let r: Awaited<ReturnType<typeof proposeKR>>;
    try {
      r = await proposeKR(sql, {
        org_id: org, objective_ref: body.objective_ref, description: body.description, relation,
        ...(body.metric ? { metric: body.metric } : {}), ...(body.target != null ? { target: body.target } : {}),
        ...(body.direction ? { direction: body.direction as 'increase' | 'decrease' | 'maintain' } : {}),
        ...(body.baseline != null ? { baseline: body.baseline } : {}), ...(body.deadline ? { deadline: body.deadline } : {}),
        ...(body.kr_type ? { kr_type: body.kr_type as 'committed' | 'aspirational' | 'learning' } : {}), proposed_by: actorOf(c),
        ...(templateRefOf(body) ? { template_ref: templateRefOf(body)! } : {}),
      });
    } catch (e) {
      if (e instanceof KRProposeError) return c.json({ error: e.message, reason: e.reason, ...(e.detail ?? {}) }, 400);
      throw e;
    }
    await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'kr', target_id: r.id, org_id: org,
      meta: { propose_kr: body.objective_ref, review_status: r.review_status, verdict: r.review.verdict,
        ...(r.withdrew ? { supersedes: r.withdrew } : {}) } });
    // The PROPOSAL_WITHDRAWN audit is written by okr.ts — withdrawals through the direct DB paths (MCP, CLI) must be counted in the same place. This only notifies.
    if (r.withdrew) {
      const n = await notifyKRReviewers(sql, { org_id: org, kr_id: r.withdrew, actor: actorOf(c),
        objective_ref: body.objective_ref, reason: body.supersede_reason!, superseded_by: r.id });
      if (n.unreached.length) {
        await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'kr', target_id: r.withdrew, org_id: org,
          meta: { notify_failed: n.unreached } });
      }
    }
    broadcastOrgUpdate('okr', orgOf(c) ?? null);
    return c.json({ ok: true, id: r.id, review_status: r.review_status, review: r.review,
      ...(r.withdrew ? { withdrew: r.withdrew } : {}),
      // Say so if the supersede failed — passing over it silently would make the proposer believe the old version was withdrawn.
      ...(r.supersede_failed ? { supersede_failed: r.supersede_failed } : {}) });
  });
  const krOutcomeError = (c: AppCtx, e: unknown) => {
    const m = (e as Error).message;
    if (m.startsWith('decision_conflict')) return c.json({ error: m, current: (e as { current?: unknown }).current ?? null }, 409);
    if (m.startsWith('self_decision')) return c.json({ error: m }, 403);
    if (m.startsWith('kr_not_found') || m.startsWith('claim_not_found')) return c.json({ error: m }, 404);
    if (m.startsWith('kr_not_in_force') || m.startsWith('basis_exceeds_claim')) return c.json({ error: m }, 409);
    return c.json({ error: m }, 400);
  };
  app.post('/api/planning/krs/:id/execution', async (c) => {
    if (!anyCap(capsOf(c), 'planning:propose', 'okr:write')) return c.json({ error: 'missing capability planning:propose' }, 403);
    { const o = await outsideOrg(c, 'kr', c.req.param('id')); if (o) return o; }
    let b: { state?: string; note?: string };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const { reportKRExecution } = await import('./okr.ts');
    try { await reportKRExecution(sql, { org_id: orgOf(c) ?? 'root', kr_id: c.req.param('id'), state: b.state as never, actor: actorOf(c), note: b.note ?? null }); }
    catch (e) { return krOutcomeError(c, e); }
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'kr', target_id: c.req.param('id'), meta: { kr_execution: b.state } });
    return c.json({ ok: true });
  });
  app.post('/api/planning/krs/:id/outcome-claims', async (c) => {
    if (!anyCap(capsOf(c), 'planning:propose', 'okr:write')) return c.json({ error: 'missing capability planning:propose' }, 403);
    { const o = await outsideOrg(c, 'kr', c.req.param('id')); if (o) return o; }
    let b: { outcome?: string; evidence_kind?: string; evidence_ref?: string; note?: string };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const { claimKROutcome } = await import('./okr.ts');
    let r: Awaited<ReturnType<typeof claimKROutcome>>;
    try { r = await claimKROutcome(sql, { org_id: orgOf(c) ?? 'root', kr_id: c.req.param('id'), outcome: b.outcome as never, evidence_kind: b.evidence_kind as never, evidence_ref: b.evidence_ref ?? null, note: b.note ?? '', actor: actorOf(c) }); }
    catch (e) { return krOutcomeError(c, e); }
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'kr', target_id: c.req.param('id'), meta: { kr_outcome_claim: r.claim_id, outcome: b.outcome, evidence_kind: r.evidence_kind, demoted: r.demoted } });
    return c.json({ ok: true, ...r });
  });
  app.post('/api/planning/krs/:id/outcome', async (c) => {
    if (!anyGovCap(c, 'okr:write', 'okr:ratify')) return c.json({ error: 'missing capability okr:write (deciding whether a KR is satisfied is an Authority act)' }, 403);
    { const o = await outsideOrg(c, 'kr', c.req.param('id')); if (o) return o; }
    let b: { outcome?: string; note?: string; claim_id?: string; basis?: string; evidence_ref?: string; supersedes?: string };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const { decideKROutcome } = await import('./okr.ts');
    let r: Awaited<ReturnType<typeof decideKROutcome>>;
    try { r = await decideKROutcome(sql, { org_id: orgOf(c) ?? 'root', kr_id: c.req.param('id'), outcome: b.outcome as never, note: b.note ?? '', actor: actorOf(c),
      claim_id: b.claim_id ?? null, basis: (b.basis ?? null) as never, evidence_ref: b.evidence_ref ?? null, supersedes: b.supersedes ?? null }); }
    catch (e) { return krOutcomeError(c, e); }
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'kr', target_id: c.req.param('id'), reason: b.note, meta: { kr_outcome: b.outcome, basis: r.basis, claim_id: b.claim_id ?? null, ...(r.superseded ? { supersedes: r.superseded } : {}) } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true, ...r });
  });
  app.get('/api/routing/health', async (c) => {
    // Verdict authority uses the strict helper, and operational read (admin:read) is checked separately — putting a governance capability into anyCap would let admin:* through.
    const govOk = anyGovCap(c, 'okr:write', 'okr:ratify');
    if (!govOk && !anyCap(capsOf(c), 'admin:read')) return c.json({ error: 'missing capability okr:write, okr:ratify or admin:read' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const ul = intQuery(c, 'unassigned_limit');
    if (typeof ul === 'object') return c.json({ error: ul.bad }, 400);
    const uc = c.req.query('unassigned_cursor');
    if (uc && !/^-?\d+:.+/.test(uc)) return c.json({ error: 'unassigned_cursor must be the unassigned_next_cursor value from the previous response' }, 400);
    const { routingHealth } = await import('./routing-health.ts');
    return c.json(await routingHealth(sql, org, now(), {
      ...(ul !== undefined ? { unassigned_limit: ul } : {}), ...(uc ? { unassigned_cursor: uc } : {}),
    }));
  });
  app.get('/api/planning/kr-claims/open', async (c) => {
    const govOk = anyGovCap(c, 'okr:write', 'okr:ratify');
    if (!govOk && !anyCap(capsOf(c), 'admin:read')) return c.json({ error: 'missing capability okr:write or okr:ratify' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const { listOpenKRClaims } = await import('./okr.ts');
    return c.json({ claims: await listOpenKRClaims(sql, org) });
  });
  // History for the Authority to see the grounds of a verdict. A resident sees the claims in front of it through okr.list_krs open_claims.
  app.get('/api/planning/krs/:id/outcome-events', async (c) => {
    const govOk = anyGovCap(c, 'okr:write', 'okr:ratify');
    if (!govOk && !anyCap(capsOf(c), 'admin:read')) return c.json({ error: 'missing capability okr:write' }, 403);
    { const o = await outsideOrg(c, 'kr', c.req.param('id')); if (o) return o; }
    const { getKROutcomeEvents } = await import('./okr.ts');
    return c.json({ events: await getKROutcomeEvents(sql, orgOf(c) ?? 'root', c.req.param('id')) });
  });

  app.post('/api/planning/krs/:id/ratify', async (c) => {
    if (!anyGovCap(c, 'okr:write', 'okr:ratify')) return c.json({ error: 'missing capability okr:write or okr:ratify (admin:* does not grant org authority)' }, 403);
    { const o = await outsideOrg(c, 'kr', c.req.param('id')); if (o) return o; }
    const { ratifyKRDetailed } = await import('./okr.ts');
    const r = await ratifyKRDetailed(sql, c.req.param('id'), { actor: actorOf(c), org_id: orgOf(c) ?? 'root' });
    // Do not blur a missing id into 'dropped out of adjudication'.
    if (r.reason === 'not_found') return c.json({ error: r.detail }, 404);
    const active = r.active;
    const { notifyKrRatified } = await import('./decision-notify.ts');
    const notified = await notifyKrRatified(sql, { org_id: orgOf(c) ?? 'root', kr_id: c.req.param('id'), actor: actorOf(c), active, reason: r.reason, detail: r.detail ?? null });
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'kr', target_id: c.req.param('id'), meta: { ratify_kr: r.reason, notified } });
    broadcastOrgUpdate('okr', orgOf(c) ?? null);
    return c.json({ ok: true, active, notified, ...(active ? (r.warning ? { warning: r.warning } : {}) : { reason: r.reason, detail: r.detail }) });
  });
  // Authority is split by whether it removes a gate — only leaving committed is Authority; entering is a low door, but updateKR runs Rules 1 and 4 again.
  app.post('/api/planning/krs/:id/reclassify', async (c) => {
    let body: { kr_type?: string; reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const to = body.kr_type;
    if (to !== 'committed' && to !== 'aspirational' && to !== 'learning') {
      return c.json({ error: 'kr_type must be committed|aspirational|learning' }, 400);
    }
    const kr_id = c.req.param('id');
    { const o = await outsideOrg(c, 'kr', kr_id); if (o) return o; }
    const { listKRs, updateKR, leavesCommitted } = await import('./okr.ts');
    const org = orgOf(c);
    const cur = (await listKRs(sql, org ?? '')).find(k => k.id === kr_id);
    if (!cur) return c.json({ error: 'kr not found' }, 404);
    if (leavesCommitted(cur.kr_type, to)) {
      if (!anyGovCap(c, 'okr:write', 'okr:ratify')) {
        return c.json({ error: `missing capability okr:write (leaving committed removes Rule 1·4 and OFF_TRACK convening eligibility — an Authority act; admin:* does not grant org authority)` }, 403);
      }
      if (!body.reason?.trim()) return c.json({ error: 'reason required — this change loosens discipline' }, 400);
    } else if (!anyCap(capsOf(c), 'planning:propose', 'okr:write')) {
      return c.json({ error: 'missing capability planning:propose' }, 403);
    }
    try {
      const ok = await updateKR(sql, kr_id, { kr_type: to, changed_by: actorOf(c), ...(body.reason ? { reason: body.reason } : {}) });
      if (!ok) return c.json({ error: 'kr not found' }, 404);
      return c.json({ ok: true, kr_id, from: cur.kr_type, to });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post('/api/planning/krs/:id/retire', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (deciding a retirement is an Authority act)' }, 403);
    { const o = await outsideOrg(c, 'kr', c.req.param('id')); if (o) return o; }
    let body: { reason?: string; superseded_by?: string } = {};
    try { body = await c.req.json(); } catch { /* checked below */ }
    if (!body.reason?.trim()) return c.json({ error: 'reason required — why it is retired is what the record says' }, 400);
    const org = orgOf(c) ?? 'root';
    const { retireKR } = await import('./okr.ts');
    const ok = await retireKR(sql, c.req.param('id'), actorOf(c),
      { reason: body.reason, ...(body.superseded_by ? { superseded_by: body.superseded_by } : {}) });
    if (!ok) return c.json({ error: 'kr not found or not active (only an active KR can be retired)' }, 409);
    await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'kr', target_id: c.req.param('id'),
      org_id: org, meta: { retire_kr: 'retired', reason: body.reason, ...(body.superseded_by ? { superseded_by: body.superseded_by } : {}) } });
    broadcastOrgUpdate('okr', orgOf(c) ?? null);
    return c.json({ ok: true, review_status: 'retired' });
  });

  // A withdrawal is a different event from a verdict (reject) — only the proposer does it, and the door that closes someone else's proposal is already reject (okr:write), so no new capability is created.
  app.post('/api/planning/krs/:id/withdraw', async (c) => {
    if (!anyCap(capsOf(c), 'planning:propose', 'okr:write')) return c.json({ error: 'missing capability planning:propose' }, 403);
    { const o = await outsideOrg(c, 'kr', c.req.param('id')); if (o) return o; }
    let body: { reason?: string } = {};
    try { body = await c.req.json(); } catch { /* checked below */ }
    if (!body.reason?.trim()) {
      return c.json({ error: 'reason required — why it is withdrawn is what the record says (and, if a review is attached, how you respond to it)' }, 400);
    }
    const id = c.req.param('id');
    const org = orgOf(c) ?? 'root';
    const { withdrawKR } = await import('./okr.ts');
    const r = await withdrawKR(sql, { kr_id: id, actor: actorOf(c), reason: body.reason, org_id: org });
    if (!r.ok) {
      const why: Record<string, { msg: string; code: 404 | 409 }> = {
        not_found: { msg: 'kr not found', code: 404 },
        not_owner: { msg: `you did not propose this one (${r.owner ?? 'unknown'} did). Withdrawing is the proposer's act;`
          + ' closing someone else\'s proposal is an Authority act (okr:write → reject)', code: 409 },
        not_pending: { msg: `that KR is ${r.status ?? 'not proposed'} — only a proposal awaiting a decision can be withdrawn`
          + (r.status === 'rejected' ? '. A rejected one stays rejected: that is the Authority\'s judgement, and re-proposing files a new row (which is what keeps the history)' : '')
          + (r.status === 'active' ? '. An active KR is retired, not withdrawn: POST /api/planning/krs/:id/retire' : ''), code: 409 },
      };
      const e = why[r.reason ?? 'not_found'] ?? { msg: r.reason ?? 'not withdrawn', code: 409 as const };
      return c.json({ error: e.msg, reason: r.reason }, e.code);
    }
    // The audit is written by withdrawKR — this only notifies.
    const n = await notifyKRReviewers(sql, { org_id: org, kr_id: id, actor: actorOf(c),
      objective_ref: r.objective_ref ?? '', reason: body.reason });
    if (n.unreached.length) {
      await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'kr', target_id: id, org_id: org,
        meta: { notify_failed: n.unreached } });
    }
    broadcastOrgUpdate('okr', orgOf(c) ?? null);
    return c.json({ ok: true, id, review_status: 'withdrawn', notified: n.notified,
      ...(n.unreached.length ? { unreached: n.unreached } : {}) });
  });

  app.post('/api/planning/krs/:id/reject', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (rejecting is also an Authority act)' }, 403);
    { const o = await outsideOrg(c, 'kr', c.req.param('id')); if (o) return o; }
    let body: { reason?: string; superseded_by?: string } = {};
    try { body = await c.req.json(); } catch { /* reason is checked below */ }
    if (!body.reason?.trim()) return c.json({ error: 'reason required — sent back without a reason, the proposer does not know what to fix' }, 400);
    const id = c.req.param('id');
    const org = orgOf(c) ?? 'root';
    const [kr] = await sql<Array<{ id: string; objective_ref: string; description: string; review_status: string; proposed_by: string | null }>>`
      SELECT id, objective_ref, description, review_status, proposed_by FROM key_results WHERE id = ${id} AND org_id = ${org}`;
    if (!kr) return c.json({ error: 'kr not found' }, 404);
    if (kr.review_status === 'active') return c.json({ error: 'already ratified — an active KR is retired, not rejected: POST /api/planning/krs/:id/retire {reason, superseded_by?}' }, 409);
    await sql`UPDATE key_results SET review_status = 'rejected', reject_reason = ${body.reason!.trim()},
                     rejected_at = ${now()}, rejected_by = ${actorOf(c)},
                     superseded_by = COALESCE(${body.superseded_by ?? null}, superseded_by)
               WHERE id = ${id} AND org_id = ${org}`;
    let to: string[] = kr.proposed_by ? [kr.proposed_by] : [];
    if (!to.length) {
      const members = await sql<Array<{ agent_id: string }>>`
        SELECT agent_id FROM org_members WHERE org_id = ${org} AND agent_id LIKE 'agent:%'`;
      to = members.map(m => m.agent_id);
    }
    const notified: string[] = [];
    for (const t of to) {
      if (t === actorOf(c)) continue;
      try {
        await sendMessage(sql, {
          from_agent: actorOf(c), to_agent: t, speech_act: 'DECIDE', scope: 'planning', org_id: org, ts: now(),
          subject: `KR proposal rejected (${kr.objective_ref}) — read the reason below and act on it`,
          payload: {
            kind: 'kr_rejected', kr_id: id, objective_ref: kr.objective_ref,
            description: kr.description, reason: body.reason,
            ...(body.superseded_by ? { superseded_by: body.superseded_by } : {}),
          },
        });
        notified.push(t);
      } catch { /* best-effort */ }
    }
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'kr', target_id: id,
      meta: { review_status: 'rejected', reason: body.reason, ...(body.superseded_by ? { superseded_by: body.superseded_by } : {}), notified } });
    broadcastOrgUpdate('okr', orgOf(c) ?? null);
    return c.json({ ok: true, id, review_status: 'rejected', notified });
  });
  async function notifyMetricDecision(
    metric_id: string, org: string, actor: string, kind: string, detail: Record<string, unknown>,
  ): Promise<string[]> {
    const { notifyMetricDecision: notify } = await import('./decision-notify.ts');
    return notify(sql, { org_id: org, metric_id, actor, kind, detail });
  }

  app.get('/api/metrics', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'planning:propose', 'planning:review', 'okr:write', 'admin:read')) {
      return c.json({ error: 'missing capability memory:read' }, 403);
    }
    // The query can only lower the view — the authoritative view (including pending metrics made by a pack) is seen only with the strict okr:write.
    const view = c.req.query('view') !== 'resident' && hasGovCap(c, 'okr:write') ? 'authority' as const : 'resident' as const;
    const { listMetrics } = await import('./okr.ts');
    return c.json({ metrics: await listMetrics(sql, orgOf(c) ?? 'root', { view }) });
  });

  app.post('/api/metrics', async (c) => {
    if (!anyCap(capsOf(c), 'planning:propose', 'okr:write', 'admin:write')) {
      return c.json({ error: 'missing capability planning:propose' }, 403);
    }
    let body: { name?: string; unit?: string; description?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.name?.trim()) return c.json({ error: 'name required' }, 400);
    const { proposeMetric, MetricProposeRefused } = await import('./okr.ts');
    let id: string;
    try {
      id = await proposeMetric(sql, {
        ...(orgOf(c) ? { org_id: orgOf(c)! } : {}), name: body.name,
        ...(body.unit ? { unit: body.unit } : {}), ...(body.description ? { description: body.description } : {}),
        proposed_by: actorOf(c),
      });
    } catch (e) {
      if (e instanceof MetricProposeRefused) return c.json({ error: e.message, reason: e.reason }, 409);
      throw e;
    }
    await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'metric', target_id: id,
      ...(orgOf(c) ? { org_id: orgOf(c)! } : {}), meta: { propose_metric: body.name, status: 'proposed' } });
    broadcastOrgUpdate('okr', orgOf(c) ?? null);
    return c.json({ ok: true, id, status: 'proposed' });
  });

  app.post('/api/metrics/:id/ratify', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (recognizing a metric is an Authority act)' }, 403);
    { const o = await outsideOrg(c, 'metric', c.req.param('id')); if (o) return o; }
    const { ratifyMetric } = await import('./okr.ts');
    const ok = await ratifyMetric(sql, c.req.param('id'), actorOf(c));
    if (!ok) return c.json({ error: 'metric not found or not in proposed state' }, 409);
    const org = orgOf(c) ?? 'root';
    const [srcRow] = await sql<Array<{ source_kind: string | null }>>`
      SELECT source_kind FROM metrics WHERE id = ${c.req.param('id')}`;
    const boundKind = srcRow?.source_kind ?? null;
    const notified = await notifyMetricDecision(c.req.param('id'), org, actorOf(c), 'ratified',
      { note: boundKind
        ? `Source ${boundKind} is bound — values update on refresh.`
        : 'This metric has no source bound. There is currently no path for values to come in (there is no manual input path). Only okr:write holders can bind a source, and if no existing connector can compute its definition, a connector has to be built first.' });
    await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'metric', target_id: c.req.param('id'),
      org_id: org, meta: { ratify_metric: 'active', notified } });
    broadcastOrgUpdate('okr', orgOf(c) ?? null);
    return c.json({ ok: true, status: 'active', notified, source_kind: boundKind, ...(boundKind ? {} : { no_source: true }) });
  });

  // Only the Authority binds an observer — if the organization chose its own observer, it could build a connector that reads values it wrote itself (evidence independence collapses).
  app.post('/api/metrics/:id/source', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (binding a source is an Authority act)' }, 403);
    { const o = await outsideOrg(c, 'metric', c.req.param('id')); if (o) return o; }
    let body: { source_kind?: string; source_config?: Record<string, unknown> };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.source_kind?.trim()) return c.json({ error: 'source_kind required' }, 400);
    const org = orgOf(c) ?? 'root';
    const [m] = await sql<Array<{ name: string; status: string }>>`SELECT name, status FROM metrics WHERE id = ${c.req.param('id')} AND org_id = ${org}`;
    if (!m) return c.json({ error: 'metric not found' }, 404);
    const { bindMetricSource } = await import('./okr.ts');
    let ok: boolean;
    try {
      ok = await bindMetricSource(sql, { org_id: org, name: m.name, source_kind: body.source_kind, ...(body.source_config ? { source_config: body.source_config } : {}) });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
    if (!ok) return c.json({ error: 'bind failed' }, 409);
    // refreshOrgMetrics measures only active metrics — promising an automatic refresh before ratification would make a missing value look like a connector fault.
    const willRefresh = m.status === 'active';
    const { builtinConnectorKinds } = await import('./connectors.ts');
    const contract = builtinConnectorKinds().has(body.source_kind)
      ? 'The Evidence Contract (producer/verifier) was derived from the connector and filled in too.'
      : 'The Evidence Contract (producer/verifier) was not filled in — an installed connector\'s declaration is the package\'s claim, so a review decides it.';
    const notified = await notifyMetricDecision(c.req.param('id'), org, actorOf(c), 'source_bound',
      { source_kind: body.source_kind, note: willRefresh
        ? `Values now update automatically. ${contract}`
        : `The source is bound, but this metric is still ${m.status}, so it does not update automatically — values come in once it is ratified. ${contract}` });
    await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'metric', target_id: c.req.param('id'),
      org_id: org, meta: { bind_source: body.source_kind, notified } });
    broadcastOrgUpdate('okr', orgOf(c) ?? null);
    return c.json({ ok: true, source_kind: body.source_kind, notified });
  });

  app.post('/api/metrics/:id/reject', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (deciding on a metric is an Authority act)' }, 403);
    { const o = await outsideOrg(c, 'metric', c.req.param('id')); if (o) return o; }
    let body: { reason?: string; force?: boolean } = {};
    try { body = await c.req.json(); } catch { /* checked below */ }
    if (!body.reason?.trim()) return c.json({ error: 'reason required — sent back without a reason, the proposer does not know what to fix' }, 400);
    const org = orgOf(c) ?? 'root';
    const { rejectMetric } = await import('./okr.ts');
    const r = await rejectMetric(sql, c.req.param('id'), actorOf(c), { reason: body.reason, ...(body.force ? { force: true } : {}) });
    if (typeof r === 'object' && r.blocked) {
      return c.json({ error: 'active KRs depend on this metric — retire them first (POST /api/planning/krs/:id/retire), or pass force:true', krs: r.krs }, 409);
    }
    if (!r) return c.json({ error: 'metric not found or not in proposed state' }, 409);
    const notified = await notifyMetricDecision(c.req.param('id'), org, actorOf(c), 'rejected', { note: body.reason });
    await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'metric', target_id: c.req.param('id'),
      org_id: org, meta: { reject_metric: 'rejected', reason: body.reason, notified } });
    broadcastOrgUpdate('okr', orgOf(c) ?? null);
    return c.json({ ok: true, status: 'rejected', notified });
  });

  app.post('/api/metrics/:id/deprecate', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write' }, 403);
    { const o = await outsideOrg(c, 'metric', c.req.param('id')); if (o) return o; }
    let body: { force?: boolean } = {};
    try { body = await c.req.json(); } catch { /* without force, the default behavior */ }
    const org = orgOf(c) ?? 'root';
    const { deprecateMetric } = await import('./okr.ts');
    const r = await deprecateMetric(sql, c.req.param('id'), actorOf(c), { ...(body.force ? { force: true } : {}) });
    if (typeof r === 'object' && r.blocked) {
      return c.json({ error: 'active KRs depend on this metric — resolve them first, or pass force:true', krs: r.krs }, 409);
    }
    if (!r) return c.json({ error: 'metric not found or already deprecated' }, 409);
    const notified = await notifyMetricDecision(c.req.param('id'), org, actorOf(c), 'deprecated',
      { forced: body.force === true, note: 'This metric no longer updates. Any KR that used it stops making progress.' });
    await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'metric', target_id: c.req.param('id'),
      org_id: org, meta: { deprecate_metric: true, forced: body.force === true, notified } });
    broadcastOrgUpdate('okr', orgOf(c) ?? null);
    return c.json({ ok: true, status: 'deprecated', notified });
  });

  app.post('/api/metrics/:id/evidence', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (deciding the Evidence Contract is an Authority act)' }, 403);
    { const o = await outsideOrg(c, 'metric', c.req.param('id')); if (o) return o; }
    let body: { producer_kind?: string; verifier_kind?: string; confidence?: number; rationale?: string; source_class?: string; evidence_grade?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.rationale?.trim()) return c.json({ error: 'rationale required — without why this classification was chosen, the next person cannot reproduce the decision' }, 400);
    // The value list pairs with the schema CHECK — here it is only a shallow guard so a typo returns a 400 (change both together).
    const CLASSES = ['external', 'system_derived', 'self_report'], GRADES = ['strong', 'medium', 'weak'];
    if (body.source_class && !CLASSES.includes(body.source_class)) return c.json({ error: `source_class must be one of ${CLASSES.join(' | ')}` }, 400);
    if (body.evidence_grade && !GRADES.includes(body.evidence_grade)) return c.json({ error: `evidence_grade must be one of ${GRADES.join(' | ')}` }, 400);
    const org = orgOf(c) ?? 'root';
    // The grade is set only at or below the ceiling the OS computed — if it could be raised, committed => intermediate or higher (Rule 1) would weaken. A human cannot write the ceiling.
    if (body.evidence_grade || body.source_class) {
      const { gradeExceeds } = await import('./okr.ts');
      const [m] = await sql<Array<{ evidence_ceiling: 'strong' | 'medium' | 'weak' | null; source_kind: string | null }>>`
        SELECT evidence_ceiling, source_kind FROM metrics WHERE id = ${c.req.param('id')} AND org_id = ${org}`;
      if (!m) return c.json({ error: 'metric not found' }, 404);
      // A bound source sets source_class from its connector on every bind and refresh — a value written here would quietly revert.
      if (body.source_class && m.source_kind) {
        return c.json({ error: `source_class comes from the bound source (${m.source_kind}) and is set again on every refresh — `
          + 'record the judgement in evidence_grade and the rationale, or change the source' }, 409);
      }
      const ceiling = m.evidence_ceiling ?? 'weak';   // not computed (no observer) means there is no ground to raise it
      if (body.evidence_grade && gradeExceeds(body.evidence_grade as 'strong' | 'medium' | 'weak', ceiling)) {
        return c.json({ error: `evidence_grade '${body.evidence_grade}' exceeds the OS-derived ceiling '${ceiling}'`
          + ` — the ceiling is derived from the source's A/B/C properties and cannot be raised by a decision.`
          + (m.source_kind ? ` (source: ${m.source_kind})` : ' (no source bound)')
          + ' If a stronger grade is needed, the source itself has to change.' }, 400);
      }
    }
    const rows = await sql<Array<{ id: string }>>`
      UPDATE metrics SET
        producer_kind = coalesce(${body.producer_kind ?? null}, producer_kind),
        verifier_kind = coalesce(${body.verifier_kind ?? null}, verifier_kind),
        source_class = coalesce(${body.source_class ?? null}, source_class),
        evidence_grade = coalesce(${body.evidence_grade ?? null}, evidence_grade),
        evidence_confidence = coalesce(${body.confidence ?? null}, evidence_confidence),
        evidence_rationale = ${body.rationale},
        updated_at = ${now()}
       WHERE id = ${c.req.param('id')} AND org_id = ${org} RETURNING id`;
    if (rows.length === 0) return c.json({ error: 'metric not found' }, 404);
    await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'metric', target_id: c.req.param('id'),
      org_id: org, meta: { evidence_override: { ...body } } });
    return c.json({ ok: true });
  });

  app.get('/api/planning/krs', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'planning:propose', 'planning:review', 'okr:write', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const { listKRs, countKRsByReviewStatus } = await import('./okr.ts');
    const ref = c.req.query('objective_ref');
    const org = orgOf(c) ?? 'root';
    return c.json({
      krs: await listKRs(sql, org, ref ? { objective_ref: ref } : {}),
      review_status_counts: await countKRsByReviewStatus(sql, org, ref ? { objective_ref: ref } : {}),
    });
  });

  app.get('/api/planning/krs/proposals', async (c) => {
    if (!anyCap(capsOf(c), 'planning:review', 'planning:propose', 'okr:write', 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const { getKRProposals } = await import('./okr.ts');
    return c.json({ proposals: await getKRProposals(sql, orgOf(c) ?? 'root') });
  });

  // Writing a retrospective and judging it are different capabilities — keeps whoever wrote the explanation (Producer) from also judging it (Verifier).
  app.get('/api/objectives/:id/reviews', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'planning:propose', 'okr:write', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    { const o = await outsideOrg(c, 'objective', c.req.param('id')); if (o) return o; }
    const { getObjectiveReviews } = await import('./objective-review.ts');
    return c.json({ reviews: await getObjectiveReviews(sql, { org_id: orgOf(c) ?? 'root', objective_id: c.req.param('id') }) });
  });
  app.post('/api/objectives/:id/review-requests', async (c) => {
    if (!anyCap(capsOf(c), 'planning:propose', 'okr:write', 'admin:write')) {
      return c.json({ error: 'missing capability planning:propose' }, 403);
    }
    { const o = await outsideOrg(c, 'objective', c.req.param('id')); if (o) return o; }
    let body: { reason?: string; evidence?: Array<{ kind: string; ref?: string; note?: string }> } = {};
    try { body = await c.req.json(); } catch { /* reason is checked below */ }
    if (!body.reason?.trim()) return c.json({ error: 'reason required — why a retrospective is needed now is what the request says' }, 400);
    const { requestObjectiveReview } = await import('./objective-review.ts');
    const org = orgOf(c) ?? 'root';
    try {
      const req = await requestObjectiveReview(sql, { org_id: org, objective_id: c.req.param('id'),
        requested_by: actorOf(c), reason: body.reason, ...(body.evidence ? { evidence: body.evidence } : {}) });
      await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: c.req.param('id'),
        org_id: org, meta: { review_request: req.id, state: req.state } });
      broadcastOrgUpdate('okr', orgOf(c) ?? null);
      return c.json({ ok: true, request: req });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.get('/api/planning/review-requests', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'planning:propose', 'planning:review', 'okr:write', 'admin:read')) {
      return c.json({ error: 'missing capability memory:read' }, 403);
    }
    const { listObjectiveReviewRequestsWindow } = await import('./objective-review.ts');
    const st = c.req.query('state');
    if (st && st !== 'all' && st !== 'pending' && st !== 'accepted' && st !== 'rejected') {
      return c.json({ error: `state must be one of: pending, accepted, rejected, all (got "${st}")` }, 400);
    }
    const dl = intQuery(c, 'decided_limit');
    if (typeof dl === 'object') return c.json({ error: dl.bad }, 400);
    const w = await listObjectiveReviewRequestsWindow(sql, { org_id: orgOf(c) ?? 'root',
      ...(st === 'pending' || st === 'accepted' || st === 'rejected' ? { state: st } : {}),
      ...(dl !== undefined ? { decided_limit: dl } : {}) });
    return c.json({
      requests: w.rows, window: w.window,
      note: windowNote(w.window, 'retrospective requests', w.omitted_decided > 0
        ? `${w.omitted_decided} older decided requests not shown — pass state=accepted or state=rejected with a larger decided_limit` : undefined),
      pending_total: w.pending_total, decided_total: w.decided_total, omitted_decided: w.omitted_decided,
    });
  });

  app.post('/api/planning/review-requests/:id/accept', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (deciding to open a retrospective is an Authority act)' }, 403);
    const { acceptObjectiveReviewRequest } = await import('./objective-review.ts');
    const org = orgOf(c) ?? 'root';
    try {
      const out = await acceptObjectiveReviewRequest(sql, { org_id: org, request_id: c.req.param('id'), actor: actorOf(c) });
      await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: out.request.objective_id,
        org_id: org, meta: { review_request_accepted: out.request.id, objective_review: out.review.id, outcome: out.review.outcome } });
      broadcastOrgUpdate('okr', orgOf(c) ?? null);
      return c.json({ ok: true, request: out.request, review: out.review });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post('/api/planning/review-requests/:id/reject', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write' }, 403);
    let body: { reason?: string } = {};
    try { body = await c.req.json(); } catch { /* checked below */ }
    if (!body.reason?.trim()) return c.json({ error: 'reason required — sent back without a reason, the requester does not know what to fix' }, 400);
    const { rejectObjectiveReviewRequest } = await import('./objective-review.ts');
    const org = orgOf(c) ?? 'root';
    try {
      const req = await rejectObjectiveReviewRequest(sql, { org_id: org, request_id: c.req.param('id'), actor: actorOf(c), reason: body.reason });
      await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: req.objective_id,
        org_id: org, meta: { review_request_rejected: req.id, reason: req.reject_reason } });
      broadcastOrgUpdate('okr', orgOf(c) ?? null);
      return c.json({ ok: true, request: req });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post('/api/objectives/:id/reviews', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (Authority opens the retrospective)' }, 403);
    { const o = await outsideOrg(c, 'objective', c.req.param('id')); if (o) return o; }
    const { openObjectiveReview } = await import('./objective-review.ts');
    const rev = await openObjectiveReview(sql, { org_id: orgOf(c) ?? 'root', objective_id: c.req.param('id') });
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: c.req.param('id'), meta: { objective_review: rev.id, outcome: rev.outcome } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true, review: rev });
  });
  app.post('/api/planning/reviews/:reviewId/author', async (c) => {
    if (!anyCap(capsOf(c), 'planning:propose', 'okr:write')) return c.json({ error: 'missing capability planning:propose (Owner authors the explanation)' }, 403);
    { const o = await outsideOrg(c, 'review', c.req.param('reviewId')); if (o) return o; }
    let body: { explanation?: string; lessons?: unknown };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.explanation?.trim()) return c.json({ error: 'explanation required' }, 400);
    const lessons = Array.isArray(body.lessons) ? body.lessons.filter((x): x is string => typeof x === 'string') : [];
    const { authorObjectiveReview } = await import('./objective-review.ts');
    const ok = await authorObjectiveReview(sql, { review_id: c.req.param('reviewId'), explanation: body.explanation, lessons, authored_by: actorOf(c) });
    if (!ok) return c.json({ error: 'review not found or already validated (locked)' }, 409);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: c.req.param('reviewId'), meta: { review_author: 'owner' } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true });
  });
  app.post('/api/planning/reviews/:reviewId/validate', async (c) => {
    if (!anyGovCap(c, 'okr:ratify', 'okr:write')) return c.json({ error: 'missing capability okr:ratify (Authority validates; admin:* does not grant org authority)' }, 403);
    { const o = await outsideOrg(c, 'review', c.req.param('reviewId')); if (o) return o; }
    let body: { validation?: string; note?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (body.validation !== 'validated' && body.validation !== 'needs_replan') return c.json({ error: "validation must be 'validated' or 'needs_replan'" }, 400);
    const { validateObjectiveReview } = await import('./objective-review.ts');
    let ok: boolean;
    try {
      ok = await validateObjectiveReview(sql, { review_id: c.req.param('reviewId'), validation: body.validation, validated_by: actorOf(c), ...(body.note ? { note: body.note } : {}) });
    } catch (e) {
      // A member of the node that owns the objective cannot judge their own retrospective — an independent Accountable judges.
      if (e instanceof Error && e.message.startsWith('review_raci_collusion')) return c.json({ error: e.message }, 403);
      throw e;
    }
    if (!ok) return c.json({ error: 'review not found, still pending explanation, or already validated' }, 409);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: c.req.param('reviewId'), meta: { review_validation: body.validation } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true });
  });
  app.post('/api/planning/reviews/:reviewId/reverse', async (c) => {
    if (!anyGovCap(c, 'okr:ratify', 'okr:write')) return c.json({ error: 'missing capability okr:ratify (reversing a validated retrospective is an Authority act)' }, 403);
    { const o = await outsideOrg(c, 'review', c.req.param('reviewId')); if (o) return o; }
    let body: { reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.reason?.trim()) return c.json({ error: 'reason required — say what the validated conclusion got wrong' }, 400);
    const { reverseValidatedReview } = await import('./objective-review.ts');
    let r: Awaited<ReturnType<typeof reverseValidatedReview>>;
    try { r = await reverseValidatedReview(sql, { review_id: c.req.param('reviewId'), reversed_by: actorOf(c), reason: body.reason }); }
    catch (e) {
      if (e instanceof Error && e.message.startsWith('review_raci_collusion')) return c.json({ error: e.message }, 403);
      throw e;
    }
    if (!r.reversed) return c.json({ error: 'review not found, not validated, or already reversed' }, 409);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'objective_review', target_id: c.req.param('reviewId'),
      reason: body.reason, meta: { review_reversed: true, new_review_id: r.new_review_id } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true, new_review_id: r.new_review_id });
  });
  app.get('/api/planning/memory', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'planning:review', 'planning:propose', 'okr:write', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const { getPlanningMemoryWindow } = await import('./objective-review.ts');
    const lim = intQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const off = intQuery(c, 'offset', 0);
    if (typeof off === 'object') return c.json({ error: off.bad }, 400);
    const w = await getPlanningMemoryWindow(sql, { org_id: orgOf(c) ?? 'root',
      ...(lim !== undefined ? { limit: lim } : {}), ...(off ? { offset: off } : {}) });
    return c.json({
      memory: w.rows, window: w.window, total: w.window.total, has_more: w.next_offset != null, next_offset: w.next_offset,
      note: windowNote(w.window, 'retrospective entries', w.next_offset != null ? `older entries: offset ${w.next_offset}` : undefined),
    });
  });

  app.post('/api/planning/precedents', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'planning:review', 'planning:propose', 'okr:write', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    let body: { query_vec?: unknown; query_text?: string; objective_ref?: string; supersedes_objective_id?: string; k?: number; min_similarity?: number };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const vec = body.query_vec;
    if (!Array.isArray(vec) || vec.length !== 384 || !vec.every(x => typeof x === 'number' && Number.isFinite(x))) {
      return c.json({ error: 'query_vec required: number[384] (worker embeds the proposal; server does not embed)' }, 400);
    }
    const { retrievePrecedentsByVector } = await import('./planning-cases.ts');
    const r = await retrievePrecedentsByVector(sql, orgOf(c) ?? 'root', vec as number[], {
      ...(body.query_text ? { queryText: body.query_text } : {}),
      ...(body.objective_ref ? { objectiveRef: body.objective_ref } : {}),
      ...(body.supersedes_objective_id ? { supersedesObjectiveId: body.supersedes_objective_id } : {}),
      ...(typeof body.k === 'number' ? { k: body.k } : {}),
      ...(typeof body.min_similarity === 'number' ? { minSimilarity: body.min_similarity } : {}),
    });
    return c.json(r);
  });

  // The server does not call the builder (LLM) — on a mismatch it enqueues a rebuild, marks the stale cache as stale and returns it as it is.
  app.get('/api/planning/projection', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'planning:review', 'planning:propose', 'okr:write', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const org = orgOf(c) ?? 'root';
    const { getProjection } = await import('./org-projection.ts');
    const r = await getProjection(sql, org);
    if (r.stale) {
      // If it failed SOURCE_RETRY_CAP times with the same source_hash, do not enqueue more — if the worker has no handler (it is another process, not visible from here), it would be re-enqueued endlessly on every read.
      // The read must succeed even when the rebuild cannot be scheduled.
      try {
        const SOURCE_RETRY_CAP = 3;
        const [{ failed } = { failed: 0 }] = await sql<Array<{ failed: number }>>`
          SELECT count(*)::int AS failed FROM jobs
           WHERE kind = 'build_org_projection' AND org_id = ${org} AND state = 'failed'
             AND payload->>'source_hash' = ${r.source_hash}`;
        if (failed < SOURCE_RETRY_CAP) await enqueueJob(sql, 'build_org_projection', { org_id: org, source_hash: r.source_hash }, 'event');
      } catch (e) { console.error('[org-projection] rebuild enqueue:', (e as Error).message); }
    }
    return c.json(r);
  });

  app.get('/api/resource-writes', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const { listOrgResourceWritesWindow, resourceWritesResponse } = await import('./resource-writes.ts');
    const lim = numQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: 'limit must be a number' }, 400);
    const resource_id = c.req.query('resource_id') || undefined;
    let w: Awaited<ReturnType<typeof listOrgResourceWritesWindow>>;
    try {
      w = await listOrgResourceWritesWindow(sql, {
        org_id: orgOf(c) ?? 'root',
        ...(resource_id ? { resource_id } : {}),
        ...(c.req.query('agent_id') ? { agent_id: c.req.query('agent_id')! } : {}),
        ...(lim !== undefined ? { limit: lim } : {}),
        ...(c.req.query('before') ? { before: c.req.query('before')! } : {}),
      });
    } catch (e) { return c.json({ error: inputError(e, /before must be/) }, 400); }
    return c.json(resourceWritesResponse(w, { ...(resource_id ? { resource_id } : {}) }));
  });

  app.get('/api/planning/reviews/required', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'planning:review', 'planning:propose', 'okr:write', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const { getReviewQueue, findObjectivesWithUnreadableEndDate } = await import('./objective-review.ts');
    const org = orgOf(c) ?? 'root';
    // Overdue is measured in logical time (now()) — measured by the wall clock, Debt would always be 0 in a run with compressed time.
    return c.json({
      queue: await getReviewQueue(sql, org, now()),
      unreadable_end_date: await findObjectivesWithUnreadableEndDate(sql, org),
    });
  });

  app.get('/api/org-nodes', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const { getOrgNodes, getOrgContainsEdges } = await import('./org-node.ts');
    const td = orgOf(c) ?? 'root';
    const [nodes, edges] = await Promise.all([getOrgNodes(sql, td), getOrgContainsEdges(sql, td)]);
    return c.json({ nodes, edges });
  });

  app.get('/api/org-nodes/:id/objectives', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    { const o = await outsideOrg(c, 'node', c.req.param('id')); if (o) return o; }
    const { getNodeObjectives } = await import('./org-node.ts');
    return c.json({ objectives: await getNodeObjectives(sql, c.req.param('id')) });
  });

  const orgNodeWrite = async (c: AppCtx, fn: () => Promise<unknown>) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (admin:* does not grant org authority)' }, 403);
    try { const r = await fn(); broadcastOrgUpdate('org_node', orgOf(c) ?? null); return c.json({ ok: true, ...(r && typeof r === 'object' ? r : { result: r }) }); }
    catch (e) { return c.json({ error: (e as Error).message }, e instanceof OrgScopeMiss ? 404 : 400); }
  };

  app.post('/api/org-nodes', (c) => orgNodeWrite(c, async () => {
    const b = await c.req.json() as { label?: string; kind?: string; parent_node_id?: string | null };
    if (!b.label?.trim()) throw new Error('label required');
    await requireInOrg(c, 'node', b.parent_node_id);
    const { createOrgNode } = await import('./org-node.ts');
    const id = await createOrgNode(sql, { trust_domain_id: orgOf(c) ?? 'root', label: b.label, ...(b.kind ? { kind: b.kind } : {}), parent_node_id: b.parent_node_id ?? null });
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'org_node', target_id: id, meta: { label: b.label } });
    return { id };
  }));

  app.post('/api/org-nodes/parent', (c) => orgNodeWrite(c, async () => {
    const b = await c.req.json() as { id?: string; parent_node_id?: string | null };
    if (!b.id) throw new Error('id required');
    await requireInOrg(c, 'node', b.id); await requireInOrg(c, 'node', b.parent_node_id);
    const { setOrgNodeParent } = await import('./org-node.ts');
    if (!(await setOrgNodeParent(sql, b.id, b.parent_node_id ?? null))) throw new Error('node not found');
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'org_node', target_id: b.id, meta: { parent_node_id: b.parent_node_id ?? null } });
    return {};
  }));

  app.post('/api/org-nodes/update', (c) => orgNodeWrite(c, async () => {
    const b = await c.req.json() as { id?: string; label?: string; kind?: string };
    if (!b.id) throw new Error('id required');
    await requireInOrg(c, 'node', b.id);
    const { updateOrgNode } = await import('./org-node.ts');
    if (!(await updateOrgNode(sql, b.id, { ...(b.label ? { label: b.label } : {}), ...(b.kind ? { kind: b.kind } : {}) }))) throw new Error('node not found');
    return {};
  }));

  app.post('/api/org-nodes/delete', (c) => orgNodeWrite(c, async () => {
    const b = await c.req.json() as { id?: string };
    if (!b.id) throw new Error('id required');
    await requireInOrg(c, 'node', b.id);
    const { deleteOrgNode } = await import('./org-node.ts');
    if (!(await deleteOrgNode(sql, b.id))) throw new Error('node not found');
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'org_node', target_id: b.id, meta: { deleted: true } });
    return {};
  }));

  app.get('/api/org-nodes/:id/members', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    { const o = await outsideOrg(c, 'node', c.req.param('id')); if (o) return o; }
    const { getNodeMembers } = await import('./org-node.ts');
    return c.json({ members: await getNodeMembers(sql, c.req.param('id')) });
  });

  app.post('/api/org-nodes/:id/members', (c) => orgNodeWrite(c, async () => {
    const b = await c.req.json() as { agent_id?: string };
    if (!b.agent_id) throw new Error('agent_id required');
    await requireInOrg(c, 'node', c.req.param('id'));
    const { addNodeMember } = await import('./org-node.ts');
    await addNodeMember(sql, c.req.param('id'), b.agent_id);
    return { organization_node_id: c.req.param('id'), agent_id: b.agent_id };
  }));

  app.delete('/api/org-nodes/:id/members/:agentId', (c) => orgNodeWrite(c, async () => {
    await requireInOrg(c, 'node', c.req.param('id'));
    const { removeNodeMember } = await import('./org-node.ts');
    const removed = await removeNodeMember(sql, c.req.param('id'), c.req.param('agentId'));
    return { removed };
  }));

  app.post('/api/org-nodes/endorse', (c) => orgNodeWrite(c, async () => {
    const b = await c.req.json() as { node_id?: string; objective_id?: string };
    if (!b.objective_id) throw new Error('objective_id required');
    await requireInOrg(c, 'objective', b.objective_id); await requireInOrg(c, 'node', b.node_id);
    // Omitting node_id creates and uses the Authority Root — a node is created at the first endorse, so requiring node_id would make the first endorse impossible.
    const org = orgOf(c) ?? null;
    let nodeId = b.node_id;
    if (!nodeId) {
      if (!org) throw new Error('node_id required (token has no org to derive the authority root from)');
      const { getOrCreateAuthorityRoot } = await import('./org-node.ts');
      nodeId = await getOrCreateAuthorityRoot(sql, org);
    }
    const { endorseObjective } = await import('./org-node.ts');
    await endorseObjective(sql, nodeId, b.objective_id);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'org_node', target_id: nodeId, meta: { endorse: b.objective_id, ...(b.node_id ? {} : { authority_root: 'lazy' }) } });
    return { node_id: nodeId };
  }));
  app.post('/api/org-nodes/unendorse', (c) => orgNodeWrite(c, async () => {
    const b = await c.req.json() as { node_id?: string; objective_id?: string };
    if (!b.node_id || !b.objective_id) throw new Error('node_id, objective_id required');
    await requireInOrg(c, 'node', b.node_id); await requireInOrg(c, 'objective', b.objective_id);
    const { unendorseObjective } = await import('./org-node.ts');
    await unendorseObjective(sql, b.node_id, b.objective_id);
    return {};
  }));

  app.post('/api/org-nodes/endorse-belief', (c) => orgNodeWrite(c, async () => {
    const b = await c.req.json() as { node_id?: string; memory_id?: string };
    if (!b.node_id || !b.memory_id) throw new Error('node_id, memory_id required');
    await requireInOrg(c, 'node', b.node_id); await requireInOrg(c, 'memory', b.memory_id);
    const { endorseBelief } = await import('./org-node.ts');
    await endorseBelief(sql, b.node_id, b.memory_id);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'org_node', target_id: b.node_id, meta: { endorse_belief: b.memory_id } });
    return {};
  }));
  app.post('/api/org-nodes/unendorse-belief', (c) => orgNodeWrite(c, async () => {
    const b = await c.req.json() as { node_id?: string; memory_id?: string };
    if (!b.node_id || !b.memory_id) throw new Error('node_id, memory_id required');
    await requireInOrg(c, 'node', b.node_id); await requireInOrg(c, 'memory', b.memory_id);
    const { unendorseBelief } = await import('./org-node.ts');
    await unendorseBelief(sql, b.node_id, b.memory_id);
    return {};
  }));

  // Shows the canon a node or its ancestors endorsed and the organization-wide canon no node endorsed — inherited comes from an ancestor, so it cannot be edited here.
  app.get('/api/org-nodes/:id/canon', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const node_id = c.req.param('id');
    { const o = await outsideOrg(c, 'node', node_id); if (o) return o; }
    const { getNodeEndorsedCanonIds, getEndorsedAmong, getNodeDirectlyEndorsedCanon } = await import('./org-node.ts');
    const { getCanonBeliefs } = await import('./org.ts');
    const seeConf = seesConfidential(c);
    const allCanon = (await getCanonBeliefs(sql, orgOf(c) ?? 'root')).filter(b => seeConf || !b.confidential);
    const visible = await getNodeEndorsedCanonIds(sql, node_id);
    const hasEdge = await getEndorsedAmong(sql, allCanon.map(b => b.id));
    const direct = new Set((await getNodeDirectlyEndorsedCanon(sql, node_id)).map(x => x.id));
    const rows = allCanon.filter(b => !hasEdge.has(b.id) || visible.has(b.id));
    return c.json({ canon: rows.map(b => ({ id: b.id, text: b.text, holder: b.holder, authority_level: b.authority_level, node_endorsed: visible.has(b.id), direct: direct.has(b.id), inherited: visible.has(b.id) && !direct.has(b.id) })) });
  });

  app.post('/api/org-nodes/set-primary-owner', (c) => orgNodeWrite(c, async () => {
    const b = await c.req.json() as { objective_id?: string; node_id?: string };
    if (!b.objective_id || !b.node_id) throw new Error('objective_id, node_id required');
    await requireInOrg(c, 'objective', b.objective_id); await requireInOrg(c, 'node', b.node_id);
    const { setPrimaryOwner } = await import('./okr.ts');
    if (!(await setPrimaryOwner(sql, b.objective_id, b.node_id))) throw new Error('objective not found');
    return {};
  }));

  const budgetWrite = async (c: AppCtx, fn: () => Promise<unknown>) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (admin:* does not grant org authority)' }, 403);
    try { const r = await fn(); return c.json({ ok: true, ...(r && typeof r === 'object' ? r : {}) }); }
    catch (e) { return c.json({ error: (e as Error).message }, e instanceof OrgScopeMiss ? 404 : 400); }
  };

  app.post('/api/budget/inject', (c) => budgetWrite(c, async () => {
    const b = await c.req.json() as { org_node_id?: string; currency_type?: string; amount?: number };
    if (!b.org_node_id || !b.currency_type || typeof b.amount !== 'number') throw new Error('org_node_id, currency_type, amount required');
    await requireInOrg(c, 'node', b.org_node_id);
    const { injectBudget } = await import('./budget.ts');
    await injectBudget(sql, b.org_node_id, b.currency_type, b.amount);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'budget', target_id: b.org_node_id, meta: { inject: b.amount, currency: b.currency_type } });
    return {};
  }));

  app.post('/api/budget/adjust', (c) => budgetWrite(c, async () => {
    const b = await c.req.json() as { org_node_id?: string; currency_type?: string; amount?: number; reason?: string };
    if (!b.org_node_id || !b.currency_type || typeof b.amount !== 'number') {
      throw new Error('org_node_id, currency_type, amount required');
    }
    if (!b.reason?.trim()) throw new Error('reason required — a correction with only an amount cannot be understood later');
    await requireInOrg(c, 'node', b.org_node_id);
    const { adjustBudget } = await import('./budget.ts');
    await adjustBudget(sql, b.org_node_id, b.currency_type, b.amount, b.reason);
    return { org_node_id: b.org_node_id, currency_type: b.currency_type, amount: b.amount };
  }));

  app.post('/api/budget/allocate', (c) => budgetWrite(c, async () => {
    const b = await c.req.json() as { from_node_id?: string; to_node_id?: string; currency_type?: string; amount?: number };
    if (!b.from_node_id || !b.to_node_id || !b.currency_type || typeof b.amount !== 'number') throw new Error('from_node_id, to_node_id, currency_type, amount required');
    await requireInOrg(c, 'node', b.from_node_id); await requireInOrg(c, 'node', b.to_node_id);
    const { allocateBudget } = await import('./budget.ts');
    await allocateBudget(sql, b.from_node_id, b.to_node_id, b.currency_type, b.amount);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'budget', target_id: b.to_node_id, meta: { allocate: b.amount, currency: b.currency_type, from: b.from_node_id } });
    return {};
  }));

  app.get('/api/budget/accounts', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const td = orgOf(c) ?? 'root';
    const { listAccountBalances } = await import('./budget.ts');
    return c.json({ accounts: await listAccountBalances(sql, td) });
  });

  app.get('/api/budget/balance', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const node = c.req.query('org_node_id'); const currency = c.req.query('currency_type');
    if (!node || !currency) return c.json({ error: 'org_node_id, currency_type required' }, 400);
    { const o = await outsideOrg(c, 'node', node); if (o) return o; }
    const { getBalance } = await import('./budget.ts');
    return c.json({ balance: await getBalance(sql, node, currency) });
  });

  // No capability is required — the scope is set by the source ACL, and a resident with no credential does not see the tool in its list.
  // Reads and writes are recorded by invokeAdapterTool — the same single place as direct mode.
  app.get('/api/adapter-tools', async (c) => {
    const { collectAdapterTools, toolInputJsonSchema } = await import('./adapter-tools.ts');
    const ctx = { ...(orgOf(c) ? { org_id: orgOf(c)! } : {}), agent_id: actorOf(c) };
    const { tools, failed } = await collectAdapterTools(ctx, sql);
    return c.json({
      tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: toolInputJsonSchema(t) })),
      // Do not hide a provider that could not be asked — so an empty list can be told apart as 'none' or 'cannot see'.
      failed,
    });
  });

  app.post('/api/adapter-tools/:name', async (c) => {
    const name = c.req.param('name');
    const { collectAdapterTools, invokeAdapterTool } = await import('./adapter-tools.ts');
    const ctx = { ...(orgOf(c) ? { org_id: orgOf(c)! } : {}), agent_id: actorOf(c) };
    const { tools } = await collectAdapterTools(ctx, sql);
    const tool = tools.find((t) => t.name === name);
    if (!tool) return c.json({ error: `adapter tool '${name}' is not available to this resident` }, 404);
    let input: Record<string, unknown> = {};
    try { input = (await c.req.json()) as Record<string, unknown>; } catch { /* a tool with no arguments */ }
    try {
      const r = await invokeAdapterTool(sql, tool, input, ctx, now());
      return c.json({ content: r.content, is_error: r.isError === true });
    } catch (e) {
      return c.json({ content: `adapter tool '${name}' failed: ${(e as Error).message}`, is_error: true });
    }
  });

  app.get('/api/currencies', async (c) => {
    const { describeCurrencyRegistry } = await import('./currency.ts');
    return c.json(describeCurrencyRegistry());
  });

  app.get('/api/objectives/:id/roi', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    { const o = await outsideOrg(c, 'objective', c.req.param('id')); if (o) return o; }
    const { getObjectiveROI } = await import('./roi.ts');
    const rollup = c.req.query('rollup') === '1' || c.req.query('rollup') === 'true';
    return c.json({ roi: await getObjectiveROI(sql, c.req.param('id'), { rollup }) });
  });

  app.get('/api/objectives/:id/impact', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'planning:review', 'planning:propose', 'okr:write', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    { const o = await outsideOrg(c, 'objective', c.req.param('id')); if (o) return o; }
    const { computeObjectiveImpact } = await import('./objective-challenge.ts');
    return c.json({ impact: await computeObjectiveImpact(sql, c.req.param('id')) });
  });

  app.get('/api/objectives/:id/challenges', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'planning:review', 'planning:propose', 'okr:write', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    { const o = await outsideOrg(c, 'objective', c.req.param('id')); if (o) return o; }
    const { getObjectiveChallenges } = await import('./objective-challenge.ts');
    return c.json({ challenges: await getObjectiveChallenges(sql, { org_id: orgOf(c) ?? 'root', objective_id: c.req.param('id') }) });
  });
  app.post('/api/objectives/:id/challenges', async (c) => {
    if (!anyCap(capsOf(c), 'planning:propose', 'okr:write')) return c.json({ error: 'missing capability planning:propose (Challenger raises the question)' }, 403);
    { const o = await outsideOrg(c, 'objective', c.req.param('id')); if (o) return o; }
    let body: { argument?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.argument?.trim()) return c.json({ error: 'argument required (why reconsider this commitment)' }, 400);
    const { openObjectiveChallenge } = await import('./objective-challenge.ts');
    const ch = await openObjectiveChallenge(sql, { org_id: orgOf(c) ?? 'root', objective_id: c.req.param('id'), argument: body.argument, opened_by: actorOf(c) });
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: c.req.param('id'), meta: { objective_challenge: ch.id } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true, challenge: ch });
  });
  app.post('/api/planning/challenges/:challengeId/decide', async (c) => {
    if (!anyGovCap(c, 'okr:write', 'okr:ratify')) return c.json({ error: 'missing capability okr:write (Authority decides; admin:* does not grant org authority)' }, 403);
    { const o = await outsideOrg(c, 'challenge', c.req.param('challengeId')); if (o) return o; }
    let body: { decision?: string; note?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (body.decision !== 'keep' && body.decision !== 'supersede') return c.json({ error: "decision must be 'keep' or 'supersede'" }, 400);
    const { decideObjectiveChallenge } = await import('./objective-challenge.ts');
    const ok = await decideObjectiveChallenge(sql, { challenge_id: c.req.param('challengeId'), decision: body.decision, decided_by: actorOf(c), ...(body.note ? { note: body.note } : {}) });
    if (!ok) return c.json({ error: 'challenge not found or already decided (locked)' }, 409);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: c.req.param('challengeId'), meta: { challenge_decision: body.decision } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  app.get('/api/planning/challenges/:challengeId/migration-plan', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'planning:review', 'planning:propose', 'okr:write', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    { const o = await outsideOrg(c, 'challenge', c.req.param('challengeId')); if (o) return o; }
    const { getMigrationPlanByChallenge } = await import('./objective-challenge.ts');
    return c.json({ plan: await getMigrationPlanByChallenge(sql, c.req.param('challengeId')) });
  });
  app.post('/api/planning/challenges/:challengeId/migration-plan', async (c) => {
    if (!anyCap(capsOf(c), 'planning:propose', 'okr:write')) return c.json({ error: 'missing capability planning:propose' }, 403);
    { const o = await outsideOrg(c, 'challenge', c.req.param('challengeId')); if (o) return o; }
    const { generateMigrationPlan } = await import('./objective-challenge.ts');
    let plan;
    try {
      plan = await generateMigrationPlan(sql, { org_id: orgOf(c) ?? 'root', challenge_id: c.req.param('challengeId') });
    } catch (e) {
      if (e instanceof Error && /not_found|supersede/.test(e.message)) return c.json({ error: e.message }, 409);
      throw e;
    }
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: plan.objective_id, meta: { migration_plan: plan.id } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true, plan });
  });
  app.post('/api/planning/migration-plans/:planId/task-disposition', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (Authority adjusts the plan)' }, 403);
    { const o = await outsideOrg(c, 'migration_plan', c.req.param('planId')); if (o) return o; }
    let body: { task_id?: string; disposition?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.task_id || (body.disposition !== 'continue' && body.disposition !== 'cancel')) return c.json({ error: "task_id + disposition ('continue'|'cancel') required" }, 400);
    const { setMigrationTaskDisposition } = await import('./objective-challenge.ts');
    const ok = await setMigrationTaskDisposition(sql, { plan_id: c.req.param('planId'), task_id: body.task_id, disposition: body.disposition });
    if (!ok) return c.json({ error: 'plan not found, not draft (locked), or task not in plan' }, 409);
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true });
  });
  app.post('/api/planning/migration-plans/:planId/decide', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (Authority approves the plan)' }, 403);
    { const o = await outsideOrg(c, 'migration_plan', c.req.param('planId')); if (o) return o; }
    let body: { decision?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (body.decision !== 'approved' && body.decision !== 'rejected') return c.json({ error: "decision must be 'approved' or 'rejected'" }, 400);
    const { decideMigrationPlan } = await import('./objective-challenge.ts');
    const ok = await decideMigrationPlan(sql, { plan_id: c.req.param('planId'), decision: body.decision, decided_by: actorOf(c) });
    if (!ok) return c.json({ error: 'plan not found or already decided (locked)' }, 409);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: c.req.param('planId'), meta: { migration_decision: body.decision } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true });
  });
  app.post('/api/planning/migration-plans/:planId/execute', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (Authority executes the migration)' }, 403);
    { const o = await outsideOrg(c, 'migration_plan', c.req.param('planId')); if (o) return o; }
    const { executeMigrationPlan } = await import('./objective-challenge.ts');
    let result;
    try {
      result = await executeMigrationPlan(sql, { plan_id: c.req.param('planId'), executed_by: actorOf(c) });
    } catch (e) {
      if (e instanceof Error && /not_found|approved|executed/.test(e.message)) return c.json({ error: e.message }, 409);
      throw e;
    }
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'objective', target_id: result.objective_id, meta: { migration_executed: c.req.param('planId'), ...result } });
    broadcastOrgUpdate('objective', orgOf(c) ?? null);
    return c.json({ ok: true, result });
  });

  app.get('/api/org/recovery', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const org = orgOf(c) ?? 'root';
    const { getIncidentRecovery } = await import('./recovery.ts');
    const since = c.req.query('since') ? Number(c.req.query('since')) : undefined;
    const until = c.req.query('until') ? Number(c.req.query('until')) : undefined;
    return c.json({ recovery: await getIncidentRecovery(sql, org, { ...(since != null ? { since } : {}), ...(until != null ? { until } : {}) }) });
  });

  // Shows the three Views side by side and does not merge them into one common score.
  app.get('/api/org/purpose-views', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const org = orgOf(c) ?? 'root';
    const { getIncidentRecovery } = await import('./recovery.ts');
    const { getExplorationCoverage, getMaintenanceDebt } = await import('./purpose-views.ts');
    const [recovery, coverage, debt] = await Promise.all([
      getIncidentRecovery(sql, org), getExplorationCoverage(sql, org), getMaintenanceDebt(sql, org),
    ]);
    return c.json({ incident: recovery, exploration: coverage, maintenance: debt });
  });

  app.get('/api/objectives/:id/contribution', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    { const o = await outsideOrg(c, 'objective', c.req.param('id')); if (o) return o; }
    const { getObjectiveContribution } = await import('./budget.ts');
    const rollup = c.req.query('rollup') === '1' || c.req.query('rollup') === 'true';
    return c.json({ contribution: await getObjectiveContribution(sql, c.req.param('id'), { rollup }) });
  });

  app.get('/api/objectives/:id/cost-by-node', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    { const o = await outsideOrg(c, 'objective', c.req.param('id')); if (o) return o; }
    const { getObjectiveCostByNode } = await import('./budget.ts');
    const rollup = c.req.query('rollup') === '1' || c.req.query('rollup') === 'true';
    return c.json({ cost_by_node: await getObjectiveCostByNode(sql, c.req.param('id'), { rollup }) });
  });

  app.get('/api/org/changelog', async (c) => {
    if (!anyCap(capsOf(c), 'messages:send', 'messages:read', 'memory:read', 'admin:read')) {
      return c.json({ error: 'missing capability' }, 403);
    }
    const sinceStr = c.req.query('since');
    if (!sinceStr) return c.json({ error: 'since query parameter required (epoch ms)' }, 400);
    const since = Number(sinceStr);
    if (!Number.isFinite(since)) return c.json({ error: 'since must be a number' }, 400);
    const untilStr = c.req.query('until');
    const until = untilStr ? Number(untilStr) : undefined;
    if (until !== undefined && !Number.isFinite(until)) return c.json({ error: 'until must be a number' }, 400);
    const kindsStr = c.req.query('kinds');
    const limitStr = c.req.query('limit');
    const limit = limitStr ? Number(limitStr) : undefined;
    if (limit !== undefined && !Number.isFinite(limit)) return c.json({ error: 'limit must be a number' }, 400);

    const { getChangelogWindow, changelogResponse, CHANGELOG_KINDS } = await import('./changelog.ts');
    type CK = typeof CHANGELOG_KINDS[number];
    let kinds: CK[] | undefined;
    if (kindsStr) {
      const asked = kindsStr.split(',').map(k => k.trim()).filter(Boolean);
      const unknown = asked.filter(k => !(CHANGELOG_KINDS as readonly string[]).includes(k));
      if (unknown.length > 0) return c.json({ error: `unknown kind ${unknown.join(', ')} — valid: ${CHANGELOG_KINDS.join(', ')}` }, 400);
      kinds = asked as CK[];
    }
    const before = c.req.query('before');

    const govKey = orgOf(c) ?? 'root';
    let page: Awaited<ReturnType<typeof getChangelogWindow>>;
    try {
      page = await getChangelogWindow(sql, {
        org_id: govKey, since,
        ...(until !== undefined ? { until } : {}),
        ...(kinds ? { kinds } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(before ? { before } : {}),
        confidential: seesConfidential(c), viewer: actorOf(c),
      });
    } catch (e) { return c.json({ error: inputError(e, /before must be/) }, 400); }
    return c.json(changelogResponse(page));
  });

  app.get('/api/canon', async (c) => {
    if (!anyCap(capsOf(c), 'messages:send', 'messages:read', 'memory:read', 'admin:read')) {
      return c.json({ error: 'missing capability' }, 403);
    }
    const seeConf = seesConfidential(c);
    const govKey = orgOf(c) ?? 'root';
    const rows = (await getCanonBeliefs(sql, govKey)).filter(b => seeConf || !b.confidential);
    const { countPendingCanon } = await import('./org.ts');
    return c.json({ rows, pending_ratification: await countPendingCanon(sql, govKey, { confidential: seeConf }) });
  });

  // Annotations are carried with canon in every resident's preamble — if anyone could write them it would become a bulletin board, so the canon governance capability is required.
  app.post('/api/canon/:id/annotations', async (c) => {
    if (!hasGovCap(c, 'canon:propose') && !hasGovCap(c, 'canon:promote') && !hasGovCap(c, 'canon:revoke')) {
      return c.json({ error: 'missing capability canon:propose | canon:promote | canon:revoke' }, 403);
    }
    { const o = await outsideOrg(c, 'memory', c.req.param('id')); if (o) return o; }
    let body: { note?: string; source_ref?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.note?.trim()) return c.json({ error: 'note required — say what is corrected or added' }, 400);
    const { annotateCanon } = await import('./org.ts');
    let id: string;
    try { id = await annotateCanon(sql, { org_id: orgOf(c) ?? 'root', canon_id: c.req.param('id'), note: body.note, annotated_by: actorOf(c), source_ref: body.source_ref ?? null }); }
    catch (e) { const m = (e as Error).message; if (m.includes('not_canon')) return c.json({ error: m }, 404); throw e; }
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: c.req.param('id'), meta: { canon: 'annotate', annotation_id: id } });
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true, id });
  });

  app.get('/api/canon/pending', async (c) => {
    if (!anyCap(capsOf(c), 'messages:send', 'messages:read', 'memory:read', 'admin:read')) {
      return c.json({ error: 'missing capability' }, 403);
    }
    const { getPendingCanonBeliefs } = await import('./org.ts');
    const { corroboration } = await import('./trust.ts');
    const govKey = orgOf(c) ?? 'root';
    const seeConf = seesConfidential(c);
    const nearDup = process.env['SEDEON_NEAR_DUP'] === 'on';
    const nearDupThreshold = resolveNearDupThreshold('SEDEON_NEAR_DUP_THRESHOLD_SUPPORT');
    const base = (await getPendingCanonBeliefs(sql, govKey)).filter(b => seeConf || !b.confidential);
    const rows = await Promise.all(base.map(async (b) => {
      if (!b.parent_id) return { ...b, corroboration: null };
      const corr = await corroboration(sql, {
        parent_id: b.parent_id, org_id: govKey,
        ...(nearDup ? { near_dup: true, ...(nearDupThreshold !== undefined ? { near_dup_threshold: nearDupThreshold } : {}) } : {}),
      });
      return { ...b, corroboration: {
        holder_count: corr.holder_count, source_count: corr.source_count,
        independence_ratio: corr.independence_ratio, sockpuppet_suspected: corr.sockpuppet_suspected,
        near_dup_source_count: corr.near_dup_source_count, near_dup_suspected: corr.near_dup_suspected,
        controller_count: corr.controller_count, controller_collusion_suspected: corr.controller_collusion_suspected,
      } };
    }));
    return c.json({ rows });
  });

  app.post('/api/canon/propose', async (c) => {
    if (!hasGovCap(c, 'canon:propose') && !hasGovCap(c, 'canon:promote')) {
      return c.json({ error: 'missing capability canon:propose' }, 403);
    }
    let body: { memory_id?: string; falsification_condition?: string; proposed_canon_type?: 'empirical' | 'normative'; confidential?: boolean } = {};
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.memory_id?.trim()) return c.json({ error: 'memory_id required' }, 400);
    { const o = await outsideOrg(c, 'memory', body.memory_id); if (o) return o; }
    // Only checks that a falsification condition exists — judging its content is up to people and models.
    if (!body.falsification_condition?.trim()) {
      return c.json({ error: 'falsification_condition required — "What would have to be different for this to be false?" If the answer is something like "change one setting", it is the current state, not a belief of the organization' }, 400);
    }
    if (body.proposed_canon_type && body.proposed_canon_type !== 'empirical' && body.proposed_canon_type !== 'normative') {
      return c.json({ error: "proposed_canon_type must be 'empirical' or 'normative'" }, 400);
    }
    const { promoteToCanonDetailed } = await import('./org.ts');
    const r = await promoteToCanonDetailed(sql, body.memory_id.trim(), actorOf(c), {
      falsification_condition: body.falsification_condition,
      ...(body.proposed_canon_type ? { proposed_canon_type: body.proposed_canon_type } : {}),
      ...(body.confidential ? { confidential: true } : {}),
      ...(switchOn('SEDEON_CANON_RATIFY_GATE') ? { pending: true } : {}),
    });
    // already_canon is a 409 — the MCP canon.propose in api mode reads this status to pick its guidance text.
    if (r.reason === 'already_canon') return c.json({ proposed: false, error: 'already_canon' }, 409);
    if (r.ok) {
      await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: body.memory_id.trim(), meta: { canon: 'propose' } });
      broadcastOrgUpdate('canon', orgOf(c) ?? null);
    }
    return c.json({ proposed: r.ok, pending: r.ok && switchOn('SEDEON_CANON_RATIFY_GATE') });
  });

  app.post('/api/canon/adopt', async (c) => {
    if (!hasGovCap(c, 'canon:promote')) return c.json({ error: 'missing capability canon:promote' }, 403);
    let body: { memory_id?: string; canon_type?: 'empirical' | 'normative' } = {};
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.memory_id?.trim()) return c.json({ error: 'memory_id required' }, 400);
    { const o = await outsideOrg(c, 'memory', body.memory_id); if (o) return o; }
    if (body.canon_type && body.canon_type !== 'empirical' && body.canon_type !== 'normative') {
      return c.json({ error: "canon_type must be 'empirical' or 'normative'" }, 400);
    }
    const { adoptCanon } = await import('./org.ts');
    const r = await adoptCanon(sql, body.memory_id.trim(), actorOf(c), body.canon_type ? { canon_type: body.canon_type } : {});
    if (!r.ok) {
      const code = r.reason === 'self_adoption' ? 409 : r.reason === 'not_found' ? 404 : 409;
      return c.json({ error: r.reason, ...(r.proposer ? { proposer: r.proposer } : {}) }, code);
    }
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: body.memory_id.trim(), meta: { canon: 'adopt', proposer: r.proposer ?? null } });
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ adopted: true, proposer: r.proposer ?? null });
  });

  app.post('/api/canon/supersede', async (c) => {
    if (!hasGovCap(c, 'canon:revoke')) return c.json({ error: 'missing capability canon:revoke' }, 403);
    let body: { old_id?: string; new_id?: string } = {};
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.old_id?.trim() || !body.new_id?.trim()) return c.json({ error: 'old_id and new_id required' }, 400);
    { const o = await outsideOrg(c, 'memory', body.old_id) ?? await outsideOrg(c, 'memory', body.new_id); if (o) return o; }
    const { supersedeCanon } = await import('./org.ts');
    const r = await supersedeCanon(sql, { old_id: body.old_id.trim(), new_id: body.new_id.trim(), actor: actorOf(c) });
    if (!r.ok) return c.json({ error: r.reason }, 409);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: body.old_id.trim(), meta: { canon: 'supersede', superseded_by: body.new_id.trim() } });
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  app.post('/api/canon/ratify', async (c) => {
    if (!hasGovCap(c, 'canon:ratify')) return c.json({ error: 'missing capability canon:ratify' }, 403);
    let body: { memory_id?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.memory_id) return c.json({ error: 'memory_id required' }, 400);
    { const o = await outsideOrg(c, 'memory', body.memory_id); if (o) return o; }
    const { ratifyCanon } = await import('./org.ts');
    const ok = await ratifyCanon(sql, body.memory_id, actorOf(c));
    if (!ok) return c.json({ error: 'not pending, not a belief, or already invalidated' }, 404);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: body.memory_id, meta: { canon: 'ratify' } });
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  app.post('/api/canon/operational', async (c) => {
    if (!hasGovCap(c, 'canon:ratify')) return c.json({ error: 'missing capability canon:ratify' }, 403);
    let body: { memory_id?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.memory_id) return c.json({ error: 'memory_id required' }, 400);
    { const o = await outsideOrg(c, 'memory', body.memory_id); if (o) return o; }
    const { promoteToOperational } = await import('./org.ts');
    const ok = await promoteToOperational(sql, body.memory_id, actorOf(c));
    if (!ok) return c.json({ error: 'not a canon belief or already invalidated' }, 404);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: body.memory_id, meta: { canon: 'operational' } });
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  app.get('/api/canon/exposure', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const canon_id = c.req.query('canon_id');
    if (!canon_id) return c.json({ error: 'canon_id required' }, 400);
    const { canonReadiness } = await import('./canon-exposure.ts');
    const readiness = await canonReadiness(sql, { canon_id, org_id: orgOf(c) ?? 'root' });
    return c.json({ exposure: readiness.counts, readiness });
  });

  app.get('/api/canon/review-queue', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const { getCanonReviewQueue } = await import('./org.ts');
    const seeConf = seesConfidential(c);
    const queue = (await getCanonReviewQueue(sql, orgOf(c) ?? 'root')).filter(q => seeConf || !q.confidential);
    return c.json({ queue });
  });

  app.post('/api/canon/review', async (c) => {
    if (!hasGovCap(c, 'canon:ratify')) return c.json({ error: 'missing capability canon:ratify' }, 403);
    let body: { memory_id?: string; decision?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.memory_id) return c.json({ error: 'memory_id required' }, 400);
    { const o = await outsideOrg(c, 'memory', body.memory_id); if (o) return o; }
    if (body.decision !== 'continue' && body.decision !== 'withdraw') return c.json({ error: "decision must be 'continue' or 'withdraw'" }, 400);
    const { resolveCanonReview } = await import('./org.ts');
    const ok = await resolveCanonReview(sql, body.memory_id, body.decision, actorOf(c), { org_id: orgOf(c) ?? undefined });
    if (!ok) return c.json({ error: 'not a canon belief under review' }, 404);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: body.memory_id, meta: { canon_review: body.decision } });
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  // canon:revoke is kept separate from canon:promote — if they were bundled, a resident given only adoption rights could take down an existing premise at will.
  app.post('/api/canon/revoke', async (c) => {
    if (!hasGovCap(c, 'canon:revoke')) return c.json({ error: 'missing capability canon:revoke' }, 403);
    let body: { memory_id?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.memory_id) return c.json({ error: 'memory_id required' }, 400);
    { const o = await outsideOrg(c, 'memory', body.memory_id); if (o) return o; }
    const ok = await revokeCanon(sql, body.memory_id, undefined, { reason: 'revoked', actor: actorOf(c) });
    if (!ok) return c.json({ error: 'not a canon belief' }, 404);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: body.memory_id, meta: { canon: 'revoke' } });
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  // A queue for approving decisions that change external reality — the target action is carried along so the approver sees what will change.
  app.get('/api/resolutions/pending', async (c) => {
    if (!hasGovCap(c, 'reality:mutate')) return c.json({ error: 'missing capability reality:mutate' }, 403);
    const org = orgOf(c) ?? 'root';
    const nowMs = now();
    const rows = await sql<Array<Record<string, unknown>>>`
      SELECT rd.id, rd.intent_id, rd.target_action_id, rd.resolution, rd.status, rd.decided_by, rd.meeting_id,
             rd.approved_by, rd.approved_at, rd.self_ratified, rd.created_at,
             EXISTS (SELECT 1 FROM attention_items ai
                      WHERE ai.org_id = rd.org_id AND ai.ref_id = rd.intent_id
                        AND ai.type = 'REALITY_TXN' AND ai.consumer = 'processing' AND ai.state = 'consumed') AS stranded,
             a.adapter        AS a_adapter,
             a.action_kind    AS a_action_kind,
             a.params         AS a_params,
             a.expected       AS a_expected,
             a.status         AS a_status,
             a.receipt        AS a_receipt,
             a.correlation_id AS a_correlation_id,
             a.last_error     AS a_last_error
        FROM resolution_decisions rd
        LEFT JOIN actions a ON a.id = rd.target_action_id
       WHERE rd.org_id = ${org} AND rd.status IN ('pending','approved') AND rd.resolution IN ('reconcile','inverse')
       ORDER BY rd.created_at DESC`;
    const resolutions = rows.map((r) => {
      const action = r['a_adapter'] == null ? null : {
        adapter: r['a_adapter'], action_kind: r['a_action_kind'], params: r['a_params'] ?? {},
        expected: r['a_expected'], status: r['a_status'], receipt: r['a_receipt'] ?? null,
        correlation_id: r['a_correlation_id'] ?? null, last_error: r['a_last_error'] ?? null,
      };
      const { a_adapter: _ad, a_action_kind: _ak, a_params: _p, a_expected: _e, a_status: _s,
        a_receipt: _r, a_correlation_id: _c, a_last_error: _le, stranded: _st, created_at, ...rd } = r;
      return { ...rd, created_at, age_ms: nowMs - Number(created_at), stranded: !!_st, action };
    });
    return c.json({ resolutions });
  });

  app.get('/api/resolutions/health', async (c) => {
    if (!hasGovCap(c, 'reality:mutate')) return c.json({ error: 'missing capability reality:mutate' }, 403);
    const org = orgOf(c) ?? 'root';
    const { approvalHealthSummary } = await import('./resolutions.ts');
    return c.json(await approvalHealthSummary(sql, org));
  });

  // FRICTION_DERIVED in the audit is the time first seen, while this is what is blocked now — mixing them would misread 'was it fixed?' as an absence in the audit.
  // Not carried on the resident's everyday surface — if the blocked count were visible it would become pressure to act and invent activity.
  app.get('/api/org/friction', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read')) return c.json({ error: 'missing capability admin:read' }, 403);
    const org = orgOf(c) ?? 'root';
    const { listDerivedFriction } = await import('./friction.ts');
    const scan = await listDerivedFriction(sql, org);
    return c.json({ org_id: org, count: scan.found.length, friction: scan.found, blind: scan.blind });
  });

  // Self-approval is not blocked — it is recorded as self_ratified and so is visible.
  app.post('/api/resolutions/:id/ratify', async (c) => {
    if (!hasGovCap(c, 'reality:mutate')) return c.json({ error: 'missing capability reality:mutate' }, 403);
    const id = c.req.param('id');
    const { ratifyResolution } = await import('./resolutions.ts');
    const ok = await ratifyResolution(sql, id, { actor: actorOf(c), ...(orgOf(c) ? { org_id: orgOf(c)! } : {}) });
    if (!ok) return c.json({ error: 'not a pending reconcile/inverse resolution (abandon needs no ratify)' }, 404);
    broadcastOrgUpdate('resolution', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  app.post('/api/resolutions/:id/reject', async (c) => {
    if (!hasGovCap(c, 'reality:mutate')) return c.json({ error: 'missing capability reality:mutate' }, 403);
    const id = c.req.param('id');
    let body: { reason?: string };
    try { body = await c.req.json(); } catch { body = {}; }
    const { rejectResolution } = await import('./resolutions.ts');
    const ok = await rejectResolution(sql, id, { actor: actorOf(c), ...(body.reason ? { reason: body.reason } : {}), ...(orgOf(c) ? { org_id: orgOf(c)! } : {}) });
    if (!ok) return c.json({ error: 'not a pending/approved resolution' }, 404);
    broadcastOrgUpdate('resolution', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  app.put('/api/canon/:id/confidential', async (c) => {
    if (!hasGovCap(c, 'canon:promote')) return c.json({ error: 'missing capability canon:promote' }, 403);
    { const o = await outsideOrg(c, 'memory', c.req.param('id')); if (o) return o; }
    const memory_id = c.req.param('id');
    let body: { confidential?: boolean };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof body.confidential !== 'boolean') return c.json({ error: 'confidential (boolean) required' }, 400);
    const ok = await setCanonConfidential(sql, memory_id, body.confidential);
    if (!ok) return c.json({ error: 'not a canon belief' }, 404);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: memory_id, meta: { canon: 'confidential', confidential: body.confidential } });
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  app.put('/api/canon/:id/tier', async (c) => {
    if (!hasGovCap(c, 'canon:promote')) return c.json({ error: 'missing capability canon:promote' }, 403);
    { const o = await outsideOrg(c, 'memory', c.req.param('id')); if (o) return o; }
    const memory_id = c.req.param('id');
    let body: { canon_type?: 'empirical' | 'normative'; volatility?: 'stable' | 'steady' | 'volatile'; stakes?: 'normal' | 'high' | 'critical' };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (body.canon_type && body.canon_type !== 'empirical' && body.canon_type !== 'normative') return c.json({ error: "canon_type must be 'empirical' or 'normative'" }, 400);
    if (body.volatility && !['stable', 'steady', 'volatile'].includes(body.volatility)) return c.json({ error: "volatility must be 'stable' | 'steady' | 'volatile'" }, 400);
    if (body.stakes && !['normal', 'high', 'critical'].includes(body.stakes)) return c.json({ error: "stakes must be 'normal' | 'high' | 'critical'" }, 400);
    const { setCanonTier, canonProposer } = await import('./org.ts');
    // A proposer cannot change the verdict-regime field of their own canon — it would be a button that makes their own proposition unfalsifiable.
    if ((await canonProposer(sql, memory_id)) === actorOf(c)) return c.json({ error: 'proposer_cannot_set_tier — the proposer of a canon cannot change its adjudication fields' }, 403);
    const ok = await setCanonTier(sql, memory_id, { ...(body.canon_type ? { canon_type: body.canon_type } : {}), ...(body.volatility ? { volatility: body.volatility } : {}), ...(body.stakes ? { stakes: body.stakes } : {}) }, actorOf(c));
    if (!ok) return c.json({ error: 'not a canon belief, or nothing to set' }, 404);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: memory_id, meta: { canon: 'tier', ...(body.canon_type ? { canon_type: body.canon_type } : {}), ...(body.volatility ? { volatility: body.volatility } : {}), ...(body.stakes ? { stakes: body.stakes } : {}) } });
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  app.get('/api/challenges', async (c) => {
    if (!anyCap(capsOf(c), 'messages:send', 'messages:read', 'memory:read', 'admin:read')) {
      return c.json({ error: 'missing capability' }, 403);
    }
    const { listChallengesWithEvidence } = await import('./challenge.ts');
    // The near-dup threshold for the dissent side is kept separate from the support side — wrongly merging dissent buries legitimate dissent, so it can be set more conservatively.
    const nearDup = process.env['SEDEON_NEAR_DUP'] === 'on';
    const nearDupThreshold = resolveNearDupThreshold('SEDEON_NEAR_DUP_THRESHOLD_DISSENT');
    return c.json({ rows: await listChallengesWithEvidence(sql, {
      org_id: orgOf(c) ?? 'root', viewer: readerOf(c),
      ...(nearDup ? { near_dup: true, ...(nearDupThreshold !== undefined ? { near_dup_threshold: nearDupThreshold } : {}) } : {}),
    }) });
  });

  app.get('/api/challenges/clusters', async (c) => {
    if (!anyCap(capsOf(c), 'messages:send', 'messages:read', 'memory:read', 'admin:read')) {
      return c.json({ error: 'missing capability' }, 403);
    }
    const { clusterChallenges } = await import('./challenge.ts');
    return c.json({ clusters: await clusterChallenges(sql, { org_id: orgOf(c) ?? 'root', viewer: readerOf(c) }) });
  });

  app.get('/api/anomalies', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'memory:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const st = c.req.query('state');
    if (st && st !== 'suspected' && st !== 'charged' && st !== 'resolved') return c.json({ error: `state must be one of: suspected, charged, resolved (got "${st}")` }, 400);
    const state = st as 'suspected' | 'charged' | 'resolved' | undefined;
    const limit = intQuery(c, 'limit');
    if (typeof limit === 'object') return c.json({ error: limit.bad }, 400);
    const cursor = c.req.query('cursor');
    const { listAnomaliesWindow, anomalyListNote, positionsForViewer } = await import('./anomaly.ts');
    let page: Awaited<ReturnType<typeof listAnomaliesWindow>>;
    try {
      page = await listAnomaliesWindow(sql, { ...(orgOf(c) ? { org_id: orgOf(c)! } : {}), ...(state ? { state } : {}),
        ...(limit !== undefined ? { limit } : {}), ...(cursor ? { cursor } : {}), hide_confidential_canon: !seesConfidential(c) });
    } catch (e) { return c.json({ error: inputError(e, /cursor/) }, 400); }
    // A case keeps no belief text — each position is read for this viewer now, under the read gate in force now.
    const viewer = readerOf(c);
    const rows = [];
    for (const r of page.rows) {
      rows.push({ ...r, divergent_snapshot: r.divergent_snapshot
        ? await positionsForViewer(sql, { parent_id: r.parent_id, ...(orgOf(c) ? { org_id: orgOf(c)! } : {}), positions: r.divergent_snapshot, viewer, site: 'anomalies', withWarrant: true })
        : null });
    }
    return c.json({ rows, window: page.window, next_cursor: page.next_cursor, note: anomalyListNote(page.window, page.next_cursor) });
  });

  app.get('/api/anomalies/metrics', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'memory:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const { computeAttentionMetrics } = await import('./anomaly.ts');
    const metrics = await computeAttentionMetrics(sql, { ...(orgOf(c) ? { org_id: orgOf(c)! } : {}), hide_confidential_canon: !seesConfidential(c) });
    return c.json({ metrics });
  });

  app.get('/api/dimensions', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'memory:read', 'messages:read')) {
      return c.json({ error: 'missing capability memory:read' }, 403);
    }
    const { listCandidateDimensions, DIMENSION_STATUSES } = await import('./cluster.ts');
    // An unknown value is a 400, as on the other list routes — not an empty list that reads as 'none'.
    const status = c.req.query('status') as typeof DIMENSION_STATUSES[number] | undefined;
    const source = c.req.query('source') as 'seed' | 'emergent' | undefined;
    if (status && !(DIMENSION_STATUSES as readonly string[]).includes(status)) return c.json({ error: `status must be one of ${DIMENSION_STATUSES.join(' | ')}` }, 400);
    if (source && source !== 'seed' && source !== 'emergent') return c.json({ error: 'source must be one of seed | emergent' }, 400);
    const rows = await listCandidateDimensions(sql, {
      ...(orgOf(c) ? { org_id: orgOf(c)! } : {}),
      ...(status ? { status } : {}),
      ...(source ? { source } : {}),
    });
    // An emergent dimension has a NULL label, so there is no clue to veto — attach the topic_summary of a few members.
    // Samples are read as the caller would read the members (the memory read gate), from this organization's live memories — the first
    // DIMENSION_SAMPLES readable among the first DIMENSION_SAMPLE_SCAN members.
    const DIMENSION_SAMPLES = 3, DIMENSION_SAMPLE_SCAN = 20;
    const sampleIds = [...new Set(rows.flatMap(r => (r.member_ids ?? []).slice(0, DIMENSION_SAMPLE_SCAN)))];
    const sampleRows = sampleIds.length
      ? await sql<Array<{ id: string; user_id: string; kind: string; meta_json: Record<string, unknown> | null; topic_summary: string }>>`
          SELECT id, user_id, kind, meta_json, topic_summary FROM memories
           WHERE id = ANY(${sampleIds}) AND invalid_at IS NULL ${orgOf(c) ? sql`AND org_id = ${orgOf(c)!}` : sql``}`
      : [];
    const { filterVisibleRows } = await import('./memory-get.ts');
    const viewer = readerOf(c);
    const byId = new Map(sampleRows.map(s => [s.id, s]));
    const verdict = new Map<string, boolean>();
    const enriched = [];
    for (const r of rows) {
      const samples: string[] = [];
      // One member at a time, so only the members shown leave a read record.
      for (const id of (r.member_ids ?? []).slice(0, DIMENSION_SAMPLE_SCAN)) {
        if (samples.length >= DIMENSION_SAMPLES) break;
        const row = byId.get(id);
        if (!row) continue;
        let ok = verdict.get(id);
        if (ok === undefined) { ok = (await filterVisibleRows(sql, [row], viewer, 'dimensions')).length > 0; verdict.set(id, ok); }
        if (ok) samples.push(row.topic_summary);
      }
      enriched.push({ ...r, samples });
    }
    return c.json({ rows: enriched });
  });

  app.post('/api/dimensions/:id/accept', async (c) => {
    if (!hasGovCap(c, 'dimension:veto')) return c.json({ error: 'missing capability dimension:veto' }, 403);
    { const o = await outsideOrg(c, 'dimension', c.req.param('id')); if (o) return o; }
    const id = c.req.param('id');
    const { acceptDimension } = await import('./scout.ts');
    const ok = await acceptDimension(sql, id);
    if (!ok) return c.json({ error: 'not an awaiting_veto dimension' }, 404);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: id, meta: { dimension: 'accept' } });
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  app.post('/api/dimensions/:id/veto', async (c) => {
    if (!hasGovCap(c, 'dimension:veto')) return c.json({ error: 'missing capability dimension:veto' }, 403);
    { const o = await outsideOrg(c, 'dimension', c.req.param('id')); if (o) return o; }
    const id = c.req.param('id');
    const { vetoDimension } = await import('./scout.ts');
    const ok = await vetoDimension(sql, id);
    if (!ok) return c.json({ error: 'not an awaiting_veto dimension' }, 404);
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: id, meta: { dimension: 'veto' } });
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  app.post('/api/dimensions/:id/suppress', async (c) => {
    if (!hasGovCap(c, 'dimension:veto')) return c.json({ error: 'missing capability dimension:veto' }, 403);
    { const o = await outsideOrg(c, 'dimension', c.req.param('id')); if (o) return o; }
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({})) as { reason?: string };
    const { suppressDimension } = await import('./scout.ts');
    const ok = await suppressDimension(sql, id, actorOf(c), { reason: body.reason });
    if (!ok) return c.json({ error: 'not an active dimension' }, 404);
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  app.post('/api/dimensions/:id/suppress-ratify', async (c) => {
    if (!hasGovCap(c, 'dimension:veto')) return c.json({ error: 'missing capability dimension:veto' }, 403);
    { const o = await outsideOrg(c, 'dimension', c.req.param('id')); if (o) return o; }
    const id = c.req.param('id');
    const { ratifySuppression, pendingSuppressionProposer } = await import('./scout.ts');
    const ok = await ratifySuppression(sql, id, actorOf(c));
    if (!ok && (await pendingSuppressionProposer(sql, id)) === actorOf(c)) {
      return c.json({ error: 'the proposer of a suppression cannot ratify it — another holder of dimension:veto has to' }, 403);
    }
    if (!ok) return c.json({ error: 'not a suppress_pending dimension' }, 404);
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  app.post('/api/dimensions/:id/restore', async (c) => {
    if (!hasGovCap(c, 'dimension:veto')) return c.json({ error: 'missing capability dimension:veto' }, 403);
    { const o = await outsideOrg(c, 'dimension', c.req.param('id')); if (o) return o; }
    const id = c.req.param('id');
    const { restoreDimension } = await import('./scout.ts');
    const ok = await restoreDimension(sql, id, actorOf(c));
    if (!ok) return c.json({ error: 'not a suppressed/pending dimension' }, 404);
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  app.get('/api/dimensions/suppressed', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'memory:read')) {
      return c.json({ error: 'missing capability memory:read' }, 403);
    }
    const { listSuppressedDimensions } = await import('./scout.ts');
    const rows = await listSuppressedDimensions(sql, orgOf(c) ?? undefined);
    return c.json({ rows });
  });

  app.get('/api/coverage-gaps', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'memory:read')) {
      return c.json({ error: 'missing capability memory:read' }, 403);
    }
    const { listCoverageGaps } = await import('./boundary.ts');
    const rows = await listCoverageGaps(sql, orgOf(c) ? { org_id: orgOf(c)! } : {});
    return c.json({ rows });
  });

  // tools is computed from credentials and does not accept self-reports — accepting them would make the required_tools gate decoration.
  // harness.* and model.* have no layer to declare them yet, so the set is empty — a task that requires such a tool is visible to nobody.
  const workerGrants = async (c: Parameters<typeof capsOf>[0] & { get(k: 'org_id'): string | undefined } & Parameters<typeof actorOf>[0], domains?: string[]) => {
    const caps = capsOf(c) as string[];
    const agent_id = actorOf(c);
    const org_id = orgOf(c);
    const { collectAdapterTools } = await import('./adapter-tools.ts');
    const { tools } = await collectAdapterTools({ ...(org_id ? { org_id } : {}), agent_id }, sql);
    return {
      ...(orgOf(c) ? { org_id: orgOf(c)! } : {}), agent_id, caps, acl: caps,
      tools: tools.map((t) => t.name),
      ...(domains ? { domains } : {}),
    };
  };
  const TASK_CAPS = ['exploration:respond', 'probe:respond', 'task:claim'] as const;   // = CLAIM_CAPS — spelled out for the route-surface parser; a test keeps them equal

  app.get('/api/tasks', async (c) => {
    if (!anyCap(capsOf(c), ...TASK_CAPS, 'memory:read', 'admin:read')) return c.json({ error: 'missing capability exploration:respond or memory:read' }, 403);
    const status = c.req.query('status');
    if (c.req.query('about') !== undefined) {
      const { findTasksAbout } = await import('./execqueue.ts');
      try { return c.json(await findTasksAbout(sql, { org_id: orgOf(c) ?? null, about: c.req.query('about')! })); }
      catch (e) { return c.json({ error: (e as Error).message }, 400); }
    }
    const { isTaskStatus, TASK_STATUSES } = await import('./execqueue.ts');
    if (status && !isTaskStatus(status)) return c.json({ error: `unknown task status "${status}" — valid statuses: ${TASK_STATUSES.join(', ')}` }, 400);
    if (c.req.query('mine')) {
      if (c.req.query('closed_limit')) {
        const { listMyTasksBounded } = await import('./execqueue.ts');
        const cl = Math.min(Math.max(Number(c.req.query('closed_limit')) || 10, 1), 100);
        const ol = intQuery(c, 'open_limit');
        if (typeof ol === 'object') return c.json({ error: ol.bad }, 400);
        try {
          return c.json(await listMyTasksBounded(sql, { actor: actorOf(c), ...(orgOf(c) ? { org_id: orgOf(c)! } : {}),
            ...(status ? { status } : {}), closed_limit: cl, ...(ol !== undefined ? { open_limit: Math.min(ol, 500) } : {}) }));
        } catch (e) { return c.json({ error: inputError(e, /unknown task status/) }, 400); }
      }
      const { listMyTasksWindow } = await import('./execqueue.ts');
      const lim = intQuery(c, 'limit');
      if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
      try {
        const r = await listMyTasksWindow(sql, { actor: actorOf(c), ...(orgOf(c) ? { org_id: orgOf(c)! } : {}),
          ...(status && isTaskStatus(status) ? { status } : {}),
          ...(lim !== undefined ? { limit: Math.min(lim, 500) } : {}) });
        return c.json({ rows: r.rows, window: r.window, note: windowNote(r.window, 'tasks of yours', r.window.more ? 'pass a larger limit (max 500), narrow with status, or use closed_limit for every open task plus the newest closed ones' : undefined) });
      } catch (e) { return c.json({ error: inputError(e, /unknown task status/) }, 400); }
    }
    const { listTasksWindow, TASKS_RAW_LIMIT } = await import('./execqueue.ts');
    const lim = intQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const off = intQuery(c, 'offset', 0);
    if (typeof off === 'object') return c.json({ error: off.bad }, 400);
    try {
      const r = await listTasksWindow(sql, { ...(orgOf(c) ? { org_id: orgOf(c)! } : {}), ...(status ? { status } : {}),
        limit: Math.min(lim ?? TASKS_RAW_LIMIT, 1000), offset: off ?? 0 });
      return c.json({ rows: r.rows, window: r.window, offset: r.offset, total_all: r.total_all, note: r.note });
    } catch (e) { return c.json({ error: inputError(e, /unknown task status/) }, 400); }
  });

  app.get('/api/tasks/claimable', async (c) => {
    if (!anyCap(capsOf(c), ...TASK_CAPS, 'memory:read', 'admin:read')) return c.json({ error: 'missing capability exploration:respond or memory:read' }, 403);
    const domains = (c.req.query('domains') ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const { listAvailableTasksWindow } = await import('./execqueue.ts');
    const lim = intQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const after = c.req.query('after');
    const grants = await workerGrants(c, domains.length ? domains : undefined);
    let r: Awaited<ReturnType<typeof listAvailableTasksWindow>>;
    try {
      r = await listAvailableTasksWindow(sql, grants,
        { rank_for_agent: actorOf(c), ...(lim !== undefined ? { limit: Math.min(lim, 500) } : {}), ...(after ? { after } : {}) });
    } catch (e) { return c.json({ error: inputError(e, /invalid cursor/) }, 400); }
    return c.json({ rows: r.rows, window: r.window, next_cursor: r.next_cursor, total_all: r.total_all, note: r.note });
  });

  // Not opened with task:claim — this is the queue for the verdict (task:complete), not a list of work.
  app.get('/api/tasks/awaiting-acceptance', async (c) => {
    if (!anyCap(capsOf(c), 'task:complete', 'admin:read')) return c.json({ error: 'missing capability task:complete' }, 403);
    const { listAwaitingAcceptanceWindow } = await import('./execqueue.ts');
    const lim = intQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const r = await listAwaitingAcceptanceWindow(sql, { ...(orgOf(c) ? { org_id: orgOf(c)! } : {}), ...(lim !== undefined ? { limit: Math.min(lim, 500) } : {}) });
    return c.json({ rows: r.rows, window: r.window, note: r.note });
  });

  // Register after /claimable and /awaiting-acceptance — placed before them, :id would swallow those names.
  app.get('/api/tasks/:id', async (c) => {
    if (!anyCap(capsOf(c), ...TASK_CAPS, 'task:complete', 'memory:read', 'admin:read')) return c.json({ error: 'missing capability exploration:respond or memory:read' }, 403);
    const { getTaskDetail } = await import('./execqueue.ts');
    const t = await getTaskDetail(sql, { id: c.req.param('id'), ...(orgOf(c) ? { org_id: orgOf(c)! } : {}) });
    if (!t) return c.json({ error: 'task not found' }, 404);
    return c.json(t);
  });

  app.post('/api/tasks/:id/claim', async (c) => {
    if (!anyCap(capsOf(c), ...TASK_CAPS)) return c.json({ error: 'missing capability exploration:respond' }, 403);
    let body: { domains?: string[] } = {};
    try { body = await c.req.json(); } catch { /* body is optional */ }
    const { claimTaskDetailed, CLAIM_REASON_DETAIL } = await import('./execqueue.ts');
    const r = await claimTaskDetailed(sql, { id: c.req.param('id'), worker_id: actorOf(c),
      grants: await workerGrants(c, Array.isArray(body.domains) ? body.domains : undefined) });
    return c.json({ claimed: r.task !== null, task: r.task,
      ...(r.reason ? { reason: r.reason, detail: r.detail ?? CLAIM_REASON_DETAIL[r.reason] } : {}), ...(r.claimed_by !== undefined ? { claimed_by: r.claimed_by } : {}),
      ...(r.reason === 'already_cancelled' ? { cancelled_by: r.cancelled_by ?? null, cancel_reason: r.cancel_reason ?? null, cancelled_at: r.cancelled_at ?? null } : {}) });
  });

  app.post('/api/tasks/claim-next', async (c) => {
    if (!anyCap(capsOf(c), ...TASK_CAPS)) return c.json({ error: 'missing capability exploration:respond' }, 403);
    let body: { domains?: string[] } = {};
    try { body = await c.req.json(); } catch { /* body is optional */ }
    const { claimNextForAgent } = await import('./execqueue.ts');
    const claimed = await claimNextForAgent(sql, actorOf(c),
      await workerGrants(c, Array.isArray(body.domains) ? body.domains : undefined));
    return c.json({ claimed: claimed !== null, task: claimed });
  });

  app.post('/api/tasks/:id/submit', async (c) => {
    if (!anyCap(capsOf(c), ...TASK_CAPS)) return c.json({ error: 'missing capability exploration:respond' }, 403);
    { const o = await outsideOrg(c, 'task', c.req.param('id')); if (o) return o; }
    let body: { observations?: Array<{ content: string; source_ref?: string; observation_type?: 'external_claim' | 'rumor' }>; resources?: Array<{ currency: string; amount: number }> };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!Array.isArray(body.observations)) return c.json({ error: 'observations (array) required' }, 400);
    const { submitTask } = await import('./execqueue.ts');
    let n: number | false;
    try {
      n = await submitTask(sql, { id: c.req.param('id'), agent_id: actorOf(c), observations: body.observations, ...(Array.isArray(body.resources) ? { resources: body.resources } : {}) });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
    if (n === false) {
      const { taskStateDetail } = await import('./execqueue.ts');
      return c.json({ error: await taskStateDetail(sql, c.req.param('id'), { actor: actorOf(c), org_id: orgOf(c) ?? null }) }, 404);
    }
    return c.json({ ok: true, recorded: n, status: 'submitted' });
  });

  app.post('/api/tasks/:id/reject', async (c) => {
    if (!anyCap(capsOf(c), ...TASK_CAPS)) return c.json({ error: 'missing capability exploration:respond' }, 403);
    { const o = await outsideOrg(c, 'task', c.req.param('id')); if (o) return o; }
    let body: { reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.reason) return c.json({ error: 'reason required' }, 400);
    const { rejectTask, taskStateDetail } = await import('./execqueue.ts');
    const ok = await rejectTask(sql, { id: c.req.param('id'), worker_id: actorOf(c), reason: body.reason });
    if (!ok) return c.json({ error: await taskStateDetail(sql, c.req.param('id'), { actor: actorOf(c), org_id: orgOf(c) ?? null }) }, 404);
    return c.json({ ok: true });
  });

  app.post('/api/tasks/:id/cancel', async (c) => {
    const caps = capsOf(c);
    if (!anyCap(caps, 'task:create', 'task:cancel', 'admin:write')) {
      return c.json({ error: 'missing capability task:create (own) or task:cancel' }, 403);
    }
    { const o = await outsideOrg(c, 'task', c.req.param('id')); if (o) return o; }
    let body: { reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.reason?.trim()) return c.json({ error: 'reason required' }, 400);
    const { cancelTask } = await import('./execqueue.ts');
    const r = await cancelTask(sql, { id: c.req.param('id'), actor: actorOf(c), reason: body.reason.trim(),
      canCancelAny: anyCap(caps, 'task:cancel', 'admin:write'), org_id: orgOf(c) ?? null });
    if (!r.ok) {
      const code = r.reason === 'not_found' ? 404 : r.reason === 'not_owner' ? 403 : 409;
      return c.json({ error: r.reason, ...(r.status ? { status: r.status } : {}), ...(r.producer ? { producer: r.producer } : {}) }, code);
    }
    return c.json({ ok: true, status: 'cancelled' });
  });

  app.post('/api/tasks/:id/incapable', async (c) => {
    if (!anyCap(capsOf(c), ...TASK_CAPS)) return c.json({ error: 'missing capability exploration:respond' }, 403);
    { const o = await outsideOrg(c, 'task', c.req.param('id')); if (o) return o; }
    let body: { reason?: string; missing_capability?: string } = {};
    try { body = await c.req.json(); } catch { /* reason is checked below */ }
    if (!body.reason?.trim()) return c.json({ error: 'reason required' }, 400);
    const { reportIncapable, taskStateDetail } = await import('./execqueue.ts');
    const ok = await reportIncapable(sql, { id: c.req.param('id'), worker_id: actorOf(c), reason: body.reason,
      ...(body.missing_capability ? { reported_capability: body.missing_capability } : {}) });
    return c.json({ returned: ok, ...(ok ? {} : { detail: await taskStateDetail(sql, c.req.param('id'), { actor: actorOf(c), org_id: orgOf(c) ?? null }) }) });
  });

  app.post('/api/tasks', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'task:create')) return c.json({ error: 'missing capability task:create' }, 403);
    let body: { kind?: string; ref?: string; label?: string; context?: string; domain?: string; required_caps?: string[]; required_tools?: string[]; required_acl?: string[]; objective_id?: string; execution_purpose?: string; about?: unknown };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.ref) return c.json({ error: 'ref required' }, 400);
    { const o = await outsideOrg(c, 'objective', body.objective_id); if (o) return o; }
    if (body.about !== undefined && !(Array.isArray(body.about) && body.about.every(a => typeof a === 'string'))) return c.json({ error: 'about must be an array of strings' }, 400);
    const { enqueueTask, aboutForCreate } = await import('./execqueue.ts');
    // about is optional here — the resident tool takes it as required to force a decision, but the human screen creates without fixing it.
    const about = await aboutForCreate(sql, { org_id: orgOf(c) ?? null, about: Array.isArray(body.about) ? body.about as string[] : null });
    let r;
    try {
      const { assertTaskObjectiveLink } = await import('./execution.ts');
      const resolvedObjectiveId = await assertTaskObjectiveLink(sql, {
        ...(orgOf(c) ? { org_id: orgOf(c)! } : {}),
        ...(body.execution_purpose ? { execution_purpose: body.execution_purpose } : {}),
        ...(body.objective_id ? { objective_id: body.objective_id } : {}),
      });
      r = await enqueueTask(sql, {
        ...(orgOf(c) ? { org_id: orgOf(c)! } : {}), kind: body.kind ?? 'work', ref: body.ref,
        ...(body.label ? { label: body.label } : {}), ...(body.context ? { context: body.context } : {}),
        ...(body.domain ? { domain: body.domain } : {}), producer: actorOf(c),
        ...(body.required_caps ? { required_caps: body.required_caps } : {}),
        ...(body.required_tools ? { required_tools: body.required_tools } : {}),
        ...(body.required_acl ? { required_acl: body.required_acl } : {}),
        ...(resolvedObjectiveId ? { objective_id: resolvedObjectiveId } : {}),
        // Only casts external input — validation is done by assertPurpose in enqueueTask, and narrowing it here would make two lists of valid values.
        ...(body.execution_purpose ? { execution_purpose: body.execution_purpose as ExecutionPurpose } : {}),
      }, now(), about.audit);
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
    return c.json({ ...r, ...about.response });
  });

  // Not opened with task:complete (the verdict) — if the judge also produced the output, the meaning of separating submission from acceptance would blur.
  app.post('/api/tasks/:id/deliver', async (c) => {
    if (!anyCap(capsOf(c), ...TASK_CAPS)) return c.json({ error: 'missing capability task:claim' }, 403);
    { const o = await outsideOrg(c, 'task', c.req.param('id')); if (o) return o; }
    let body: { output?: string; resources?: Array<{ currency: string; amount: number }> } = {};
    try { body = await c.req.json(); } catch { /* output optional */ }
    const { deliverTask, taskStateDetail } = await import('./execqueue.ts');
    let ok: boolean;
    try {
      ok = await deliverTask(sql, { id: c.req.param('id'), worker_id: actorOf(c),
        ...(body.output ? { output: body.output } : {}),
        ...(Array.isArray(body.resources) ? { resources: body.resources } : {}) });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
    if (!ok) return c.json({ error: await taskStateDetail(sql, c.req.param('id'), { actor: actorOf(c), org_id: orgOf(c) ?? null }) }, 404);
    return c.json({ ok: true, status: 'submitted' });
  });

  // Not opened with task:claim — if residents pass work among themselves to close it, acceptance becomes a game.
  // The submitter's own acceptance is not blocked and is recorded as self_accepted — the capability decides authority, and the actor comparison only leaves evidence.
  app.post('/api/tasks/:id/accept', async (c) => {
    if (!anyCap(capsOf(c), 'task:complete')) return c.json({ error: 'missing capability task:complete' }, 403);
    { const o = await outsideOrg(c, 'task', c.req.param('id')); if (o) return o; }
    let body: { decision?: string; note?: string; quotes?: unknown; keep?: unknown } = {};
    try { body = await c.req.json(); } catch { /* decision defaults to accepted */ }
    const decision = body.decision ?? 'accepted';
    if (decision !== 'accepted' && decision !== 'rework') {
      return c.json({ error: "decision must be 'accepted' or 'rework'" }, 400);
    }
    if (body.quotes !== undefined && !(Array.isArray(body.quotes) && body.quotes.every(q => typeof q === 'string'))) return c.json({ error: 'quotes must be an array of strings' }, 400);
    if (body.keep !== undefined && typeof body.keep !== 'string') return c.json({ error: 'keep must be a string' }, 400);
    const { acceptTask, quoteNotFoundText } = await import('./execqueue.ts');
    let r;
    try {
      r = await acceptTask(sql, { id: c.req.param('id'), actor: actorOf(c), decision,
        ...(body.note ? { note: body.note } : {}), ...(Array.isArray(body.quotes) && body.quotes.length ? { quotes: body.quotes as string[] } : {}),
        ...(typeof body.keep === 'string' && body.keep ? { keep: body.keep } : {}) });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
    if (!r.ok && r.reason === 'quote_not_found') return c.json({ error: quoteNotFoundText(r.quote!, r.nearest ?? ''), reason: r.reason, quote: r.quote, nearest: r.nearest }, 409);
    if (!r.ok) {
      const { taskStateDetail } = await import('./execqueue.ts');
      return c.json({ error: await taskStateDetail(sql, c.req.param('id'), { actor: actorOf(c), org_id: orgOf(c) ?? null }), reason: r.reason },
        r.reason === 'not_found' ? 404 : 409);
    }
    return c.json({ ok: true, decision, status: decision === 'accepted' ? 'done' : 'claimed',
      self_accepted: r.self_accepted, submitted_by: r.submitted_by });
  });

  // A verb that no longer exists — deleting it would read the 404 as 'no such task', so give a 410 and where to go instead.
  app.post('/api/tasks/:id/complete', async (c) =>
    c.json({ error: 'POST /api/tasks/:id/complete no longer exists. Delivering an artifact and accepting it '
      + 'are two events: POST /api/tasks/:id/deliver (cap task:claim) moves the task to `submitted`, and '
      + 'POST /api/tasks/:id/accept {decision} (cap task:complete) moves a submitted task to `done` or back to `claimed`.' }, 410));

  // Reading is opened wide — to propose a metric you must know what can be measured (installing still needs connector:install).
  app.get('/api/connectors', async (c) => {
    if (!anyCap(capsOf(c), 'connector:install', 'admin:read', 'admin:write', 'planning:propose', 'planning:review', 'okr:write', 'memory:read')) {
      return c.json({ error: 'missing capability memory:read' }, 403);
    }
    // The view query can only lower the view — the operator view only when the caller has the operator capability.
    const view = c.req.query('view') !== 'resident' && anyCap(capsOf(c), 'connector:install', 'admin:read', 'admin:write') ? 'operator' as const : 'resident' as const;
    const { describeConnectors } = await import('./connector-loader.ts');
    return c.json(await describeConnectors(sql, { view }));
  });

  /** For reads without the install capability, leave out the names of process secrets and the file list — the call site checks the capability strictly with includes (admin:* does not pass). */
  const readerView = <P extends { provenance: object | null }>(pv: P): P => {
    if (!pv.provenance) return pv;
    const { files: _files, isolation, ...rest } = pv.provenance as Record<string, unknown> & { isolation?: Record<string, unknown> };
    const { process_secrets: _secrets, ...iso } = isolation ?? {};
    return { ...pv, provenance: { ...rest, ...(isolation ? { isolation: iso } : {}) } };
  };
  app.post('/api/connectors/preview', async (c) => {
    if (!anyCap(capsOf(c), 'connector:install', 'admin:read', 'admin:write')) return c.json({ error: 'missing capability connector:install' }, 403);
    let body: { package?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.package) return c.json({ error: 'package required' }, 400);
    const { previewConnectorPackage } = await import('./connector-loader.ts');
    const pv = await previewConnectorPackage(sql, body.package);
    return c.json(capsOf(c).includes('connector:install') ? pv : readerView(pv));
  });
  app.post('/api/connectors', async (c) => {
    if (!anyCap(capsOf(c), 'connector:install')) return c.json({ error: 'missing capability connector:install' }, 403);
    { const o = await platformOrgRefusal(c); if (o) return o; }
    let body: { package?: string; module?: string; expect_sha256?: string; replace_package?: string; reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (body.module && !body.package) {
      return c.json({ error: 'connector installs take a package directory now — POST /api/connectors/preview {package} first, then POST /api/connectors {package, expect_sha256, …}', reason: 'legacy_module_install' }, 400);
    }
    if (!body.package || !body.expect_sha256) return c.json({ error: 'package and expect_sha256 required (preview first)' }, 400);
    const authorized = capsOf(c).includes('connector:install') && actorOf(c) !== 'anonymous';   // An operator statement checks the capability strictly — admin:* does not pass, and anonymous cannot make a statement
    const { installConnectorPackage } = await import('./connector-loader.ts');
    const { ExtensionRefused } = await import('./extension-installs.ts');
    try {
      return c.json(await installConnectorPackage(sql, { package: body.package, expect_sha256: body.expect_sha256, ...(body.replace_package ? { replace_package: body.replace_package } : {}),
        installed_by: actorOf(c), installed_jti: c.get('jti') ?? null, ...(body.reason ? { attestation: { reason: body.reason, authorized } } : {}) }));
    } catch (e) {
      if (e instanceof ExtensionRefused) return c.json({ error: e.message, reason: e.reason }, e.status);
      throw e;
    }
  });
  app.get('/api/connectors/:kind/history', async (c) => {
    if (!anyCap(capsOf(c), 'connector:install', 'admin:read', 'admin:write')) return c.json({ error: 'missing capability connector:install' }, 403);
    const { connectorHistory } = await import('./connector-loader.ts');
    return c.json({ installs: await connectorHistory(sql, c.req.param('kind')) });
  });

  app.post('/api/connectors/:kind/:action', async (c) => {
    if (!anyCap(capsOf(c), 'connector:install')) return c.json({ error: 'missing capability connector:install' }, 403);
    { const o = await platformOrgRefusal(c); if (o) return o; }
    const action = c.req.param('action'), kind = c.req.param('kind');
    const cl = await import('./connector-loader.ts');
    const { ExtensionRefused } = await import('./extension-installs.ts');
    try {
      if (action === 'reload') {
        let body: { expect_sha256?: string; reason?: string } = {};
        try { body = await c.req.json(); } catch { /* empty body */ }
        if (!body.expect_sha256) return c.json({ error: 'reload needs expect_sha256 (preview the package first) — hot reload without a version is gone' }, 400);
        const authorized = capsOf(c).includes('connector:install') && actorOf(c) !== 'anonymous';
        const r = await cl.reloadConnectorPackage(sql, kind, actorOf(c), { expect_sha256: body.expect_sha256, installed_jti: c.get('jti') ?? null,
          ...(body.reason ? { attestation: { reason: body.reason, authorized } } : {}) });
        if (!r) return c.json({ error: 'connector package not found' }, 404);
        return c.json({ ok: true, ...r });
      }
      if (action !== 'enable' && action !== 'disable') return c.json({ error: 'action must be enable|disable|reload' }, 400);
      const ok = await cl.setConnectorEnabled(sql, kind, action === 'enable', actorOf(c));
      if (!ok) return c.json({ error: 'connector package not found' }, 404);
      return c.json({ ok: true, kind, enabled: action === 'enable' });
    } catch (e) {
      if (e instanceof ExtensionRefused) return c.json({ error: e.message, reason: e.reason }, e.status);
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // A webhook is received without a token — receiveInbound checks the signature in the way the source declared, and a failure is a 401 with no reason.
  app.post('/api/inbound/:push_id', async (c) => {
    const body = await c.req.text();
    const headers: Record<string, string> = {};
    c.req.raw.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    const { receiveInbound } = await import('./external-changes.ts');
    const r = await receiveInbound(sql, { push_id: c.req.param('push_id'), headers, body });
    return c.json(r.body, r.status as 200);
  });
  const externalCall = async (c: Context<AppEnv>, fn: () => Promise<Response>): Promise<Response> => {
    try { return await fn(); }
    catch (e) {
      const { ExternalError } = await import('./external-changes.ts');
      if (e instanceof ExternalError) return c.json({ error: e.message, ...(e.detail ?? {}) }, e.status as 400);
      throw e;
    }
  };
  const externalDecl = async (provider: string) => (await import('./adapter-tools.ts')).installedProviderMeta(provider)?.changes ?? null;
  app.get('/api/external/sources', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install', 'okr:write', 'admin:read', 'admin:write')) return c.json({ error: 'missing capability adapter:install, okr:write or admin:read' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const ext = await import('./external-changes.ts');
    const sources = await ext.listSources(sql, org);
    const out = [];
    for (const s of sources) out.push({ ...s, health: await ext.sourceHealth(sql, s, await externalDecl(s.provider)) });
    return c.json({ sources: out });
  });
  app.post('/api/external/sources', async (c) => externalCall(c, async () => {
    if (!anyCap(capsOf(c), 'adapter:install')) return c.json({ error: 'missing capability adapter:install' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let b: { provider?: unknown; resident?: unknown } = {};
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof b.provider !== 'string' || !/^[a-z][a-z0-9_]*$/.test(b.provider)) return c.json({ error: 'provider (an installed adapter package name) is required' }, 400);
    const decl = await externalDecl(b.provider);
    if (!decl) return c.json({ error: `'${b.provider}' is not an installed adapter with a change source (manifest changes)` }, 404);
    const resident = typeof b.resident === 'string' && b.resident ? b.resident : null;
    if (decl.scope === 'resident' && !resident) return c.json({ error: `'${b.provider}' is a resident-scoped source — give the resident whose credential it reads` }, 400);
    if (decl.scope === 'org' && resident) return c.json({ error: `'${b.provider}' is an organization-scoped source — do not give a resident` }, 400);
    if (resident && !(await (await import('./perms.ts')).isOrgMember(sql, resident, org))) return c.json({ error: `${resident} is not a member of this organization` }, 400);
    const ext = await import('./external-changes.ts');
    const { installedProviderMeta } = await import('./adapter-tools.ts');
    const src = await ext.ensureSource(sql, { org_id: org, provider: b.provider, resident_agent_id: resident, install_id: installedProviderMeta(b.provider)?.install_id ?? null });
    await (await import('./perms.ts')).audit(sql, { actor: actorOf(c), op: 'EXTERNAL_ROUTING', target_kind: 'external_source', target_id: src.source_key, org_id: org, meta: { action: 'source_created', provider: b.provider, resident } });
    return c.json({ source: src, note: 'the source starts in observe mode and unbound — propose a binding, then switch it to live' }, 201);
  }));
  /** The capability check goes on the first line of each route, not in this function — the MCP surface guard (the mcp-surface-coverage test) reads that line. */
  const sourceCall = async (c: Context<AppEnv>, run: (org: string, key: string, body: Record<string, unknown>) => Promise<Response>): Promise<Response> => externalCall(c, async () => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let body: Record<string, unknown> = {};
    try { body = await c.req.json(); } catch { body = {}; }
    return run(org, c.req.param('key') ?? '', body);
  });
  app.post('/api/external/sources/:key/mode', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install')) return c.json({ error: 'missing capability adapter:install' }, 403);
    return sourceCall(c, async (org, key, b) => {
      if (b['mode'] !== 'observe' && b['mode'] !== 'live') return c.json({ error: "mode must be 'observe' or 'live'" }, 400);
      return c.json({ source: await (await import('./external-changes.ts')).setSourceMode(sql, { org_id: org, source_key: key, mode: b['mode'], actor: actorOf(c) }) });
    });
  });
  app.post('/api/external/sources/:key/urgent-rule', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install')) return c.json({ error: 'missing capability adapter:install' }, 403);
    return sourceCall(c, async (org, key, b) => {
      const ext = await import('./external-changes.ts');
      const src = await ext.getSource(sql, org, key);
      if (!src) return c.json({ error: `no source '${key}' in this organization` }, 404);
      const rule = b['clear'] === true ? null : (typeof b['attribute'] === 'string' && Array.isArray(b['values']) && b['values'].every(v => typeof v === 'string') ? { attribute: b['attribute'], values: b['values'] as string[] } : undefined);
      if (rule === undefined) return c.json({ error: 'give {attribute, values: [...]} (a declared enum attribute) or {clear: true}' }, 400);
      return c.json({ source: await ext.setUrgentRule(sql, { org_id: org, source_key: key, rule, decl: await externalDecl(src.provider), actor: actorOf(c) }) });
    });
  });
  app.post('/api/external/sources/:key/binding/propose', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install')) return c.json({ error: 'missing capability adapter:install' }, 403);
    return sourceCall(c, async (org, key, b) => c.json({ source: await (await import('./external-changes.ts')).proposeBinding(sql, {
      org_id: org, source_key: key, ...(typeof b['objective_id'] === 'string' ? { objective_id: b['objective_id'] } : {}), ...(typeof b['node_id'] === 'string' ? { node_id: b['node_id'] } : {}), actor: actorOf(c) }) }));
  });
  app.post('/api/external/sources/:key/binding/confirm', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (the objective authority confirms a binding)' }, 403);
    return sourceCall(c, async (org, key) => c.json({ source: await (await import('./external-changes.ts')).confirmBinding(sql, { org_id: org, source_key: key, actor: actorOf(c) }) }));
  });
  app.post('/api/external/sources/:key/push-secrets', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install')) return c.json({ error: 'missing capability adapter:install' }, 403);
    return sourceCall(c, async (org, key) => {
      const { loadKek } = await import('./orgkeys.ts');
      const kek = loadKek();
      if (!kek) return c.json({ error: 'webhook secrets need the server key (SEDEON_KEK)' }, 503);
      const r = await (await import('./external-changes.ts')).issuePushSecret(sql, { org_id: org, source_key: key, actor: actorOf(c), kek });
      return c.json({ ...r, note: 'shown once — register this URL path and secret in the external system webhook settings (see the adapter README); keep at most two while rotating' }, 201);
    });
  });
  app.post('/api/external/sources/:key/push-secrets/retire', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install')) return c.json({ error: 'missing capability adapter:install' }, 403);
    return sourceCall(c, async (org, key, b) => {
      if (typeof b['id'] !== 'string') return c.json({ error: 'id (the secret id) is required' }, 400);
      return c.json({ remaining: await (await import('./external-changes.ts')).retirePushSecret(sql, { org_id: org, source_key: key, id: b['id'], actor: actorOf(c) }) });
    });
  });
  app.post('/api/external/sources/:key/resync', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install')) return c.json({ error: 'missing capability adapter:install' }, 403);
    return sourceCall(c, async (org, key) => c.json({ source: await (await import('./external-changes.ts')).requestResync(sql, { org_id: org, source_key: key, actor: actorOf(c) }) }));
  });
  app.post('/api/external/sources/:key/remove', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install')) return c.json({ error: 'missing capability adapter:install' }, 403);
    return sourceCall(c, async (org, key) => { await (await import('./external-changes.ts')).removeSource(sql, { org_id: org, source_key: key, actor: actorOf(c) }); return c.json({ removed: key }); });
  });
  app.post('/api/external/sources/:key/restore', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install')) return c.json({ error: 'missing capability adapter:install' }, 403);
    return sourceCall(c, async (org, key) => c.json(await (await import('./external-changes.ts')).restoreSource(sql, { org_id: org, source_key: key, actor: actorOf(c) })));
  });
  // Reading settings needs no capability, only membership of the organization — they are time values with no secrets.
  app.get('/api/external/settings', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    return c.json({ settings: await (await import('./external-changes.ts')).externalSettings(sql, org) });
  });
  app.put('/api/external/settings', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install', 'okr:write')) return c.json({ error: 'missing capability adapter:install or okr:write' }, 403);
    return externalCall(c, async () => {
      const org = orgOf(c);
      if (!org) return c.json({ error: 'org claim required' }, 400);
      let b: Record<string, unknown> = {};
      try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
      return c.json({ settings: await (await import('./external-changes.ts')).setExternalSettings(sql, { org_id: org, patch: b, actor: actorOf(c) }) });
    });
  });
  // The resident path has no capability gate — it is filtered by eligibility to receive (the source's credential).
  app.get('/api/external/items', async (c) => externalCall(c, async () => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const scope = c.req.query('scope');
    if (scope !== undefined && scope !== 'all' && scope !== 'mine' && scope !== 'unowned') return c.json({ error: "scope must be 'all', 'mine' or 'unowned'" }, 400);
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : undefined;
    return c.json(await (await import('./external-changes.ts')).listItemsFor(sql, { org_id: org, agent_id: actorOf(c), ...(scope ? { scope } : {}), ...(limit ? { limit } : {}) }));
  }));
  const itemCall = async (c: Context<AppEnv>, run: (org: string, actor: string, b: { source_key: string; item_id: string; expected_rev?: number; to?: string }) => Promise<unknown>): Promise<Response> => externalCall(c, async () => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let b: Record<string, unknown> = {};
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof b['source_key'] !== 'string' || typeof b['item_id'] !== 'string') return c.json({ error: 'source_key and item_id are required' }, 400);
    if (b['expected_rev'] !== undefined && !Number.isInteger(b['expected_rev'])) return c.json({ error: 'expected_rev must be an integer (owner_rev from external.list)' }, 400);
    return c.json(await run(org, actorOf(c), b as never));
  });
  app.post('/api/external/items/take', async (c) => itemCall(c, async (org, actor, b) => (await import('./external-changes.ts')).takeItem(sql, {
    org_id: org, source_key: b.source_key, item_id: b.item_id, agent_id: actor, ...(b.expected_rev !== undefined ? { expected_rev: b.expected_rev } : {}) })));
  app.post('/api/external/items/release', async (c) => itemCall(c, async (org, actor, b) => (await import('./external-changes.ts')).releaseItem(sql, {
    org_id: org, source_key: b.source_key, item_id: b.item_id, agent_id: actor, ...(b.expected_rev !== undefined ? { expected_rev: b.expected_rev } : {}) })));
  app.post('/api/external/items/hand-off', async (c) => itemCall(c, async (org, actor, b) => {
    const ext = await import('./external-changes.ts');
    if (typeof b.to !== 'string' || !b.to) throw new ext.ExternalError('to (the member to hand the item to) is required');
    return ext.handOffItem(sql, { org_id: org, source_key: b.source_key, item_id: b.item_id, agent_id: actor, to: b.to, ...(b.expected_rev !== undefined ? { expected_rev: b.expected_rev } : {}) });
  }));

  // An adapter changes the resident's action surface, so this is a different capability from connector:install.
  // Only the operator sees the list too — a resident already gets its own tools from /api/adapter-tools.
  app.get('/api/adapters', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install', 'admin:read', 'admin:write')) return c.json({ error: 'missing capability adapter:install' }, 403);
    const { describeAdapters } = await import('./adapter-loader.ts');
    return c.json(await describeAdapters(sql));
  });

  app.post('/api/adapters/preview', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install', 'admin:read', 'admin:write')) return c.json({ error: 'missing capability adapter:install' }, 403);
    let body: { package?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.package) return c.json({ error: 'package required' }, 400);
    const { previewAdapterPackage } = await import('./adapter-loader.ts');
    const pv = await previewAdapterPackage(sql, body.package);
    return c.json(capsOf(c).includes('adapter:install') ? pv : readerView(pv));
  });
  app.post('/api/adapters', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install')) return c.json({ error: 'missing capability adapter:install' }, 403);
    { const o = await platformOrgRefusal(c); if (o) return o; }
    let body: { package?: string; module?: string; expect_sha256?: string; approve_writes?: string[]; approve_downgrades?: string[]; replace_package?: string; approve_credential_transfer?: boolean; approve_changes?: boolean; reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const { installAdapterPackage } = await import('./adapter-loader.ts');
    const { ExtensionRefused } = await import('./extension-installs.ts');
    if (body.module && !body.package) {
      return c.json({ error: 'adapter installs take a package directory now — POST /api/adapters/preview {package} first, then POST /api/adapters {package, expect_sha256, …}', reason: 'legacy_module_install' }, 400);
    }
    if (!body.package || !body.expect_sha256) return c.json({ error: 'package and expect_sha256 required (preview first)' }, 400);
    // An operator statement checks the capability strictly — admin:* does not pass, and anonymous cannot make a statement.
    const authorized = capsOf(c).includes('adapter:install') && actorOf(c) !== 'anonymous';
    try {
      return c.json(await installAdapterPackage(sql, { package: body.package, expect_sha256: body.expect_sha256,
        ...(body.approve_writes ? { approve_writes: body.approve_writes } : {}), ...(body.approve_downgrades ? { approve_downgrades: body.approve_downgrades } : {}),
        ...(body.replace_package ? { replace_package: body.replace_package } : {}), ...(body.approve_credential_transfer ? { approve_credential_transfer: true } : {}),
        ...(body.approve_changes ? { approve_changes: true } : {}),
        installed_by: actorOf(c), installed_jti: c.get('jti') ?? null, ...(body.reason ? { attestation: { reason: body.reason, authorized } } : {}) }));
    } catch (e) {
      if (e instanceof ExtensionRefused) return c.json({ error: e.message, reason: e.reason }, e.status);
      throw e;
    }
  });
  app.get('/api/adapters/:provider/history', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install', 'admin:read', 'admin:write')) return c.json({ error: 'missing capability adapter:install' }, 403);
    const { adapterHistory } = await import('./adapter-loader.ts');
    return c.json({ installs: await adapterHistory(sql, c.req.param('provider')) });
  });

  app.post('/api/adapters/:provider/:action', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install')) return c.json({ error: 'missing capability adapter:install' }, 403);
    { const o = await platformOrgRefusal(c); if (o) return o; }
    const action = c.req.param('action'), provider = c.req.param('provider');
    if (action !== 'enable' && action !== 'disable') return c.json({ error: 'action must be enable|disable' }, 400);
    const { setAdapterEnabled } = await import('./adapter-loader.ts');
    const { ExtensionRefused } = await import('./extension-installs.ts');
    try {
      const ok = await setAdapterEnabled(sql, provider, action === 'enable', actorOf(c));
      if (!ok) return c.json({ error: 'adapter package not found' }, 404);
      return c.json({ ok: true, provider, enabled: action === 'enable' });
    } catch (e) {
      if (e instanceof ExtensionRefused) return c.json({ error: e.message, reason: e.reason }, e.status);
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // Write the gate as a literal — the line-based parser of the mcp-surface-coverage test reads it, so wrapping it in a helper would make the route look unguarded.
  app.get('/api/packs', async (c) => {
    if (!anyCap(capsOf(c), 'pack:install', 'admin:read', 'admin:write') && !anyGovCap(c, 'mission:write', 'okr:write')) return c.json({ error: 'missing capability pack:install' }, 403);
    const { listPacks } = await import('./pack-loader.ts');
    return c.json({ packs: await listPacks(sql) });
  });
  app.post('/api/packs/preview', async (c) => {
    if (!anyCap(capsOf(c), 'pack:install', 'admin:read', 'admin:write') && !anyGovCap(c, 'mission:write', 'okr:write')) return c.json({ error: 'missing capability pack:install' }, 403);
    let body: { package?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.package) return c.json({ error: 'package required' }, 400);
    const { previewPack } = await import('./pack-loader.ts');
    return c.json(await previewPack(sql, body.package));
  });
  app.post('/api/packs', async (c) => {
    if (!anyCap(capsOf(c), 'pack:install')) return c.json({ error: 'missing capability pack:install' }, 403);
    { const o = await platformOrgRefusal(c); if (o) return o; }
    let body: { package?: string; expect_sha256?: string; reason?: string; replace_package?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.package || !body.expect_sha256) return c.json({ error: 'package and expect_sha256 required (preview first)' }, 400);
    // An operator statement checks the capability strictly — admin:* does not pass, and anonymous cannot make a statement.
    const authorized = capsOf(c).includes('pack:install') && actorOf(c) !== 'anonymous';
    const { installPack, ExtensionRefused } = await import('./pack-loader.ts');
    try {
      return c.json(await installPack(sql, { package: body.package, expect_sha256: body.expect_sha256, installed_by: actorOf(c),
        installed_jti: c.get('jti') ?? null, ...(body.replace_package ? { replace_package: body.replace_package } : {}), ...(body.reason ? { attestation: { reason: body.reason, authorized } } : {}) }));
    } catch (e) {
      if (e instanceof ExtensionRefused) return c.json({ error: e.message, reason: e.reason }, e.status);
      throw e;
    }
  });
  // Register before the :name/:action toggle — Hono matches in registration order, so after it apply would be swallowed by the toggle route.
  app.post('/api/packs/:name/apply', async (c) => {
    if (!anyGovCap(c, 'mission:write')) return c.json({ error: 'missing capability mission:write (admin:* does not grant org authority)' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'a pack applies to an org — the token carries no org' }, 400);
    let body: { path?: string } = {};
    try { body = await c.req.json(); } catch { /* empty body = genesis */ }
    const path = body.path ?? 'genesis';
    if (path !== 'genesis' && path !== 'adoption') return c.json({ error: "path must be 'genesis' or 'adoption'" }, 400);
    const { applyPack, PackApplyError } = await import('./pack-apply.ts');
    try {
      const r = await applyPack(sql, { org_id: org, name: c.req.param('name'), path, applied_by: actorOf(c), applied_jti: c.get('jti') ?? null });
      broadcastOrgUpdate('okr', orgOf(c) ?? null);
      return c.json(r);
    } catch (e) {
      if (e instanceof PackApplyError) return c.json({ error: e.message, reason: e.reason }, e.reason === 'not_installed' ? 404 : 400);
      throw e;
    }
  });
  app.post('/api/packs/:name/:action', async (c) => {
    if (!anyCap(capsOf(c), 'pack:install')) return c.json({ error: 'missing capability pack:install' }, 403);
    { const o = await platformOrgRefusal(c); if (o) return o; }
    const action = c.req.param('action'), name = c.req.param('name');
    if (action !== 'enable' && action !== 'disable') return c.json({ error: 'action must be enable|disable' }, 400);
    const { setPackEnabled } = await import('./pack-loader.ts');
    const ok = await setPackEnabled(sql, name, action === 'enable', actorOf(c));
    if (!ok) return c.json({ error: 'pack not found' }, 404);
    return c.json({ ok: true, name, enabled: action === 'enable' });
  });

  app.get('/api/pack-applications', async (c) => {
    if (!anyGovCap(c, 'mission:write', 'okr:write')) return c.json({ error: 'missing capability mission:write or okr:write' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'token carries no org' }, 400);
    const { listPackApplications } = await import('./pack-apply.ts');
    return c.json({ applications: await listPackApplications(sql, org) });
  });
  app.get('/api/pack-applications/:id/items', async (c) => {
    if (!anyGovCap(c, 'mission:write', 'okr:write')) return c.json({ error: 'missing capability mission:write or okr:write' }, 403);
    const [a] = await sql<Array<{ org_id: string }>>`SELECT org_id FROM pack_applications WHERE id = ${c.req.param('id')}`;
    if (!a || a.org_id !== orgOf(c)) return c.json({ error: 'application not found' }, 404);
    const { listPackItems } = await import('./pack-apply.ts');
    return c.json({ items: await listPackItems(sql, c.req.param('id')) });
  });
  app.get('/api/pack-applications/:id/decisions', async (c) => {
    if (!anyGovCap(c, 'mission:write', 'okr:write')) return c.json({ error: 'missing capability mission:write or okr:write' }, 403);
    const [a] = await sql<Array<{ org_id: string }>>`SELECT org_id FROM pack_applications WHERE id = ${c.req.param('id')}`;
    if (!a || a.org_id !== orgOf(c)) return c.json({ error: 'application not found' }, 404);
    const { listPackDecisions } = await import('./pack-apply.ts');
    return c.json({ decisions: await listPackDecisions(sql, c.req.param('id')) });
  });
  app.post('/api/pack-candidates/:id/decide', async (c) => {
    if (!anyGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (admin:* does not grant org authority)' }, 403);
    const [cand] = await sql<Array<{ org_id: string }>>`SELECT org_id FROM pack_candidates WHERE id = ${c.req.param('id')}`;
    if (!cand || cand.org_id !== orgOf(c)) return c.json({ error: 'candidate not found' }, 404);
    let body: { decision?: string; after?: unknown; reason?: string; rule_id?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!['accept', 'modify', 'reject', 'defer'].includes(body.decision ?? '')) return c.json({ error: 'decision must be accept|modify|reject|defer' }, 400);
    const { decidePackNeed, PackApplyError } = await import('./pack-apply.ts');
    try {
      const r = await decidePackNeed(sql, { candidate_id: c.req.param('id'), decision: body.decision as 'accept' | 'modify' | 'reject' | 'defer',
        ...(body.after ? { after: body.after as never } : {}), ...(body.reason ? { reason: body.reason } : {}), ...(body.rule_id ? { rule_id: body.rule_id } : {}),
        decided_by: actorOf(c), decided_jti: c.get('jti') ?? '' });
      broadcastOrgUpdate('okr', orgOf(c) ?? null);
      return c.json(r);
    } catch (e) {
      if (e instanceof PackApplyError) return c.json({ error: e.message, reason: e.reason }, e.reason === 'already_decided' || e.reason === 'need_retired' ? 409 : 400);
      throw e;
    }
  });
  app.post('/api/metrics/:id/modify', async (c) => {
    if (!anyGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (admin:* does not grant org authority)' }, 403);
    { const o = await outsideOrg(c, 'metric', c.req.param('id')); if (o) return o; }
    const [m] = await sql<Array<{ org_id: string | null }>>`SELECT org_id FROM metrics WHERE id = ${c.req.param('id')}`;
    if (!m || m.org_id !== orgOf(c)) return c.json({ error: 'metric not found' }, 404);
    let body: { before?: { unit: string | null; description: string | null }; after?: { unit: string | null; description: string | null }; reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.before || !body.after || !body.reason?.trim()) return c.json({ error: 'before, after and reason required' }, 400);
    const { modifyProposedMetric } = await import('./okr.ts');
    const ok = await modifyProposedMetric(sql, c.req.param('id'), actorOf(c), { before: body.before, after: body.after, reason: body.reason });
    if (!ok) return c.json({ error: 'not modified — the metric is no longer proposed or its definition changed since you read it' }, 409);
    broadcastOrgUpdate('okr', orgOf(c) ?? null);
    return c.json({ ok: true });
  });

  // A template a resident read is recorded as a READ audit — it is the material for counting whether the template was actually used.
  app.get('/api/kr-templates', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'planning:propose', 'planning:review', 'okr:write', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'token has no org' }, 400);
    const view = c.req.query('view') !== 'resident' && anyGovCap(c, 'okr:write', 'mission:write') ? 'governance' as const : 'resident' as const;
    const { listKRTemplates, templateMatches } = await import('./pack-templates.ts');
    const r = await listKRTemplates(sql, org, { view });
    if (view === 'resident' && r.templates.length) {
      await audit(sql, { actor: actorOf(c), op: 'READ', target_kind: 'pack', target_id: 'kr_templates', org_id: org,
        meta: { surface: 'kr-templates', templates: r.templates.map(t => `${t.origin.package_id}@${t.origin.version}#${t.template_id}`) } });
    }
    return c.json({ view, ...r, ...(view === 'governance' ? { matches: await templateMatches(sql, org) } : {}) });
  });

  app.get('/api/needs', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'planning:propose', 'planning:review', 'okr:write', 'admin:read', 'adapter:install', 'connector:install')) {
      return c.json({ error: 'missing capability memory:read' }, 403);
    }
    const org = orgOf(c);
    if (!org) return c.json({ error: 'token has no org' }, 400);
    const view = c.req.query('view') === 'resident' ? 'resident' as const
      : anyCap(capsOf(c), 'adapter:install', 'connector:install') ? 'operator' as const
      : anyGovCap(c, 'okr:write', 'mission:write') ? 'governance' as const : 'resident' as const;
    const { describeNeeds, orgHasPackApplications } = await import('./needs.ts');
    // include_retired is passed through as is — describeNeeds ignores it in the resident view.
    return c.json({ view, applied: await orgHasPackApplications(sql, org), needs: await describeNeeds(sql, org, { view, viewer_agent_id: actorOf(c), include_retired: c.req.query('include_retired') === '1' }) });
  });
  app.post('/api/needs/:id/implementations', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install', 'connector:install')) return c.json({ error: 'missing capability adapter:install or connector:install' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'token has no org' }, 400);
    let body: { kind?: string; name?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    // Check the kind before the cap: a missing kind fell through to adapter:install and gave a connector installer 403 for a 400.
    if (!body.name || (body.kind !== 'adapter' && body.kind !== 'connector')) return c.json({ error: 'kind (adapter | connector) and name required' }, 400);
    if (!anyCap(capsOf(c), body.kind === 'connector' ? 'connector:install' : 'adapter:install')) return c.json({ error: `missing capability ${body.kind === 'connector' ? 'connector' : 'adapter'}:install` }, 403);
    const { linkNeedImplementation, NeedError } = await import('./needs.ts');
    try {
      const r = await linkNeedImplementation(sql, { org_id: org, need_id: c.req.param('id'), kind: body.kind ?? '', name: body.name, linked_by: actorOf(c) });
      broadcastOrgUpdate('okr', orgOf(c) ?? null);
      return c.json(r);
    } catch (e) {
      if (e instanceof NeedError) return c.json({ error: e.message, reason: e.reason }, e.reason === 'not_found' ? 404 : e.reason === 'already_linked' ? 409 : 400);
      throw e;
    }
  });
  app.post('/api/needs/implementations/:id/unlink', async (c) => {
    if (!anyCap(capsOf(c), 'adapter:install', 'connector:install')) return c.json({ error: 'missing capability adapter:install or connector:install' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'token has no org' }, 400);
    const { needLinkKind, unlinkNeedImplementation, NeedError } = await import('./needs.ts');
    const kind = await needLinkKind(sql, org, c.req.param('id'));
    if (!kind) return c.json({ error: 'link not found' }, 404);
    if (!anyCap(capsOf(c), kind === 'connector' ? 'connector:install' : 'adapter:install')) return c.json({ error: `missing capability ${kind}:install` }, 403);
    let body: { reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    try {
      const r = await unlinkNeedImplementation(sql, { org_id: org, link_id: c.req.param('id'), reason: body.reason ?? '', actor: actorOf(c) });
      broadcastOrgUpdate('okr', orgOf(c) ?? null);
      return c.json({ ok: true, ...r });
    } catch (e) {
      if (e instanceof NeedError) return c.json({ error: e.message, reason: e.reason }, e.reason === 'not_found' ? 404 : 400);
      throw e;
    }
  });
  app.post('/api/needs/:id/retire', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (admin:* does not grant org authority)' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'token has no org' }, 400);
    let body: { reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const { retireNeed, NeedError } = await import('./needs.ts');
    try {
      await retireNeed(sql, { org_id: org, need_id: c.req.param('id'), reason: body.reason ?? '', actor: actorOf(c) });
      broadcastOrgUpdate('okr', orgOf(c) ?? null);
      return c.json({ ok: true });
    } catch (e) {
      if (e instanceof NeedError) return c.json({ error: e.message, reason: e.reason }, e.reason === 'not_found' ? 404 : 400);
      throw e;
    }
  });

  app.get('/api/needs/:id/revive', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (admin:* does not grant org authority)' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'token has no org' }, 400);
    const { previewReviveNeed, NeedError } = await import('./needs.ts');
    try { return c.json(await previewReviveNeed(sql, { org_id: org, need_id: c.req.param('id') })); }
    catch (e) { if (e instanceof NeedError) return c.json({ error: e.message, reason: e.reason }, 404); throw e; }
  });
  app.post('/api/needs/:id/revive', async (c) => {
    if (!hasGovCap(c, 'okr:write')) return c.json({ error: 'missing capability okr:write (admin:* does not grant org authority)' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'token has no org' }, 400);
    let body: { reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const { reviveNeed, NeedError } = await import('./needs.ts');
    try {
      const r = await reviveNeed(sql, { org_id: org, need_id: c.req.param('id'), reason: body.reason ?? '', actor: actorOf(c) });
      broadcastOrgUpdate('okr', orgOf(c) ?? null);
      return c.json({ ok: true, ...r });
    } catch (e) {
      if (e instanceof NeedError) return c.json({ error: e.message, reason: e.reason }, e.reason === 'not_found' ? 404 : 400);
      throw e;
    }
  });

  app.get('/api/allocator/telemetry', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'memory:read')) {
      return c.json({ error: 'missing capability memory:read' }, 403);
    }
    const budget = Number(c.req.query('budget') ?? 10);
    const { allocateExploration, computeAllocatorTelemetry } = await import('./allocator.ts');
    const orgOpt = orgOf(c) ? { org_id: orgOf(c)! } : {};
    const plan = await allocateExploration(sql, { ...orgOpt, budget: Number.isFinite(budget) ? budget : 10 });
    const telemetry = await computeAllocatorTelemetry(sql, plan, orgOpt);
    return c.json({ plan, telemetry });
  });

  app.post('/api/challenges/open', async (c) => {
    if (!hasGovCap(c, 'canon:promote')) return c.json({ error: 'missing capability canon:promote' }, 403);
    let body: { canon_id?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.canon_id) return c.json({ error: 'canon_id required' }, 400);
    { const o = await outsideOrg(c, 'memory', body.canon_id); if (o) return o; }
    const { openChallenge } = await import('./challenge.ts');
    const r = await openChallenge(sql, { canon_id: body.canon_id, actor: actorOf(c), org_id: orgOf(c) ?? 'root' });
    if (!r.ok) {
      const code = (r.reason === 'insufficient_independent_evidence' || r.reason === 'normative_decision_only') ? 422 : 404;
      return c.json({ error: r.reason, independent_divergence: r.independent_divergence, required: r.required }, code);
    }
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: body.canon_id, meta: { challenge: 'open', independent_divergence: r.independent_divergence } });
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true, independent_divergence: r.independent_divergence });
  });

  // The required capability depends on the canon's stakes (normal needs canon:ratify, high and critical need governance:critical) — so the gate is not on the first line.
  app.post('/api/challenges/resolve', async (c) => {
    let body: { canon_id?: string; resolution?: 'upheld' | 'revoked' };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.canon_id) return c.json({ error: 'canon_id required' }, 400);
    { const o = await outsideOrg(c, 'memory', body.canon_id); if (o) return o; }
    if (body.resolution !== 'upheld' && body.resolution !== 'revoked') return c.json({ error: "resolution must be 'upheld' or 'revoked'" }, 400);
    const { parseStakes, requiredResolveCap } = await import('./canon-tier.ts');
    const [stakesRow] = await sql<Array<{ stakes: string | null }>>`SELECT meta_json->>'stakes' AS stakes FROM memories WHERE id = ${body.canon_id}`;
    const needCap = requiredResolveCap(parseStakes(stakesRow?.stakes));
    if (!hasGovCap(c, needCap)) return c.json({ error: `missing capability ${needCap} (stakes-gated)` }, 403);
    const { resolveChallenge } = await import('./challenge.ts');
    const r = await resolveChallenge(sql, { canon_id: body.canon_id, resolution: body.resolution, actor: actorOf(c), ...(orgOf(c) ? { org_id: orgOf(c)! } : {}) });
    if (!r.ok) return c.json({ error: r.reason ?? 'not a challenged canon' }, 404);
    // Adopted canon is not taken down even when the falsification vote passes, it goes to review — endorsement_retained is left so the change record is not misread as a 'revocation'.
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'WRITE', target_kind: 'memory', target_id: body.canon_id, meta: { challenge: 'resolve_vote', resolution: body.resolution, executed: r.executed, approvals: r.approvals, required: r.required, endorsement_retained: r.endorsement_retained === true } });
    broadcastOrgUpdate('canon', orgOf(c) ?? null);
    return c.json({ ok: true, executed: r.executed, resolution: r.resolution, approvals: r.approvals, required: r.required });
  });

  // The webhook URL is a secret — never return it, only whether one is connected.
  // A personal Slack webhook or e-mail address receives the bodies of your messages, so setting one is reading by another road: it takes a token
  // that may read messages, from your own sign-in — not one an MCP client connection holds — and a resident or server principal has none.
  // Each change goes to the audit log without the webhook's secret part or the whole address.
  const PERSONAL_CHANNEL_NEEDS_READ = 'a personal channel receives your messages — the token needs messages:read';
  const personalChannelRefusal = async (c: AppCtx): Promise<Response | null> => {
    if (c.get('token')?.grant) return c.json({ error: 'a personal channel is set from your own sign-in to the app — a token an MCP client holds cannot set one' }, 403);
    const who = await getAgent(sql, actorOf(c));
    if (who && (who.kind === 'service' || who.kind === 'system')) return c.json({ error: `${actorOf(c)} is a ${who.kind} principal — a personal channel belongs to a person's account` }, 403);
    return null;
  };
  const auditPersonalChannel = (c: AppCtx, channel: 'slack_webhook' | 'email', action: 'set' | 'removed', where: Record<string, string> = {}) =>
    audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'personal_channel', target_id: actorOf(c), ...(orgOf(c) ? { org_id: orgOf(c)! } : {}), meta: { channel, action, ...where } });
  const STALE_CHANNEL_NOTE = 'Not used: it was set before your tokens were cut off. Remove it and set it again.';

  app.get('/api/me/slack', async (c) => {
    if (!anyCap(capsOf(c), 'messages:send', 'messages:read', 'admin:read')) {
      return c.json({ error: 'missing capability' }, 403);
    }
    const hook = await getSlackHook(sql, actorOf(c));
    const stale = !!hook && await predatesCutoff(sql, actorOf(c), hook.created_at);
    return c.json({ connected: !!hook, created_at: hook ? Number(hook.created_at) : null, ...(stale ? { set_before_cutoff: true, note: STALE_CHANNEL_NOTE } : {}) });
  });

  app.put('/api/me/slack', async (c) => {
    if (!anyCap(capsOf(c), 'messages:read', 'admin:read')) return c.json({ error: PERSONAL_CHANNEL_NEEDS_READ }, 403);
    { const r = await personalChannelRefusal(c); if (r) return r; }
    let body: { webhook_url?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.webhook_url || !isValidSlackWebhook(body.webhook_url)) {
      return c.json({ error: 'webhook_url must be an https://hooks.slack.com/... URL' }, 400);
    }
    await setSlackHook(sql, actorOf(c), body.webhook_url, now());
    const workspace = new URL(body.webhook_url).pathname.split('/')[2] ?? '';
    await auditPersonalChannel(c, 'slack_webhook', 'set', workspace ? { workspace } : {});
    return c.json({ ok: true, connected: true });
  });

  app.delete('/api/me/slack', async (c) => {
    if (!anyCap(capsOf(c), 'messages:send', 'messages:read', 'admin:write')) {
      return c.json({ error: 'missing capability' }, 403);
    }
    await deleteSlackHook(sql, actorOf(c));
    await auditPersonalChannel(c, 'slack_webhook', 'removed');
    return c.json({ ok: true, connected: false });
  });

  // A link code is issued only to an authenticated principal — the Slack side must present this code to tie a Slack user to this principal, so this is the basis of trust for that link.
  app.post('/api/me/slack/link', async (c) => {
    // A linked Slack account reads and sends as this principal, so the token that asks must do both.
    const caps = capsOf(c);
    if (!anyCap(caps, 'admin:read', 'messages:read') || !anyCap(caps, 'admin:write', 'messages:send')) {
      return c.json({ error: 'a Slack link reads and sends messages as you — the token needs messages:read and messages:send' }, 403);
    }
    if (c.get('token')?.grant) {
      return c.json({ error: 'a Slack link is made from your own sign-in to the app — a token an MCP client holds cannot make one' }, 403);
    }
    const code = issueLinkCode(actorOf(c), orgOf(c) ?? null);
    await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'slack_user', target_id: actorOf(c), ...(orgOf(c) ? { org_id: orgOf(c)! } : {}), meta: { slack: 'link_code_issued' } });
    return c.json({ code, expires_in_ms: LINK_CODE_TTL_MS });
  });

  app.get('/api/me/slack/bindings', async (c) => {
    if (!anyCap(capsOf(c), 'messages:send', 'messages:read', 'admin:read')) {
      return c.json({ error: 'missing capability' }, 403);
    }
    const rows = await slackUsersForAgent(sql, actorOf(c));
    return c.json({ bindings: rows.map((r) => ({ slack_user_id: r.slack_user_id, slack_team_id: r.slack_team_id, created_at: Number(r.created_at) })) });
  });

  app.delete('/api/me/slack/bindings/:slackUserId', async (c) => {
    if (!anyCap(capsOf(c), 'messages:send', 'messages:read', 'admin:write')) {
      return c.json({ error: 'missing capability' }, 403);
    }
    const slackUserId = c.req.param('slackUserId');
    const bind = await getAgentForSlackUser(sql, slackUserId);
    if (!bind) return c.json({ ok: true });  // already absent (idempotent)
    if (bind.agent_id !== actorOf(c) && capsOf(c).includes('admin:write') && !(await agentInCallerOrg(sql, bind.agent_id, orgOf(c)))) return c.json({ ok: true });   // A link of a principal in another organization gets the same answer as a missing link, even with an operator capability
    if (bind.agent_id !== actorOf(c) && !capsOf(c).includes('admin:write')) {
      return c.json({ error: 'not your binding' }, 403);
    }
    await unlinkSlackUser(sql, slackUserId);
    await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'slack_user', target_id: bind.agent_id, ...(bind.org_id ? { org_id: bind.org_id } : {}), meta: { slack: 'unlinked', slack_user_id: slackUserId } });
    return c.json({ ok: true });
  });

  app.post('/api/webhooks/github', async (c) => {
    const secret = process.env['SEDEON_GITHUB_WEBHOOK_SECRET'] ?? '';
    if (!secret) return c.json({ error: 'github webhook not configured' }, 503);
    const raw = await c.req.text();                       // rawBody = the raw text before parsing (the HMAC input)
    if (!verifyGithubSignature(raw, c.req.header('x-hub-signature-256'), secret)) {
      return c.json({ error: 'bad signature' }, 401);
    }
    let payload: unknown;
    try { payload = JSON.parse(raw); } catch { return c.json({ error: 'bad json' }, 400); }
    const r = await handleGithubWebhook(sql, {
      event: c.req.header('x-github-event'),
      delivery: c.req.header('x-github-delivery'),        // -> observation_id (the key to dedup)
      payload,
      org_id: process.env['SEDEON_GITHUB_WEBHOOK_ORG'] ?? null,
    });
    return c.json(r);
  });

  // Slack needs an answer within 3 seconds — the commands (inbox, reply, ack) are single queries, so they are handled synchronously.
  app.post('/api/slack/commands', async (c) => {
    if (!slackSigningSecret) return c.json({ error: 'slack not configured' }, 503);
    // The HMAC is computed over the raw text before parsing — receive it with text() and parse it directly.
    const raw = await c.req.text();
    const sig = c.req.header('x-slack-signature') ?? '';
    const ts = c.req.header('x-slack-request-timestamp') ?? '';
    if (!verifySlackSignature(raw, ts, sig, slackSigningSecret)) {
      return c.json({ error: 'bad signature' }, 401);
    }
    const form = new URLSearchParams(raw);
    const userId = form.get('user_id') ?? '';
    const resp = await handleSlashCommand(sql, {
      user_id: userId,
      ...(form.get('team_id') ? { team_id: form.get('team_id')! } : {}),
      ...(form.get('command') ? { command: form.get('command')! } : {}),
      text: form.get('text') ?? '',
    });
    return c.json(resp);
  });

  app.get('/api/me/email', async (c) => {
    if (!anyCap(capsOf(c), 'messages:send', 'messages:read', 'admin:read')) return c.json({ error: 'missing capability' }, 403);
    const e = await getAgentEmail(sql, actorOf(c));
    const stale = !!e && await predatesCutoff(sql, actorOf(c), e.created_at);
    return c.json({ email: e?.email ?? null, ...(stale ? { set_before_cutoff: true, note: STALE_CHANNEL_NOTE } : {}) });
  });
  app.put('/api/me/email', async (c) => {
    if (!anyCap(capsOf(c), 'messages:read', 'admin:read')) return c.json({ error: PERSONAL_CHANNEL_NEEDS_READ }, 403);
    { const r = await personalChannelRefusal(c); if (r) return r; }
    let body: { email?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.email || !isValidEmail(body.email)) return c.json({ error: 'valid email required' }, 400);
    await setAgentEmail(sql, actorOf(c), body.email, now());
    await auditPersonalChannel(c, 'email', 'set', { domain: body.email.split('@').pop()!.toLowerCase() });
    return c.json({ ok: true, email: body.email });
  });
  app.delete('/api/me/email', async (c) => {
    if (!anyCap(capsOf(c), 'messages:send', 'messages:read', 'admin:write')) return c.json({ error: 'missing capability' }, 403);
    await deleteAgentEmail(sql, actorOf(c));
    await auditPersonalChannel(c, 'email', 'removed');
    return c.json({ ok: true, email: null });
  });

  // How this server's CLI is run, so that the screens print commands that can be pasted as they are (src/cli-hint.ts).
  app.get('/api/cli', (c) => c.json({ run: cliPrefix(), run_as_caller: cliPrefix({ token: true }) }));

  app.get('/api/auth/google/config', (c) => {
    return c.json({ enabled: !!googleVerifier, client_id: googleClientId ?? '' });
  });

  app.post('/api/auth/google', async (c) => {
    if (!googleVerifier) return c.json({ error: 'google login not configured' }, 501);
    if (!privateKey) return c.json({ error: 'server cannot mint tokens (no key)' }, 500);
    let body: { id_token?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.id_token) return c.json({ error: 'id_token required' }, 400);
    let claims;
    try { claims = await googleVerifier(body.id_token); }
    catch (e) { return c.json({ error: `google token rejected: ${(e as Error).message}` }, 401); }
    if (!claims.email_verified) return c.json({ error: 'google email not verified' }, 403);
    if (!googleVouchesFor(claims)) {
      return c.json({ error: `Google does not host ${claims.email}, so it cannot vouch that the address is still yours — sign in with a Gmail or Google Workspace account` }, 403);
    }
    const identity = await getIdentityByEmail(sql, claims.email);
    if (!identity) return c.json({ error: `${claims.email} is not linked to any agent — ask an admin to link it` }, 403);
    // Put the org claim into a login token — without it the whole server falls back to 'root' and cannot point at its own organization.
    // If the organization cannot be determined, do not mint a token the server would refuse, and return the reason.
    const loginOrg = await loginOrgOf(sql, identity);
    if (!loginOrg && requireOrgClaim) {
      return c.json({ error: `${claims.email} is linked to ${identity.agent_id}, which belongs to no organization — ask an admin to add it to the organization` }, 403);
    }
    // The link names the organization it was made in, and stays when the person is removed from it — only a member gets a token for it, as on every other way a token is issued.
    if (loginOrg && !(await isOrgMember(sql, identity.agent_id, loginOrg))) {
      return c.json({ error: `'${identity.agent_id}' is not a member of ${loginOrg} — ask an admin of ${loginOrg} to add you, then sign in again` }, 403);
    }
    // The first sign-in ties the link to this Google account; a sign-in from another account with the address is refused (of two first
    // sign-ins at once from different accounts, one is).
    if (!(await bindGoogleAccount(sql, identity.email, claims.sub))) {
      return c.json({ error: `${claims.email} is tied to the Google account it was first signed in with — if the address is yours now, ask an admin to remove its link and add it again` }, 403);
    }
    let minted: Awaited<ReturnType<typeof issueToken>>;
    try {
      minted = await issueToken(sql, {
        sub: identity.agent_id, caps: identity.caps, privateKey,
        ...(loginOrg ? { org: loginOrg } : {}),
        ...(expectedIss ? { iss: expectedIss } : {}),
        // This is the person's own login, so the issuing actor is the principal itself (there is no token yet) — the token is used by the console and agent-web, so the audience is rest.
        actor: identity.agent_id, issuer_kind: 'login', key_fp: globalKeyFp, aud: 'rest',
      });
    } catch (e) {
      if (e instanceof TokenRefusedError) return c.json({ error: e.message }, 403);
      throw e;
    }
    const { token, jti } = minted;
    await audit(sql, { ...auditOrg(c), actor: identity.agent_id, op: 'WRITE', target_kind: 'token', target_id: jti, meta: { via: 'google', email: claims.email } });
    return c.json({ token, sub: identity.agent_id });
  });

  // An organization token reads, creates and removes only the links that log in to its own organization — closes the path of tying someone else's e-mail to a member of this organization to get that member's token.
  // A token without an org claim (an install with the org claim turned off) is not filtered.
  app.get('/api/oidc/identities', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read')) return c.json({ error: 'missing capability admin:read' }, 403);
    return c.json({ rows: await listIdentities(sql, orgOf(c)) });
  });
  app.post('/api/oidc/identities', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write')) return c.json({ error: 'missing capability admin:write' }, 403);
    let body: { email?: string; agent_id?: string; caps?: string[]; org?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.email || !body.agent_id) return c.json({ error: 'email and agent_id required' }, 400);
    { const o = outsideOrgParam(c, body.org); if (o) return o; }
    { const o = await outsideOrgAgent(c, body.agent_id); if (o) return o; }
    if (body.org && !(await isOrgMember(sql, body.agent_id, body.org))) {
      return c.json({ error: `${body.agent_id} is not a member of org ${body.org}` }, 400);
    }
    // With an organization token the link always logs in to the caller's organization — deriving it from the memberships of a principal in several organizations could yield another organization.
    const mine = orgOf(c);
    try {
      await linkIdentity(sql, body.email, body.agent_id, body.caps ?? [], now(), mine ?? body.org,
        { actor: actorOf(c), kind: 'member', caps: capsOf(c) }, mine ? { within: mine } : undefined);
    } catch (e) {
      if (e instanceof CapGrantRefusedError) return capGrantRefused(c, e);
      if (e instanceof IdentityLinkedElsewhereError) return c.json({ error: e.message }, 409);
      throw e;
    }
    return c.json({ ok: true });
  });
  app.delete('/api/oidc/identities', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write')) return c.json({ error: 'missing capability admin:write' }, 403);
    let body: { email?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.email) return c.json({ error: 'email required' }, 400);
    // A link of another organization and a missing link give the same 404 — do not say whether it exists.
    const removed = await unlinkIdentity(sql, body.email, { actor: actorOf(c), kind: 'member', caps: capsOf(c) }, now(), orgOf(c));
    if (!removed) return c.json({ error: `no login link for ${body.email} in this organization` }, 404);
    return c.json({ ok: true });
  });

  app.get('/api/audit', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read')) return c.json({ error: 'missing capability admin:read' }, 403);
    const nums: Record<'limit' | 'since' | 'until', number | undefined> = { limit: undefined, since: undefined, until: undefined };
    for (const name of ['limit', 'since', 'until'] as const) {
      const v = numQuery(c, name);
      if (typeof v === 'object') return c.json({ error: `${name} must be a number` }, 400);
      nums[name] = v;
    }
    const order = c.req.query('order') || 'desc';
    if (order !== 'desc' && order !== 'asc') return c.json({ error: `order must be 'desc' or 'asc' (got "${order}")` }, 400);
    const opParam = c.req.query('op');
    const ops = opParam ? opParam.split(',').map(s => s.trim()).filter(Boolean) : null;
    const actor = c.req.query('actor') || undefined;
    const target_id = c.req.query('target_id') || undefined;
    const target_kind = c.req.query('target_kind') || undefined;
    const cursor = c.req.query('cursor') || undefined;
    const { queryAuditWindow, auditResponse } = await import('./perms.ts');
    let w: Awaited<ReturnType<typeof queryAuditWindow>>;
    try {
      w = await queryAuditWindow(sql, {
        ...(ops ? { ops } : {}), ...(actor ? { actor } : {}),
        ...(target_id ? { target_id } : {}), ...(target_kind ? { target_kind: target_kind as import('./perms.ts').AuditTargetKind } : {}),
        ...(nums.since !== undefined ? { since: nums.since } : {}), ...(nums.until !== undefined ? { until: nums.until } : {}),
        order, ...(cursor ? { cursor } : {}), ...(nums.limit !== undefined ? { limit: nums.limit } : {}),
        ...(orgOf(c) ? { org_id: orgOf(c)! } : {}),
      });
    } catch (e) { return c.json({ error: inputError(e, /cursor must be/) }, 400); }
    return c.json(auditResponse(w));
  });

  app.get('/api/grants/uag', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read')) return c.json({ error: 'missing capability admin:read' }, 403);
    const lim = intQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const off = intQuery(c, 'offset', 0);
    if (typeof off === 'object') return c.json({ error: off.bad }, 400);
    const limit = Math.min(lim ?? 500, 1000);
    const offset = off ?? 0;
    // A grant is kept under its tenant, which is the organization, so a token lists only its own organization's grants.
    // A token that names no organization (the org claim check turned off) has no boundary to keep, so every grant is listed.
    const org = orgOf(c);
    const tenant = () => (org ? sql`AND user_id = ${org}` : sql``);
    const rows = await sql<Array<{ user_id: string; agent_id: string; granted_at: number; revoked_at: number | null }>>`
      SELECT user_id, agent_id, granted_at, revoked_at
      FROM user_agent_grants
      WHERE TRUE ${tenant()}
      ORDER BY granted_at DESC, user_id, agent_id
      LIMIT ${limit} OFFSET ${offset}
    `;
    const [cnt] = await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n FROM user_agent_grants WHERE TRUE ${tenant()}`;
    const all = Number(cnt?.n ?? 0);
    // The window counts from offset to the end (omitted = the number left after this page) — the total is total.
    const window = countedWindow(rows.length, Math.max(rows.length, all - offset), limit, offset ? `newest grant first, from #${offset + 1}` : 'newest grant first');
    return c.json({
      rows: rows.map(r => ({
        user_id: r.user_id,
        agent_id: r.agent_id,
        granted_at: Number(r.granted_at),
        revoked_at: r.revoked_at !== null ? Number(r.revoked_at) : null,
        granted_by: r.user_id,  // schema doesn't track this separately; user is granter
      })),
      total: all,
      window,
      note: windowNote(window, 'grants', window.more ? `pass offset=${offset + rows.length} for the next page` : undefined),
    });
  });

  app.get('/api/inbox/agents', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read')) return c.json({ error: 'missing capability admin:read' }, 403);
    // Include suspended members too — their messages remain.
    const org = orgOf(c) ?? 'root';
    const members = await listOrgMembers(sql, org);
    const ids = members.map(m => m.agent_id);
    const { inboxCounts } = await import('./messages.ts');
    const counts = await inboxCounts(sql, ids, orgOf(c) ?? null);
    const status = new Map((ids.length ? await sql<Array<{ agent_id: string; status: string }>>`
      SELECT agent_id, status FROM agents WHERE agent_id = ANY(${ids})` : []).map(r => [r.agent_id, r.status]));
    const rows = ids.map(agent_id => ({ agent_id, pending: counts.get(agent_id) ?? 0, status: status.get(agent_id) ?? null }))
      .sort((a, b) => b.pending - a.pending || (a.agent_id < b.agent_id ? -1 : a.agent_id > b.agent_id ? 1 : 0));
    const window = countedWindow(rows.length, rows.length, rows.length, 'most pending first, then agent id');
    return c.json({ rows, total: rows.length, window, note: windowNote(window, 'members') });
  });

  app.get('/api/inbox/:agent', async (c) => {
    const caps = capsOf(c);
    const actor = actorOf(c);
    const agent = c.req.param('agent');
    const isAdmin = anyCap(caps, 'admin:read');
    const isSelf = anyCap(caps, 'messages:read') && agent === actor;
    if (!isAdmin && !isSelf) return c.json({ error: 'forbidden: admin:read for others, messages:read for self only' }, 403);
    if (!isSelf) { const o = await outsideOrgAgent(c, agent); if (o) return o; }
    // The body is not cut — the web needs the full text, and truncating is decided on the resident side (MCP).
    // A resolved meeting notice is also kept as history and gets resolved by the same predicate as the inbox — filtering (box, open) must be done in SQL so the counts stay right when the page is cut.
    const q = c.req.query();
    const box = q['box'];
    if (box !== undefined && box !== '' && box !== 'received' && box !== 'sent' && box !== 'all') {
      return c.json({ error: `box must be one of: received, sent, all (got "${box}")` }, 400);
    }
    const lim = intQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const { mailboxWindow, MAILBOX_DEFAULT_LIMIT } = await import('./messages.ts');
    let r: Awaited<ReturnType<typeof mailboxWindow>>;
    try {
      r = await mailboxWindow(sql, {
        agent_id: agent,
        org: orgOf(c) ?? null,
        ...(box ? { box: box as 'received' | 'sent' | 'all' } : {}),
        open_only: q['open'] === '1' || q['open'] === 'true',
        ...(q['before'] ? { before: q['before'] } : {}),
        limit: Math.min(lim ?? MAILBOX_DEFAULT_LIMIT, 500),
      });
    } catch (e) { return c.json({ error: inputError(e, /unknown box|unknown before cursor/) }, 400); }
    return c.json({
      rows: r.rows, window: r.window, next_before: r.next_before, totals: r.totals,
      note: windowNote(r.window, 'messages', r.next_before ? `older: ?before=${r.next_before}` : undefined),
    });
  });

  app.get('/api/tokens', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read')) return c.json({ error: 'missing capability admin:read' }, 403);
    // Return every live token (only a safety cap) — if it were cut, tokens that can still be revoked would vanish from the screen.
    // For an organization token, tokens of members without an org claim are also shown — they are keys that read this organization so it must know them, but they are used in other organizations too, so they cannot be revoked one by one.
    const org = orgOf(c);
    const TOKEN_STATES = ['active', 'revoked', 'cut_off', 'expired'] as const;
    const stateQ = c.req.query('state') || 'all';
    if (stateQ !== 'all' && stateQ !== 'closed' && !(TOKEN_STATES as readonly string[]).includes(stateQ)) {
      return c.json({ error: `state must be one of: all, active, closed, ${TOKEN_STATES.slice(1).join(', ')} (got "${stateQ}")` }, 400);
    }
    const lim = intQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const limit = Math.min(lim ?? 200, 1000);
    const beforeQ = c.req.query('before');
    let cursor: { ts: number; jti: string } | null = null;
    if (beforeQ) {
      const i = beforeQ.indexOf(':');
      const ts = i > 0 ? Number(beforeQ.slice(0, i)) : NaN;
      if (!Number.isFinite(ts) || i === beforeQ.length - 1) return c.json({ error: 'before must be the next_before value of a previous response ("<issued_at>:<jti>")' }, 400);
      cursor = { ts, jti: beforeQ.slice(i + 1) };
    }
    if (cursor && stateQ === 'active') return c.json({ error: 'active tokens are listed in full on the first page — before pages through closed tokens only' }, 400);
    const TOKENS_ACTIVE_CAP = 2000;
    const t = now();
    // Judged in the same order as verification: revoked -> issued before the cutoff -> expired -> live.
    // exp is in JWT seconds, and if it is not a number or is 0 it means no expiry — CASE looks at the earlier conditions first, so check the shape before converting to a number.
    const stateSql = () => sql`(CASE WHEN r.revoked_at IS NOT NULL THEN 'revoked'
        WHEN k.not_before IS NOT NULL AND a.ts < k.not_before THEN 'cut_off'
        WHEN COALESCE(a.meta_json->>'exp', '') !~ '^[0-9]+([.][0-9]+)?$' THEN 'active'
        WHEN (a.meta_json->>'exp')::numeric <> 0 AND (a.meta_json->>'exp')::numeric * 1000 <= ${t} THEN 'expired'
        ELSE 'active' END)`;
    const from = () => sql`
        FROM audit_log a
        LEFT JOIN token_revocations r ON r.jti = a.target_id AND r.iss = COALESCE(a.meta_json->>'iss', 'sedeon-auth')
        LEFT JOIN subject_token_cutoffs k ON k.sub = a.meta_json->>'sub'
       WHERE a.op = 'TOKEN_ISSUED' AND a.target_kind = 'token'
         -- An MCP client connection issues a token every few minutes — its tokens are listed under the connection (GET /api/oauth/grants), not here.
         AND COALESCE(a.meta_json->>'issuer_kind', '') <> 'oauth'
         AND (${org ?? null}::text IS NULL OR a.org_id = ${org ?? null}
              OR (a.org_id IS NULL AND (
                    EXISTS (SELECT 1 FROM org_members om WHERE om.org_id = ${org ?? null} AND om.agent_id = a.meta_json->>'sub')
                 OR EXISTS (SELECT 1 FROM agents ag WHERE ag.org_id = ${org ?? null} AND ag.agent_id = a.meta_json->>'sub'))))`;
    const closedWhere = () => sql`AND ${stateSql()} <> 'active'
        ${stateQ !== 'all' && stateQ !== 'closed' ? sql`AND ${stateSql()} = ${stateQ}` : sql``}`;
    const cursorWhere = () => (cursor ? sql`AND (a.ts, a.target_id) < (${cursor.ts}::bigint, ${cursor.jti}::text)` : sql``);
    type IssuedRow = {
      ts: string | number; actor: string; target_id: string; org_id: string | null;
      meta_json: { sub?: string; caps?: string[]; exp?: number; iss?: string; issuer_kind?: string; aud?: string[] } | null;
      revoked_at: string | number | null; revoked_by: string | null; not_before: string | number | null; subject_status: string | null; state: string;
    };
    const select = (where: ReturnType<typeof stateSql>, take: number) => sql<IssuedRow[]>`
      SELECT a.ts, a.actor, a.target_id, a.org_id, a.meta_json, r.revoked_at, r.revoked_by, k.not_before,
             (SELECT ag.status FROM agents ag WHERE ag.agent_id = a.meta_json->>'sub') AS subject_status, ${stateSql()} AS state
        ${from()} ${where}
       ORDER BY a.ts DESC, a.target_id DESC
       LIMIT ${take}`;
    const wantActive = !cursor && (stateQ === 'all' || stateQ === 'active');
    const wantClosed = stateQ !== 'active';
    const activePlus = wantActive ? await select(sql`AND ${stateSql()} = 'active'`, TOKENS_ACTIVE_CAP + 1) : [];
    const closedPlus = wantClosed ? await select(sql`${closedWhere()} ${cursorWhere()}`, limit + 1) : [];
    const active = activePlus.slice(0, TOKENS_ACTIVE_CAP);
    const closed = closedPlus.slice(0, limit);
    const byState = new Map((await sql<Array<{ st: string; n: number }>>`
      SELECT ${stateSql()} AS st, COUNT(*)::int AS n ${from()} GROUP BY 1`).map(r => [r.st, Number(r.n)]));
    const activeTotal = byState.get('active') ?? 0;
    const closedStates: readonly string[] = stateQ === 'all' || stateQ === 'closed' ? TOKEN_STATES.slice(1) : stateQ === 'active' ? [] : [stateQ];
    const closedTotal = closedStates.reduce((s, k) => s + (byState.get(k) ?? 0), 0);
    const closedRemaining = !wantClosed ? 0 : cursor
      ? Number((await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n ${from()} ${closedWhere()} ${cursorWhere()}`)[0]?.n ?? 0)
      : closedTotal;
    const total = (stateQ === 'all' || stateQ === 'active' ? activeTotal : 0) + closedTotal;
    const rows = [...active, ...closed].map(r => {
      const m = r.meta_json ?? {};
      const issuedAt = Number(r.ts);
      const exp = m.exp ? Number(m.exp) * 1000 : null;   // exp is seconds in JWT
      const cutoffAt = r.not_before != null && issuedAt < Number(r.not_before) ? Number(r.not_before) : null;
      return {
        jti: r.target_id, sub: m.sub ?? null, issued_by: r.actor, issuer_kind: m.issuer_kind ?? null,
        caps: m.caps ?? [], iss: m.iss ?? null, aud: m.aud ?? null, org_id: r.org_id, issued_at: issuedAt, exp,
        revoked_at: r.revoked_at != null ? Number(r.revoked_at) : null, revoked_by: r.revoked_by, cutoff_at: cutoffAt,
        state: r.state, subject_status: r.subject_status,
        // Must be the same judgement as DELETE /api/tokens/:jti — an organization token revokes one by one only what that organization issued.
        can_revoke: !org || r.org_id === org,
      };
    });
    const order = cursor ? 'closed tokens, newest issued first, older than the cursor'
      : wantActive && wantClosed ? 'active tokens first (all of them), then the rest newest issued first' : 'newest issued first';
    const remaining = (wantActive ? activeTotal : 0) + closedRemaining;
    const window = countedWindow(rows.length, Math.max(rows.length, remaining), limit, order);
    const lastClosed = closed.at(-1);
    const next_before = closedPlus.length > limit && lastClosed ? `${Number(lastClosed.ts)}:${lastClosed.target_id}` : null;
    const omitted_closed = Math.max(0, closedRemaining - closed.length);
    const omitted_active = Math.max(0, (wantActive ? activeTotal : 0) - active.length);
    const unclaimedActive = org
      ? Number((await sql<Array<{ n: number }>>`SELECT COUNT(*)::int AS n ${from()} AND a.org_id IS NULL AND ${stateSql()} = 'active'`)[0]?.n ?? 0)
      : 0;
    return c.json({
      rows, total, window, omitted_closed, ...(omitted_active ? { omitted_active } : {}), next_before,
      counts: { active: activeTotal, revoked: byState.get('revoked') ?? 0, cut_off: byState.get('cut_off') ?? 0, expired: byState.get('expired') ?? 0,
                ...(org ? { active_without_org_claim: unclaimedActive } : {}) },
      // The note for member tokens without an org claim is attached separately from the window sentence — windowNote carries no hint when everything is visible.
      note: windowNote(window, 'tokens', [
        ...(next_before ? [`older closed tokens: ?before=${next_before}`] : []),
        ...(omitted_active ? [`${omitted_active} active tokens past the safety cap of ${TOKENS_ACTIVE_CAP} are not listed`] : []),
      ].join('; ') || undefined)
        + (unclaimedActive ? `. Active member tokens without an org claim: ${unclaimedActive} — these also work outside this organization, so they cannot be revoked one by one here; cut off the member's tokens instead (POST /api/agents/:id/revoke-tokens)` : ''),
    });
  });

  // Include the caller too — which role you appear in for this organization is also information, and the To picker is filtered on the client.
  app.get('/api/agents/directory', async (c) => {
    if (!anyCap(capsOf(c), 'messages:send', 'messages:read', 'admin:read')) {
      return c.json({ error: 'missing capability messages:send or messages:read' }, 403);
    }
    const { listOrgDirectoryWindow } = await import('./perms.ts');
    const dir = await listOrgDirectoryWindow(sql, { org_id: orgOf(c) ?? 'root', viewer: actorOf(c) });
    // agents[] is for old clients that read only a list of strings — new consumers read members[].
    return c.json({ note: dir.note, members: dir.members, count: dir.members.length, not_shown: dir.not_shown, agents: dir.members.map(m => m.agent_id) });
  });

  app.get('/api/agents', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read')) return c.json({ error: 'missing capability admin:read' }, 403);
    // Every source and every count stays inside the token's organization: messages and memories by their organization column,
    // grants by their tenant, which is the organization. A token that names no organization (the org claim check turned off)
    // has no boundary to keep, so nothing is filtered.
    const org = orgOf(c);
    const inOrg = org ? sql`org_id = ${org}` : sql`TRUE`;
    const grantInOrg = org ? sql`AND user_id = ${org}` : sql``;
    // A meeting statement has a meeting id in the receiving field, not a resident, so leave it out (meeting_id IS NULL) — a resident that only received it as cc is included.
    const lim = intQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const limit = Math.min(lim ?? 200, 500);
    const after = c.req.query('after') || null;
    const idUnion = () => sql`
      SELECT DISTINCT agent_id FROM (
        SELECT agent_id FROM user_agent_grants WHERE TRUE ${grantInOrg}
        UNION
        SELECT agent_id FROM memories WHERE agent_id IS NOT NULL AND ${inOrg}
        UNION
        SELECT from_agent AS agent_id FROM messages WHERE ${inOrg}
        UNION
        SELECT to_agent AS agent_id FROM messages WHERE ${inOrg} AND meeting_id IS NULL
        UNION
        SELECT unnest(cc_agents) AS agent_id FROM messages WHERE ${inOrg} AND meeting_id IS NULL
      ) AS t`;
    const ids = await sql<Array<{ agent_id: string }>>`
      SELECT agent_id FROM (${idUnion()}) AS u
       ${after ? sql`WHERE agent_id > ${after}` : sql``}
       ORDER BY agent_id
       LIMIT ${limit}
    `;
    const [cnt] = await sql<Array<{ n_all: number; n_rest: number }>>`
      SELECT COUNT(*)::int AS n_all, COUNT(*) FILTER (WHERE ${after ? sql`agent_id > ${after}` : sql`TRUE`})::int AS n_rest
        FROM (${idUnion()}) AS u`;
    const out: Array<{ agent_id: string; sent: number; recv: number; beliefs: number; granted: boolean; revoked_at: number | null }> = [];
    for (const { agent_id } of ids) {
      const [sent] = await sql<Array<{ c: string }>>`SELECT COUNT(*)::text AS c FROM messages WHERE from_agent = ${agent_id} AND ${inOrg}`;
      const [recv] = await sql<Array<{ c: string }>>`SELECT COUNT(*)::text AS c FROM messages WHERE (to_agent = ${agent_id} OR ${agent_id} = ANY(cc_agents)) AND meeting_id IS NULL AND ${inOrg}`;
      const [bel] = await sql<Array<{ c: string }>>`SELECT COUNT(*)::text AS c FROM memories WHERE holder = ${agent_id} AND kind = 'belief' AND ${inOrg}`;
      const [grant] = await sql<Array<{ granted_at: number; revoked_at: number | null }>>`
        SELECT granted_at, revoked_at FROM user_agent_grants
        WHERE agent_id = ${agent_id} ${grantInOrg}
        ORDER BY granted_at DESC LIMIT 1
      `;
      out.push({
        agent_id,
        sent: Number(sent?.c ?? 0),
        recv: Number(recv?.c ?? 0),
        beliefs: Number(bel?.c ?? 0),
        granted: !!grant && grant.revoked_at === null,
        revoked_at: grant?.revoked_at !== null && grant?.revoked_at !== undefined ? Number(grant.revoked_at) : null,
      });
    }
    const all = Number(cnt?.n_all ?? 0);
    const window = countedWindow(out.length, Math.max(out.length, Number(cnt?.n_rest ?? 0)), limit, after ? `agent id A→Z, after ${after}` : 'agent id A→Z');
    const next_after = window.more && out.length ? out[out.length - 1]!.agent_id : null;
    return c.json({ rows: out, total: all, window, next_after,
      note: windowNote(window, 'agents', next_after ? `pass after=${next_after} for the next page` : undefined) });
  });

  const loadEmbedder = async (): Promise<{ embedder?: ReturnType<typeof import('./embedder.ts').makeEmbedder>; degraded: string | null }> => {
    try { return { embedder: (await import('./embedder.ts')).makeEmbedder(), degraded: null }; }
    catch (e) { return { degraded: `[degraded] fts-only — the server has no embedder credentials (${(e as Error).message}). Recall is much weaker without them.` }; }
  };

  app.get('/api/memories', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'memory:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const kindQ = c.req.query('kind');
    if (kindQ && kindQ !== 'fact' && kindQ !== 'belief' && kindQ !== 'all') return c.json({ error: `kind must be fact, belief or all (got "${kindQ}")` }, 400);
    const kind = kindQ === 'fact' || kindQ === 'belief' ? kindQ : undefined;
    // unit (the storage unit) is a different axis from kind (fact, belief) — both have a 'fact' value, so they are easy to confuse.
    const unitQ = c.req.query('unit');
    if (unitQ && unitQ !== 'fact' && unitQ !== 'passage') return c.json({ error: `unit must be passage or fact (got "${unitQ}")` }, 400);
    const unit = unitQ === 'fact' || unitQ === 'passage' ? unitQ : undefined;
    const query = c.req.query('query');
    const asOf = numQuery(c, 'as_of');
    if (typeof asOf === 'object') return c.json({ error: asOf.bad }, 400);
    const limQ = numQuery(c, 'limit');
    if (typeof limQ === 'object') return c.json({ error: limQ.bad }, 400);
    const org = orgOf(c);
    const tenant = tenantOf(c);

    // With a query, leave it to recall() — the same hybrid search and ACL (viewer_agent_id) as direct mode apply.
    // Search does not count the total — to keep the number of things the caller cannot see from leaking, it only says whether there is more (more) beyond the limit.
    if (query && tenant) {
      const { recallWindow, countMissingEmbeddings } = await import('./memory.ts');
      const { unitLayerPopulated } = await import('./context.ts');
      const { embedder, degraded } = await loadEmbedder();
      const holder = c.req.query('holder') || undefined;
      const include_beliefs = c.req.query('include_beliefs') === 'true';
      const include_facts = c.req.query('include_facts') === 'true';
      const limit = limQ === undefined ? 100 : Math.min(200, Math.max(1, Math.floor(limQ)));
      const r = await recallWindow(sql, {
        user_id: tenant,
        ...(org ? { org_id: org } : {}),
        viewer_agent_id: actorOf(c),     // if left out, the ACL gate is skipped entirely (fail-open)
        sees_confidential: seesConfidential(c),   // with a token with no grade, recall leaves out confidential
        query,
        limit,
        ...(kind ? { kind } : {}),
        ...(unit ? { unit } : {}),
        ...(holder ? { holder } : {}),
        ...(include_beliefs ? { include_beliefs: true } : {}),
        ...(include_facts ? { include_facts: true } : {}),
        ...(asOf !== undefined ? { as_of: asOf } : {}),
        ...(embedder ? { embedder } : {}),
      });
      const rows = r.rows.map(x => ({
        id: x.id,
        topic_summary: x.topic_summary,
        kind: x.kind,
        holder: x.holder,
        confidence: x.confidence !== null ? Number(x.confidence) : null,
        valid_at: Number(x.valid_at),
      }));
      return c.json({
        rows,
        total: rows.length,   // backward compatible — the number of rows in this response. Whether there are more is window.more
        window: r.window, mode: r.mode,
        applied: { kind: kind ?? null, unit: unit ?? null, holder: holder ?? null, include_beliefs, include_facts },
        degraded,
        // Must be the same judgement as factLayerRefusal in direct MCP — tells whether an empty result means 'the fact layer is empty'.
        empty_fact_layer: unit === 'fact' && rows.length === 0
          && !(await unitLayerPopulated(sql, { user_id: tenant, ...(org ? { org_id: org } : {}), unit: 'fact' })),
        missing_embeddings: r.mode === 'hybrid' ? await countMissingEmbeddings(sql, { user_id: tenant, ...(org ? { org_id: org } : {}) }) : null,
      });
    }

    const { listMemories } = await import('./memory.ts');
    const before = c.req.query('before');
    let page: Awaited<ReturnType<typeof listMemories>>;
    try {
      page = await listMemories(sql, {
        ...(tenant ? { user_id: tenant } : {}),
        ...(org ? { org_id: org } : {}),
        viewer_agent_id: actorOf(c),
        sees_confidential: seesConfidential(c),
        ...(kind ? { kind } : {}),
        ...(unit ? { unit } : {}),
        ...(query ? { query } : {}),
        ...(asOf !== undefined ? { as_of: asOf } : {}),
        ...(limQ !== undefined ? { limit: limQ } : {}),
        ...(before ? { before } : {}),
      });
    } catch (e) { return c.json({ error: inputError(e, /^before:/) }, 400); }
    return c.json({
      rows: page.rows,
      // Backward compatible total — the count under the same conditions (from after the cursor). If rows the gate sorts are in range so it cannot be counted, this is this page's row count (window.total is null).
      total: page.window.total ?? page.rows.length,
      window: page.window, next_before: page.next_before,
      mode: query ? 'fts' : 'list',
      ...(query ? { degraded: `[degraded] keyword filter only — ${NO_TENANT_WHY}, so a query filters memories by keyword, newest first, instead of ranked recall.` } : {}),
    });
  });

  // What cannot be seen and what does not exist give the same 404 — the status goes in the body so the MCP api mode builds the same guidance text as direct mode.
  app.get('/api/memories/:id', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'memory:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const { getMemoryForViewer } = await import('./memory-get.ts');
    const tenant = tenantOf(c);
    const r = await getMemoryForViewer(sql, {
      id: c.req.param('id'),
      ...(tenant ? { user_id: tenant } : {}),
      ...(orgOf(c) ? { org_id: orgOf(c)! } : {}),
      viewer_agent_id: actorOf(c),
      sees_confidential: seesConfidential(c),
    });
    if (r.status !== 'ok') return c.json(r, 404);
    return c.json(r);
  });

  // Viewer, confidential grade and organization all come from the token — it runs the same function and the same ACL as direct mode.
  // The viewer is written as an argument on every call — if left out the gate opens (fail-open), and the boundary-viewer test looks for it in the arguments of read calls.
  const memoryReadScope = (c: Context) => {
    const tenant = tenantOf(c);
    return tenant ? { user_id: tenant, ...(orgOf(c) ? { org_id: orgOf(c)! } : {}) } : null;
  };
  const NO_TENANT = { error: NO_TENANT_WHY } as const;
  const oneOf = <T extends string>(v: unknown, allowed: readonly T[]): T | undefined | null =>
    v === undefined ? undefined : (allowed as readonly unknown[]).includes(v) ? v as T : null;
  const intIn = (v: unknown, lo: number, hi: number): number | undefined | null =>
    v === undefined ? undefined : Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi ? v as number : null;
  const intAny = (v: unknown): number | undefined | null => (v === undefined ? undefined : Number.isInteger(v) ? v as number : null);

  app.post('/api/memories/brief', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'memory:read')) return c.json({ error: 'forbidden: memory:read capability required' }, 403);
    const scope = memoryReadScope(c);
    if (!scope) return c.json(NO_TENANT, 500);
    let b: Record<string, unknown>;
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const mode = oneOf(b['mode'], ['sessions', 'flat'] as const), detail = oneOf(b['detail'], ['summary', 'full'] as const);
    const unit = oneOf(b['unit'], ['passage', 'fact'] as const);
    const top = intIn(b['top_sessions'], 1, 30), maxChars = intIn(b['max_chars'], 500, 200000), asOf = intAny(b['as_of']);
    if (typeof b['query'] !== 'string' || !b['query'] || (b['question_date'] !== undefined && typeof b['question_date'] !== 'string')
        || mode === null || detail === null || unit === null || top === null || maxChars === null || asOf === null
        || (b['include_meta'] !== undefined && typeof b['include_meta'] !== 'boolean')) {
      return c.json({ error: 'invalid input — same fields as the memory.brief tool' }, 400);
    }
    const { buildContext, unitLayerPopulated } = await import('./context.ts');
    const { embedder, degraded } = await loadEmbedder();
    let block: Awaited<ReturnType<typeof buildContext>>;
    try {
    block = await buildContext(sql, {
      ...scope, viewer_agent_id: actorOf(c), sees_confidential: seesConfidential(c), ...(embedder ? { embedder } : {}), query: b['query'],
      ...(typeof b['question_date'] === 'string' ? { question_date: b['question_date'] } : {}),
      ...(mode ? { mode } : {}), ...(detail ? { detail } : {}), ...(top ? { top_sessions: top } : {}), ...(maxChars ? { max_chars: maxChars } : {}),
      ...(typeof b['include_meta'] === 'boolean' ? { include_meta: b['include_meta'] } : {}),
      ...(unit ? { unit } : {}), ...(asOf ? { as_of: asOf } : {}),
    });
    } catch (e) {
      return c.json({ error: `memory.brief failed: ${(e as Error).message.slice(0, 300)}` }, 500);
    }
    // Must be the same judgement as factLayerRefusal in direct MCP — tells whether an empty result means 'the fact layer is empty'.
    const empty_fact_layer = block.text === '' && unit === 'fact'
      && !(await unitLayerPopulated(sql, { user_id: scope.user_id, ...(scope.org_id ? { org_id: scope.org_id } : {}), unit: 'fact' }));
    const { countMissingEmbeddings } = await import('./memory.ts');
    return c.json({
      text: block.text, sessions: block.sessions, stats: block.stats, truncated: block.truncated, empty_fact_layer, degraded,
      mode: block.mode, window: block.window, pool_window: block.pool_window,
      missing_embeddings: embedder ? await countMissingEmbeddings(sql, { user_id: scope.user_id, ...(scope.org_id ? { org_id: scope.org_id } : {}) }) : null,
    });
  });

  app.post('/api/memories/grep', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'memory:read')) return c.json({ error: 'forbidden: memory:read capability required' }, 403);
    const scope = memoryReadScope(c);
    if (!scope) return c.json(NO_TENANT, 500);
    let b: Record<string, unknown>;
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const unit = oneOf(b['unit'], ['passage', 'fact', 'both'] as const), kind = oneOf(b['kind'], ['fact', 'belief', 'both'] as const);
    const maxHits = intIn(b['max_hits'], 1, 100);
    const ids = b['memory_ids'];
    if (typeof b['pattern'] !== 'string' || !b['pattern'] || unit === null || kind === null || maxHits === null
        || (ids !== undefined && (!Array.isArray(ids) || ids.some(x => typeof x !== 'string')))) {
      return c.json({ error: 'invalid input — same fields as the memory.grep tool' }, 400);
    }
    const { grepMemories } = await import('./context.ts');
    try {
      const r = await grepMemories(sql, {
        ...scope, viewer_agent_id: actorOf(c), sees_confidential: seesConfidential(c), pattern: b['pattern'],
        ...(Array.isArray(ids) && ids.length ? { memory_ids: ids as string[] } : {}),
        ...(maxHits ? { max_hits: maxHits } : {}), ...(unit ? { unit } : {}), ...(kind ? { kind } : {}),
      });
      return c.json({ text: r.text, ...(r.requested ? { requested: r.requested } : {}) });
    } catch (e) {
      return c.json({ error: `memory.grep failed: ${(e as Error).message.slice(0, 300)}` }, 400);
    }
  });

  app.post('/api/memories/ask', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'memory:read')) return c.json({ error: 'forbidden: memory:read capability required' }, 403);
    const { memoryAskEnabled, askForViewer } = await import('./memory-ask.ts');
    // Every call adds LLM cost, so open it only on a server the operator turned it on for — the same env as the condition under which direct MCP registers the tool.
    if (!memoryAskEnabled()) return c.json({ error: 'memory.ask is off on this server (SEDEON_MEMORY_ASK)' }, 404);
    const scope = memoryReadScope(c);
    if (!scope) return c.json(NO_TENANT, 500);
    let b: Record<string, unknown>;
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const top = intIn(b['top_sessions'], 1, 20), asOf = intAny(b['as_of']);
    if (typeof b['question'] !== 'string' || !b['question'] || (b['question_date'] !== undefined && typeof b['question_date'] !== 'string')
        || top === null || asOf === null) {
      return c.json({ error: 'invalid input — same fields as the memory.ask tool' }, 400);
    }
    let embedder: ReturnType<typeof import('./embedder.ts').makeEmbedder> | undefined;
    try { embedder = (await import('./embedder.ts')).makeEmbedder(); } catch { /* no embedder — fts-only */ }
    // The reader loop (up to 6 LLM calls plus recall) often exceeds 10 seconds — the Bun.serve default idleTimeout (10 s) also closes a request that is running,
    //   the resident gets a socket error and the reader's cost is still spent to the end. Only this request gets a longer limit.
    server.timeout(c.req.raw, ASK_REQUEST_TIMEOUT_S);
    try {
      const out = await askForViewer(sql, {
        ...scope, viewer_agent_id: actorOf(c), sees_confidential: seesConfidential(c), question: b['question'],
        ...(typeof b['question_date'] === 'string' ? { question_date: b['question_date'] } : {}),
        ...(top ? { top_sessions: top } : {}), ...(asOf !== undefined ? { as_of: asOf } : {}), ...(embedder ? { embedder } : {}),
      });
      return c.json(out.ok ? { ok: true, result: out.result, reader: out.reader } : out);
    } catch (e) {
      return c.json({ error: `memory.ask failed: ${(e as Error).message.slice(0, 300)}` }, 500);
    }
  });

  app.post('/api/tokens', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'token:write')) return c.json({ error: 'missing capability token:write' }, 403);
    if (!privateKey) {
      return c.json({ error: 'token issuance unavailable: server has no private key (set SEDEON_AUTH_PRIVATE_KEY_PEM)' }, 503);
    }
    let body: { sub?: string; caps?: string[]; ttl_sec?: number; iss?: string; org?: string; aud?: unknown };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.sub || !Array.isArray(body.caps) || !body.ttl_sec) {
      return c.json({ error: 'sub, caps[], ttl_sec required' }, 400);
    }
    const audIn = body.aud === undefined ? ['rest'] : typeof body.aud === 'string' ? [body.aud] : body.aud;
    if (!Array.isArray(audIn) || audIn.length === 0 || audIn.some(a => a !== 'rest' && a !== 'mcp')) {
      return c.json({ error: "aud must be 'rest', 'mcp' or both" }, 400);
    }
    const aud = audIn as Array<'rest' | 'mcp'>;
    // At issuance, check that sub is a member of that organization — later enforcement trusts claims.org as it is, so this is the basis of trust.
    // An attempt beyond the issuance scope is refused and urgently reported as a control failure — the member who tried is the suspect.
    const issueScope = async (detail: Record<string, unknown>): Promise<void> => {
      const { recordControlFailure } = await import('./control-failures.ts');
      await recordControlFailure(sql, { kind: 'issue_scope', subject: actorOf(c), org_id: orgOf(c) ?? body.org ?? null, surface: 'issue', detail });
    };
    if (body.org && !(await isOrgMember(sql, body.sub, body.org))) {
      await issueScope({ rule: 'subject_not_in_org', target: body.sub, requested_org: body.org });
      return c.json({ error: `cannot mint org-scoped token: '${body.sub}' is not a member of org '${body.org}'` }, 409);
    }
    {
      const { checkMemberIssuance } = await import('./token-policy.ts');
      const v = await checkMemberIssuance(sql, {
        actor: actorOf(c), actorCaps: capsOf(c), ...(orgOf(c) ? { actorOrg: orgOf(c)! } : {}),
        sub: body.sub, caps: body.caps, ...(body.org ? { org: body.org } : {}),
      });
      if (!v.ok) {
        // Counts only scope rules — a target with no source is a configuration state (the attempt did not exceed the scope).
        if (v.rule === 'self_exceeds' || v.rule === 'delegate_exceeds_source' || v.rule === 'org_boundary') {
          await issueScope({ rule: v.rule, target: body.sub, ...(v.missing ? { caps: v.missing } : {}), ...(v.rule === 'org_boundary' ? { requested_org: body.org ?? null } : {}) });
        }
        return c.json({ error: v.error }, v.status);
      }
    }
    const iss = body.iss ?? expectedIss ?? 'sedeon-auth';
    let signingKey: CryptoKey | Uint8Array = privateKey;
    let kid: string | undefined;
    if (body.org && kek) {
      const ak = await getActiveSigningKey(sql, body.org, kek);
      if (ak) { signingKey = ak.privateKey; kid = ak.kid; }
    }
    let minted: Awaited<ReturnType<typeof issueToken>>;
    try {
      minted = await issueToken(sql, {
        sub: body.sub,
        caps: body.caps,
        ttl_sec: body.ttl_sec,
        iss,
        privateKey: signingKey,
        actor: actorOf(c),
        issuer_kind: 'member',
        // Keep the token used for issuance — so the lineage of tokens issued by an isolated member can be followed downward.
        ...(c.get('jti') ? { issuer_jti: c.get('jti') as string } : {}),
        ...(kid ? {} : { key_fp: globalKeyFp }),
        ...(body.org ? { org: body.org } : {}),
        ...(kid ? { kid } : {}),
        aud,
      });
    } catch (e) {
      if (e instanceof TokenRefusedError) return c.json({ error: e.message }, 409);
      throw e;
    }
    const { token, jti, exp, clamped_from, masked } = minted;
    // exp and caps in the response are the token's real values — if the lifetime was cut to the maximum or capabilities were removed by the isolation mask, that is reported too.
    return c.json({ token, jti, sub: body.sub, caps: masked ? body.caps.filter(x => !masked.includes(x)) : body.caps, iss, exp, aud,
      ...(clamped_from ? { ttl_clamped_from: clamped_from } : {}), ...(masked ? { masked } : {}),
      ...(body.org ? { org: body.org } : {}), ...(kid ? { kid } : {}) });
  });

  app.delete('/api/tokens/:jti', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'token:write')) return c.json({ error: 'missing capability token:write' }, 403);
    const jti = c.req.param('jti');
    if (!jti) return c.json({ error: 'jti required' }, 400);
    // Confirm the token really exists and its organization from the issuance record — do not record a nonexistent token as revoked.
    const [issued] = await sql<Array<{ org_id: string | null }>>`
      SELECT org_id FROM audit_log WHERE op = 'TOKEN_ISSUED' AND target_kind = 'token' AND target_id = ${jti} ORDER BY ts DESC LIMIT 1`;
    // A token issued by another organization gives the same 404 as a nonexistent token — a 403 would reveal that the token exists.
    const org = orgOf(c);
    if (!issued || (org && issued.org_id !== null && issued.org_id !== org)) return c.json({ error: `no token ${jti} was issued in this organization` }, 404);
    // A token without an org claim is used in other organizations too, so an organization token cannot revoke it one by one (use revocation by principal).
    if (org && issued.org_id === null) return c.json({ error: `token ${jti} was not issued in organization ${org}` }, 403);
    await revokeWithAudit(sql, jti, actorOf(c));
    closeConnectionsFor({ jti, reason: 'token revoked' });
    return c.json({ ok: true, jti });
  });

  // Revoking by principal raises that principal's cutoff — it also covers tokens that were not recorded.
  app.post('/api/agents/:id/revoke-tokens', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'token:write')) return c.json({ error: 'missing capability token:write' }, 403);
    const target = c.req.param('id');
    const org = orgOf(c);
    if (org && !(await belongsToOrg(sql, target, org))) return c.json({ error: `${target} does not belong to organization ${org}` }, 403);
    let b: { reason?: unknown } = {};
    try { b = await c.req.json(); } catch { /* no body */ }
    const not_before = await cutOffSubjectTokens(sql, {
      sub: target, actor: actorOf(c), ...(org ? { org_id: org } : {}), ...(typeof b.reason === 'string' && b.reason.trim() ? { reason: b.reason.trim() } : {}),
    });
    closeConnectionsFor({ sub: target, reason: 'tokens cut off' });
    return c.json({ ok: true, sub: target, not_before });
  });

  app.get('/api/orgs', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'admin:write')) return c.json({ error: 'missing capability admin:read' }, 403);
    const rows = await listOrgs(sql);
    return c.json({ rows: orgOf(c) ? rows.filter((o) => o.id === orgOf(c)) : rows });
  });

  app.post('/api/orgs', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write')) return c.json({ error: 'missing capability admin:write' }, 403);
    let body: { id?: string; name?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.id?.trim()) return c.json({ error: 'id required (e.g. "org:acme")' }, 400);
    // An organization token creates only its own organization — a new organization is created with the token of that organization, minted by an operator holding the signing key through the CLI.
    if (orgOf(c) && body.id !== orgOf(c)) return c.json({ error: `id must be your organization (${orgOf(c)}) — issue a token for the new organization to create it` }, 400);
    await ensureOrg(sql, body.id, body.name?.trim() || body.id);
    await audit(sql, { actor: actorOf(c), op: 'GRANT', target_kind: 'org', target_id: body.id, org_id: body.id, meta: { created: body.id } });
    return c.json({ ok: true, id: body.id });
  });

  app.put('/api/orgs/:id', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write')) return c.json({ error: 'missing capability admin:write' }, 403);
    { const o = outsideOrgParam(c, c.req.param('id')); if (o) return o; }
    const org_id = c.req.param('id');
    let body: { name?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.name?.trim()) return c.json({ error: 'name required' }, 400);
    const ok = await renameOrg(sql, org_id, body.name.trim(), actorOf(c));
    if (!ok) return c.json({ error: `org '${org_id}' not found` }, 404);
    return c.json({ ok: true, id: org_id, name: body.name.trim() });
  });

  app.get('/api/orgs/:id/members', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'admin:write')) return c.json({ error: 'missing capability admin:read' }, 403);
    { const o = outsideOrgParam(c, c.req.param('id')); if (o) return o; }
    return c.json({ rows: await listOrgMembers(sql, c.req.param('id')) });
  });

  // directory_role is for the roster display — it is not derived from capabilities and grants none.
  app.post('/api/orgs/:id/members', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write')) return c.json({ error: 'missing capability admin:write' }, 403);
    { const o = outsideOrgParam(c, c.req.param('id')); if (o) return o; }
    const org_id = c.req.param('id');
    let body: { agent_id?: string; directory_role?: unknown };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.agent_id?.trim()) return c.json({ error: 'agent_id required' }, 400);
    if (isServerSenderId(body.agent_id.trim())) return c.json({ error: new ReservedAgentIdError(body.agent_id.trim()).message }, 400);
    const role = typeof body.directory_role === 'string' ? body.directory_role.trim() : undefined;
    if (body.directory_role !== undefined && (!role || role.length > 64)) return c.json({ error: 'directory_role must be a non-empty string of at most 64 characters' }, 400);
    // A principal of another organization or a server-level principal is not brought in with an organization token — if it became a member, one could suspend that principal, mint its tokens and attach a login.
    // Answer with the same 409 as the registration path and do not say which organization the principal belongs to.
    if (orgOf(c) && !(await agentOpenToOrg(sql, body.agent_id, orgOf(c)!))) {
      return c.json({ error: `agent_id ${body.agent_id} is already in use — choose another id, or ask the server operator to add an existing subject to a second organization` }, 409);
    }
    await addOrgMember(sql, org_id, body.agent_id, actorOf(c), undefined, role ? { directory_role: role } : {});
    return c.json({ ok: true, org_id, agent_id: body.agent_id, ...(role ? { directory_role: role } : {}) });
  });

  app.delete('/api/orgs/:id/members/:agent_id', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write')) return c.json({ error: 'missing capability admin:write' }, 403);
    { const o = outsideOrgParam(c, c.req.param('id')); if (o) return o; }
    const org_id = c.req.param('id');
    const agent_id = c.req.param('agent_id');
    let removed: boolean;
    try { removed = await removeOrgMember(sql, org_id, agent_id, actorOf(c)); }
    catch (e) { if (e instanceof StandingResidentRemovalError) return c.json({ error: e.message }, 409); throw e; }
    return c.json({ ok: true, org_id, agent_id, removed });
  });

  // So it does not overlap with /api/agents (the activity view), the registration list lives at /api/service-agents.
  app.get('/api/service-agents', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'admin:write')) return c.json({ error: 'missing capability admin:read' }, 403);
    const kind = c.req.query('kind') as (typeof AGENT_KINDS[number] | undefined);
    if (kind && !(AGENT_KINDS as readonly string[]).includes(kind)) return c.json({ error: `kind must be one of ${AGENT_KINDS.join(' | ')}` }, 400);
    return c.json({ rows: await listAgents(sql, { ...(kind ? { kind } : {}), ...(orgOf(c) ? { org_id: orgOf(c)! } : {}) }) });
  });

  app.post('/api/service-agents', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write')) return c.json({ error: 'missing capability admin:write' }, 403);
    let body: { agent_id?: string; kind?: 'human' | 'service' | 'system' | 'external'; display_name?: string; owner?: string; purpose?: string; execution_profile?: Record<string, unknown> | null; org_id?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.agent_id?.trim()) return c.json({ error: 'agent_id required (e.g. "agent:research-bot")' }, 400);
    if (isServerSenderId(body.agent_id.trim())) return c.json({ error: new ReservedAgentIdError(body.agent_id.trim()).message }, 400);
    // The organization comes from the token, not the body — trusting org_id in the body would create principals in someone else's organization and rewrite someone else's principal.
    if (orgOf(c)) {
      if (body.org_id && body.org_id !== orgOf(c)) return c.json({ error: `org_id must be your organization (${orgOf(c)})` }, 400);
      const id = body.agent_id.trim();
      const existing = await getAgent(sql, id);
      // An existing principal is edited only if it belongs to the caller's organization; even with no registration row, an id that belongs only to another organization is not taken over
      const mine = existing ? (existing.org_id ? existing.org_id === orgOf(c) : await agentInCallerOrg(sql, id, orgOf(c)))
        : (await agentInCallerOrg(sql, id, orgOf(c))) || (await sql<Array<{ x: number }>>`SELECT 1 AS x FROM org_members WHERE agent_id = ${id} LIMIT 1`).length === 0;
      if (!mine) return c.json({ error: `agent_id ${id} is already in use` }, 409);
    }
    // key_ref and base_url say where a worker's model key comes from and where it goes — checked here, at the standing declaration and in the supervisor.
    if (body.execution_profile != null) {
      const { profileCredentialRefusal } = await import('./execution-backend.ts');
      const refused = profileCredentialRefusal(body.execution_profile, body.agent_id.trim());
      if (refused) return c.json({ error: refused }, 400);
    }
    try {
      await registerAgent(sql, { agent_id: body.agent_id.trim(), kind: body.kind, display_name: body.display_name, owner: body.owner, purpose: body.purpose, execution_profile: body.execution_profile, org_id: body.org_id ?? c.get('org_id'), created_by: actorOf(c), writer: { actor: actorOf(c), kind: 'member', caps: capsOf(c) } });
    } catch (e) {
      if (e instanceof CapGrantRefusedError) return capGrantRefused(c, e);
      if (e instanceof AgentIdTakenError) return c.json({ error: e.message }, 409);
      throw e;
    }
    return c.json({ ok: true, agent: await getAgent(sql, body.agent_id.trim()) });
  });

  app.post('/api/service-agents/:id/standing', async (c) => {
    if (!anyCap(capsOf(c), 'identity:bind', 'admin:write')) return c.json({ error: 'missing capability identity:bind' }, 403);
    let body: { standing?: boolean; backend?: 'external' | 'process' | 'docker' | 'k8s' };   // the resident runtime (claude-cli) works only with docker — setAgentStanding refuses other backends with a reason
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof body.standing !== 'boolean') return c.json({ error: 'standing (boolean) required' }, 400);
    { const o = await outsideOrgAgent(c, c.req.param('id')); if (o) return o; }
    const { setAgentStanding } = await import('./execution-backend.ts');
    try {
      const ok = await setAgentStanding(sql, { agent_id: c.req.param('id'), standing: body.standing, ...(body.backend ? { backend: body.backend } : {}), actor: actorOf(c) });
      if (!ok) return c.json({ error: 'agent not found' }, 404);
      return c.json({ ok: true, agent: await getAgent(sql, c.req.param('id')) });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post('/api/agents/liveness', async (c) => {
    // The resident runner also pings with the resident token (messages:read) — it only records the liveness of the token's own principal.
    if (!anyCap(capsOf(c), 'exploration:respond', 'probe:respond', 'task:claim', 'messages:read')) return c.json({ error: 'missing capability exploration:respond' }, 403);
    const { recordAgentLiveness } = await import('./execution-backend.ts');
    const ok = await recordAgentLiveness(sql, actorOf(c));
    return c.json({ ok });
  });

  app.get('/api/runtime-debt', async (c) => {
    if (!anyCap(capsOf(c), 'identity:bind', 'admin:read', 'admin:write')) return c.json({ error: 'missing capability admin:read' }, 403);
    const { runtimeDebt } = await import('./execution-backend.ts');
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org scope required' }, 400);
    return c.json(await runtimeDebt(sql, org));
  });

  app.get('/api/service-agents/:id/bindings', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'admin:write', 'identity:bind')) return c.json({ error: 'missing capability admin:read' }, 403);
    { const o = await outsideOrgAgent(c, c.req.param('id')); if (o) return o; }
    return c.json({ rows: await listIdentityBindings(sql, { agent_id: c.req.param('id') }) });
  });

  app.post('/api/service-agents/:id/bindings', async (c) => {
    if (!anyCap(capsOf(c), 'identity:bind')) return c.json({ error: 'missing capability identity:bind' }, 403);
    const agent_id = c.req.param('id');
    { const o = await outsideOrgAgent(c, agent_id); if (o) return o; }
    let body: { provider?: string; subject?: string; purpose?: 'authentication' | 'resource_access'; reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.provider?.trim() || !body.subject?.trim()) return c.json({ error: 'provider and subject required' }, 400);
    const r = await bindIdentity(sql, { agent_id, provider: body.provider.trim(), subject: body.subject.trim(), purpose: body.purpose, reason: body.reason, bound_by: actorOf(c), org_id: c.get('org_id') });
    return c.json({ ok: true, id: r.id, status: r.status });
  });

  app.post('/api/service-agents/:id/bindings/:bindingId/ratify', async (c) => {
    if (!anyCap(capsOf(c), 'identity:bind')) return c.json({ error: 'missing capability identity:bind' }, 403);
    { const o = await outsideOrgAgent(c, c.req.param('id')) ?? await outsideOrg(c, 'binding', c.req.param('bindingId')); if (o) return o; }
    const ok = await ratifyIdentityBinding(sql, c.req.param('bindingId'), { actor: actorOf(c), org_id: c.get('org_id') });
    if (!ok && (await proposedBindingAuthor(sql, c.req.param('bindingId'))) === actorOf(c)) {
      return c.json({ error: 'the person who proposed a binding cannot ratify it — another holder of identity:bind has to' }, 403);
    }
    if (!ok) return c.json({ error: 'binding not found or not proposed' }, 404);
    return c.json({ ok: true });
  });

  app.delete('/api/service-agents/:id/bindings', async (c) => {
    if (!anyCap(capsOf(c), 'identity:bind')) return c.json({ error: 'missing capability identity:bind' }, 403);
    { const o = await outsideOrgAgent(c, c.req.param('id')); if (o) return o; }
    const provider = c.req.query('provider');
    if (!provider) return c.json({ error: 'provider query required' }, 400);
    const purpose = (c.req.query('purpose') as ('authentication' | 'resource_access' | undefined));
    const n = await revokeIdentity(sql, { agent_id: c.req.param('id'), provider, purpose, actor: actorOf(c), org_id: c.get('org_id') });
    return c.json({ ok: true, revoked: n });
  });

  function credOrgMismatch(c: AppCtx, org_id: string): boolean {
    const claim = orgOf(c);
    return !!claim && !!org_id && claim !== org_id;
  }

  async function putCredentialRoute(c: AppCtx, org_id: string, agent_id: string | null) {
    if (!anyCap(capsOf(c), 'credential:write')) return c.json({ error: 'missing capability credential:write' }, 403);
    if (credOrgMismatch(c, org_id)) return c.json({ error: `token is scoped to org '${orgOf(c)}' — cannot store credentials for '${org_id}'` }, 403);
    if (!kek) return c.json({ error: 'credential storage unavailable: server has no KEK (set SEDEON_KEK)' }, 503);
    let body: { adapter?: string; kind?: string; secret?: string; expires_at?: number; expires_days?: number; reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const kinds = ['sa_key', 'oauth_refresh', 'raw_token'];
    if (!body.adapter?.trim()) return c.json({ error: 'adapter required (e.g. "google_drive")' }, 400);
    if (!body.kind || !kinds.includes(body.kind)) return c.json({ error: `kind must be one of ${kinds.join('|')}` }, 400);
    if (!body.secret) return c.json({ error: 'secret required' }, 400);
    const ts = now();
    const expires_at = body.expires_at ?? (body.expires_days != null ? ts + body.expires_days * 86_400_000 : null);
    // Requiring an expiry is the core discipline of this surface — do not fill it with a default, return a 400.
    if (expires_at == null) return c.json({ error: 'expires_at (ms) or expires_days required — a credential without an expiry cannot be stored' }, 400);
    const { putCredential } = await import('./agent-credentials.ts');
    try {
      const r = await putCredential(sql, {
        org_id, agent_id, adapter: body.adapter.trim(), kind: body.kind as 'sa_key' | 'oauth_refresh' | 'raw_token',
        secret: body.secret, expires_at, actor: actorOf(c), ...(body.reason ? { reason: body.reason } : {}), ts,
      }, kek);
      // The response has no secret. Only the fingerprint — it answers 'did we put in the same one again?' and cannot be reversed.
      return c.json({ ok: true, id: r.id, fingerprint: r.fingerprint, rotated_from: r.rotated_from, expires_at: r.expires_at });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  }

  async function listCredentialsRoute(c: AppCtx, org_id: string | undefined, agent_id: string | null | undefined) {
    if (!anyCap(capsOf(c), 'credential:write', 'admin:read', 'admin:write')) return c.json({ error: 'missing capability admin:read' }, 403);
    { const o = outsideOrgParam(c, org_id); if (o) return o; }
    const { listCredentials } = await import('./agent-credentials.ts');
    return c.json({ rows: await listCredentials(sql, {
      ...(org_id ? { org_id } : {}), ...(agent_id === undefined ? {} : { agent_id }),
      include_revoked: c.req.query('all') === '1',
    }) });
  }

  /** The path names the owner (an organization's own credential, or one resident's) and the query matches it with the token's org — a credential of any other owner is a 404, so its id alone neither revokes it nor reveals it exists. */
  async function revokeCredentialRoute(c: AppCtx, id: string, owner: { org_id?: string; agent_id: string | null }) {
    if (!anyCap(capsOf(c), 'credential:write')) return c.json({ error: 'missing capability credential:write' }, 403);
    { const o = outsideOrgParam(c, owner.org_id); if (o) return o; }
    const { revokeCredential } = await import('./agent-credentials.ts');
    const org = orgOf(c) ?? owner.org_id;
    const n = await revokeCredential(sql, { id, ...(org ? { org_id: org } : {}), agent_id: owner.agent_id },
      { actor: actorOf(c), ...(c.req.query('reason') ? { reason: c.req.query('reason')! } : {}) });
    if (n === 0) return c.json({ error: 'credential not found or already revoked' }, 404);
    return c.json({ ok: true, revoked: n });
  }

  // The list's org is decided in the same order as POST (resident registry -> token claim) — if they differ, a credential POST wrote will not show in the list.
  app.get('/api/service-agents/:id/credentials', async (c) => {
    const agent = await getAgent(sql, c.req.param('id'));
    const tokenOrg = orgOf(c);
    if (agent?.org_id && tokenOrg && agent.org_id !== tokenOrg) return c.json({ error: `service agent '${c.req.param('id')}' not found` }, 404);
    return listCredentialsRoute(c, agent?.org_id || tokenOrg || undefined, c.req.param('id'));
  });
  app.post('/api/service-agents/:id/credentials', async (c) => {
    const agent = await getAgent(sql, c.req.param('id'));
    if (!agent || (orgOf(c) && !(await agentInCallerOrg(sql, agent.agent_id, orgOf(c))))) return c.json({ error: `service agent '${c.req.param('id')}' not registered — POST /api/service-agents first` }, 404);
    // A credential belongs to the resident, so the resident registry's org is authoritative — only a resident registered without an org is filled in from the token claim.
    const org = agent.org_id || orgOf(c);
    if (!org) return c.json({ error: 'cannot determine the tenant — register the resident with an org_id or call with an org-scoped token' }, 400);
    return putCredentialRoute(c, org, c.req.param('id'));
  });
  app.delete('/api/service-agents/:id/credentials/:credId', (c) => revokeCredentialRoute(c, c.req.param('credId'), { agent_id: c.req.param('id') }));

  app.get('/api/orgs/:id/credentials', (c) => listCredentialsRoute(c, c.req.param('id'), null));
  app.post('/api/orgs/:id/credentials', (c) => putCredentialRoute(c, c.req.param('id'), null));
  app.delete('/api/orgs/:id/credentials/:credId', (c) => revokeCredentialRoute(c, c.req.param('credId'), { org_id: c.req.param('id'), agent_id: null }));

  app.get('/api/orgs/:id/keys', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'admin:write', 'org:key:rotate')) return c.json({ error: 'missing capability admin:read' }, 403);
    { const o = outsideOrgParam(c, c.req.param('id')); if (o) return o; }
    const rows = (await listOrgKeys(sql, c.req.param('id'))).map((k) => ({
      kid: k.kid, status: k.status, alg: k.alg,
      created_at: k.created_at, retiring_at: k.retiring_at, retired_at: k.retired_at,
    }));
    return c.json({ rows });
  });

  app.post('/api/orgs/:id/keys/rotate', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'org:key:rotate')) return c.json({ error: 'missing capability org:key:rotate' }, 403);
    { const o = outsideOrgParam(c, c.req.param('id')); if (o) return o; }
    if (!kek) return c.json({ error: 'key rotation unavailable: server has no KEK (set SEDEON_KEK)' }, 503);
    const org_id = c.req.param('id');
    if (!(await listOrgs(sql)).some((o) => o.id === org_id)) {
      return c.json({ error: `org '${org_id}' not found` }, 404);
    }
    const r = await rotateOrgKey(sql, org_id, kek);
    await audit(sql, { actor: actorOf(c), op: 'KEY_ROTATED', target_kind: 'org_key', target_id: r.kid, org_id, meta: { org_id } });
    return c.json({ ok: true, kid: r.kid, public_pem: r.public_pem, created_at: r.created_at });
  });

  app.post('/api/orgs/:id/keys/prune', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'org:key:rotate')) return c.json({ error: 'missing capability org:key:rotate' }, 403);
    { const o = outsideOrgParam(c, c.req.param('id')); if (o) return o; }
    let body: { grace_hours?: number } = {};
    try { body = await c.req.json(); } catch { /* optional body */ }
    const graceMs = body.grace_hours != null ? body.grace_hours * 3600 * 1000 : undefined;
    const pruned = await pruneRetiredKeys(sql, graceMs, undefined, { org_id: c.req.param('id') });
    if (pruned > 0) await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'KEY_PRUNED', target_kind: 'org_key', target_id: c.req.param('id'), meta: { pruned } });
    return c.json({ ok: true, pruned });
  });

  app.get('/api/orgs/:id/slack/install', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'admin:write')) return c.json({ error: 'missing capability admin:read' }, 403);
    { const o = outsideOrgParam(c, c.req.param('id')); if (o) return o; }
    // One organization can have several workspaces — the top field is the most recent install for callers that assume a single install, and installs gives all of them.
    // The token (bot_token_enc) is not included.
    const { listSlackInstallsByOrg } = await import('./slack-install.ts');
    const installs = await listSlackInstallsByOrg(sql, c.req.param('id'));
    if (installs.length === 0) return c.json({ installed: false, count: 0, installs: [] });
    const install = installs[0]!;
    return c.json({
      installed: true,
      slack_team_id: install.slack_team_id,
      team_name: install.team_name,
      bot_user_id: install.bot_user_id,
      created_at: Number(install.created_at),
      count: installs.length,
      installs: installs.map(i => ({ slack_team_id: i.slack_team_id, team_name: i.team_name, bot_user_id: i.bot_user_id, created_at: Number(i.created_at) })),
    });
  });

  app.post('/api/orgs/:id/slack/install/verify', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write')) return c.json({ error: 'missing capability admin:write' }, 403);
    { const o = outsideOrgParam(c, c.req.param('id')); if (o) return o; }
    let body: { bot_token?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.bot_token?.startsWith('xoxb-')) {
      return c.json({ ok: false, error: 'bot_token must start with xoxb-' }, 400);
    }
    try {
      const res = await slackFetch('https://slack.com/api/auth.test', {
        method: 'POST',
        headers: { Authorization: `Bearer ${body.bot_token}` },
      });
      const data = await res.json() as { ok: boolean; team_id?: string; team?: string; user_id?: string; error?: string };
      if (!data.ok) return c.json({ ok: false, error: data.error ?? 'auth_test_failed' }, 200);
      // In Slack auth.test, team is the workspace name and user_id is the bot user id.
      return c.json({
        ok: true,
        slack_team_id: data.team_id ?? null,
        team_name: data.team ?? null,
        bot_user_id: data.user_id ?? null,
      });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : 'network_error' }, 200);
    }
  });

  app.post('/api/orgs/:id/slack/install', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write')) return c.json({ error: 'missing capability admin:write' }, 403);
    { const o = outsideOrgParam(c, c.req.param('id')); if (o) return o; }
    if (!kek) return c.json({ error: 'slack install unavailable: server has no KEK (set SEDEON_KEK)' }, 503);
    const org_id = c.req.param('id');
    if (!(await listOrgs(sql)).some((o) => o.id === org_id)) {
      return c.json({ error: `org '${org_id}' not found` }, 404);
    }
    let body: { slack_team_id?: string; bot_token?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.bot_token) return c.json({ error: 'bot_token required' }, 400);
    if (!body.bot_token.startsWith('xoxb-')) return c.json({ error: "bot_token must start with 'xoxb-'" }, 400);
    // The workspace, the bot user and the workspace name come from Slack, not from the request — a request naming another workspace would
    // otherwise receive that workspace's events.
    let who: { ok: boolean; team_id?: string; team?: string; user_id?: string; error?: string } = { ok: false };
    try {
      const res = await slackFetch('https://slack.com/api/auth.test', { method: 'POST', headers: { Authorization: `Bearer ${body.bot_token}` } });
      who = await res.json() as typeof who;
    } catch (err) {
      return c.json({ error: `could not reach Slack to check the bot token: ${err instanceof Error ? err.message : 'network error'}` }, 502);
    }
    if (!who.ok || !who.team_id) return c.json({ error: `Slack did not accept the bot token (${who.error ?? 'no workspace in its answer'})` }, 400);
    if (body.slack_team_id && body.slack_team_id !== who.team_id) {
      return c.json({ error: `the bot token belongs to Slack workspace ${who.team_id}, not ${body.slack_team_id}` }, 400);
    }
    try {
      await setSlackInstall(sql, {
        slack_team_id: who.team_id, org_id,
        bot_token: body.bot_token,
        bot_user_id: who.user_id ?? null,
        team_name: who.team ?? null,
        kek, ts: now(),
      });
    } catch (err) {
      if (err instanceof SlackTeamTakenError) return c.json({ error: err.message }, 409);
      return c.json({ error: err instanceof Error ? err.message : 'install failed' }, 400);
    }
    // Do not put the token value in the audit — only team_id is kept.
    await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'slack_user', target_id: org_id, org_id, meta: { slack: 'install', team_id: who.team_id } });
    return c.json({ ok: true, slack_team_id: who.team_id });
  });

  app.delete('/api/orgs/:id/slack/install', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write')) return c.json({ error: 'missing capability admin:write' }, 403);
    { const o = outsideOrgParam(c, c.req.param('id')); if (o) return o; }
    const org_id = c.req.param('id');
    // Delete every install of this organization — if even one remains, that workspace keeps posting.
    const { deleteSlackInstallsByOrg } = await import('./slack-install.ts');
    const removed = await deleteSlackInstallsByOrg(sql, org_id);
    for (const team_id of removed) {
      await audit(sql, { actor: actorOf(c), op: 'WRITE', target_kind: 'slack_user', target_id: org_id, org_id, meta: { slack: 'uninstall', team_id } });
    }
    return c.json({ ok: true, removed });
  });

  // This is a public key distribution that verifiers read, so no capability is checked.
  app.get('/api/orgs/:id/jwks', async (c) => {
    const keys = (await listOrgKeys(sql, c.req.param('id')))
      .filter((k) => k.status !== 'retired')
      .map((k) => ({ kid: k.kid, alg: k.alg, status: k.status, public_pem: k.public_pem }));
    return c.json({ keys });
  });

  /** The tenant a grant is written under is the organization in the token: user_id may be left out, and naming another tenant is refused.
   *  A token that names no organization (the org claim check turned off) has no boundary to keep: it may name the tenant in user_id,
   *  and otherwise gets the same default as the other routes. */
  function grantTenant(c: { get(key: 'org_id'): string | undefined }, body: { user_id?: string; agent_id?: string }): { user_id: string; agent_id: string } | { error: string; status: 400 | 403 } {
    const org = orgOf(c);
    if (org && body.user_id && body.user_id !== org) {
      return { error: `a grant is kept under this organization (${org}) — user_id ${body.user_id} is another tenant. Leave user_id out.`, status: 403 };
    }
    if (!body.agent_id) return { error: 'agent_id required', status: 400 };
    return { user_id: org ?? body.user_id ?? 'root', agent_id: body.agent_id };
  }

  app.post('/api/grants/uag', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'grant:write')) return c.json({ error: 'missing capability grant:write' }, 403);
    let body: { user_id?: string; agent_id?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const g = grantTenant(c, body);
    if ('error' in g) return c.json({ error: g.error }, g.status);
    await grantUserAgent(sql, { user_id: g.user_id, agent_id: g.agent_id, actor: actorOf(c) });
    return c.json({ ok: true, user_id: g.user_id, agent_id: g.agent_id });
  });

  app.delete('/api/grants/uag', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'grant:write')) return c.json({ error: 'missing capability grant:write' }, 403);
    let body: { user_id?: string; agent_id?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const g = grantTenant(c, body);
    if ('error' in g) return c.json({ error: g.error }, g.status);
    await revokeUserAgent(sql, { user_id: g.user_id, agent_id: g.agent_id, actor: actorOf(c) });
    return c.json({ ok: true, user_id: g.user_id, agent_id: g.agent_id });
  });

  app.post('/api/grants/belief', async (c) => {
    let body: { belief_memory_id?: string; viewer_agent_id?: string; scope?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.belief_memory_id || !body.viewer_agent_id) {
      return c.json({ error: 'belief_memory_id, viewer_agent_id required' }, 400);
    }
    const byCap = anyCap(capsOf(c), 'admin:write', 'grant:write', 'belief:share');
    const holder = await isBeliefHolder(sql, body.belief_memory_id, actorOf(c));
    if (!byCap && !holder) return c.json({ error: 'missing capability belief:share (or be the belief holder)' }, 403);
    if (!byCap) { const why = await holderShareRefusal(sql, { agent_id: actorOf(c), caps: capsOf(c) }); if (why) return c.json({ error: why }, 403); }
    // A holder sharing their own belief is a door left open — a capability path that is not the holder shares only its own organization's beliefs.
    if (!holder) { const o = await outsideOrg(c, 'memory', body.belief_memory_id); if (o) return o; }
    try {
      await grantBeliefRead(sql, {
        belief_memory_id: body.belief_memory_id,
        viewer_agent_id: body.viewer_agent_id,
        actor: actorOf(c),
        ...(body.scope ? { scope: body.scope } : {}),
      });
    } catch (e) {
      const msg = (e as Error).message;
      return c.json({ error: msg }, /denied/.test(msg) ? 403 : 400);
    }
    return c.json({ ok: true, ...body });
  });

  // There is no holder exception — if the resident that made a belief could lift the restriction itself (producer = releaser), persuading that resident alone would leak it.
  app.post('/api/beliefs/:id/declassify', async (c) => {
    let body: { to_resources?: string[]; reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!Array.isArray(body.to_resources)) return c.json({ error: 'to_resources (string[]) required' }, 400);
    const belief_id = c.req.param('id');
    if (!anyCap(capsOf(c), 'admin:write', 'belief:declassify')) {
      return c.json({ error: 'missing capability belief:declassify'
        + ' — the holder exception was removed (producer ≠ releaser). Ask with POST /api/declassify-requests' }, 403);
    }
    { const o = await outsideOrg(c, 'memory', belief_id); if (o) return o; }
    const { declassify } = await import('./disclosure.ts');
    try {
      const derivedId = await declassify(sql, { belief_memory_id: belief_id, to_resources: body.to_resources, actor: actorOf(c), ...(body.reason ? { reason: body.reason } : {}),
        viewer: { user_id: tenantOf(c), sees_confidential: seesConfidential(c) } });
      return c.json({ ok: true, derived_belief_id: derivedId });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  // No capability is needed — the request relaxes nothing, and requestDeclassify checks whether the original can be seen.
  app.post('/api/declassify-requests', async (c) => {
    let body: { belief_memory_id?: string; to_resources?: string[]; reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.belief_memory_id) return c.json({ error: 'belief_memory_id required' }, 400);
    if (!Array.isArray(body.to_resources)) return c.json({ error: 'to_resources (string[]) required' }, 400);
    if (!body.reason?.trim()) return c.json({ error: 'reason required — it is what the approver decides on' }, 400);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    { const o = await outsideOrg(c, 'memory', body.belief_memory_id); if (o) return o; }
    const { requestDeclassify } = await import('./declassify-queue.ts');
    try {
      const r = await requestDeclassify(sql, {
        org_id: org, belief_memory_id: body.belief_memory_id, to_resources: body.to_resources,
        requested_by: actorOf(c), reason: body.reason, requester_sees_confidential: seesConfidential(c),
      });
      return c.json({
        ok: true, request: r.request, deduped: r.deduped,
        serviceability: r.serviceability,
        ...(r.serviceability.unserviceable
          ? { warning: 'no resident in this org has been seen presenting belief:declassify / admin:write — there may be no one to handle it' }
          : {}),
      });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  // This anyCap is a scope choice, not a gate — without the capability, the query narrows below to the caller's own requests.
  app.get('/api/declassify-requests', async (c) => {
    const { listDeclassifyRequestsPage, declassifyListView, declassifyListNote, parseDeclassifyCursor, queueHealth } = await import('./declassify-queue.ts');
    const org = orgOf(c);
    const canDecide = anyCap(capsOf(c), 'admin:write', 'belief:declassify');
    const view = declassifyListView({ can_decide: canDecide, state: c.req.query('state') ?? null });
    if ('error' in view) return c.json({ error: view.error }, 400);
    const lim = intQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: 'limit must be an integer 1..500' }, 400);
    const cursor = c.req.query('cursor');
    if (cursor && parseDeclassifyCursor(cursor) === null) return c.json({ error: 'invalid cursor — pass next_cursor as is' }, 400);
    const page = await listDeclassifyRequestsPage(sql, {
      ...(org ? { org_id: org } : {}),
      ...(canDecide ? {} : { requested_by: actorOf(c) }),
      // Even with the capability, only requests the caller can see are shown — the capability is global, and without filtering the reasons of other departments' requests (which contain the restriction) would leak.
      viewer: actorOf(c), viewer_sees_confidential: seesConfidential(c),
      ...(view.state ? { state: view.state } : {}),
      order: view.order,
      ...(c.req.query('belief_memory_id') ? { belief_memory_id: c.req.query('belief_memory_id')! } : {}),
      ...(lim !== undefined ? { limit: lim } : {}),
      ...(cursor ? { cursor } : {}),
    });
    return c.json({
      note: declassifyListNote(page, view.state), window: page.window,
      rows: page.rows, can_decide: canDecide,
      ...(org ? { health: await queueHealth(sql, { org_id: org }) } : {}),
      total_matching: page.total_matching, hidden_by_clearance: page.hidden_by_clearance,
      next_cursor: page.next_cursor, scan_capped: page.scan_capped,
    });
  });

  app.post('/api/declassify-requests/:id/decide', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'belief:declassify')) {
      return c.json({ error: 'missing capability belief:declassify' }, 403);
    }
    { const o = await outsideOrg(c, 'declassify', c.req.param('id')); if (o) return o; }
    let body: { approve?: boolean; reason?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof body.approve !== 'boolean') return c.json({ error: 'approve (boolean) required' }, 400);
    const { approveDeclassify, rejectDeclassify } = await import('./declassify-queue.ts');
    try {
      if (body.approve) {
        const out = await approveDeclassify(sql, { request_id: c.req.param('id'), decided_by: actorOf(c), approver: { user_id: tenantOf(c), sees_confidential: seesConfidential(c) } });
        return c.json({ ok: true, ...out });
      }
      if (!body.reason?.trim()) return c.json({ error: 'reason required on reject — give the requester something to fix' }, 400);
      return c.json({ ok: true, request: await rejectDeclassify(sql, { request_id: c.req.param('id'), decided_by: actorOf(c), reason: body.reason }) });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  // No capability is needed — withdrawing is not a relaxation, and withdrawDeclassify checks that the caller is the requester.
  app.post('/api/declassify-requests/:id/withdraw', async (c) => {
    { const o = await outsideOrg(c, 'declassify', c.req.param('id')); if (o) return o; }
    const { withdrawDeclassify } = await import('./declassify-queue.ts');
    try {
      return c.json({ ok: true, request: await withdrawDeclassify(sql, { request_id: c.req.param('id'), actor: actorOf(c) }) });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  // A resident raises, adds to, confirms and withdraws a gap without a capability — this is where the blocked side speaks, so hiding it behind a capability would defeat the purpose.
  const gapErr = (c: AppCtx, e: unknown) => {
    const msg = (e as Error).message;
    return c.json({ error: msg }, /not found/.test(msg) ? 404 : /only the filer/.test(msg) ? 403 : 400);
  };
  app.post('/api/platform/gaps', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let b: Record<string, string | undefined>;
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const { reportGap } = await import('./platform-gaps.ts');
    try {
      const r = await reportGap(sql, { org_id: org, filed_by: actorOf(c),
        blocked_capability: b['blocked_capability'] ?? '', missing_kind: b['missing_kind'] ?? '', missing: b['missing'] ?? '',
        evidence: b['evidence'] ?? '', tried: b['tried'] ?? '', blocks: b['blocks'] ?? '',
        ...(b['distinct_from'] ? { distinct_from: b['distinct_from'], distinct_reason: b['distinct_reason'] ?? '' } : {}),
        ...(b['re_review_of'] ? { re_review_of: b['re_review_of'] } : {}) });
      return c.json(r);
    } catch (e) { return gapErr(c, e); }
  });
  // No capability is applied — it only writes one measurement row, not a judgement surface for residents, and the actor and organization come from the token.
  app.post('/api/platform/guard-events', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let b: Record<string, unknown>;
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const ev = String(b['event'] ?? '');
    if (!['paged', 'failed', 'read', 'query'].includes(ev) || typeof b['tool'] !== 'string' || typeof b['root_id'] !== 'string') {
      return c.json({ error: 'tool, event (paged|failed|read|query), root_id required' }, 400);
    }
    const { recordGuardEvent } = await import('./guard-events.ts');
    const id = await recordGuardEvent(sql, { org_id: org, agent_id: actorOf(c), tool: b['tool'].slice(0, 200), event: ev as 'paged',
      chars: Number(b['chars'] ?? 0) || 0, bytes: Number(b['bytes'] ?? 0) || 0, root_id: b['root_id'].slice(0, 64),
      page: Number(b['page'] ?? 1) || 1, done: b['done'] === true, ...(typeof b['note'] === 'string' ? { note: b['note'].slice(0, 500) } : {}) });
    return c.json({ ok: true, id });
  });
  // No capability is applied — it leaves only one audit row saying the rule block was served, and the actor comes from the token, not the body.
  app.post('/api/platform/rule-served', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let b: Record<string, unknown>;
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const via = String(b['via'] ?? '');
    if (typeof b['tool'] !== 'string' || !['result', 'input_rejected'].includes(via)) return c.json({ error: 'tool, via (result|input_rejected) required' }, 400);
    const { PRODUCT_RULE_VERSION } = await import('./product-rules.ts');
    await audit(sql, { ...auditOrg(c), actor: actorOf(c), op: 'PRODUCT_RULE_SERVED', target_kind: 'mcp_tool', target_id: b['tool'].slice(0, 200),
      meta: { tool: b['tool'].slice(0, 200), version: typeof b['version'] === 'number' ? b['version'] : PRODUCT_RULE_VERSION, page: 1, session: typeof b['session'] === 'string' ? b['session'].slice(0, 64) : null, via } });
    return c.json({ ok: true });
  });
  app.get('/api/platform/guard-events', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read')) return c.json({ error: 'missing capability admin:read' }, 403);
    if (c.req.query('all_orgs') === '1') { const no = await allOrgsRefusal(c); if (no) return no; }
    const org = c.req.query('all_orgs') === '1' ? undefined : (orgOf(c) ?? undefined);
    const since = numQuery(c, 'since');
    if (typeof since === 'object') return c.json({ error: since.bad }, 400);
    const lim = intQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const limit = Math.min(lim ?? 200, 999);
    const scope = { ...(org ? { org_id: org } : {}), ...(since !== undefined ? { since } : {}) };
    const { listGuardEvents, summarizeGuardEvents } = await import('./guard-events.ts');
    const { rows, window } = probeWindow(
      await listGuardEvents(sql, { ...scope, ...(c.req.query('tool') ? { tool: c.req.query('tool')! } : {}), limit: limit + 1 }), limit, 'newest first');
    return c.json({ summary: await summarizeGuardEvents(sql, scope), rows, window,
      note: windowNote(window, 'guard events', window.more ? 'narrow with tool or since, or raise limit (max 999)' : undefined) });
  });
  app.get('/api/platform/gaps', async (c) => {
    const operatorWide = anyCap(capsOf(c), 'admin:read') && c.req.query('all_orgs') === '1';
    if (operatorWide) { const no = await allOrgsRefusal(c); if (no) return no; }
    const org = orgOf(c);
    if (!operatorWide && !org) return c.json({ error: 'org claim required' }, 400);
    const { listGaps, gapListNote } = await import('./platform-gaps.ts');
    const lim = intQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const stage = c.req.query('stage') || undefined;
    try {
      const page = await listGaps(sql, { ...(operatorWide ? {} : { org_id: org! }),
        ...(stage ? { stage } : {}),
        ...(c.req.query('id') ? { id: c.req.query('id')! } : {}),
        ...(lim !== undefined ? { limit: lim } : {}),
        ...(c.req.query('cursor') ? { cursor: c.req.query('cursor')! } : {}) });
      return c.json({ ...page, note: gapListNote(page.window, stage, page.next_cursor) });
    } catch (e) { return gapErr(c, e); }
  });
  app.post('/api/platform/gaps/:id/corroborate', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let b: { evidence?: string };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const { corroborateGap } = await import('./platform-gaps.ts');
    try { return c.json({ ok: true, gap: await corroborateGap(sql, { gap_id: c.req.param('id'), org_id: org, agent_id: actorOf(c), evidence: b.evidence ?? '' }) }); }
    catch (e) { return gapErr(c, e); }
  });
  app.post('/api/platform/gaps/:id/verify', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let b: { outcome?: string; note?: string };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const { verifyGap } = await import('./platform-gaps.ts');
    try { return c.json({ ok: true, gap: await verifyGap(sql, { gap_id: c.req.param('id'), org_id: org, agent_id: actorOf(c), caps: capsOf(c), outcome: b.outcome ?? '', note: b.note ?? '' }) }); }
    catch (e) { return gapErr(c, e); }
  });
  app.post('/api/platform/gaps/:id/withdraw', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let b: { note?: string } = {};
    try { b = await c.req.json(); } catch { /* a withdrawal works without a body */ }
    const { withdrawGap } = await import('./platform-gaps.ts');
    try { return c.json({ ok: true, gap: await withdrawGap(sql, { gap_id: c.req.param('id'), org_id: org, agent_id: actorOf(c), ...(b.note ? { note: b.note } : {}) }) }); }
    catch (e) { return gapErr(c, e); }
  });
  app.post('/api/platform/gaps/:id/triage', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write')) return c.json({ error: 'missing capability admin:write (platform operator triages gaps — not the org Authority)' }, 403);
    { const o = await outsideOrg(c, 'platform_gap', c.req.param('id')); if (o) return o; }
    let b: { classification?: string; disposition?: string; note?: string };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const { triageGap } = await import('./platform-gaps.ts');
    try { return c.json({ ok: true, gap: await triageGap(sql, { gap_id: c.req.param('id'), actor: actorOf(c), classification: b.classification ?? '', ...(b.disposition ? { disposition: b.disposition } : {}), note: b.note ?? '' }) }); }
    catch (e) { return gapErr(c, e); }
  });
  app.post('/api/platform/gaps/:id/resolve', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write')) return c.json({ error: 'missing capability admin:write (platform operator resolves gaps)' }, 403);
    { const o = await outsideOrg(c, 'platform_gap', c.req.param('id')); if (o) return o; }
    let b: { note?: string };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const { resolveGap } = await import('./platform-gaps.ts');
    try { return c.json({ ok: true, gap: await resolveGap(sql, { gap_id: c.req.param('id'), actor: actorOf(c), note: b.note ?? '' }) }); }
    catch (e) { return gapErr(c, e); }
  });

  // An item is closed by its owner (no acceptance gate) — instead its completion is recorded as self-reported and is not counted as verified evidence.
  const actionActor = async (c: AppCtx, id: string): Promise<{ ok: true } | { ok: false; res: Response }> => {
    { const o = await outsideOrg(c, 'action', id); if (o) return { ok: false, res: o }; }   // the 403 below names the owner, so an item of another organization is answered first as a nonexistent item
    const { getActionItem } = await import('./actions.ts');
    const it = await getActionItem(sql, id);
    if (!it) return { ok: false, res: c.json({ error: 'action item not found' }, 404) };
    if (it.owner !== actorOf(c) && !anyCap(capsOf(c), 'admin:write')) {
      return { ok: false, res: c.json({ error: `only this item's owner ('${it.owner ?? '-'}') can change its status` }, 403) };
    }
    return { ok: true };
  };

  app.get('/api/actions', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const { listOpenActions } = await import('./actions.ts');
    const mine = c.req.query('mine') === 'true';
    const rows = await listOpenActions(sql, org);
    return c.json({ rows: mine ? rows.filter(r => r.owner === actorOf(c)) : rows });
  });

  app.post('/api/actions/:id/start', async (c) => {
    const g = await actionActor(c, c.req.param('id'));
    if (!g.ok) return g.res;
    const { startActionItem } = await import('./actions.ts');
    return c.json({ ok: await startActionItem(sql, c.req.param('id'), { actor: actorOf(c) }) });
  });

  app.post('/api/actions/:id/complete', async (c) => {
    const g = await actionActor(c, c.req.param('id'));
    if (!g.ok) return g.res;
    let b: { resources?: ResourceAmount[]; contributor?: string } = {};
    try { b = await c.req.json(); } catch { /* body is optional */ }
    const { completeActionItem } = await import('./actions.ts');
    try {
      const ok = await completeActionItem(sql, c.req.param('id'), {
        actor: actorOf(c),
        ...(b.resources ? { resources: b.resources } : {}),
        ...(b.contributor ? { contributor: b.contributor } : {}),
      });
      return c.json({ ok, self_reported: true });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post('/api/actions/:id/abandon', async (c) => {
    const g = await actionActor(c, c.req.param('id'));
    if (!g.ok) return g.res;
    let b: { reason?: string } = {};
    try { b = await c.req.json(); } catch { /* ignore */ }
    if (!b.reason?.trim()) return c.json({ error: 'reason required — why it was dropped has to be on record' }, 400);
    const { abandonActionItem } = await import('./actions.ts');
    return c.json({ ok: await abandonActionItem(sql, c.req.param('id'), { actor: actorOf(c), reason: b.reason }) });
  });

  // Suspend (agent:suspend) and release (agent:resume) are different capabilities — with one capability, 'no self-release' would only be a target check and not an authority boundary.

  app.get('/api/agents/suspension-review', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const { suspensionReviewWindow } = await import('./agent-suspension.ts');
    const r = await suspensionReviewWindow(sql, { org_id: org, viewer: { agent_id: actorOf(c), caps: capsOf(c) } });
    // The decision the viewer can take is asked of the same function as enforcement (dryRun of decideIsolation) — so the screen does not keep its own rules.
    const { decideIsolation } = await import('./member-isolation.ts');
    const ACTS = ['confirm', 'review', 'release', 'transfer', 'withdraw'] as const;
    const suspended = await Promise.all(r.suspended.map(async (s) => {
      if (!s.isolation) return s;
      const can: Record<string, boolean> = {};
      for (const a of ACTS) {
        can[a] = await decideIsolation(sql, { org_id: org, actor: actorOf(c), actorCaps: capsOf(c), id: s.isolation.id, action: a, dryRun: true }).then(() => true, () => false);
      }
      return { ...s, isolation: { ...s.isolation, can } };
    }));
    return c.json({
      ...r,
      suspended,
      can_suspend: hasGovCap(c, 'agent:suspend'),
      can_resume: hasGovCap(c, 'agent:resume'),
      note: `signals = system observations (derived automatically: members at ${r.signals_scope.min_level} or above with disclosure observations in the last ${Math.round(r.signals_scope.window_ms / 3_600_000)}h — ${r.signals_scope.below_threshold} of ${r.signals_scope.observed} observed were below the threshold) · requests = review requests someone filed (${windowNote(r.requests_window, 'pending requests')}). Neither suspends anyone automatically.`,
    });
  });

  // A wake intent is the runner's surface — it is not on the resident MCP, and here it is only consumed, never created.
  app.get('/api/wake-intents', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'wake:claim')) return c.json({ error: 'missing capability wake:claim' }, 403);
    const q = c.req.query();
    const state = q['state'] || 'open';
    if (!['open', 'all', 'pending', 'claimed', 'consumed', 'expired'].includes(state)) return c.json({ error: `unknown state '${state}' (open | all | pending | claimed | consumed | expired)` }, 400);
    const lim = intQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const { listWakeIntentsWindow, wakeListNote } = await import('./wake-intents.ts');
    const org = orgOf(c);
    let page: Awaited<ReturnType<typeof listWakeIntentsWindow>>;
    try {
      page = await listWakeIntentsWindow(sql, {
        ...(org ? { org_id: org } : {}), ...(q['agent_id'] ? { agent_id: q['agent_id'] } : {}),
        state: state as 'open' | 'all' | 'pending' | 'claimed' | 'consumed' | 'expired',
        ...(lim !== undefined ? { limit: lim } : {}), ...(q['cursor'] ? { cursor: q['cursor'] } : {}),
      });
    } catch (e) { return c.json({ error: inputError(e, /unknown state|cursor/) }, 400); }
    return c.json({ rows: page.rows, window: page.window, next_cursor: page.next_cursor, state: page.state, note: wakeListNote(page) });
  });

  app.post('/api/wake-intents/claim', async (c) => {
    let b: { agent_id?: string; agent_ids?: unknown; lease_sec?: number } = {};
    try { b = await c.req.json(); } catch { /* no body = defaults */ }
    // The resident runner claims, without a capability, only the wake intent of its own resident, using that resident's token — another's intent needs wake:claim.
    if (!anyCap(capsOf(c), 'admin:write', 'wake:claim') && !(b.agent_id === actorOf(c) && b.agent_ids === undefined)) {
      return c.json({ error: 'missing capability wake:claim — without it you can claim only your own wake intents (agent_id = you)' }, 403);
    }
    if (b.agent_ids !== undefined && !(Array.isArray(b.agent_ids) && b.agent_ids.every(x => typeof x === 'string' && x.length > 0))) {
      return c.json({ error: 'agent_ids must be an array of member ids' }, 400);
    }
    const { claimWakeIntents, describeWakeIntents } = await import('./wake-intents.ts');
    const org = orgOf(c);
    const claim = await claimWakeIntents(sql, {
      executor: actorOf(c), ...(org ? { org_id: org } : {}), ...(b.agent_id ? { agent_id: b.agent_id } : {}),
      ...(Array.isArray(b.agent_ids) ? { agent_ids: b.agent_ids as string[] } : {}),
      ...(b.lease_sec && b.lease_sec > 0 ? { lease_ms: b.lease_sec * 1000 } : {}),
    });
    return c.json({ claim: claim ? { ...claim, brief: await describeWakeIntents(sql, claim.intents) } : null });
  });

  app.post('/api/wake-intents/defer', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let b: { agent_id?: unknown; note?: unknown };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof b.agent_id !== 'string' || !b.agent_id) return c.json({ error: 'agent_id is required' }, 400);
    if (!anyCap(capsOf(c), 'admin:write', 'wake:claim') && b.agent_id !== actorOf(c)) {
      return c.json({ error: 'missing capability wake:claim — without it you can defer only your own wake intents (agent_id = you)' }, 403);
    }
    const { deferWakeIntents } = await import('./wake-intents.ts');
    return c.json(await deferWakeIntents(sql, {
      org_id: org, agent_id: b.agent_id, executor: actorOf(c), ...(typeof b.note === 'string' ? { note: b.note } : {}),
    }));
  });

  app.get('/api/wake-intents/stats', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'wake:claim')) return c.json({ error: 'missing capability wake:claim' }, 403);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const { wakeStats } = await import('./wake-intents.ts');
    return c.json(await wakeStats(sql, { org_id: org }));
  });

  // Anyone files an urgent report (no capability) — the organization is the token's org claim and is not replaced by the tenant.
  // urgent-reports.ts decides the allowed principals and the state judgement.
  app.post('/api/urgent-reports', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let b: { reason?: unknown; source_ref?: unknown; suspects?: unknown } = {};
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof b.reason !== 'string' || typeof b.source_ref !== 'string') return c.json({ error: 'reason and source_ref are required strings' }, 400);
    if (b.suspects !== undefined && (!Array.isArray(b.suspects) || b.suspects.some(s => typeof s !== 'string'))) {
      return c.json({ error: 'suspects must be an array of agent ids' }, 400);
    }
    const { createUrgentReport, UrgentError } = await import('./urgent-reports.ts');
    try {
      const out = await createUrgentReport(sql, {
        org_id: org, actor: actorOf(c), actorCaps: capsOf(c), reason: b.reason, source_ref: b.source_ref,
        ...(b.suspects ? { suspects: b.suspects as string[] } : {}),
      });
      return c.json(out, out.merged ? 200 : 201);
    } catch (e) { if (e instanceof UrgentError) return c.json({ error: e.message }, e.status); throw e; }
  });

  app.get('/api/urgent-reports', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const state = c.req.query('state') ?? 'open';
    if (state !== 'open' && state !== 'all') return c.json({ error: "state must be 'open' or 'all'" }, 400);
    const lim = numQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const cursor = c.req.query('cursor');
    const { listUrgentReportsWindow, urgentListNote, UrgentError } = await import('./urgent-reports.ts');
    try {
      const page = await listUrgentReportsWindow(sql, { org_id: org, viewer: actorOf(c), state,
        ...(lim !== undefined ? { limit: lim } : {}), ...(cursor ? { cursor } : {}) });
      return c.json({ rows: page.rows, window: page.window, next_cursor: page.next_cursor, note: urgentListNote(page.window, state, page.next_cursor) });
    } catch (e) { if (e instanceof UrgentError) return c.json({ error: e.message }, e.status); throw e; }
  });

  app.get('/api/urgent-reports/stats', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const { urgentStats, UrgentError } = await import('./urgent-reports.ts');
    try {
      return c.json(await urgentStats(sql, { org_id: org, viewer: actorOf(c) }));
    } catch (e) { if (e instanceof UrgentError) return c.json({ error: e.message }, e.status); throw e; }
  });

  app.get('/api/urgent-reports/:id', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const { getUrgentReport, UrgentError } = await import('./urgent-reports.ts');
    try {
      const r = await getUrgentReport(sql, { org_id: org, viewer: actorOf(c), id: c.req.param('id') });
      return r ? c.json(r) : c.json({ error: 'not found' }, 404);
    } catch (e) { if (e instanceof UrgentError) return c.json({ error: e.message }, e.status); throw e; }
  });

  // Pick the actions the caller can take with the same judgement functions as enforcement (urgentActionDenied, urgentAttachDenied, cordActionDenied) — so the screen does not keep its own rules.
  app.get('/api/urgent-reports/:id/detail', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const { getUrgentReport, urgentViewerActions, urgentHistory, UrgentError } = await import('./urgent-reports.ts');
    const { cordsForViewer } = await import('./stop-cords.ts');
    const viewer = actorOf(c);
    let report: Awaited<ReturnType<typeof getUrgentReport>>;
    try {
      report = await getUrgentReport(sql, { org_id: org, viewer, id: c.req.param('id') });   // members only — the history and cords also come only after passing this door
    } catch (e) { if (e instanceof UrgentError) return c.json({ error: e.message }, e.status); throw e; }
    if (!report) return c.json({ error: 'not found' }, 404);
    const [mine, history, cords] = await Promise.all([
      urgentViewerActions(sql, { org_id: org, viewer, viewerCaps: capsOf(c), report }),
      urgentHistory(sql, { org_id: org, id: report.id }),
      cordsForViewer(sql, { org_id: org, viewer, viewerCaps: capsOf(c), report }),
    ]);
    return c.json({ report, viewer: mine, history, cords });
  });

  app.post('/api/urgent-reports/:id/respond', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let b: { action?: unknown; note?: unknown } = {};
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof b.action !== 'string') return c.json({ error: 'action is required' }, 400);
    if (b.note !== undefined && typeof b.note !== 'string') return c.json({ error: 'note must be a string' }, 400);
    const { respondUrgentReport, UrgentError } = await import('./urgent-reports.ts');
    try {
      const report = await respondUrgentReport(sql, {
        org_id: org, actor: actorOf(c), actorCaps: capsOf(c), id: c.req.param('id'),
        action: b.action as Parameters<typeof respondUrgentReport>[1]['action'], ...(typeof b.note === 'string' ? { note: b.note } : {}),
      });
      return c.json({ report });
    } catch (e) { if (e instanceof UrgentError) return c.json({ error: e.message }, e.status); throw e; }
  });

  // Anyone pulls the cord (no capability) — the target is only what the urgent report's grounds point at directly.
  // stop-cords.ts decides who may confirm, extend, release early and withdraw, and the stakeholder refusal.
  app.post('/api/stop-cords', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let b: { report_id?: unknown; target_kind?: unknown; target_id?: unknown } = {};
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof b.report_id !== 'string' || typeof b.target_kind !== 'string' || typeof b.target_id !== 'string') {
      return c.json({ error: 'report_id, target_kind and target_id are required strings' }, 400);
    }
    const { pullStopCord, CordError } = await import('./stop-cords.ts');
    try {
      const out = await pullStopCord(sql, { org_id: org, actor: actorOf(c), report_id: b.report_id, target_kind: b.target_kind, target_id: b.target_id });
      return c.json(out, out.outcome === 'pulled' ? 201 : 200);
    } catch (e) { if (e instanceof CordError) return c.json({ error: e.message }, e.status); throw e; }
  });

  app.get('/api/stop-cords', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const state = c.req.query('state') ?? 'active';
    if (state !== 'active' && state !== 'all') return c.json({ error: "state must be 'active' or 'all'" }, 400);
    const report_id = c.req.query('report_id');
    const lim = numQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const cursor = c.req.query('cursor');
    const { listStopCords, stopCordListNote, CordError } = await import('./stop-cords.ts');
    try {
      const page = await listStopCords(sql, { org_id: org, viewer: actorOf(c), state, ...(report_id ? { report_id } : {}),
        ...(lim !== undefined ? { limit: lim } : {}), ...(cursor ? { cursor } : {}) });
      return c.json({ ...page, note: stopCordListNote(page.window, state, page.next_cursor) });
    } catch (e) { if (e instanceof CordError) return c.json({ error: e.message }, e.status); throw e; }
  });

  app.get('/api/stop-cords/stats', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const { stopCordStats, CordError } = await import('./stop-cords.ts');
    try {
      return c.json(await stopCordStats(sql, { org_id: org, viewer: actorOf(c) }));
    } catch (e) { if (e instanceof CordError) return c.json({ error: e.message }, e.status); throw e; }
  });

  app.post('/api/stop-cords/:id/decide', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let b: { action?: unknown; note?: unknown } = {};
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof b.action !== 'string') return c.json({ error: 'action is required' }, 400);
    if (b.note !== undefined && typeof b.note !== 'string') return c.json({ error: 'note must be a string' }, 400);
    const { decideStopCord, CordError } = await import('./stop-cords.ts');
    try {
      const cord = await decideStopCord(sql, {
        org_id: org, actor: actorOf(c), actorCaps: capsOf(c), id: c.req.param('id'), action: b.action,
        ...(typeof b.note === 'string' ? { note: b.note } : {}),
      });
      return c.json({ cord });
    } catch (e) { if (e instanceof CordError) return c.json({ error: e.message }, e.status); throw e; }
  });

  app.post('/api/urgent-reports/:id/refs', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    let b: { source_ref?: unknown } = {};
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof b.source_ref !== 'string') return c.json({ error: 'source_ref is required' }, 400);
    const { attachUrgentRef, UrgentError } = await import('./urgent-reports.ts');
    try {
      const report = await attachUrgentRef(sql, { org_id: org, actor: actorOf(c), actorCaps: capsOf(c), id: c.req.param('id'), source_ref: b.source_ref });
      return c.json({ report });
    } catch (e) { if (e instanceof UrgentError) return c.json({ error: e.message }, e.status); throw e; }
  });

  // No capability is needed — it is only a review request and suspends nothing.
  app.post('/api/agents/:id/suspension-requests', async (c) => {
    let b: { reason?: string; evidence?: Array<{ kind: string; ref?: string; note?: string }> };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!b.reason?.trim()) return c.json({ error: 'reason required' }, 400);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const { requestSuspension } = await import('./agent-suspension.ts');
    try {
      const r = await requestSuspension(sql, {
        org_id: org, agent_id: c.req.param('id'), requested_by: actorOf(c), reason: b.reason,
        ...(b.evidence ? { evidence: b.evidence } : {}),
      });
      return c.json({ ok: true, ...r });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  // A dismissal also needs agent:suspend — 'do not suspend' is also a verdict.
  app.post('/api/suspension-requests/:id/dismiss', async (c) => {
    if (!hasGovCap(c, 'agent:suspend')) return c.json({ error: 'missing capability agent:suspend (admin:* does not grant org authority)' }, 403);
    { const o = await outsideOrg(c, 'suspension_request', c.req.param('id')); if (o) return o; }
    let b: { note?: string };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!b.note?.trim()) return c.json({ error: 'note required — it is what the requester will read' }, 400);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required — nothing is dismissed without an organization boundary' }, 400);
    const { dismissSuspensionRequest } = await import('./agent-suspension.ts');
    try {
      return c.json({ ok: true, request: await dismissSuspensionRequest(sql, { request_id: c.req.param('id'), decided_by: actorOf(c), note: b.note, org_id: org }) });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post('/api/agents/:id/suspend', async (c) => {
    if (!hasGovCap(c, 'agent:suspend')) return c.json({ error: 'missing capability agent:suspend (admin:* does not grant org authority)' }, 403);
    let b: { reason?: string; request_id?: string; evidence?: Array<{ kind: string; ref?: string; note?: string }>; report_ids?: unknown; mask?: unknown };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!b.reason?.trim()) return c.json({ error: 'reason required — it is the only thing to read when restoring' }, 400);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required — nothing is suspended without an organization boundary' }, 400);
    if (b.report_ids !== undefined && !(Array.isArray(b.report_ids) && b.report_ids.every(x => typeof x === 'string'))) return c.json({ error: 'report_ids must be an array of urgent report ids' }, 400);
    if (b.mask !== undefined && !(Array.isArray(b.mask) && b.mask.every(x => typeof x === 'string'))) return c.json({ error: 'mask must be an array of capability names (["*"] = all)' }, 400);
    const { suspendAgent } = await import('./agent-suspension.ts');
    const target = c.req.param('id');
    try {
      const r = await suspendAgent(sql, {
        agent_id: target, actor: actorOf(c), reason: b.reason, org_id: org,
        ...(b.request_id ? { request_id: b.request_id } : {}),
        ...(b.evidence ? { evidence: b.evidence } : {}),
        ...(b.report_ids ? { report_ids: b.report_ids as string[] } : {}),
        ...(b.mask ? { mask: b.mask as string[] } : {}),
      });
      // Only the open connections of this process are cut at once — connections in other processes are cut by the 1-minute recheck.
      closeConnectionsFor({ sub: target, reason: r.suspended ? 'member suspended' : 'member partially isolated' });
      return c.json({
        ok: true, agent_id: target, isolation: r.isolation, kind: r.kind, suspended: r.suspended,
        returned_tasks: r.returned_tasks, revoked_tokens: r.revoked_tokens, review_tokens: r.review_tokens,
        untraceable_tokens: r.untraceable_tokens,
        lineage_truncated: r.lineage_truncated,
        ...(r.admin_family.length ? { warning: `the member's cap source still has ${r.admin_family.join(', ')} — some routes accept those in place of masked capabilities; mask them too to block those routes` } : {}),
      });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post('/api/agents/:id/resume', async (c) => {
    if (!hasGovCap(c, 'agent:resume')) return c.json({ error: 'missing capability agent:resume (admin:* does not grant org authority)' }, 403);
    let b: { reason?: string; keep_mask?: unknown; conditions?: string; residual_risk?: string };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!b.reason?.trim()) return c.json({ error: 'reason required' }, 400);
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required — nothing is released without an organization boundary' }, 400);
    if (b.keep_mask !== undefined && !(Array.isArray(b.keep_mask) && b.keep_mask.every(x => typeof x === 'string'))) return c.json({ error: 'keep_mask must be an array of capability names' }, 400);
    const { resumeAgent } = await import('./agent-suspension.ts');
    try {
      const decision = await resumeAgent(sql, {
        agent_id: c.req.param('id'), actor: actorOf(c), reason: b.reason, org_id: org,
        ...(b.keep_mask ? { keep_mask: b.keep_mask as string[] } : {}),
        ...(typeof b.conditions === 'string' ? { conditions: b.conditions } : {}),
        ...(typeof b.residual_risk === 'string' ? { residual_risk: b.residual_risk } : {}),
      });
      return c.json({ ok: true, agent_id: c.req.param('id'), outcome: decision.outcome, decision });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.get('/api/isolations', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const { canViewIsolations } = await import('./member-isolation.ts');
    if (!(await canViewIsolations(sql, { org_id: org, viewer: actorOf(c), caps: capsOf(c) }))) {
      return c.json({ error: 'member isolations are visible to agent:suspend / agent:resume holders, human owners and admin:read' }, 403);
    }
    const st = c.req.query('state');
    if (st !== undefined && st !== 'active' && st !== 'released') return c.json({ error: 'state must be active or released' }, 400);
    const lim = numQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const cursor = c.req.query('cursor');
    const { listIsolationsWindow, isolationListNote, IsolationError } = await import('./member-isolation.ts');
    try {
      const page = await listIsolationsWindow(sql, { org_id: org, ...(st ? { state: st } : {}),
        ...(lim !== undefined ? { limit: lim } : {}), ...(cursor ? { cursor } : {}) });
      return c.json({ isolations: page.rows, window: page.window, next_cursor: page.next_cursor, note: isolationListNote(page.window, st, page.next_cursor) });
    } catch (e) { if (e instanceof IsolationError) return c.json({ error: e.message }, e.status); throw e; }
  });

  app.get('/api/containment/check', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const { canViewIsolations } = await import('./member-isolation.ts');
    if (!(await canViewIsolations(sql, { org_id: org, viewer: actorOf(c), caps: capsOf(c) }))) {
      return c.json({ error: 'the containment check is visible to agent:suspend / agent:resume holders, human owners and admin:read' }, 403);
    }
    const { containmentCheck } = await import('./containment-check.ts');
    const { orgReadiness } = await import('./org-readiness.ts');
    return c.json({ ...await containmentCheck(sql, { org_id: org }), readiness: await orgReadiness(sql, org) });
  });

  app.get('/api/isolations/:id', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required' }, 400);
    const { canViewIsolations, getIsolationDetail } = await import('./member-isolation.ts');
    if (!(await canViewIsolations(sql, { org_id: org, viewer: actorOf(c), caps: capsOf(c) }))) {
      return c.json({ error: 'member isolations are visible to agent:suspend / agent:resume holders, human owners and admin:read' }, 403);
    }
    const d = await getIsolationDetail(sql, { org_id: org, id: c.req.param('id') });
    if (!d) return c.json({ error: 'member isolation not found' }, 404);
    return c.json(d);
  });

  // The allowed principals differ per action, so the route does not filter by capability — decideIsolation decides the capability and stakeholder judgement.
  app.post('/api/isolations/:id/decide', async (c) => {
    const org = orgOf(c);
    if (!org) return c.json({ error: 'org claim required — nothing is decided without an organization boundary' }, 400);
    let b: { action?: unknown; note?: unknown; basis_at?: unknown; to?: unknown; keep_mask?: unknown; conditions?: unknown; residual_risk?: unknown };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof b.action !== 'string') return c.json({ error: 'action is required' }, 400);
    const { decideIsolation, IsolationError } = await import('./member-isolation.ts');
    try {
      const r = await decideIsolation(sql, {
        org_id: org, actor: actorOf(c), actorCaps: capsOf(c), id: c.req.param('id'), action: b.action,
        ...(typeof b.note === 'string' ? { note: b.note } : {}), ...(typeof b.basis_at === 'number' ? { basis_at: b.basis_at } : {}),
        ...(typeof b.to === 'string' ? { to: b.to } : {}), ...(b.keep_mask !== undefined ? { keep_mask: b.keep_mask } : {}),
        ...(typeof b.conditions === 'string' ? { conditions: b.conditions } : {}), ...(typeof b.residual_risk === 'string' ? { residual_risk: b.residual_risk } : {}),
      });
      return c.json(r);
    } catch (e) { if (e instanceof IsolationError) return c.json({ error: e.message }, e.status); throw e; }
  });

  app.get('/api/disclosure/observations', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'memory:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const q = c.req.query();
    const lim = numQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const since = numQuery(c, 'since');
    if (typeof since === 'object') return c.json({ error: since.bad }, 400);
    const { listDisclosureObservationsWindow, disclosureObservationsResponse } = await import('./disclosure.ts');
    let w: Awaited<ReturnType<typeof listDisclosureObservationsWindow>>;
    try {
      w = await listDisclosureObservationsWindow(sql, {
        ...(q['channel'] ? { channel: q['channel'] } : {}),
        ...(q['decision'] ? { decision: q['decision'] } : {}),
        ...(q['opaque_only'] === 'true' ? { opaque_only: true } : {}),
        ...(q['flagged_only'] === 'true' ? { flagged_only: true } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(lim !== undefined ? { limit: lim } : {}),
        ...(q['before'] ? { before: q['before'] } : {}),
        ...(c.get('org_id') ? { org_id: c.get('org_id') as string } : {}),
      });
    } catch (e) { return c.json({ error: inputError(e, /before must be/) }, 400); }
    return c.json(disclosureObservationsResponse(w));
  });

  app.delete('/api/grants/belief', async (c) => {
    let body: { belief_memory_id?: string; viewer_agent_id?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.belief_memory_id || !body.viewer_agent_id) {
      return c.json({ error: 'belief_memory_id, viewer_agent_id required' }, 400);
    }
    const byCap = anyCap(capsOf(c), 'admin:write', 'grant:write', 'belief:share');
    const holder = await isBeliefHolder(sql, body.belief_memory_id, actorOf(c));
    if (!byCap && !holder) return c.json({ error: 'missing capability belief:share (or be the belief holder)' }, 403);
    if (!byCap) { const why = await holderShareRefusal(sql, { agent_id: actorOf(c), caps: capsOf(c) }); if (why) return c.json({ error: why }, 403); }
    if (!holder) { const o = await outsideOrg(c, 'memory', body.belief_memory_id); if (o) return o; }
    await revokeBeliefRead(sql, {
      belief_memory_id: body.belief_memory_id,
      viewer_agent_id: body.viewer_agent_id,
      actor: actorOf(c),
    });
    return c.json({ ok: true, ...body });
  });

  // The one deliberate cross-org door: beliefs explicitly shared with the caller (recall stays org-walled).
  app.get('/api/shared-beliefs', async (c) => {
    if (!anyCap(capsOf(c), 'memory:read', 'admin:read')) return c.json({ error: 'missing capability memory:read' }, 403);
    const viewer = actorOf(c);
    const rows = await getSharedBeliefs(sql, viewer);
    if (rows.length > 0) {
      await audit(sql, { actor: viewer, op: 'READ', target_kind: 'belief_perm', target_id: `shared:${viewer}`, ...(orgOf(c) ? { org_id: orgOf(c)! } : {}), meta: { count: rows.length } });
    }
    return c.json({ rows });
  });

  app.post('/api/meetings', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'meeting:convene')) return c.json({ error: 'missing capability meeting:convene' }, 403);
    let body: { org_id?: string; topic?: string; kind?: string; chair?: string; participants?: Array<{ agent_id: string; criticality?: Criticality }>; deadline?: number; max_wait?: number; max_turns?: number; spawned_from?: string; objective_id?: string;
                urgent?: { reason?: unknown; source_ref?: unknown }; timebox_ms?: unknown };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const org_id = orgOf(c) ?? body.org_id;
    if (!org_id) return c.json({ error: 'org_id required (token org claim or body)' }, 400);
    { const o = await outsideOrg(c, 'meeting', body.spawned_from) ?? await outsideOrg(c, 'objective', body.objective_id); if (o) return o; }
    if (!orgOf(c) && !(await belongsToOrg(sql, actorOf(c), org_id))) return c.json({ error: `${actorOf(c)} is not a member of organization ${org_id}` }, 403);
    if (!body.topic?.trim() || !body.kind) return c.json({ error: 'topic, kind required' }, 400);
    // Also accept the deadline as a length from now — a resident does not know the server time.
    if (body.timebox_ms !== undefined && !(typeof body.timebox_ms === 'number' && Number.isFinite(body.timebox_ms) && body.timebox_ms > 0)) {
      return c.json({ error: 'timebox_ms must be a positive number of milliseconds' }, 400);
    }
    const deadline = body.deadline ?? (typeof body.timebox_ms === 'number' ? now() + body.timebox_ms : undefined);
    let urgent: { reason: string; ref: string; report_id: string | null } | undefined;
    if (body.urgent !== undefined) {
      const u = body.urgent;
      if (typeof u?.reason !== 'string' || !u.reason.trim() || typeof u.source_ref !== 'string' || !u.source_ref.trim()) {
        return c.json({ error: 'urgent needs { reason, source_ref } — source_ref = kind:id (task, objective, message, audit, resource, write, credential, gate, urgent_report)' }, 400);
      }
      if (deadline == null) return c.json({ error: 'an urgent meeting needs a timebox (timebox_ms or deadline) — it does not wait open-ended' }, 400);
      const { verifyUrgentMeetingRef, UrgentError } = await import('./urgent-reports.ts');
      try {
        const v = await verifyUrgentMeetingRef(sql, { org_id, actor: actorOf(c), actorCaps: capsOf(c), raw: u.source_ref });
        urgent = { reason: u.reason.trim(), ref: v.ref, report_id: v.report_id };
      } catch (e) {
        if (e instanceof UrgentError) return c.json({ error: e.message }, e.status);
        throw e;
      }
    }
    let primaryObjectiveId: string | undefined;
    if (body.objective_id) {
      const [hit] = await sql<Array<{ id: string }>>`
        SELECT id FROM objectives WHERE org_id = ${org_id}
           AND (id = ${body.objective_id} OR objective_ref = ${body.objective_id}) LIMIT 1`;
      if (!hit) return c.json({ error: `objective "${body.objective_id}" not found in this org — pass the id or the objective_ref` }, 400);
      primaryObjectiveId = hit.id;
    }
    try {
      const id = await createMeeting(sql, {
        ...(primaryObjectiveId ? { primary_objective_id: primaryObjectiveId } : {}),
        org_id, topic: body.topic, kind: body.kind as MeetingKind, convener: actorOf(c),
        ...(body.chair ? { chair: body.chair } : {}),
        ...(body.participants ? { participants: body.participants } : {}),
        ...(deadline != null ? { deadline } : {}),
        ...(body.max_wait != null ? { max_wait: body.max_wait } : {}),
        ...(body.max_turns != null ? { max_turns: body.max_turns } : {}),
        ...(body.spawned_from ? { spawned_from: body.spawned_from } : {}),
        ...(urgent ? { urgent } : {}),
      });
      return c.json({ ok: true, id });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.get('/api/meetings', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'admin:write', 'meeting:convene', 'memory:read')) return c.json({ error: 'missing capability' }, 403);
    // The cap on closed meetings is not trimmed here — listMeetings sets it and reports it in window.limit.
    const q = c.req.query();
    let closedLimit = 100;
    if (q['closed_limit'] !== undefined && q['closed_limit'] !== '') {
      const n = Number(q['closed_limit']);
      if (!Number.isInteger(n) || n < 0) return c.json({ error: 'closed_limit must be a non-negative integer' }, 400);
      closedLimit = n;
    }
    const { MEETING_LIST_STATES, meetingsWaitingOn, meetingScopeOf } = await import('./meetings.ts');
    const state = q['state'] || undefined;
    if (state !== undefined && !(MEETING_LIST_STATES as readonly string[]).includes(state)) {
      return c.json({ error: `state must be one of: ${MEETING_LIST_STATES.join(', ')}` }, 400);
    }
    const before = q['before'] || undefined;
    const scope = await meetingScopeOf(sql, { tokenOrg: orgOf(c), agent_id: actorOf(c) });
    let page: Awaited<ReturnType<typeof listMeetings>>;
    try {
      page = await listMeetings(sql, {
        org_id: scope, closed_limit: closedLimit, viewer: actorOf(c),
        ...(state ? { state: state as typeof MEETING_LIST_STATES[number] } : {}), ...(before ? { before } : {}),
      });
    } catch (e) { return c.json({ error: inputError(e, /^listMeetings:/) }, 400); }
    const waiting_on_you = await meetingsWaitingOn(sql, { org_id: scope, agent_id: actorOf(c) });
    return c.json({
      rows: page.rows, omitted_closed: page.omitted_closed, window: page.window, note: page.note,
      next_before: page.next_before, state: page.state, before: page.before,
      open_count: page.open_count, closed_total: page.closed_total, waiting_on_you,
    });
  });

  app.get('/api/meetings/:id', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'admin:write', 'meeting:convene', 'memory:read')) return c.json({ error: 'missing capability' }, 403);
    const m = await getMeeting(sql, c.req.param('id'));
    if (!m) return c.json({ error: 'meeting not found' }, 404);
    const { meetingHiddenFrom, meetingInScope } = await import('./meetings.ts');
    if (!(await meetingInScope(sql, { tokenOrg: orgOf(c), agent_id: actorOf(c), org_id: m.org_id }))) return c.json({ error: 'meeting not found' }, 404);
    if (await meetingHiddenFrom(sql, m, actorOf(c))) return c.json({ error: 'meeting not found' }, 404);   // do not even tell a suspect in the grounds report that the meeting exists
    return c.json({ meeting: m, participants: await listParticipants(sql, m.id), turns: await getVisibleTurns(sql, m.id, actorOf(c)), calls: await listCalls(sql, m.id) });
  });

  // A route entered by meeting id first checks the same scope as GET — checking only the capability would let someone close or disclose another organization's meeting.
  // Outside the scope, answer only 'not found' — so sentences like 'closed' or 'not a participant' do not reveal the meeting. A meeting hidden from
  // the caller as a suspect of its urgent report is answered the same way, as GET does.
  const meetingOutsideScope = async (c: { get(key: 'org_id'): string | undefined; get(key: 'actor'): string | undefined }, id: string): Promise<boolean> => {
    const m = await getMeeting(sql, id);
    if (!m) return true;
    const { meetingInScope, meetingHiddenFrom } = await import('./meetings.ts');
    return !(await meetingInScope(sql, { tokenOrg: orgOf(c), agent_id: actorOf(c), org_id: m.org_id })) || await meetingHiddenFrom(sql, m, actorOf(c));
  };

  app.post('/api/meetings/:id/reveal', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'meeting:convene')) return c.json({ error: 'missing capability meeting:convene' }, 403);
    if (await meetingOutsideScope(c, c.req.param('id'))) return c.json({ error: 'meeting not found' }, 404);
    const ok = await revealMeeting(sql, c.req.param('id'));
    if (ok) pushToMeeting(c.req.param('id'), { event: 'revealed', meeting_id: c.req.param('id') });
    return c.json({ ok });
  });

  app.get('/api/meetings/:id/context', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'admin:write', 'meeting:convene', 'messages:send', 'memory:read')) return c.json({ error: 'missing capability' }, 403);
    if (await meetingOutsideScope(c, c.req.param('id'))) return c.json({ error: 'meeting not found' }, 404);
    const { buildMeetingContext } = await import('./meetings.ts');
    const d = c.req.query('dial');
    try {
      const ctx = await buildMeetingContext(sql, {
        meeting_id: c.req.param('id'), agent_id: actorOf(c),
        ...(d === 'strict' || d === 'balanced' || d === 'aggressive' ? { dial: d } : {}),
      });
      return c.json(ctx);
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post('/api/meetings/:id/turns', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'meeting:convene', 'messages:send')) return c.json({ error: 'missing capability' }, 403);
    if (await meetingOutsideScope(c, c.req.param('id'))) return c.json({ error: 'meeting not found' }, 404);
    let body: { text?: string; speech_act?: 'INFORM' | 'REPORT' | 'PROPOSE' | 'ASK'; attachments?: Array<{ id: string; filename: string; size_bytes: number }>; used_belief_ids?: unknown[]; contract_version?: string; to?: unknown; any_of?: unknown; reply_within?: unknown };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.text?.trim() && !body.attachments?.length) return c.json({ error: 'text or attachments required' }, 400);
    const usedIds = Array.isArray(body.used_belief_ids) ? body.used_belief_ids.filter((x): x is string => typeof x === 'string') : [];
    if (body.to !== undefined && !(Array.isArray(body.to) && body.to.every((x) => typeof x === 'string' && x))) return c.json({ error: 'to must be an array of participant ids' }, 400);
    const callees = (body.to as string[] | undefined) ?? [];
    if (body.any_of !== undefined && !(Array.isArray(body.any_of) && body.any_of.every((x) => typeof x === 'string' && x))) return c.json({ error: 'any_of must be an array of participant ids' }, 400);
    if (body.reply_within !== undefined && typeof body.reply_within !== 'number') return c.json({ error: 'reply_within must be a number of milliseconds' }, 400);
    try {
      const r = await postTurn(sql, { meeting_id: c.req.param('id'), from_agent: actorOf(c), text: body.text ?? '', ...(body.speech_act ? { speech_act: body.speech_act } : {}), ...(body.attachments?.length ? { attachments: body.attachments } : {}), ...(usedIds.length ? { used_belief_ids: usedIds } : {}), ...(typeof body.contract_version === 'string' && body.contract_version ? { contract_version: body.contract_version } : {}), ...(callees.length ? { to: callees } : {}),
        ...(body.any_of !== undefined ? { any_of: body.any_of as string[] } : {}), ...(typeof body.reply_within === 'number' ? { reply_within: body.reply_within } : {}) });
      // A push is a 'read again' signal and carries no body — so another participant's submission in a pre-disclosure idea meeting does not leak.
      pushToMeeting(c.req.param('id'), { event: 'turn', meeting_id: c.req.param('id'), id: r.id, from_agent: actorOf(c) });
      return c.json({ ok: true, ...r });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post('/api/meetings/:id/calls/:callId/withdraw', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'meeting:convene', 'messages:send')) return c.json({ error: 'missing capability' }, 403);
    const m = await getMeeting(sql, c.req.param('id'));
    if (!m || await meetingOutsideScope(c, m.id)) return c.json({ error: 'meeting not found' }, 404);
    let b: { note?: unknown; reassign_to?: unknown; reply_within?: unknown };
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (typeof b.note !== 'string') return c.json({ error: 'note is required — why the answer is no longer needed' }, 400);
    const { withdrawCall } = await import('./meetings.ts');
    try {
      return c.json({ ok: true, ...await withdrawCall(sql, {
        meeting_id: m.id, call_id: c.req.param('callId'), actor: actorOf(c), note: b.note,
        ...(typeof b.reassign_to === 'string' && b.reassign_to ? { reassign_to: b.reassign_to } : {}),
        ...(typeof b.reply_within === 'number' ? { reply_within: b.reply_within } : {}),
      }) });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post('/api/meetings/:id/participants', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'meeting:convene')) return c.json({ error: 'missing capability meeting:convene' }, 403);
    let body: { agent_id?: string; role?: 'chair' | 'participant'; criticality?: Criticality };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.agent_id) return c.json({ error: 'agent_id required' }, 400);
    const m = await getMeeting(sql, c.req.param('id'));
    if (!m || await meetingOutsideScope(c, m.id)) return c.json({ error: 'meeting not found' }, 404);
    try {
      await addParticipant(sql, m.id, body.agent_id, { ...(body.role ? { role: body.role } : {}), ...(body.criticality ? { criticality: body.criticality } : {}), actor: actorOf(c) });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
    return c.json({ ok: true });
  });

  app.post('/api/meetings/:id/adjourn', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'meeting:convene')) return c.json({ error: 'missing capability meeting:convene' }, 403);
    if (await meetingOutsideScope(c, c.req.param('id'))) return c.json({ error: 'meeting not found' }, 404);
    let body: { resources?: Array<{ currency: string; amount: number }>; contributor?: string } = {};
    try { body = await c.req.json(); } catch { /* body is optional — without it, an adjourn without a charge */ }
    try {
      const ok = await adjournMeeting(sql, c.req.param('id'), {
        ...(Array.isArray(body.resources) ? { resources: body.resources } : {}),
        ...(body.contributor ? { contributor: body.contributor } : {}),
      });
      return c.json({ ok });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });
  app.post('/api/meetings/:id/reconvene', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'meeting:convene')) return c.json({ error: 'missing capability meeting:convene' }, 403);
    if (await meetingOutsideScope(c, c.req.param('id'))) return c.json({ error: 'meeting not found' }, 404);
    const ok = await reconveneMeeting(sql, c.req.param('id'));
    if (ok) pushToMeeting(c.req.param('id'), { event: 'reconvened', meeting_id: c.req.param('id') });
    return c.json({ ok });
  });

  app.post('/api/meetings/:id/cancel', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'meeting:convene')) return c.json({ error: 'missing capability meeting:convene' }, 403);
    if (await meetingOutsideScope(c, c.req.param('id'))) return c.json({ error: 'meeting not found' }, 404);
    let body: { reason?: string } = {};
    try { body = await c.req.json(); } catch { /* reason is optional */ }
    const { cancelMeeting } = await import('./meetings.ts');
    const ok = await cancelMeeting(sql, { meeting_id: c.req.param('id'), actor: actorOf(c), ...(body.reason ? { reason: body.reason } : {}) });
    if (!ok) return c.json({ error: 'meeting not found or already closed' }, 409);
    pushToMeeting(c.req.param('id'), { event: 'closed', meeting_id: c.req.param('id'), outcome: 'dropped' });
    return c.json({ ok: true });
  });

  app.post('/api/meetings/:id/close', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'meeting:convene')) return c.json({ error: 'missing capability meeting:convene' }, 403);
    let body: { outcome?: string; summary?: unknown; decided_belief_ids?: string[]; action_items?: Array<{ to_agent: string; text: string }>; resources?: Array<{ currency: string; amount: number }>; contributor?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.outcome) return c.json({ error: 'outcome required' }, 400);
    const id = c.req.param('id');
    if (await meetingOutsideScope(c, id)) return c.json({ error: 'meeting not found' }, 404);
    const { requireCloseSummary } = await import('./meetings.ts');
    let summary: string | undefined;
    try { summary = requireCloseSummary(body.outcome, body.summary); } catch (e) { return c.json({ error: (e as Error).message }, 400); }
    try {
      const closed = await closeMeeting(sql, { meeting_id: id, outcome: body.outcome as MeetingOutcome, actor: actorOf(c), ...(summary ? { summary } : {}),
        ...(Array.isArray(body.resources) ? { resources: body.resources } : {}),
        ...(body.contributor ? { contributor: body.contributor } : {}) });
      if (closed) {
        // Fill jobs.org_id — if empty, the organization's job failure alert and job metrics cannot count this job.
        const mtgOrg = (await getMeeting(sql, id))?.org_id ?? orgOf(c) ?? null;
        await enqueueJob(sql, 'generate_minutes', {
          meeting_id: id,
          ...(body.decided_belief_ids ? { decided_belief_ids: body.decided_belief_ids } : {}),
          ...(body.action_items ? { action_items: body.action_items } : {}),
        }, 'manual', { org_id: mtgOrg });
        pushToMeeting(id, { event: 'closed', meeting_id: id, outcome: body.outcome });
      }
      return c.json({ ok: closed });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post('/api/meetings/:id/spawn-decision', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'meeting:convene')) return c.json({ error: 'missing capability meeting:convene' }, 403);
    if (await meetingOutsideScope(c, c.req.param('id'))) return c.json({ error: 'meeting not found' }, 404);
    let body: { topic?: string; participants?: Array<{ agent_id: string; criticality?: Criticality }> } = {};
    try { body = await c.req.json(); } catch { /* optional */ }
    try {
      const newId = await spawnDecisionMeeting(sql, {
        source_meeting_id: c.req.param('id'), actor: actorOf(c),
        ...(body.topic ? { topic: body.topic } : {}),
        ...(body.participants ? { participants: body.participants } : {}),
      });
      return c.json({ ok: true, id: newId });
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  // The LLM routes below take the actor, holder and from_agent only from the token's sub, not from the body.

  app.post('/api/memories', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'memory:write')) return c.json({ error: 'missing capability memory:write' }, 403);
    let body: { content?: string; session_id?: string; kind?: string; observe_parent?: string; source_ref?: string; ts?: number | string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.content) return c.json({ error: 'content required' }, 400);
    const tenant = tenantOf(c);
    if (!tenant) return c.json(NO_TENANT, 500);
    const meta: Record<string, unknown> = {};
    if (body.observe_parent) meta['observe_parent'] = body.observe_parent;
    if (body.source_ref) meta['source_ref'] = body.source_ref;
    const { remember, parseEventTs } = await import('./memory.ts');
    // ts is the time the conversation happened (not the load time) — a batch import must supply it, or everything becomes 'said now'.
    let ts: number | undefined;
    if (body.ts !== undefined) {
      try { ts = parseEventTs(body.ts); }
      catch (e) { return c.json({ error: (e as Error).message }, 400); }
    }
    // remember() does not read env — the caller must fill the trigger (turn_modulo, observe) for the compression and observation chain to run.
    // The importance trigger (SEDEON_TRIGGER_IMPORTANCE_*) is not run here: it scores every utterance with a model call. The CLI's remember runs it.
    const turnModulo = turnModuloThresholdFromEnv();
    const observe = observeTriggerFromEnv();
    const trigger: { turn_modulo?: number; observe?: { classifier: NoiseClassifier } } = {};
    if (turnModulo) trigger.turn_modulo = turnModulo;
    if (observe) trigger.observe = observe;
    const id = await remember(sql, body.content, {
      user_id: tenant,
      org_id: orgOf(c),
      agent_id: actorOf(c),
      session_id: body.session_id,
      kind: body.kind as never,
      ...(ts !== undefined ? { ts } : {}),
      ...(Object.keys(meta).length ? { meta } : {}),
      ...(Object.keys(trigger).length ? { trigger } : {}),
    });
    return c.json({ ok: true, id });
  });

  app.post('/api/observations/consolidate', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'memory:write')) return c.json({ error: 'missing capability memory:write' }, 403);
    let body: { parent_id?: string };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (!body.parent_id) return c.json({ error: 'parent_id required' }, 400);
    const tenant = tenantOf(c);
    if (!tenant) return c.json(NO_TENANT, 500);
    const { consolidateObservations } = await import('./observe.ts');
    const r = await consolidateObservations(sql, {
      user_id: tenant,
      ...(orgOf(c) ? { org_id: orgOf(c)! } : {}),
      agent_id: actorOf(c),
      parent_id: body.parent_id,
    });
    return c.json({ ok: true, belief_id: r.belief_id, consolidated: r.consolidated_event_ids.length, source_refs: r.source_refs });
  });

  app.post('/api/memories/believe', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'memory:write')) return c.json({ error: 'missing capability memory:write' }, 403);
    let body: { content?: string; parent_id?: string; confidence?: number; is_private_default?: boolean; source_resources?: string[] };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    if (body.source_resources !== undefined
        && (!Array.isArray(body.source_resources) || body.source_resources.some((r) => typeof r !== 'string' || !r.trim()))) {
      return c.json({ error: 'source_resources must be an array of non-empty resource_id strings' }, 400);
    }
    if (!body.content || !body.parent_id || typeof body.confidence !== 'number') {
      return c.json({ error: 'content, parent_id, confidence required' }, 400);
    }
    const tenant = tenantOf(c);
    if (!tenant) return c.json(NO_TENANT, 500);
    const { believeDetailed, resolveBeliefParent } = await import('./memory.ts');
    let parent: Awaited<ReturnType<typeof resolveBeliefParent>>;
    try { parent = await resolveBeliefParent(sql, { user_id: tenant, parent_id: body.parent_id }); }
    catch (e) {
      const msg = (e as Error).message;
      if (msg.includes('parent_pending')) return c.json({ error: msg, retry: true }, 409);
      if (msg.includes('parent_not_found')) return c.json({ error: msg }, 404);
      throw e;
    }
    const outcome = await believeDetailed(sql, {
      user_id: tenant,
      org_id: orgOf(c),
      holder: actorOf(c),
      parent_id: parent.parent_id,
      content: body.content,
      confidence: body.confidence,
      agent_id: actorOf(c),
      ...(body.is_private_default ? { is_private_default: true } : {}),
      ...(body.source_resources ? { source_resources: body.source_resources } : {}),
    });
    return c.json({ ok: true, id: outcome.id, parent_id: parent.parent_id, ...(parent.from_event ? { parent_from_event: parent.from_event } : {}),
      superseded: outcome.superseded, kept_canon: outcome.kept_canon });
  });

  app.post('/api/messages', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'messages:send')) return c.json({ error: 'missing capability messages:send' }, 403);
    let body: SendBody & { on_block?: 'reject' | 'redact' | 'escalate' };
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const from = actorOf(c);
    const refused = await sendRefusal({ caps: capsOf(c), from, org: orgOf(c), body });
    if (refused) return c.json({ error: refused.error, ...(refused.detail ? { detail: refused.detail } : {}) }, refused.status);
    let attachments: AttachmentRef[] = [];
    if (body.attachments != null) {
      const r = await attachmentsForSend(sql, { sender: from, org: orgOf(c), given: body.attachments });
      if (!r.ok) return c.json({ error: r.error }, 400);
      attachments = r.list;
    }
    const hasPayload = body.body || body.belief_ids || attachments.length;
    const id = await sendMessage(sql, {
      from_agent: from,
      to_agent: body.to_agent!,
      org_id: orgOf(c),       // if given, every recipient is checked to be a member of this organization — if left out there is no check
      ...(body.cc_agents?.length ? { cc_agents: body.cc_agents } : {}),
      speech_act: body.speech_act as never,
      subject: body.subject,
      payload: hasPayload ? { ...(body.body ? { body: body.body } : {}), ...(body.belief_ids ? { belief_ids: body.belief_ids } : {}), ...(attachments.length ? { attachments } : {}) } : undefined,
      reply_to: body.reply_to,
      default_action_at: body.default_action_at,
      scope: body.scope!,
      ...(body.on_block ? { on_block: body.on_block } : {}),
    });
    await maybePromoteOnDecide(from, body.speech_act!, body.belief_ids, capsOf(c), orgOf(c));
    const { storedSummary } = await import('./messages.ts');
    return c.json({ ok: true, id, stored: await storedSummary(sql, id) });
  });

  app.get('/api/outbox', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'messages:read')) return c.json({ error: 'missing capability messages:read' }, 403);
    const q = c.req.query();
    const lim = numQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const since = numQuery(c, 'since');
    if (typeof since === 'object') return c.json({ error: since.bad }, 400);
    const { sentWindow, sentNote } = await import('./messages.ts');
    let r: Awaited<ReturnType<typeof sentWindow>>;
    try {
      r = await sentWindow(sql, {
        agent_id: actorOf(c),
        org: orgOf(c) ?? null,
        ...(lim !== undefined ? { limit: lim } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(q['to_agent'] ? { to_agent: q['to_agent'] } : {}),
        ...(q['before'] ? { before: q['before'] } : {}),
      });
    } catch (e) { return c.json({ error: inputError(e, /unknown before cursor/) }, 400); }
    return c.json({ rows: r.rows, window: r.window, next_before: r.next_before, note: sentNote(r.window, r.next_before, 'rest') });
  });

  app.get('/api/outbox/deliveries', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read')) return c.json({ error: 'missing capability admin:read' }, 403);
    const q = c.req.query();
    const OUTBOX_STATES = ['pending', 'sending', 'sent', 'skipped', 'failed'] as const;
    type St = typeof OUTBOX_STATES[number];
    const states = q['state'] ? q['state'].split(',').map(s => s.trim()).filter(Boolean) : ['failed'];
    const bad = states.filter(s => !(OUTBOX_STATES as readonly string[]).includes(s));
    if (bad.length) return c.json({ error: `unknown state ${bad.join(', ')} — valid: ${OUTBOX_STATES.join(', ')}` }, 400);
    const lim = intQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const org = orgOf(c);
    const { listOutbox, outboxCounts, humanChannelStats } = await import('./message-outbox.ts');
    if (q['source'] && q['source'] !== 'message' && q['source'] !== 'event') return c.json({ error: `unknown source '${q['source']}' — valid: message, event` }, 400);
    let r: Awaited<ReturnType<typeof listOutbox>>;
    try {
      r = await listOutbox(sql, {
        org_id: org, states: states as St[],
        ...(q['recipient'] ? { recipient: q['recipient'] } : {}),
        ...(q['source'] ? { source: q['source'] as 'message' | 'event' } : {}),
        ...(q['before'] ? { before: q['before'] } : {}),
        limit: Math.min(lim ?? 50, 200),
      });
    } catch (e) { return c.json({ error: inputError(e, /unknown before cursor/) }, 400); }
    return c.json({
      rows: r.rows, window: r.window, next_before: r.next_before,
      counts: await outboxCounts(sql, org ? { org_id: org } : {}),
      human: await humanChannelStats(sql, { org_id: org }),
      note: windowNote(r.window, 'deliveries', r.next_before ? `older: ?before=${r.next_before}` : undefined),
    });
  });

  app.get('/api/me/deliveries', async (c) => {
    if (!anyCap(capsOf(c), 'messages:read', 'admin:read')) return c.json({ error: 'missing capability messages:read' }, 403);
    const { recipientDeliveryHealth } = await import('./message-outbox.ts');
    return c.json({ channels: await recipientDeliveryHealth(sql, { recipient: actorOf(c), org_id: orgOf(c) ?? null }) });
  });

  app.get('/api/inbox', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'messages:read')) return c.json({ error: 'missing capability messages:read' }, 403);
    const q = c.req.query();
    const actor = actorOf(c);
    const { inboxWindow, inboxNote, INBOX_MAX_LIMIT } = await import('./messages.ts');
    const lim = numQuery(c, 'limit');
    if (typeof lim === 'object') return c.json({ error: lim.bad }, 400);
    const since = numQuery(c, 'since');
    if (typeof since === 'object') return c.json({ error: since.bad }, 400);
    const order = q['order'] || undefined;
    if (order !== undefined && order !== 'oldest' && order !== 'newest') return c.json({ error: `order must be 'oldest' or 'newest' (got "${order}")` }, 400);
    const limit = Math.min(Math.max(Math.floor(lim ?? 20), 1), INBOX_MAX_LIMIT);
    const scope = q['scope'];
    const r = await inboxWindow(sql, {
      agent_id: actor,
      limit,
      ...(since !== undefined ? { since } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(order ? { order } : {}),
      audit_actor: actor,
      org: orgOf(c) ?? null,
    });
    const { urgentPinnedCount, urgentPinNote } = await import('./urgent-reports.ts');
    const pinned = await urgentPinnedCount(sql, { agent_id: actor, ...(since !== undefined ? { since } : {}), ...(scope !== undefined ? { scope } : {}), org: orgOf(c) ?? null });
    const pin = urgentPinNote(pinned);
    const note = inboxNote(r.window, r.newest_omitted_ts, 'rest');
    return c.json({
      rows: r.rows.map(m => ({
        ...m,
        ts: Number(m.ts),
        acked_at: m.acked_at !== null ? Number(m.acked_at) : null,
        default_action_at: m.default_action_at !== null ? Number(m.default_action_at) : null,
      })),
      window: r.window, total_open: r.window.total, newest_omitted_ts: r.newest_omitted_ts, pinned,
      note: pin ? `${note}; ${pin}` : note,
    });
  });

  app.get('/api/messages/:id', async (c) => {
    const caps = capsOf(c);
    if (!anyCap(caps, 'admin:read', 'messages:read')) {
      return c.json({ error: 'missing capability messages:read' }, 403);
    }
    const id = c.req.param('id');
    if (!id) return c.json({ error: 'id required' }, 400);
    const actor = actorOf(c);
    if (await messageOfOtherOrg(c, id)) return c.json({ error: 'not found' }, 404);   // a message of another organization is the same as a nonexistent message, even with an operator capability
    const msg = await getMessage(sql, { id, audit_actor: actor });
    if (!msg) return c.json({ error: 'not found' }, 404);
    const isAdmin = anyCap(caps, 'admin:read');
    const isParticipant = msg.from_agent === actor || msg.to_agent === actor || (msg.cc_agents ?? []).includes(actor);
    if (!isAdmin && !isParticipant) return c.json({ error: 'forbidden: not a participant' }, 403);
    // acked_at belongs to the primary recipient — a cc recipient's ack is given as my_acked_at.
    const { myAckedAt } = await import('./messages.ts');
    return c.json({
      ...msg,
      ts: Number(msg.ts),
      acked_at: msg.acked_at !== null ? Number(msg.acked_at) : null,
      default_action_at: msg.default_action_at !== null && msg.default_action_at !== undefined ? Number(msg.default_action_at) : null,
      my_acked_at: await myAckedAt(sql, id, actor),
    });
  });

  app.post('/api/messages/:id/ack', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'messages:read')) return c.json({ error: 'missing capability messages:read' }, 403);
    const id = c.req.param('id');
    if (!id) return c.json({ error: 'id required' }, 400);
    if (await messageOfOtherOrg(c, id)) return c.json({ ok: true, id });   // the same answer as for a nonexistent id (a no-op 200), so the existence of another organization's message does not show
    try { await ackMessage(sql, { message_id: id, actor: actorOf(c) }); }
    catch (e) { if (/not_a_recipient/.test((e as Error).message)) return c.json({ error: (e as Error).message }, 403); throw e; }
    return c.json({ ok: true, id });
  });

  app.post('/api/files', async (c) => {
    if (!anyCap(capsOf(c), 'admin:write', 'messages:send')) return c.json({ error: 'missing capability messages:send' }, 403);
    let form: Awaited<ReturnType<typeof c.req.parseBody>>;
    try { form = await c.req.parseBody(); } catch { return c.json({ error: 'invalid multipart body' }, 400); }
    const file = form['file'];
    if (!(file instanceof File)) return c.json({ error: "multipart field 'file' required" }, 400);
    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const meta = await putAttachment(sql, {
        filename: file.name || 'file', content_type: file.type || 'application/octet-stream',
        data, uploaded_by: actorOf(c),
      });
      return c.json({ id: meta.id, filename: meta.filename, content_type: meta.content_type, size_bytes: meta.size_bytes });
    } catch (e) { return c.json({ error: (e as Error).message }, e instanceof UnsentAttachmentLimitError ? 413 : 400); }
  });

  app.get('/api/files/:id/text', async (c) => {
    const caps = capsOf(c);
    if (!anyCap(caps, 'messages:send', 'messages:read', 'admin:read')) return c.json({ error: 'missing capability' }, 403);
    const offset = intQuery(c, 'offset', 0);
    if (typeof offset === 'object') return c.json({ error: offset.bad }, 400);
    const maxChars = intQuery(c, 'max_chars', 1);
    if (typeof maxChars === 'object') return c.json({ error: maxChars.bad }, 400);
    const { readAttachmentText } = await import('./attachments.ts');
    const r = await readAttachmentText(sql, {
      id: c.req.param('id'), viewer: actorOf(c), admin: anyCap(caps, 'admin:read') && (!orgOf(c) || await attachmentInOrg(sql, c.req.param('id'), orgOf(c)!)),
      ...(offset !== undefined ? { offset } : {}), ...(maxChars !== undefined ? { max_chars: maxChars } : {}),
    });
    return r.ok ? c.json(r) : c.json(r, r.status);
  });

  // Check permission (403) before existence (404) — do not tell someone who cannot see it that an attachment exists.
  app.get('/api/files/:id', async (c) => {
    const caps = capsOf(c);
    if (!anyCap(caps, 'messages:send', 'messages:read', 'admin:read')) return c.json({ error: 'missing capability' }, 403);
    const id = c.req.param('id');
    if (!id) return c.json({ error: 'id required' }, 400);
    const adminHere = anyCap(caps, 'admin:read') && (!orgOf(c) || await attachmentInOrg(sql, id, orgOf(c)!));
    const allowed = adminHere || await canDownload(sql, id, actorOf(c));
    if (!allowed) return c.json({ error: 'forbidden: not a participant of any message referencing this file' }, 403);
    const att = await getAttachment(sql, id);
    if (!att) return c.json({ error: 'not found' }, 404);
    return c.body(att.data as unknown as ArrayBuffer, 200, {
      'Content-Type': att.content_type,
      'Content-Disposition': attachmentDisposition(att.filename),
      'Content-Length': String(att.size_bytes),
    });
  });

  // The event stream's token is accepted only in a header — a URL stays in server and proxy logs.
  // Events carry no content (kind, source, a server-built line) — the content is read again by the recipient from its original surface.
  const EVENT_STREAMS_PER_SUBJECT = 5;
  const EVENT_KEEPALIVE_MS = Number(process.env['SEDEON_EVENT_KEEPALIVE_MS'] ?? 20_000);
  // The lease is three keepalives — a dead runner's hold is released within that.
  const RUNNER_STREAM_LEASE_MS = Number(process.env['SEDEON_RUNNER_STREAM_LEASE_MS'] ?? EVENT_KEEPALIVE_MS * 3);
  const consumerOf = (raw: string | undefined): string | { bad: string } => {
    const v = (raw ?? 'default').trim();
    return /^[a-z0-9_-]{1,40}$/.test(v) ? v : { bad: 'consumer must be 1-40 characters of a-z, 0-9, _ or -' };
  };
  // If there is an org claim, the caller must be a member of that organization — a registered decision principal has no general stream.
  const eventGate = async (c: { get(key: 'actor'): string | undefined; get(key: 'org_id'): string | undefined }): Promise<string | null> => {
    const org = orgOf(c);
    if (org && !(await belongsToOrg(sql, actorOf(c), org))) return `events are for members of ${org} — this token's subject is not one`;
    return null;
  };

  app.get('/api/events/stream', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'messages:read')) return c.json({ error: 'missing capability messages:read' }, 403);
    const denied = await eventGate(c);
    if (denied) return c.json({ error: denied }, 403);
    const agent = actorOf(c);
    const consumer = consumerOf(c.req.query('consumer'));
    if (typeof consumer === 'object') return c.json({ error: consumer.bad }, 400);
    if ((eventStreams.get(agent)?.size ?? 0) >= EVENT_STREAMS_PER_SUBJECT) {
      return c.json({ error: `too many open event streams for ${agent} (at most ${EVENT_STREAMS_PER_SUBJECT}) — close one first` }, 429);
    }
    const token = c.get('token');
    if (!token) return c.json({ error: 'the event stream needs a signed token' }, 401);   // open mode has no principal
    const streamOrg = orgOf(c) ?? null;
    // A resident runner attaches to only one resident — if another holder has the lease it gets a 409, which stops two model sessions of the same identity.
    const exclusive = EXCLUSIVE_CONSUMERS.has(consumer);
    const holder = c.req.query('holder') ?? '';
    if (exclusive) {
      if (!HOLDER_RE.test(holder)) return c.json({ error: `the '${consumer}' stream needs holder (8-64 characters of A-Z, a-z, 0-9, _ or -) — one id per runner process` }, 400);
      const lease = await acquireStreamLease(sql, { agent_id: agent, consumer, holder, t: now(), lease_ms: RUNNER_STREAM_LEASE_MS });
      if (!lease.ok) {
        return c.json({ error: `another ${consumer} holds the event stream for ${agent} — one per resident. Its lease runs until ${new Date(lease.until).toISOString()}; if that runner is gone, the lease ends then.`, lease_until: lease.until }, 409);
      }
    }
    const lastIdRaw = c.req.header('last-event-id');
    const requested = lastIdRaw === undefined || lastIdRaw.trim() === '' ? null : Number(lastIdRaw);
    let start: { after: number; resync: string | null };
    let fromCursor = false;
    if (requested !== null) start = await resumePoint(sql, agent, requested);
    else {
      const cur = await eventCursor(sql, agent, consumer);
      fromCursor = !!cur && cur.last_returned_seq > 0;
      start = await resumePoint(sql, agent, fromCursor ? cur!.last_returned_seq : null);
    }
    server.timeout(c.req.raw, 0);   // a long-lived response — turns off Bun's idle timeout (the keepalive line is sent separately)
    return streamSSE(c, async (stream) => {
      let cursor = start.after;
      let closed = false, pumping = false, again = false;
      let finish!: () => void;
      const done = new Promise<void>((r) => { finish = r; });
      const close = (reason: string): void => {
        if (closed) return;
        closed = true;
        // End after writing the reason — without waiting, the response closes first and the resident cannot receive the reason it needs to decide 'do not reattach'.
        stream.writeSSE({ event: 'closed', data: JSON.stringify({ reason }) }).catch(() => { /* already disconnected */ }).finally(() => finish());
      };
      // Count it so server shutdown can wait for the remaining DB work.
      const inflight = new Set<Promise<unknown>>();
      const track = <T>(p: Promise<T>): Promise<T> => { inflight.add(p); void p.finally(() => inflight.delete(p)).catch(() => undefined); return p; };
      let markFinished!: () => void;
      const finished = new Promise<void>((r) => { markFinished = r; });
      const pump = async (): Promise<void> => {
        if (pumping) { again = true; return; }
        pumping = true;
        try {
          do {
            again = false;
            const rows = await readAgentEvents(sql, { agent_id: agent, after: cursor, limit: 200 });
            const from = cursor;
            // At send time, check again that the recipient can still receive that source — if not, do not send, advance the cursor (it is not replayed) and record withheld_at.
            const { eventDeliverable } = await import('./external-changes.ts');
            const deliverCache = new Map<string, import('./external-changes.ts').DeliveryCheck>();
            const withheld: number[] = [];
            for (const r of rows) {
              if (closed) return;
              // Another organization's event is passed over for this token, not withheld — a stream of that organization still gets it.
              if (eventOfOtherOrg(r, streamOrg)) { cursor = r.seq; continue; }
              if (!(await eventDeliverable(sql, agent, r, deliverCache))) { withheld.push(r.seq); cursor = r.seq; continue; }
              await stream.writeSSE({ id: String(r.seq), event: r.kind, data: JSON.stringify({
                seq: r.seq, kind: r.kind, line: r.line, source_kind: r.source_kind, source_id: r.source_id,
                group_key: r.group_key, urgent: r.urgent, created_at: r.created_at, ...(r.release_at ? { release_at: r.release_at } : {}) }) });
              cursor = r.seq;
            }
            if (withheld.length) await sql`UPDATE agent_events SET withheld_at = ${now()} WHERE agent_id = ${agent} AND seq = ANY(${withheld}) AND withheld_at IS NULL`;
            if (cursor > from) await markDelivered(sql, { agent_id: agent, consumer, from, upto: cursor, t: now() });
            if (rows.length === 200) again = true;
          } while (again && !closed);
        } catch {
          close('write failed');
        } finally {
          pumping = false;
        }
      };
      const entry: EventStream = { agent, consumer, token, kick: () => { void track(pump()); }, close, finished };
      // Register before the first read — the server-wide LISTEN is already set, so a commit after registration arrives as a kick and is not missed.
      if (!eventStreams.has(agent)) eventStreams.set(agent, new Set());
      eventStreams.get(agent)!.add(entry);
      stream.onAbort(() => close('client closed'));
      try {
        // Write an SSE comment line to flush the head at once — without it, a connection with no event to send would stay 'connecting' until the first keepalive.
        await stream.write(': connected\n\n');
        if (requested === null || start.resync) {
          const summary = await eventSummary(sql, agent, streamOrg);
          await stream.writeSSE({ id: String(cursor), event: start.resync ? 'resync' : 'summary', data: JSON.stringify({
            ...summary, resumed_after: cursor, ...(start.resync ? { reason: start.resync } : {}),
            ...(fromCursor && !start.resync ? { from: 'server cursor (last returned)' } : {}) }) });
        }
        await track(pump());
      } catch { close('write failed'); }
      const keepAlive = setInterval(() => {
        if (closed) return;
        stream.write(': keepalive\n\n').catch(() => close('write failed'));
        // Close if the lease passed to another runner — the resident side (event-feed) sees a reason starting with 'superseded' and stops.
        if (exclusive) void track(renewStreamLease(sql, { agent_id: agent, consumer, holder, t: now(), lease_ms: RUNNER_STREAM_LEASE_MS }))
          .then((still) => { if (!still) close('superseded: another runner holds this resident'); }).catch(() => { /* again next time */ });
      }, EVENT_KEEPALIVE_MS);
      await done;
      clearInterval(keepAlive);
      eventStreams.get(agent)?.delete(entry);
      if (eventStreams.get(agent)?.size === 0) eventStreams.delete(agent);
      await Promise.allSettled([...inflight]);
      markFinished();
    });
  });

  app.get('/api/events', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'messages:read')) return c.json({ error: 'missing capability messages:read' }, 403);
    const denied = await eventGate(c);
    if (denied) return c.json({ error: denied }, 403);
    const agent = actorOf(c);
    const after = c.req.query('after') === undefined ? 0 : Number(c.req.query('after'));
    if (!Number.isInteger(after) || after < 0) return c.json({ error: 'after must be a non-negative integer (an event seq)' }, 400);
    const lim = c.req.query('limit') === undefined ? 100 : Number(c.req.query('limit'));
    if (!Number.isInteger(lim) || lim < 1 || lim > 200) return c.json({ error: 'limit must be an integer from 1 to 200' }, 400);
    const start = await resumePoint(sql, agent, after);
    const plus = await readAgentEvents(sql, { agent_id: agent, after: start.after, limit: lim + 1 });
    const page = plus.slice(0, lim);
    // Recheck eligibility to receive with the same function as the stream — the left-out events are reported as a count, and the next number stays at the end of the page.
    const { eventDeliverable } = await import('./external-changes.ts');
    const deliverCache = new Map<string, import('./external-changes.ts').DeliveryCheck>();
    const mine = page.filter((r) => !eventOfOtherOrg(r, orgOf(c)));
    const rows = [];
    for (const r of mine) if (await eventDeliverable(sql, agent, r, deliverCache)) rows.push(r);
    const withheld = mine.length - rows.length;
    const passed = page.length - mine.length;
    const last_seq = await lastAgentEventSeq(sql, agent);
    const window = countedWindow(rows.length, Math.max(rows.length, last_seq - start.after - withheld - passed), lim, 'oldest first (by seq)');
    return c.json({ rows, window, last_seq, next_after: page.length ? page[page.length - 1]!.seq : start.after, ...(withheld ? { withheld } : {}),
      ...(start.resync ? { resync: start.resync, summary: await eventSummary(sql, agent, orgOf(c) ?? null) } : {}),
      note: windowNote(window, 'events', plus.length > lim ? `more after seq ${page[page.length - 1]!.seq}: ?after=${page[page.length - 1]!.seq}` : undefined) });
  });

  app.post('/api/events/stream/release', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'messages:read')) return c.json({ error: 'missing capability messages:read' }, 403);
    const denied = await eventGate(c);
    if (denied) return c.json({ error: denied }, 403);
    let b: { consumer?: unknown; holder?: unknown } = {};
    try { b = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const consumer = consumerOf(typeof b.consumer === 'string' ? b.consumer : undefined);
    if (typeof consumer === 'object') return c.json({ error: consumer.bad }, 400);
    if (!EXCLUSIVE_CONSUMERS.has(consumer)) return c.json({ error: `'${consumer}' is not a one-per-resident stream — nothing to release` }, 400);
    if (typeof b.holder !== 'string' || !HOLDER_RE.test(b.holder)) return c.json({ error: 'holder is required (the runner process id)' }, 400);
    return c.json({ released: await releaseStreamLease(sql, { agent_id: actorOf(c), consumer, holder: b.holder }) });
  });

  app.get('/api/events/cursor', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'messages:read')) return c.json({ error: 'missing capability messages:read' }, 403);
    const denied = await eventGate(c);
    if (denied) return c.json({ error: denied }, 403);
    const consumer = consumerOf(c.req.query('consumer'));
    if (typeof consumer === 'object') return c.json({ error: consumer.bad }, 400);
    const agent = actorOf(c);
    const cur = await eventCursor(sql, agent, consumer);
    return c.json({ consumer, last_delivered_seq: cur?.last_delivered_seq ?? 0, last_returned_seq: cur?.last_returned_seq ?? 0, last_seq: await lastAgentEventSeq(sql, agent) });
  });

  app.post('/api/events/returned', async (c) => {
    if (!anyCap(capsOf(c), 'admin:read', 'messages:read')) return c.json({ error: 'missing capability messages:read' }, 403);
    const denied = await eventGate(c);
    if (denied) return c.json({ error: denied }, 403);
    const agent = actorOf(c);
    let body: { consumer?: unknown; upto?: unknown } = {};
    try { body = await c.req.json(); } catch { return c.json({ error: 'invalid JSON body' }, 400); }
    const consumer = consumerOf(typeof body.consumer === 'string' ? body.consumer : undefined);
    if (typeof consumer === 'object') return c.json({ error: consumer.bad }, 400);
    const upto = Number(body.upto);
    const last = await lastAgentEventSeq(sql, agent);
    if (!Number.isInteger(upto) || upto < 1 || upto > last) return c.json({ error: `upto must be one of your event seqs (1..${last})` }, 400);
    await markReturned(sql, { agent_id: agent, consumer, upto, t: now() });
    return c.json({ ok: true, consumer, upto });
  });

  const server = Bun.serve<ConnectionData>({
    // The largest body a route takes is a file upload — Bun's own default (128 MiB) would let any caller make the server buffer far more.
    maxRequestBodySize: MAX_ATTACHMENT_BYTES + 1024 * 1024,
    port,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/ws') {
        const { wsToken } = await import('./ws-auth.ts');
        const src = wsToken(req, url);
        if ('error' in src) return new Response(src.error, { status: src.status });
        const result = await verifyToken(sql, src.token, {
          publicKey, keyResolver, ...(expectedIss ? { expectedIss } : {}), expectedAud: 'rest', surface: 'ws',
        });
        if (!result.ok) {
          return new Response(`token rejected: ${result.reason}`, { status: 401 });
        }
        if (requireOrgClaim && !result.claims.org) return new Response(`token rejected: ${NO_ORG_CLAIM}`, { status: 401 });
        if (!anyCap(result.claims.caps, ...WS_CAPS)) return new Response(`missing capability — the WebSocket needs one of ${WS_CAPS.join(', ')}`, { status: 403 });
        if ((connections.get(result.claims.sub)?.size ?? 0) >= WS_CONNECTIONS_PER_SUBJECT) {
          return new Response(`too many open WebSocket connections for ${result.claims.sub} (at most ${WS_CONNECTIONS_PER_SUBJECT}) — close one first`, { status: 429 });
        }
        const success = srv.upgrade(req, {
          data: {
            agent_id: result.claims.sub,
            caps: result.claims.caps,
            jti: result.claims.jti,
            connected_at: now(),
            ...(result.claims.org ? { org_id: result.claims.org } : {}),
            iss: result.claims.iss, iat: result.claims.iat, exp: result.claims.exp,
            ...(result.claims.iat_ms !== undefined ? { iat_ms: result.claims.iat_ms } : {}),
            ...(result.claims.grant ? { grant: result.claims.grant } : {}),
          },
          ...(src.protocol ? { headers: { 'Sec-WebSocket-Protocol': src.protocol } } : {}),
        });
        if (success) return undefined as unknown as Response;   // if the upgrade succeeds, Bun produces the response
        // Bun refuses to upgrade a request that is not a WebSocket handshake — that is the caller's request, not a server fault.
        return new Response('WebSocket endpoint — connect with a WebSocket client (ws:// or wss://)', { status: 426, headers: { Upgrade: 'websocket' } });
      }
      const peer = srv.requestIP(req)?.address ?? null;
      const ip = await clientAddress(peer, req.headers.get('x-forwarded-for'));
      // A request through the trusted proxy while no public address is set — clients would be told http://localhost (OAuth metadata, links).
      if (ip !== peer && !warnedPublicUrl && !configuredPublicUrl) {
        warnedPublicUrl = true;
        console.error('[proxy] requests arrive through the trusted proxy (SEDEON_TRUSTED_PROXY), but SEDEON_PUBLIC_URL is not set — set it to the address clients use, for example https://<SEDEON_DOMAIN>');
      }
      return app.fetch(req, { ip });
    },
    websocket: {
      open(ws) {
        const { agent_id } = ws.data;
        let set = connections.get(agent_id);
        if (!set) {
          set = new Set();
          connections.set(agent_id, set);
          if (opts.subscriber) {
            opts.subscriber.subscribe(agent_id, (msg) => {
              const conns = connections.get(agent_id);
              if (!conns) return;
              const payload = JSON.stringify({ type: 'push', payload: msg });
              for (const w of conns) {
                // A connection whose token may not read messages is not told of them either — nor of another organization's.
                if (!anyCap(w.data.caps, 'admin:read', 'messages:read')) continue;
                const msgOrg = (msg as { org_id?: string | null } | null)?.org_id ?? null;
                if (w.data.org_id && msgOrg && msgOrg !== w.data.org_id) continue;
                try { w.send(payload); } catch { /* ignore individual ws errors */ }
              }
            }).catch(() => { /* swallow subscribe errors */ });
          }
        }
        set.add(ws);
        audit(sql, {
          actor: agent_id,
          op: 'WS_CONNECT',
          target_kind: 'connection',
          target_id: ws.data.jti,
          ...(ws.data.org_id ? { org_id: ws.data.org_id } : {}),
          meta: { caps: ws.data.caps },
        }).catch(() => { /* swallow audit errors */ });
        (async () => {
          const ids = await awaitingMeetingsForAgent(sql, agent_id);
          for (const mid of ids) {
            if (await resumeIfReady(sql, mid, agentOnline)) {
              pushToMeeting(mid, { type: 'meeting_resumed', meeting_id: mid });
            }
          }
        })().catch(() => { /* swallow */ });
      },
      async message(ws, payload) {
        // Recheck the token state on every message — a token verified at connection may have been revoked or expired since.
        const why = await tokenStanding(sql, {
          jti: ws.data.jti, iss: ws.data.iss, sub: ws.data.agent_id, iat: ws.data.iat, exp: ws.data.exp,
          ...(ws.data.iat_ms !== undefined ? { iat_ms: ws.data.iat_ms } : {}), ...(ws.data.grant ? { grant: ws.data.grant } : {}),
        }, now(), { surface: 'ws_message', org: ws.data.org_id ?? null });
        if (why) {
          try { ws.send(JSON.stringify({ type: 'error', error: `token rejected: ${why}` })); } catch { /* already closed */ }
          try { ws.close(4401, `token ${why}`); } catch { /* already closed */ }
          return;
        }
        let data: { type?: string; req_id?: string; payload?: Record<string, unknown> } = {};
        try {
          const raw = typeof payload === 'string' ? payload : new TextDecoder().decode(payload);
          data = JSON.parse(raw);
        } catch (e) {
          ws.send(JSON.stringify({
            type: 'response', req_id: undefined, ok: false,
            error: `invalid JSON: ${(e as Error).message}`,
          }));
          return;
        }
        const { agent_id } = ws.data;
        const req_id = data.req_id;
        const reply = (resp: Record<string, unknown>) => {
          ws.send(JSON.stringify({ type: 'response', req_id, ...resp }));
        };
        try {
          if (data.type === 'ping') {
            ws.send(JSON.stringify({ type: 'pong', ts: now() }));
            return;
          }
          // The same capabilities as the REST routes — the connection's token was verified once, its caps are checked for each request.
          if (data.type === 'inbox') {
            if (!anyCap(ws.data.caps, 'admin:read', 'messages:read')) { reply({ ok: false, error: 'missing capability messages:read' }); return; }
            // A WS client reads data as an array — the window, counts and the urgent notice count are added only as side fields.
            const p = (data.payload ?? {}) as { limit?: unknown; since?: unknown; scope?: unknown; order?: unknown };
            const { inboxWindow, inboxNote, INBOX_DEFAULT_LIMIT, INBOX_MAX_LIMIT } = await import('./messages.ts');
            if (p.order !== undefined && p.order !== 'oldest' && p.order !== 'newest') { reply({ ok: false, error: "inbox payload.order must be 'oldest' or 'newest'" }); return; }
            const reqLimit = p.limit === undefined ? INBOX_DEFAULT_LIMIT : Number(p.limit);
            if (!Number.isFinite(reqLimit)) { reply({ ok: false, error: 'inbox payload.limit must be a number' }); return; }
            if (p.since !== undefined && !Number.isFinite(Number(p.since))) { reply({ ok: false, error: 'inbox payload.since must be a number' }); return; }
            if (p.scope !== undefined && typeof p.scope !== 'string') { reply({ ok: false, error: 'inbox payload.scope must be a string' }); return; }
            const since = p.since !== undefined ? Number(p.since) : undefined;
            const scope = p.scope as string | undefined;
            const r = await inboxWindow(sql, {
              agent_id,
              limit: Math.min(Math.max(Math.floor(reqLimit), 1), INBOX_MAX_LIMIT),
              ...(since !== undefined ? { since } : {}),
              ...(scope !== undefined ? { scope } : {}),
              ...(p.order ? { order: p.order as 'oldest' | 'newest' } : {}),
              audit_actor: agent_id,
              org: ws.data.org_id ?? null,
            });
            const { urgentPinnedCount, urgentPinNote } = await import('./urgent-reports.ts');
            const pinned = await urgentPinnedCount(sql, { agent_id, ...(since !== undefined ? { since } : {}), ...(scope !== undefined ? { scope } : {}), org: ws.data.org_id ?? null });
            const pin = urgentPinNote(pinned);
            const note = inboxNote(r.window, r.newest_omitted_ts, 'ws');
            reply({ ok: true, data: r.rows, window: r.window, total_open: r.window.total, newest_omitted_ts: r.newest_omitted_ts, pinned, note: pin ? `${note}; ${pin}` : note });
            return;
          }
          if (data.type === 'send') {
            const p = (data.payload ?? {}) as {
              to_agent?: string; cc_agents?: string[]; speech_act?: SpeechAct;
              subject?: string; body?: string; scope?: string; reply_to?: string; belief_ids?: string[];
            };
            // Only the fields this path stores are checked — a file is attached through REST, where its id is checked.
            const refused = await sendRefusal({ caps: ws.data.caps, from: agent_id, org: ws.data.org_id, body: {
              to_agent: p.to_agent, cc_agents: p.cc_agents, speech_act: p.speech_act, subject: p.subject, body: p.body, scope: p.scope, reply_to: p.reply_to, belief_ids: p.belief_ids,
            } });
            if (refused) { reply({ ok: false, error: refused.error, ...(refused.detail ? { detail: refused.detail } : {}) }); return; }
            // from_agent trusts only the connection's claims.sub — an identity in the payload is not accepted.
            const id = await sendMessage(sql, {
              from_agent: agent_id,
              ...(ws.data.org_id ? { org_id: ws.data.org_id } : {}),
              ...(p.cc_agents?.length ? { cc_agents: p.cc_agents } : {}),
              to_agent: p.to_agent!,
              speech_act: p.speech_act!,
              ...(p.subject ? { subject: p.subject } : {}),
              ...(p.body || p.belief_ids ? { payload: { ...(p.body ? { body: p.body } : {}), ...(p.belief_ids ? { belief_ids: p.belief_ids } : {}) } } : {}),
              ...(p.reply_to ? { reply_to: p.reply_to } : {}),
              scope: p.scope!,
              ...(opts.publisher ? { publisher: opts.publisher } : {}),
            });
            await maybePromoteOnDecide(agent_id, p.speech_act!, p.belief_ids, ws.data.caps, ws.data.org_id);
            reply({ ok: true, data: { id } });
            return;
          }
          if (data.type === 'ack') {
            if (!anyCap(ws.data.caps, 'admin:write', 'messages:read')) { reply({ ok: false, error: 'missing capability messages:read' }); return; }
            const p = (data.payload ?? {}) as { message_id?: string };
            if (!p.message_id) { reply({ ok: false, error: 'ack requires message_id' }); return; }
            // Another organization's message gets the answer a nonexistent id gets, as on REST.
            if (await messageOfOtherOrg({ get: () => ws.data.org_id }, p.message_id)) { reply({ ok: true }); return; }
            await ackMessage(sql, { message_id: p.message_id, actor: agent_id });
            reply({ ok: true });
            return;
          }
          reply({ ok: false, error: `unknown type '${data.type}'` });
        } catch (e) {
          reply({ ok: false, error: (e as Error).message });
        }
      },
      close(ws) {
        const { agent_id, jti } = ws.data;
        const set = connections.get(agent_id);
        if (set) {
          set.delete(ws);
          if (set.size === 0) {
            connections.delete(agent_id);
            if (opts.subscriber) {
              opts.subscriber.unsubscribe(agent_id).catch(() => { /* ignore */ });
            }
          }
        }
        audit(sql, {
          actor: agent_id,
          op: 'WS_DISCONNECT',
          target_kind: 'connection',
          target_id: jti,
          ...(ws.data.org_id ? { org_id: ws.data.org_id } : {}),
        }).catch(() => { /* ignore */ });
      },
      sendPings: true,
      idleTimeout: 120,
    },
  });

  // The send row is written by sendMessage in the same transaction, so this only wakes the sender — messages from other processes that do not pass this hook are caught by the periodic drain and the console refresh.
  // The console notification carries only the kind, without body or sender, and goes only to the recipient's own connection — so who sent to whom does not leak.
  setPostSendNotifyHook((m) => {
    kickOutbox();
    const ts = now();
    for (const to of new Set([m.to_agent, ...(m.cc_agents ?? [])])) {
      const conns = connections.get(to);
      if (!conns?.size) continue;
      const payload = JSON.stringify({ type: 'org_context_updated', kind: 'inbox', to: [to], ts });
      for (const w of conns) {
        // Like the message push: not a connection that may not read messages, nor one of another organization.
        if (!anyCap(w.data.caps, 'admin:read', 'messages:read')) continue;
        if (w.data.org_id && m.org_id && w.data.org_id !== m.org_id) continue;
        try { w.send(payload); } catch { /* ignore individual ws errors */ }
      }
    }
  });

  return {
    server,
    async stop() {
      clearConnectionsForTest();
      setPostSendNotifyHook(null);   // release the hook (test isolation)
      // Stop the sender and wait for the in-progress drain to finish (so it is safe to close the DB afterwards).
      outboxStopped = true;
      clearInterval(outboxTimer);
      clearInterval(urgentTimer);
      clearInterval(externalTimer);
      clearInterval(wsRecheckTimer);
      clearInterval(eventPollTimer);
      clearInterval(eventRecheckTimer);
      clearInterval(eventPruneTimer);
      await mcpHttp.close();
      const openStreams = [...eventStreams.values()].flatMap((set) => [...set]);
      for (const st of openStreams) st.close('server stopping');
      // Wait for stream handlers and the remaining DB work to finish (limit 3 s) — so it does not overlap with the DB drain and close after stopping
      await Promise.race([Promise.allSettled(openStreams.map((st) => st.finished)), new Promise((r) => setTimeout(r, 3000))]);
      await eventListen.stop();
      await periodic.stop();
      if (outboxDraining) await outboxDraining;
      if (urgentSweeping) await urgentSweeping;
      if (externalTicking) await externalTicking;
      server.stop(true);
    },
  };
}
