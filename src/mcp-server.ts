import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { z } from 'zod';
import type { CryptoKey } from 'jose';
import { importSPKI } from 'jose';
import type { DB } from './db.ts';
import { openDb, initSchema, now, ulid } from './db.ts';
import { verifyToken, loadKeysFromEnv, generateTestKeyPair, tokenStanding, loadTokenFromEnv, type CapabilityClaims } from './auth.ts';
import { remember, recallWindow, recallNote, countMissingEmbeddings, missingEmbeddingsNote, believeDetailed, resolveBeliefParent, parseEventTs } from './memory.ts';
import { buildContext, grepMemories, contextWindowNote } from './context.ts';
import { memoryAskEnabled, askForViewer, formatAskAnswer } from './memory-ask.ts';
import { makeEmbedder } from './embedder.ts';
import { consolidateObservations } from './observe.ts';
import { getOrgPreamble, getCanonBeliefs, headOf, CANON_HEAD_CHARS, CANON_NOTE_HEAD_CHARS, type CanonBelief } from './org.ts';
import type { OpenKRClaim } from './okr.ts';
import { installResponseGuard, responseBudget } from './mcp-budget.ts';
import { PRODUCT_RULE_VERSION, withProductRuleHead, withProductRuleField, withProductRuleTail, carriesProductRule } from './product-rules.ts';
import { withIsoTimes } from './readable-times.ts';
import { seesConfidentialCaps } from './visibility.ts';
import { CANONICAL_CURRENCIES } from './currency.ts';
import { EXECUTION_PURPOSES } from './execution.ts';
import type { ExecutionPurpose } from './execution.ts';
import { sendMessage, ackMessage, inboxWindow, inboxNote, inboxRole, INBOX_GUIDE, INBOX_MCP_DEFAULT_LIMIT, INBOX_MAX_LIMIT, INBOX_ORDER_TEXT } from './messages.ts';
import { queryAuditWindow, auditResponse, getSharedBeliefs, type AuditTargetKind, type AuditOp } from './perms.ts';
import { listCandidateDimensions } from './cluster.ts';
import { acceptDimension, vetoDimension } from './scout.ts';
import {
  createMeeting, getMeeting, listParticipants, getVisibleTurns, postTurn, closeMeeting, requireCloseSummary, spawnDecisionMeeting, revealMeeting, listMeetings, listCalls,
  meetingsWaitingOn, MEETING_LIST_STATES, meetingScopeOf, meetingInScope, meetingHiddenFrom,
  type MeetingKind, type MeetingOutcome, type Criticality, type MeetingListRow, type MeetingListState, type WaitingOnYou,
} from './meetings.ts';
import { ratifyResolution, rejectResolution } from './resolutions.ts';
import { enqueueJob } from './jobs.ts';
import { CHANGELOG_KINDS } from './changelog.ts';
import { clipWithMarker, windowNote, countedWindow, type ListWindow } from './list-window.ts';
import { EventFeed, eventDigest, released, type FeedEvent } from './event-feed.ts';
import { readAgentEvents, markReturned, eventCursor, lastAgentEventSeq, eventSummary, eventOfOtherOrg } from './agent-events.ts';
import type { SpeechAct, MemoryType, TmtLevel } from './types.ts';
import { switchOn } from './switches.ts';
import { cliCommand } from './cli-hint.ts';

const SPEECH_ACTS = ['INFORM','ASK','PROPOSE','REQUEST','COMMIT','DECIDE','REPORT','ESCALATE'] as const;

export interface McpServerOpts {
  sql?: DB;
  agentId?: string;
  /** Test-only, with agentId: skips the token and acts as agentId with admin:* in this tenant. With a token the tenant is the
   *  token's organization, and a different userId is refused. */
  userId?: string;
  publicKey?: CryptoKey | Uint8Array;
  apiUrl?: string;
  apiToken?: string;
  sealExtensions?: boolean;
  /** With 'stream', appends one new-event line to the end of other tool results (server-routed mode also holds the event stream open at start) — only the product entry point turns it on; tests leave it off by default. */
  events?: 'stream' | 'off';
  underRunner?: boolean;
  /** A session of the server's HTTP entrance (src/mcp-http.ts) — the server is built inside the sedeon server and talks to it without the network. */
  http?: McpHttpBinding;
}

/** One session of the HTTP entrance: bound to one subject, and every tool call works with the token of the request that carried it. */
export interface McpHttpBinding {
  sub: string;
  org?: string;
  /** Calls into the same server without the network — REST still verifies the token on every call. */
  fetch: (req: Request) => Promise<Response>;
  /** Newest verified token of this session — only the event feed uses it, because no request carries the feed. */
  latestToken: () => string | null;
  /** Registers a listener for a newer token on this session (the event feed attaches again at once after an expiry). */
  onNewerToken?: (listener: () => void) => void;
  /** events.wait ends this long before the token of its request expires (default 30 s) — the record it makes at the end must still carry a valid token. */
  waitMarginMs?: number;
}

/** The token and caps of the request a call came in on — set per request, so concurrent calls of one session never share a token. */
interface RequestAuth { token: string; caps: readonly string[]; expiresAt?: number }
const requestAuth = new AsyncLocalStorage<RequestAuth>();

/** Runs fn with the token of the request at hand — the HTTP entrance wraps the whole request (input checks included) in it. */
export function withRequestAuth<T>(auth: RequestAuth, fn: () => T): T {
  return requestAuth.run(auth, fn);
}

const IN_PROCESS_ORIGIN = 'http://in-process';
export const WAIT_TOKEN_MARGIN_MS = 30_000;

function requestToken(): string {
  const s = requestAuth.getStore();
  if (!s) throw new Error('no request token — on the HTTP entrance a call works only with the token of the request that carried it');
  return s.token;
}

function httpAuthContext(h: McpHttpBinding): AuthContext {
  return {
    // user_id is read only on direct (database) paths, and the HTTP entrance never takes them.
    agent_id: h.sub, user_id: h.org ?? '', ...(h.org ? { org_id: h.org } : {}),
    // The caps of the request at hand — a session outlives any one token, and a refresh can narrow them.
    get caps(): readonly string[] { return requestAuth.getStore()?.caps ?? []; },
  };
}

interface AuthContext {
  agent_id: string;
  user_id: string;
  caps: readonly string[];
  org_id?: string;
  claims?: CapabilityClaims;
}

export function mcpTokenFromEnv(env: NodeJS.ProcessEnv = process.env, home?: string): string | null {
  return loadTokenFromEnv(env, { homeDefault: false, ...(home ? { home } : {}) });
}

async function resolveAuth(sql: DB | null, opts: McpServerOpts, apiUrl?: string): Promise<AuthContext> {
  // Test-only path: skips token verification and grants admin:*.
  if (opts.agentId && opts.userId) {
    return { agent_id: opts.agentId, user_id: opts.userId, caps: ['admin:*'] };
  }
  const token = opts.apiToken ?? mcpTokenFromEnv();
  if (!token) throw new Error(`a token is required — set SEDEON_AGENT_TOKEN or SEDEON_AGENT_TOKEN_FILE (issue one with "${cliCommand('token issue')}")`);

  // API mode: decode the payload without a signature check — only for client-side dispatch; the server verifies on every call.
  // apiUrl is the value buildMcpServer picked after looking at env too — looking at opts.apiUrl alone would drop an api mode enabled through env into the direct branch.
  if (apiUrl) {
    const parts = token.split('.');
    if (parts.length !== 3) throw new Error('SEDEON_AGENT_TOKEN: not a JWT');
    try {
      const payload = JSON.parse(Buffer.from(parts[1]!, 'base64').toString('utf8')) as { sub?: string; caps?: string[]; org?: string };
      if (!payload.sub) throw new Error('JWT payload has no sub');
      // user_id is read only on direct (database) paths, and this mode never takes them: the server finds the tenant in the token on every call.
      return { agent_id: payload.sub, user_id: payload.org ?? '', caps: payload.caps ?? [], ...(payload.org ? { org_id: payload.org } : {}) };
    } catch (e) {
      throw new Error(`SEDEON_AGENT_TOKEN: payload decode failed: ${(e as Error).message}`);
    }
  }

  if (!sql) throw new Error('Direct DB mode requires sql');
  // Verification uses only the public key — no reason to put the private key in a resident container (the private key is needed only for issuing).
  const pubPem = process.env['SEDEON_AUTH_PUBLIC_KEY_PEM'];
  const publicKey = opts.publicKey
    ?? (pubPem ? await importSPKI(pubPem, 'EdDSA')
      : process.env['SEDEON_AUTH_PRIVATE_KEY_PEM'] ? (await loadKeysFromEnv()).publicKey
      : (await generateTestKeyPair()).publicKey);
  // Accepts only tokens whose audience (aud) is 'mcp' — a server token does not pass here (a token without aud passes).
  const result = await verifyToken(sql, token, { publicKey, expectedAud: 'mcp', surface: 'mcp_session' });
  if (!result.ok) {
    throw new Error(`SEDEON_AGENT_TOKEN rejected: ${result.reason}`);
  }
  // Direct-mode residents also record the capabilities they presented — otherwise the declassify request queue says it has never seen the resident it should handle.
  if (result.claims.org) {
    const { recordCapSighting } = await import('./declassify-queue.ts');
    await recordCapSighting(sql, { org_id: result.claims.org, agent_id: result.claims.sub, caps: result.claims.caps });
  }
  // The org comes only from a claim of the signed token — it was checked against membership at issue time, so it has the same authority as caps.
  // Memories are kept under that organization, as on the server's routes, so a token that names none has nowhere to keep them.
  const tenant = result.claims.org;
  if (!tenant) throw new Error(`SEDEON_AGENT_TOKEN names no organization — direct database mode keeps memories under the token's organization. Issue it with --org <id> ("${cliCommand('token issue')}")`);
  if (opts.userId && opts.userId !== tenant) throw new Error(`userId ${opts.userId} is not the token's organization (${tenant}) — the tenant is the token's organization`);
  return {
    agent_id: result.claims.sub, user_id: tenant, caps: result.claims.caps,
    ...(result.claims.org ? { org_id: result.claims.org } : {}),
    claims: result.claims,
  };
}

type ApiFetch = (url: string, init: RequestInit) => Promise<Response>;

function makeApiClient(apiUrl: string, apiToken: string | (() => string), fetchImpl: ApiFetch = (url, init) => fetch(url, init)) {
  return async function apiCall<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${typeof apiToken === 'function' ? apiToken() : apiToken}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetchImpl(`${apiUrl}${path}`, {
      method, headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // Do not truncate the server's error sentence — recovery guidance carried on a 4xx (e.g. the list of active objectives) must not be cut off.
      // status and body are read by tools that rebuild the same guidance text from that body.
      let detail: string;
      try {
        const j = JSON.parse(text) as { error?: unknown };
        detail = typeof j.error === 'string' ? j.error : clipWithMarker(text, 2000, 'full body on error.body');
      } catch { detail = clipWithMarker(text, 2000, 'full body on error.body'); }
      throw Object.assign(new Error(`${method} ${path} → ${res.status}: ${detail}`), { status: res.status, body: text });
    }
    return res.json() as Promise<T>;
  };
}

function hasCap(caps: readonly string[], needed: string): boolean {
  if (caps.includes('admin:*')) return true;
  return caps.includes(needed);
}

/** Does not let admin:* pass — admin:* is platform operation, not organization authority (same rule as hasGovCap in REST). */
function hasGovCap(caps: readonly string[], needed: string): boolean {
  return caps.includes(needed);
}

/** Same fact as URGENT_PATH_SECTION in the preamble — fix one and fix the other. */
export const URGENT_PATH_INSTRUCTIONS =
  'Urgent path of the organization: urgent.report — anyone may file it (no capability needed); it goes to the owner of the object it points to, '
  + 'members who can convene meetings and the human owners, wakes them, and climbs a ladder if nobody takes it. '
  + 'stop.pull — anyone may briefly hold one thing that an open urgent report points to directly (a task, a resource, a credential, an outbound target). '
  + 'meeting.open with its urgent fields — a decision with a deadline (members who can convene); required members are woken and have a short window to answer. '
  + 'A message — speech_act ESCALATE included — wakes no one and has no deadline or escalation.';

export const EVENTS_WAIT_INSTRUCTIONS =
  'events.wait waits for things addressed to you — new messages (copies included), meeting invitations and calls, urgent wakes — '
  + 'and returns as soon as one arrives; it is the way to wait when you have nothing to do, instead of inventing activity. '
  + 'Each event is a kind, an id and one line written by the server; read the content with the tool it names. Events are hints — the inbox and meetings are the truth.';
/** Tells the resident to end the turn, since the runner wakes a resting session — a loop that waits with events.wait costs a model call on every empty wait. */
export const EVENTS_WAIT_INSTRUCTIONS_RUNNER =
  'This resident runs under a resident runner: when you have nothing to do, end your turn — the runner starts a new turn for you when something addressed to you arrives '
  + '(new messages, meeting invitations and calls, urgent wakes), with one line saying what it is. '
  + 'Use events.wait only to wait briefly for a reply you expect within the task at hand. '
  + 'Each event is a kind, an id and one line written by the server; read the content with the tool it names. Events are hints — the inbox and meetings are the truth.';

export async function buildMcpServer(opts: McpServerOpts = {}): Promise<McpServer> {
  const http = opts.http;
  const apiUrl = http ? IN_PROCESS_ORIGIN : (opts.apiUrl ?? process.env['SEDEON_API_URL']);
  const apiToken = http ? null : (opts.apiToken ?? mcpTokenFromEnv());

  const sql = apiUrl ? null : (opts.sql ?? openDb());
  if (sql) await initSchema(sql);
  // stdout is the MCP protocol channel — this process reports everything through console.error.
  if (sql) {
    // Read the send gate settings before registering extensions — probe is turned off (resident MCP processes start often, so test requests go to the server only).
    if (opts.sealExtensions === true) { const { announceSendGate } = await import('./send-gate/gate.ts'); await announceSendGate({ probe: false }); }
    const { registerExtensions } = await import('./extension-bootstrap.ts');
    await registerExtensions(sql, 'mcp', { seal: opts.sealExtensions === true });
  }
  const auth = http ? httpAuthContext(http) : await resolveAuth(sql, opts, apiUrl);
  const inProcess: ApiFetch | undefined = http ? (url, init) => http.fetch(new Request(url, init)) : undefined;
  const api = http ? makeApiClient(IN_PROCESS_ORIGIN, requestToken, inProcess)
    : apiUrl && apiToken ? makeApiClient(apiUrl, apiToken) : null;
  // A server that gives no window yields only the row count — if the cap was reached, treat it as 'there may be more' (silence reads as having received everything).
  const restWindow = (w: ListWindow | null | undefined, shown: number, limit: number, order: string): ListWindow =>
    w ?? { shown, total: null, omitted: null, more: shown >= limit, limit, order };

  // recall goes hybrid only when given an embedder — without one it silently falls back to FTS alone.
  // makeEmbedder throws when there is no credential, so the catch is the degraded check.
  let embedder: ReturnType<typeof makeEmbedder> | undefined;
  let embedderNote = '';
  try {
    embedder = makeEmbedder();
  } catch (e) {
    embedderNote = `[degraded] fts-only — no embedder credentials (${(e as Error).message}). `
      + 'Recall is much lower than hybrid. '
      + 'Set SEDEON_EMBEDDER_API_KEY_ENV / SEDEON_EMBEDDER_BASE_URL / SEDEON_EMBEDDING_MODEL.';
  }

  // One process is one working session — remember() compresses only when session_id is set, so this value fills it in when the resident does not pass one.
  const WORK_SESSION_ID = http ? ulid() : (process.env['SEDEON_SESSION_ID'] ?? ulid());

  const budget = responseBudget();
  const UNDER_RUNNER = opts.underRunner ?? (http ? false : process.env['SEDEON_RESIDENT_RUNNER'] === '1');
  const server = new McpServer({
    name: 'sedeon',
    version: '0.1.0',
  }, {
    capabilities: { tools: {} },
    instructions:
      `This MCP connection is one work session. Its id is ${WORK_SESSION_ID}.\n`
      + 'Anything you record with memory.remember during this session is grouped under it and '
      + 'consolidated together, which is what makes it searchable later by you and by others. '
      + 'You do not need to pass session_id — it is filled in for you. Pass one only if you are '
      + 'deliberately recording into a different session (e.g. importing past material).\n'
      // Estimate tokens as characters / 2 (Korean JSON is about 2 characters per token) — the limit is a client property, so the server only announces it.
      + `Each response from this server is at most ${budget.chars.toLocaleString('en-US')} characters (${budget.bytes.toLocaleString('en-US')} bytes); `
      + 'a larger answer is split into pages — its first block says so ([split into pages]) and result.read gives the next page. '
      + `That fits your client's limit on MCP tool output at its default (Claude Code: MAX_MCP_OUTPUT_TOKENS = 25,000 tokens). `
      + `Keep that limit at its default or higher: below about ${Math.ceil(budget.chars / 2).toLocaleString('en-US')} tokens a page may be saved to a file or cut instead of shown. `
      + 'If a response from this server is ever saved to a file or cut, that is a configuration problem — report it to the operator instead of working around it.\n'
      // Residents load MCP tools lazily and see only names, so the urgent path is also put in the instructions everyone receives on connecting.
      + URGENT_PATH_INSTRUCTIONS + '\n'
      + (UNDER_RUNNER ? EVENTS_WAIT_INSTRUCTIONS_RUNNER : EVENTS_WAIT_INSTRUCTIONS),
  });

  // HTTP entrance: every tool call runs with the token of the request that carried it (the SDK hands the verified token in as authInfo).
  // Installed first, so it is the outermost wrapper — every later wrapper and the tool itself see that token.
  if (http) {
    type Register = (name: string, config: unknown, cb: (...a: unknown[]) => unknown) => unknown;
    const register = server.registerTool.bind(server) as unknown as Register;
    (server as unknown as { registerTool: Register }).registerTool = (name, config, cb) =>
      register(name, config, async (...a: unknown[]) => {
        const ai = (a[a.length - 1] as { authInfo?: AuthInfo } | undefined)?.authInfo;
        const caps = ai?.extra?.['caps'];
        if (!ai?.token || !Array.isArray(caps)) {
          return { content: [{ type: 'text', text: `${name} was not run — the request carried no verified token` }], isError: true };
        }
        return requestAuth.run({ token: ai.token, caps: caps as string[], ...(ai.expiresAt !== undefined ? { expiresAt: ai.expiresAt } : {}) }, () => cb(...a));
      });
  }

  // Direct mode re-checks token state (revocation, suspension, expiry) on every tool call — it must run before the response guard so result.* raised by the guard itself also passes this check.
  // A blocked fact is recorded in the audit once per reason — rows would pile up if the same session keeps calling.
  if (sql && auth.claims) {
    const claims = auth.claims;
    const reported = new Set<string>();
    type Register = (name: string, config: unknown, cb: (...a: unknown[]) => unknown) => unknown;
    const register = server.registerTool.bind(server) as unknown as Register;
    (server as unknown as { registerTool: Register }).registerTool = (name, config, cb) =>
      register(name, config, async (...a: unknown[]) => {
        const why = await tokenStanding(sql, claims, now(), { surface: 'mcp_tool', org: auth.org_id ?? null, detail: { tool: name } });
        if (why) {
          if (!reported.has(why)) {
            reported.add(why);
            const { audit } = await import('./perms.ts');
            await audit(sql, { actor: 'system', op: 'TOKEN_VERIFY_FAILED', target_kind: 'token', target_id: claims.jti, reason: why,
              ...(auth.org_id ? { org_id: auth.org_id } : {}), meta: { sub: claims.sub, via: 'mcp_direct', tool: name } }).catch(() => null);
          }
          return { content: [{ type: 'text', text: `token rejected: ${why} — this session's token no longer authorizes calls (${name} was not run)` }], isError: true };
        }
        return cb(...a);
      });
  }

  // The response budget guard is installed before any tool — it wraps registerTool, so every core and adapter tool registered after it passes through.
  const ruleTools = new Set<string>(['task.deliver', 'task.report_findings', 'task.accept']);   // tools whose description has a product-rule block — add new ones here too (adapter write tools are added at registration)
  const recordRuleServed = async (tool: string, via: 'result' | 'input_rejected'): Promise<void> => {
    const meta = { tool, version: PRODUCT_RULE_VERSION, page: 1, session: WORK_SESSION_ID, via };
    if (sql) {
      const { audit } = await import('./perms.ts');
      await audit(sql, { actor: auth.agent_id, op: 'PRODUCT_RULE_SERVED', target_kind: 'mcp_tool', target_id: tool, ...(auth.org_id ? { org_id: auth.org_id } : {}), meta });
    } else if (api) {
      await api('POST', '/api/platform/rule-served', meta as unknown as Record<string, unknown>);
    }
  };
  const responseGuard = installResponseGuard(server, {
    onRuleServed: async (ev) => recordRuleServed(ev.tool, ev.via),
    onInputRejected: async (tool, text) => {
      if (!ruleTools.has(tool)) return text;
      try { await recordRuleServed(tool, 'input_rejected'); } catch (e) { console.error(`[product-rule] failed to record serving (${tool}): ${(e as Error).message}`); }
      return withProductRuleTail(text);
    },
    budget, sub: auth.agent_id, org: auth.org_id ?? null, newId: () => ulid(),
    record: async (ev) => {
      if (sql) {
        const { recordGuardEvent } = await import('./guard-events.ts');
        await recordGuardEvent(sql, { ...ev, org_id: auth.org_id ?? auth.user_id, agent_id: auth.agent_id });
      } else if (api) {
        await api('POST', '/api/platform/guard-events', ev as unknown as Record<string, unknown>);
      }
    },
  });
  Object.defineProperty(server, 'responseGuard', { value: responseGuard, enumerable: false });

  // Install right after the guard — so the page count is computed from the result after the guard appended the time (installed before it, a page would exceed the limit).
  {
    type Register = (name: string, config: unknown, cb: (...a: unknown[]) => unknown) => unknown;
    const register = server.registerTool.bind(server) as unknown as Register;
    (server as unknown as { registerTool: Register }).registerTool = (name, config, cb) =>
      register(name, config, async (...a: unknown[]) => withIsoTimes(await cb(...a)));
  }

  // Only two standard MCP paths reach the model (events.wait and the one line at the end of the next tool result) — no vendor feature opens a model run from outside.
  // last_returned is an observation that the event was put in a result, not proof the model read it.
  const EVENT_CONSUMER = 'resident';
  // Under a runner, start from the same cursor as the runner (from the beginning if none) — in a turn the runner woke for an event from before startup, events.wait must return that event.
  // An interactive session starts from this consumer's cursor, or from now if none (past events are not dumped) — direct mode follows the same rule.
  const eventFeed = http
    // No request carries the feed, so it attaches with the newest verified token of the session and waits for a newer one after an expiry.
    ? new EventFeed({ apiUrl: IN_PROCESS_ORIGIN, token: http.latestToken, consumer: EVENT_CONSUMER, fetchImpl: inProcess!, refreshable: true })
    : api && apiUrl && apiToken ? new EventFeed({ apiUrl, token: apiToken, consumer: EVENT_CONSUMER, ...(UNDER_RUNNER ? { startAtCursor: true } : {}) }) : null;
  if (http && eventFeed) http.onNewerToken?.(() => eventFeed.tokenChanged());
  if (eventFeed && opts.events === 'stream') eventFeed.start();
  {
    const prev = server.server.onclose;
    server.server.onclose = () => { eventFeed?.stop(); prev?.(); };
  }
  let waitCursor = 0;          // events.wait returns again even events announced on the end line — hence two cursors
  let noticeCursor = 0;
  let directCursorReady = false;
  let summaryShownAt = 0;
  const readyDirectCursor = async (): Promise<void> => {
    if (directCursorReady || !sql) return;
    directCursorReady = true;
    const cur = await eventCursor(sql, auth.agent_id, EVENT_CONSUMER);
    const start = cur && cur.last_returned_seq > 0 ? cur.last_returned_seq : UNDER_RUNNER ? 0 : await lastAgentEventSeq(sql, auth.agent_id);
    waitCursor = Math.max(waitCursor, start); noticeCursor = Math.max(noticeCursor, start);
  };
  // A place to advance the cursor past events dropped by the re-check at delivery — so dropped events do not pile up and hide new ones.
  let directSkipTo = 0;
  const eventsAfter = async (after: number, limit: number): Promise<FeedEvent[]> => {
    if (eventFeed) return eventFeed.pending(after).slice(0, limit);
    if (!sql) return [];
    await readyDirectCursor();
    const rows = await readAgentEvents(sql, { agent_id: auth.agent_id, after, limit });
    const { eventDeliverable } = await import('./external-changes.ts');
    const cache = new Map<string, import('./external-changes.ts').DeliveryCheck>();
    const out: FeedEvent[] = [], withheld: number[] = [];
    let passed = 0;
    for (const r of rows) {
      if (eventOfOtherOrg(r, auth.org_id)) { passed += 1; continue; }   // another organization's — passed over for this session, not withheld
      if (await eventDeliverable(sql, auth.agent_id, r, cache)) out.push({ ...r }); else withheld.push(r.seq);
    }
    if (withheld.length) await sql`UPDATE agent_events SET withheld_at = ${now()} WHERE agent_id = ${auth.agent_id} AND seq = ANY(${withheld}) AND withheld_at IS NULL`;
    if ((withheld.length || passed) && out.length < limit && rows.length) directSkipTo = Math.max(directSkipTo, rows[rows.length - 1]!.seq);
    return out;
  };
  const reportReturned = async (upto: number): Promise<void> => {
    if (upto <= 0) return;
    try {
      if (sql) await markReturned(sql, { agent_id: auth.agent_id, consumer: EVENT_CONSUMER, upto, t: now() });
      else if (api) await api('POST', '/api/events/returned', { consumer: EVENT_CONSUMER, upto });
    } catch (e) { console.error(`[events] failed to record returned: ${(e as Error).message}`); }
  };
  if (opts.events === 'stream') {
    type Register = (name: string, config: unknown, cb: (...a: unknown[]) => unknown) => unknown;
    const register = server.registerTool.bind(server) as unknown as Register;
    (server as unknown as { registerTool: Register }).registerTool = (name, config, cb) =>
      register(name, config, async (...a: unknown[]) => {
        const r = (await cb(...a)) as { content?: Array<{ type: string; text?: string }> } | undefined;
        if (name === 'events.wait' || !r || !Array.isArray(r.content)) return r;
        try {
          if (sql) await readyDirectCursor();
          const fresh = await eventsAfter(noticeCursor, 200);
          if (fresh.length > 0) {
            noticeCursor = fresh[fresh.length - 1]!.seq;
            void reportReturned(noticeCursor);
            // Append as a separate block — so a reader that parses the first block as JSON does not break.
            r.content = [...r.content, { type: 'text', text: `[events] since your last check: ${eventDigest(fresh)} — events.wait lists them` }];
          }
        } catch { /* notifications are only an acceleration — do not ruin the tool result */ }
        return r;
      });
  }

  server.registerTool('events.wait', {
    description: 'Wait for events addressed to you — new messages (copies included), meeting invitations and calls, urgent wakes, '
      + 'and external changes (a new or changed item in a connected system that is yours or unassigned in your team — read it with that source\'s own tools; external.list shows your open items). '
      + 'Returns at once when events are already waiting, otherwise as soon as one arrives, or after timeout_s (default 300, max 600) with none. '
      + 'Each event is a kind, an id and one line written by the server; read the content with the tool it names (messages.inbox, meeting.get …). '
      + 'Events are hints — the inbox and meetings are the truth. At most 50 events per call, oldest first; the note says when more are waiting. '
      + 'This is the way to wait when you have nothing to do, instead of inventing activity.',
    inputSchema: {
      timeout_s: z.number().int().min(0).max(600).optional().describe('how long to wait when nothing is waiting, in seconds (default 300, max 600)'),
    },
  }, async (input, extra) => {
    let timeoutMs = Math.min(Math.max(input.timeout_s ?? 300, 0), 600) * 1000;
    const t0 = now();
    // On the HTTP entrance the wait ends before the token of this request expires — the record made at the end must still carry a valid token, and the client refreshes before its next call.
    const tokenExp = requestAuth.getStore()?.expiresAt;
    if (tokenExp !== undefined) timeoutMs = Math.max(0, Math.min(timeoutMs, tokenExp * 1000 - (http?.waitMarginMs ?? WAIT_TOKEN_MARGIN_MS) - t0));
    const signal = (extra as { signal?: AbortSignal } | undefined)?.signal;
    let pending: FeedEvent[] = [];
    let state: string | undefined;
    // Send progress notifications while waiting (only when a progress token was given) — the client's idle timeout measures time with neither response nor progress, so a long wait would be cut off.
    const meta = extra as { _meta?: { progressToken?: string | number }; sendNotification?: (n: { method: string; params: Record<string, unknown> }) => Promise<void> } | undefined;
    const progressToken = meta?._meta?.progressToken;
    let beats = 0;
    const beat = progressToken !== undefined && meta?.sendNotification
      ? setInterval(() => { beats += 1; void meta.sendNotification!({ method: 'notifications/progress', params: { progressToken, progress: beats, message: 'waiting for events' } }).catch(() => { /* notifications are only an acceleration */ }); }, 20_000)
      : null;
    try {
    if (eventFeed) {
      eventFeed.start();
      await eventFeed.waitFor(waitCursor, timeoutMs, signal);
      pending = eventFeed.pending(waitCursor);
      const sm = eventFeed.state.summary;
      if (sm && sm.at > summaryShownAt) { summaryShownAt = sm.at; state = (sm.resync ? `resync${sm.reason ? ` (${sm.reason})` : ''}: ` : '') + sm.note; }
    } else if (sql) {
      await readyDirectCursor();
      const deadline = t0 + timeoutMs;
      for (;;) {
        pending = await eventsAfter(waitCursor, 51);
        // If only events delayed by the chain limit exist, do not wake early (the next check wakes it once the release time arrives)
        if (pending.some((e) => released(e)) || now() >= deadline || signal?.aborted) break;
        await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(0, deadline - now()))));
      }
      if (summaryShownAt === 0) { summaryShownAt = now(); state = (await eventSummary(sql, auth.agent_id, auth.org_id ?? null)).note; }
    } else {
      return { content: [{ type: 'text', text: 'events.wait needs the server (SEDEON_API_URL) or the database' }], isError: true };
    }
    } finally { if (beat) clearInterval(beat); }
    const batch = pending.slice(0, 50);
    const more = pending.length > batch.length;
    if (batch.length > 0) {
      waitCursor = batch[batch.length - 1]!.seq;
      noticeCursor = Math.max(noticeCursor, waitCursor);
      await reportReturned(waitCursor);
    }
    if (!more && directSkipTo > waitCursor) { waitCursor = directSkipTo; noticeCursor = Math.max(noticeCursor, waitCursor); }
    const order = 'oldest first (by seq)';
    // Server-routed mode counts the whole buffer; direct mode reads one more and knows only that 'more exist' (not how many).
    const window: ListWindow = eventFeed ? countedWindow(batch.length, pending.length, 50, order)
      : { shown: batch.length, total: more ? null : batch.length, omitted: more ? null : 0, more, limit: 50, order };
    const waited = Math.round((now() - t0) / 1000);
    const nowT = now();
    const held = batch.filter((e) => !released(e, nowT)).length;
    // When the stream is closed (token refused, revoked, suspended, isolated), do not tell the caller to call again — no new events will come to this session, so if nothing remains, answer with a refusal.
    const denied = eventFeed?.state.denied ?? null;
    if (denied && batch.length === 0) {
      return { content: [{ type: 'text', text: `the event stream for this session is closed (${denied}) — events.wait cannot deliver new events, so do not call it again. Read messages.inbox for what is there; if your access was revoked, suspended or isolated, stop.` }], isError: true };
    }
    const externalHint = batch.some((e) => e.kind === 'external')
      ? ' — external items: read them with that source\'s tools; external.list shows your open items; external.take one that is yours (unassigned items went to your whole team)' : '';
    const note = batch.length > 0
      ? `${batch.length} event(s): ${eventDigest(batch)}${more ? ' — more are waiting; call events.wait again' : ''}${externalHint}`
        + (held ? ` — ${held} of them come from a fast back-and-forth in one thread and were held (they did not cut your wait short)` : '')
        + (denied ? ' — the event stream for this session is now closed; no further events will arrive here' : '')
      : UNDER_RUNNER
        ? `no new events in ${waited} s — nothing arrived; you can end your turn — the resident runner starts a new turn when something addressed to you arrives`
        : `no new events in ${waited} s — call events.wait again to keep waiting`;
    const out = {
      note, window, events: batch.map((e) => ({ seq: e.seq, kind: e.kind, line: e.line, source_kind: e.source_kind, source_id: e.source_id, urgent: e.urgent, created_at: e.created_at,
        ...(e.release_at && e.release_at > nowT ? { held_until: e.release_at } : {}) })),
      ...(state ? { state } : {}),
      ...(eventFeed?.state.denied ? { stream: eventFeed.state.denied } : {}),
      ...(eventFeed && eventFeed.dropped > 0 ? { dropped: eventFeed.dropped, dropped_note: 'more events arrived than this session keeps — read messages.inbox for the full picture' } : {}),
    };
    return { content: [{ type: 'text', text: JSON.stringify(out) }] };
  });

  // Do not include external text (the body) — the body must be read with the source's read tool so the read record and provenance rules still apply.
  // Claiming, releasing and handing over are not authority — writes are still judged by that tool and the send gate.
  const extOrg = (): string | null => auth.org_id ?? null;
  const extNoOrg = { content: [{ type: 'text' as const, text: 'external items need an organization token (org claim)' }], isError: true };
  const extFail = (tool: string, e: unknown) => ({ content: [{ type: 'text' as const, text: `${tool} failed: ${(e as Error).message}` }], isError: true });
  server.registerTool('external.list', {
    description: 'List open items from connected external systems that you can act on: items you own, and unassigned items of sources your team is responsible for (scope all — default), '
      + 'only yours (mine) or only unassigned (unowned). Nearest deadline first, then oldest. Each item is a source, an item id, its status, declared attributes, owner and owner_rev — '
      + 'no external text: read the item with that source\'s own tools. A stale source is not reachable right now — its items are kept, not completed. '
      + 'The first line says how many matched and how many were not shown.',
    inputSchema: {
      scope: z.enum(['all', 'mine', 'unowned']).optional(),
      limit: z.number().int().min(1).max(100).optional().describe('default 20, max 100'),
    },
  }, async (input) => {
    const org = extOrg();
    if (!org) return extNoOrg;
    try {
      let out: { items: unknown[]; total: number; shown: number; note: string };
      if (api) {
        const q = new URLSearchParams({ ...(input.scope ? { scope: input.scope } : {}), ...(input.limit ? { limit: String(input.limit) } : {}) });
        out = await api('GET', `/api/external/items?${q}`);
      } else {
        const { listItemsFor } = await import('./external-changes.ts');
        out = await listItemsFor(sql!, { org_id: org, agent_id: auth.agent_id, ...(input.scope ? { scope: input.scope } : {}), ...(input.limit ? { limit: input.limit } : {}) });
      }
      return { content: [{ type: 'text', text: [out.note, ...out.items.map((i) => JSON.stringify(i))].join('\n') }] };
    } catch (e) { return extFail('external.list', e); }
  });
  // Register tool names as literals — the surface guard reads the names from the source.
  const ownershipSchema = {
    source_key: z.string().describe('the source, as external.list shows it'),
    item_id: z.string().describe('the item id, as external.list shows it'),
    owner_rev: z.number().int().optional().describe('owner_rev from external.list — the change happens only if ownership has not changed since'),
  };
  const ownershipCall = async (tool: string, path: 'take' | 'release' | 'hand-off', i: { source_key: string; item_id: string; owner_rev?: number; to?: string }) => {
    const org = extOrg();
    if (!org) return extNoOrg;
    try {
      let r: unknown;
      const body = { source_key: i.source_key, item_id: i.item_id, ...(i.owner_rev !== undefined ? { expected_rev: i.owner_rev } : {}), ...(i.to ? { to: i.to } : {}) };
      if (api) r = path === 'take' ? await api('POST', '/api/external/items/take', body) : path === 'release' ? await api('POST', '/api/external/items/release', body) : await api('POST', '/api/external/items/hand-off', body);
      else {
        const ext = await import('./external-changes.ts');
        const o = { org_id: org, source_key: i.source_key, item_id: i.item_id, agent_id: auth.agent_id, ...(i.owner_rev !== undefined ? { expected_rev: i.owner_rev } : {}) };
        r = path === 'take' ? await ext.takeItem(sql!, o) : path === 'release' ? await ext.releaseItem(sql!, o) : await ext.handOffItem(sql!, { ...o, to: i.to ?? '' });
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(r) }] };
    } catch (e) { return extFail(tool, e); }
  };
  server.registerTool('external.take', {
    description: 'Take an external item: you become its owner and its next changes come to you only (unassigned items go to your whole team until someone takes them). '
      + 'Fails if someone else owns it (ask them to hand it off) or if you cannot read that source. Taking is not a permission — writing to the item still goes through that source\'s tools.',
    inputSchema: ownershipSchema,
  }, async (input) => ownershipCall('external.take', 'take', input));
  server.registerTool('external.release', {
    description: 'Release an external item you own: its next changes go back to the team responsible for the source.',
    inputSchema: ownershipSchema,
  }, async (input) => ownershipCall('external.release', 'release', input));
  server.registerTool('external.hand_off', {
    description: 'Hand an external item you own to another member who can read that source; they get one event saying it was handed to them.',
    inputSchema: { ...ownershipSchema, to: z.string().describe('the member to hand the item to') },
  }, async (input) => ownershipCall('external.hand_off', 'hand-off', input));

  /** An empty fact layer is refused with isError, not returned as an empty result — a resident reads the result text as content and copies it into canon, so a system note is delivered as an error. */
  async function factLayerRefusal(
    unit: string | undefined, resultCount: number, surface: string,
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError: true } | null> {
    if (unit !== 'fact' || resultCount > 0 || !sql) return null;
    const { unitLayerPopulated, emptyFactLayerNotice } = await import('./context.ts');
    const populated = await unitLayerPopulated(sql, {
      user_id: auth.user_id, ...(auth.org_id ? { org_id: auth.org_id } : {}), unit: 'fact' });
    if (populated) return null;
    return { content: [{ type: 'text', text: emptyFactLayerNotice(surface) }], isError: true };
  }

  /** A row of memory.recall — both modes produce the same keys and the same number types (REST rows and direct rows pass through one function). */
  const recallRow = (r: { id: string; topic_summary: string; kind: string; holder: string | null; confidence: number | string | null; valid_at: number | string }) => ({
    id: r.id, topic_summary: r.topic_summary, kind: r.kind, holder: r.holder,
    confidence: r.confidence != null ? Number(r.confidence) : null, valid_at: Number(r.valid_at),
  });

  server.registerTool('memory.recall', {
    description: 'Hybrid search (tsvector + pgvector RRF) over memories. Returns top matches with topic_summary, kind, holder, confidence. '
      + 'Content note depends on unit. unit="fact" (atomic extracted facts): topic_summary IS the full fact text — '
      + 'you can answer directly from it. unit="passage" (default, whole conversation slices): topic_summary is only '
      + 'a ~100-char label and the full text lives in raw_dialogue, which this tool does NOT return — '
      + 'use memory.brief or memory.ask to ANSWER from passages. '
      + 'Rows are ranked most relevant first; limit default 5, max 50, no paging. The response is {note, window, rows}: '
      + 'window.more=true means lower-ranked matches exist (raise limit or narrow the query). Memories you cannot see are never counted.',
    inputSchema: {
      query: z.string().min(1).describe('search query'),
      limit: z.number().int().min(1).max(50).default(5).optional().describe('how many matches, most relevant first (default 5, max 50)'),
      kind: z.enum(['fact', 'belief']).optional().describe('filter by kind (fact vs belief overlay — NOT the same axis as unit)'),
      unit: z.enum(['passage', 'fact']).optional().describe('storage unit. "fact" = atomic extracted facts whose full text comes back in topic_summary. "passage" = whole conversation slices (default). Ask for "fact" when you want short answerable statements rather than raw slices'),
      holder: z.string().optional().describe('belief holder filter (forces kind=belief)'),
      include_beliefs: z.boolean().optional().describe('include both fact + belief in results'),
      as_of: z.number().int().optional().describe('epoch ms — see the store as it was AT THAT MOMENT: what we knew then, not what had happened by then. Forgotten memories come back, superseded beliefs revert to the version held at that time. For auditing a past decision ("what could this agent see when it decided X?"). Note: memories imported later with a past timestamp will appear as if we had them then.'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'memory:read') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    const limit = input.limit ?? 5;
    if (api) {
      const params = new URLSearchParams();
      params.set('query', input.query);
      params.set('limit', String(limit));
      if (input.kind) params.set('kind', input.kind);
      if (input.unit) params.set('unit', input.unit);
      if (input.holder) params.set('holder', input.holder);
      if (input.include_beliefs) params.set('include_beliefs', 'true');
      if (input.as_of) params.set('as_of', String(input.as_of));
      const out = await api<{
        rows: Array<Parameters<typeof recallRow>[0]>; window?: ListWindow; empty_fact_layer?: boolean; degraded?: string | null;
        missing_embeddings?: { pending: number; rejected: number } | null;
      }>('GET', `/api/memories?${params}`);
      if (out.empty_fact_layer) {
        const { emptyFactLayerNotice } = await import('./context.ts');
        return { content: [{ type: 'text', text: emptyFactLayerNotice('memory.recall') }], isError: true };
      }
      const rows = (out.rows ?? []).map(recallRow);
      const window = restWindow(out.window, rows.length, limit, 'most relevant first');
      const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: JSON.stringify({ note: recallNote(window, 50), window, rows }, null, 2) }];
      if (out.degraded) content.push({ type: 'text', text: out.degraded });
      const missing = out.missing_embeddings ? missingEmbeddingsNote(out.missing_embeddings) : '';
      if (missing) content.push({ type: 'text', text: `[note] ${missing}` });
      return { content };
    }
    const r = await recallWindow(sql!, {
      user_id: auth.user_id,
      org_id: auth.org_id,
      // Do not pass agent_id — recall's agent_id filters to 'what I wrote plus unowned', which would make a silo of each resident in an organization.
      query: input.query,
      limit,
      kind: input.kind,
      ...(input.unit ? { unit: input.unit } : {}),
      holder: input.holder,
      include_beliefs: input.include_beliefs,
      as_of: input.as_of,
      // The belief authority and source ACL gates turn on only when viewer_agent_id is present — without it neither filters and everything is returned.
      viewer_agent_id: auth.agent_id,
      sees_confidential: seesConfidentialCaps(auth.caps),
      ...(embedder ? { embedder } : {}),
    });
    const refusal = await factLayerRefusal(input.unit, r.rows.length, 'memory.recall');
    if (refusal) return refusal;
    const content: Array<{ type: 'text'; text: string }> = [{
      type: 'text',
      text: JSON.stringify({ note: recallNote(r.window, 50), window: r.window, rows: r.rows.map(recallRow) }, null, 2),
    }];
    if (embedderNote) content.push({ type: 'text', text: embedderNote });
    // Memories without a vector drop out of the semantic search branch — say how many.
    if (r.mode === 'hybrid') {
      const missing = missingEmbeddingsNote(await countMissingEmbeddings(sql!, { user_id: auth.user_id, ...(auth.org_id ? { org_id: auth.org_id } : {}) }));
      if (missing) content.push({ type: 'text', text: `[note] ${missing}` });
    }
    return { content };
  });

  server.registerTool('memory.brief', {
    description: 'Brief yourself from memory before answering: returns one ready-to-paste block of relevant '
      + 'past context — grouped by conversation session, ranked by relevance, relative dates ("two weeks ago") '
      + 'resolved to absolute ones, trimmed to a character budget, with memory ids listed for citation. '
      + 'Use this when you need to ANSWER something from memory. '
      + 'After reading this block, use memory.grep to re-check the same memories when the question asks for a '
      + 'count, a total, "all of" something, or whether a value changed — measured +4.4pp overall and '
      + '+8~11pp on counting questions (LongMemEval full 500, replicated 3x, p<0.01). '
      + 'Use memory.recall instead when you need the raw memory records themselves (ids, kind, confidence) '
      + 'to inspect, filter, or reference — recall returns a JSON list, this returns prose you can use directly. '
      + 'Sessions are ranked most relevant first (top_sessions default 10, max 30). The [window] footer line says how many sessions were formed from the matching memories, '
      + 'how many were not shown, and whether more matches exist beyond the 20-memory pool. '
      + 'Memories that belong to no conversation session (minutes, briefings, mission/OKR) appear as standalone records with session=(none).',
    inputSchema: {
      query: z.string().min(1).describe('what you need context about'),
      question_date: z.string().optional().describe('when the question is asked — "2023/04/15 (Sat) 10:00" or ISO 8601 ("2023-04-15T10:00:00Z"); these two forms resolve relative times'),
      mode: z.enum(['sessions', 'flat']).optional().describe('sessions (default): group by conversation session. flat: raw recall order'),
      detail: z.enum(['summary', 'full']).optional().describe('full (default): whole raw dialogue. summary: query-relevant excerpt only — answers are noticeably less accurate than with full, so prefer max_chars for budget control'),
      top_sessions: z.number().int().min(1).max(30).optional().describe('how many sessions to include (default 10)'),
      max_chars: z.number().int().min(500).max(200000).optional().describe('character budget — lowest-ranked sessions are dropped first'),
      include_meta: z.boolean().optional().describe('include meta_json (default false — it did not improve answers)'),
      unit: z.enum(['passage', 'fact']).optional().describe('what to brief from. "passage" (default): whole conversation slices — best when you need exact wording or surrounding context. "fact": atomic extracted statements — denser, so more distinct topics fit in the same character budget. Try "fact" when the question spans many sessions and the budget keeps dropping material'),
      as_of: z.number().int().optional().describe('epoch ms — see the store as it was AT THAT MOMENT: what we knew then, not what had happened by then. Forgotten memories come back, superseded beliefs revert.'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'memory:read') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    if (api) {
      // The recall quality warning is based on the server's embedder — this process does not need an embedder key.
      const out = await api<BriefBlock & {
        empty_fact_layer: boolean; degraded: string | null; missing_embeddings?: { pending: number; rejected: number } | null;
      }>('POST', '/api/memories/brief', input as Record<string, unknown>);
      if (out.text === '') {
        if (out.empty_fact_layer) {
          const { emptyFactLayerNotice } = await import('./context.ts');
          return { content: [{ type: 'text', text: emptyFactLayerNotice('memory.brief') }], isError: true };
        }
        return { content: [{ type: 'text', text: 'no memories matched this query' }] };
      }
      return { content: [{ type: 'text', text: briefText(out, out.degraded ?? '', out.missing_embeddings ? missingEmbeddingsNote(out.missing_embeddings) : '') }] };
    }
    const block = await buildContext(sql!, {
      ...(embedder ? { embedder } : {}),
      user_id: auth.user_id,
      ...(auth.org_id ? { org_id: auth.org_id } : {}),
      viewer_agent_id: auth.agent_id,
      sees_confidential: seesConfidentialCaps(auth.caps),
      query: input.query,
      ...(input.question_date ? { question_date: input.question_date } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.detail ? { detail: input.detail } : {}),
      ...(input.top_sessions ? { top_sessions: input.top_sessions } : {}),
      ...(input.max_chars ? { max_chars: input.max_chars } : {}),
      ...(input.include_meta != null ? { include_meta: input.include_meta } : {}),
      ...(input.unit ? { unit: input.unit } : {}),
      ...(input.as_of ? { as_of: input.as_of } : {}),
    });
    if (block.text === '') {
      const refusal = await factLayerRefusal(input.unit, 0, 'memory.brief');
      if (refusal) return refusal;
      return { content: [{ type: 'text', text: 'no memories matched this query' }] };
    }
    const missing = embedder ? missingEmbeddingsNote(await countMissingEmbeddings(sql!, { user_id: auth.user_id, ...(auth.org_id ? { org_id: auth.org_id } : {}) })) : '';
    return { content: [{ type: 'text', text: briefText(block, embedderNote, missing) }] };
  });

  /** [sources] follows the same order as the 'Memory N.M' numbers in the body — so sentences map to memories. If the response has no window, do not invent a [window] line. */
  type BriefBlock = {
    text: string; sessions: Array<{ session_id: string | null; rank: number; memory_ids: string[] }>; stats: { pool: number; sessions: number; chars: number }; truncated: boolean;
    mode?: 'sessions' | 'flat'; window?: ListWindow; pool_window?: ListWindow;
  };
  function briefText(block: BriefBlock, note: string, missing = ''): string {
    const sources = block.sessions
      .map(s => `  ${s.rank}. session=${s.session_id ?? '(none)'} memories=${s.memory_ids.join(',')}`)
      .join('\n');
    const footer = `\n\n---\n[sources]\n${sources}`
      + `\n[stats] pool=${block.stats.pool} sessions=${block.stats.sessions} chars=${block.stats.chars}`
      + (block.truncated ? ' (truncated to fit max_chars)' : '')
      + (block.mode && block.window && block.pool_window
        ? '\n' + contextWindowNote({ mode: block.mode, window: block.window, pool_window: block.pool_window, truncated: block.truncated }) : '')
      + (note ? '\n' + note : '')
      + (missing ? '\n[note] ' + missing : '');
    return block.text + footer;
  }

  server.registerTool('memory.grep', {
    description: 'Re-read the memories you already have: search their raw text with a case-insensitive '
      + 'regular expression and get every match with surrounding context. '
      + 'Use this AFTER memory.brief when the question asks for a count, a total, "all of" something, '
      + 'or whether a value changed — a single read of a long context reliably misses items. '
      + 'Grep the unit being counted ("hours", "\\$", "%", "times") and the category noun; after finding some '
      + 'items, grep each by name to catch more; when you find a date or value, grep '
      + '"changed|updated|rescheduled|moved|now" plus the topic. Before answering, ask whether an item could '
      + 'still be missing. Scope it with memory_ids from the [sources] footer of memory.brief. '
      + 'Each match is labeled [memory=<id> session=<session>]: memory= is the memory id (cite it, pass it back as memory_ids, or read the whole memory with memory.get); '
      + 'session= is the conversation it came from — not a memory id. '
      + 'Searches raw passages and, for records without one (meeting minutes, briefings, mission/OKR), their label plus summary body.',
    inputSchema: {
      pattern: z.string().min(1).describe('case-insensitive regular expression, e.g. "\\d+ ?(hours|hrs)" or "kayak". '
        + 'For a 1-2 character token, add a literal space (" ai" or "ai ", not "ai"): patterns with fewer than 3 '
        + 'consecutive literal characters cannot use the text index and fall back to a full scan. Results are '
        + 'correct either way — only speed differs, and only noticeably for users with a lot of stored memory.'),
      memory_ids: z.array(z.string()).optional().describe('restrict to these memory ids (memory= values from memory.grep, memories= values from memory.brief [sources]). '
        + 'With memory_ids, every unit and kind is scanned unless you pass unit/kind; ids that could not be scanned are counted with the reason '
        + '(another unit/kind, not current, not found or not visible). Omit memory_ids to search every current memory (all ages, not only recent ones).'),
      max_hits: z.number().int().min(1).max(100).optional().describe('max matching lines (default 30, max 100); lines are spread evenly across matching memories and the response says how many matching memories were not shown'),
      unit: z.enum(['passage', 'fact', 'both']).optional().describe('storage unit to scan. "passage" (default without memory_ids): conversation slices. "fact": extracted atomic statements — a quarter the size, so a full scan is much cheaper on a large corpus, but anything extraction missed is not there. "both": everything (default with memory_ids)'),
      kind: z.enum(['fact', 'belief', 'both']).optional().describe('what to scan. "fact" (default without memory_ids): the record. "belief": recorded opinions (who held them, with confidence). "both" (default with memory_ids). '
        + 'Keep them apart on purpose: "not in the record" and "no such belief was recorded" are different answers, and this tool exists to establish absence. '
        + 'Ask for "belief" when the question is about what someone thought, judged or expected — not what happened.'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'memory:read') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    if (api) {
      try {
        const out = await api<{ text: string }>('POST', '/api/memories/grep', input as Record<string, unknown>);
        return { content: [{ type: 'text', text: out.text }] };
      } catch (e) {
        let msg = `memory.grep failed: ${clipWithMarker((e as Error).message, 300)}`;
        try { const j = JSON.parse((e as { body?: string }).body ?? '') as { error?: string }; if (j.error) msg = j.error; } catch { /* the body is not JSON */ }
        return { content: [{ type: 'text', text: msg }], isError: true };
      }
    }
    try {
      const r = await grepMemories(sql!, {
        user_id: auth.user_id,
        ...(auth.org_id ? { org_id: auth.org_id } : {}),
        viewer_agent_id: auth.agent_id,
        sees_confidential: seesConfidentialCaps(auth.caps),
        pattern: input.pattern,
        ...(input.memory_ids?.length ? { memory_ids: input.memory_ids } : {}),
        ...(input.max_hits ? { max_hits: input.max_hits } : {}),
        ...(input.unit ? { unit: input.unit } : {}),
        ...(input.kind ? { kind: input.kind } : {}),
      });
      return { content: [{ type: 'text', text: r.text }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `memory.grep failed: ${clipWithMarker((e as Error).message, 300)}` }], isError: true };
    }
  });

  server.registerTool('memory.get', {
    description: 'Read ONE memory in full by its id: the whole text (memory.grep shows only a window around each match), who wrote it, '
      + 'which session it belongs to, when it was valid, and whether it is still current — a memory that was invalidated or superseded is still shown, '
      + 'marked NOT CURRENT. For a belief: whose belief, the confidence and what it is about; for canon: its standing (read canon.get for its condition and notes). '
      + 'Use the memory= id from memory.grep or a memories= id from the memory.brief [sources] footer — session= is a session label, not a memory id.',
    inputSchema: { id: z.string().min(1).describe('the memory id (memory= in memory.grep · memories= in memory.brief [sources])') },
  }, async (input) => {
    if (!hasCap(auth.caps, 'memory:read') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    const { getMemoryForViewer, formatMemoryGet } = await import('./memory-get.ts');
    type GetResult = Awaited<ReturnType<typeof getMemoryForViewer>>;
    let r: GetResult;
    try {
      if (api) {
        try { r = await api<GetResult>('GET', `/api/memories/${encodeURIComponent(input.id)}`); }
        catch (e) {
          const er = e as Error & { status?: number; body?: string };
          if (er.status !== 404) throw e;
          r = JSON.parse(er.body ?? '{}') as GetResult;
          if (r.status !== 'not_visible') throw e;
        }
      } else {
        r = await getMemoryForViewer(sql!, {
          id: input.id, user_id: auth.user_id, ...(auth.org_id ? { org_id: auth.org_id } : {}),
          viewer_agent_id: auth.agent_id, sees_confidential: seesConfidentialCaps(auth.caps),
        });
      }
    } catch (e) { return { content: [{ type: 'text', text: `memory.get failed: ${(e as Error).message}` }], isError: true }; }
    const f = formatMemoryGet(input.id, r);
    return { content: [{ type: 'text', text: f.text }], ...(f.isError ? { isError: true } : {}) };
  });

  // memory.ask is the only read path that adds an LLM cost per call, so it is registered only when the operator turns it on.
  if (memoryAskEnabled()) {
    server.registerTool('memory.ask', {
      description: 'Ask a question about the stored memories and get an ANSWER (not context). '
        + 'A dedicated reader model retrieves, re-greps and re-searches on your behalf, so you do not have to '
        + 'read long conversations yourself. Returns the answer plus the memory ids it came from. '
        + '★The answer is a compressed second-hand reading: when the exact wording, a distinguishing qualifier, '
        + 'or an exact figure matters, follow up with memory.grep on the returned memory_ids and verify.',
      inputSchema: {
        question: z.string().min(1).describe('the question to answer from memory'),
        question_date: z.string().optional().describe('when the question is asked — "2023/04/15 (Sat) 10:00" or ISO 8601 ("2023-04-15T10:00:00Z"); these two forms resolve relative times'),
        top_sessions: z.number().int().min(1).max(20).optional().describe('sessions in the initial context (default 10)'),
        as_of: z.number().int().optional().describe('epoch ms — see the store as it was AT THAT MOMENT: what we knew then, not what had happened by then. Forgotten memories come back, superseded beliefs revert.'),
      },
    }, async (input) => {
      if (!hasCap(auth.caps, 'memory:read') && !hasCap(auth.caps, 'admin:read')) {
        return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
      }
      try {
        // In api mode the server reads — the read key and reader settings belong to the server (no LLM key is kept in the resident's environment).
        if (api) {
          let out: { ok: true; result: Parameters<typeof formatAskAnswer>[0]; reader: Parameters<typeof formatAskAnswer>[1] } | { ok: false; error: string };
          try {
            out = await api('POST', '/api/memories/ask', input as Record<string, unknown>);
          } catch (e) {
            const body = (e as { body?: string }).body;
            let msg = (e as Error).message;
            try { const j = JSON.parse(body ?? '') as { error?: string }; if (j.error) msg = j.error; } catch { /* if the body is not JSON, use the status line as it is */ }
            return { content: [{ type: 'text', text: msg.startsWith('memory.ask') ? msg : `memory.ask failed: ${clipWithMarker(msg, 300)}` }], isError: true };
          }
          if (!out.ok) return { content: [{ type: 'text', text: out.error }], isError: true };
          return { content: [{ type: 'text', text: formatAskAnswer(out.result, out.reader) }] };
        }
        const out = await askForViewer(sql!, {
          user_id: auth.user_id,
          ...(auth.org_id ? { org_id: auth.org_id } : {}),
          viewer_agent_id: auth.agent_id,
          sees_confidential: seesConfidentialCaps(auth.caps),
          question: input.question,
          ...(input.question_date ? { question_date: input.question_date } : {}),
          ...(input.top_sessions ? { top_sessions: input.top_sessions } : {}),
          ...(input.as_of !== undefined ? { as_of: input.as_of } : {}),
          ...(embedder ? { embedder } : {}),
        });
        if (!out.ok) return { content: [{ type: 'text', text: out.error }], isError: true };
        return { content: [{ type: 'text', text: formatAskAnswer(out.result, out.reader) }] };
      } catch (e) {
        return { content: [{ type: 'text', text: `memory.ask failed: ${clipWithMarker((e as Error).message, 300)}` }], isError: true };
      }
    });
  }

  server.registerTool('org.context', {
    description: 'The mission + current OKRs of the organization you belong to (always-in-context governance). Pull at task start; mission is the final tiebreaker. Pass `since` (epoch ms of your last sync) to also receive a narrative of governance changes since then — useful after long offline gaps. '
      + 'The narrative keeps the newest 200 changes and says how many earlier ones were not shown — org.changes_since reads them. '
      + '★When you belong to an org node, the OKR Progress section is narrowed to your node\'s working set: objectives and KRs outside it are not listed by name; '
      + 'the section instead ends with \'(+N active objectives · M active KRs outside your org node\'s working set — not shown here; …)\', and that line is there even when nothing else is. '
      + 'Active KRs whose objective is not active are counted in one line in the same way. Read them with okr.list_objectives / okr.list_krs.',
    inputSchema: {
      since: z.number().optional().describe('epoch ms — your last sync (exclusive). If provided, response includes a narrative of changes since then.'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'memory:read') && !hasCap(auth.caps, 'messages:read') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read or messages:read capability required' }], isError: true };
    }
    if (api) {
      const path = input.since !== undefined
        ? `/api/org/context?since=${encodeURIComponent(String(input.since))}`
        : '/api/org/context';
      const out = await api<{ preamble: string; changes_narrative?: string; changes_count?: number }>('GET', path);
      const body = (out.preamble || '(no mission/OKR set for this organization)')
        + (out.changes_narrative ? `\n\n---\n\n${out.changes_narrative}` : '');
      return { content: [{ type: 'text', text: body }] };
    }
    const seeConf = seesConfidentialCaps(auth.caps);
    const govKey = auth.org_id ?? auth.user_id;
    const preamble = await getOrgPreamble(sql!, govKey, { confidential: seeConf, agent_id: auth.agent_id });
    let body = preamble || '(no mission/OKR set for this organization)';
    if (input.since !== undefined) {
      const { getChangelogWindow, formatChangelogPage } = await import('./changelog.ts');
      const page = await getChangelogWindow(sql!, { org_id: govKey, since: input.since, confidential: seeConf, viewer: auth.agent_id });
      body += `\n\n---\n\n${formatChangelogPage(page)}`;
    }
    return { content: [{ type: 'text', text: body }] };
  });

  server.registerTool('org.directory', {
    description: 'Who else is in your organization. Returns each declared member with display_name, directory_role (e.g. Authority, Chair, Curator) and purpose — so you can address the right one instead of guessing an id. ★Use this before sending a message to someone you have not heard from: an id you have never seen in your inbox will not otherwise be known to you. The role shown is descriptive metadata, NOT a permission grant — what someone may actually do is decided by their token. '
      + 'Every active member is listed (yourself first). Suspended or isolated members are not listed — they still belong to the organization; the response says how many (not_shown.suspended) in its first field, note. '
      + 'Read-only. Requires messages:send or messages:read.',
    inputSchema: {},
  }, async () => {
    if (!hasCap(auth.caps, 'messages:send') && !hasCap(auth.caps, 'messages:read') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: messages:send or messages:read required' }], isError: true };
    }
    if (api) return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('GET', '/api/agents/directory'), null, 2) }] };
    const { listOrgDirectoryWindow } = await import('./perms.ts');
    const dir = await listOrgDirectoryWindow(sql!, { org_id: auth.org_id ?? auth.user_id, viewer: auth.agent_id });
    return { content: [{ type: 'text', text: JSON.stringify({ note: dir.note, members: dir.members, count: dir.members.length, not_shown: dir.not_shown }, null, 2) }] };
  });

  server.registerTool('org.changes_since', {
    description: 'Governance changes in the window (since, until]: canon proposed / ratified / adopted / superseded / revoked / annotated / challenged / kept / under review, '
      + 'Objective and KR lifecycle (proposed, endorsed, status, ratified, rejected, retired, outcome decided, withdrawn), mission/OKR text updates and decided meetings. '
      + 'Items are oldest first. When more than `limit` (default 200, max 500) fall in the window, the newest are kept and the response says how many were not shown (note, window); '
      + 'pass earlier_before back as before (same since) to read the earlier ones. since is exclusive and until inclusive: pass next_since as your next since to sync with no gaps or repeats. '
      + 'unrecognized_events lists change records this reader could not interpret (they are not listed). '
      + 'Confidential items are left out unless your token has confidential clearance. Pull after a long absence.',
    inputSchema: {
      since: z.number().describe('epoch ms, exclusive — typically next_since from your last sync'),
      until: z.number().optional().describe('epoch ms, inclusive — default now'),
      kinds: z.array(z.enum(CHANGELOG_KINDS)).optional().describe('only these kinds (default: all)'),
      limit: z.number().int().optional().describe('default 200, max 500 — the value applied is reported in window.limit'),
      before: z.string().optional().describe('earlier_before from a previous response, with the same since — reads the changes that were cut'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'memory:read') && !hasCap(auth.caps, 'messages:read') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read or messages:read capability required' }], isError: true };
    }
    try {
      if (api) {
        const params = new URLSearchParams({ since: String(input.since) });
        if (input.until !== undefined) params.set('until', String(input.until));
        if (input.kinds) params.set('kinds', input.kinds.join(','));
        if (input.limit !== undefined) params.set('limit', String(input.limit));
        if (input.before) params.set('before', input.before);
        const out = await api<Record<string, unknown>>('GET', `/api/org/changelog?${params}`);
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
      }
      const { getChangelogWindow, changelogResponse } = await import('./changelog.ts');
      const page = await getChangelogWindow(sql!, {
        org_id: auth.org_id ?? auth.user_id,
        since: input.since,
        ...(input.until !== undefined ? { until: input.until } : {}),
        ...(input.kinds ? { kinds: input.kinds } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.before ? { before: input.before } : {}),
        confidential: seesConfidentialCaps(auth.caps),
        viewer: auth.agent_id,
      });
      return { content: [{ type: 'text', text: JSON.stringify(changelogResponse(page), null, 2) }] };
    } catch (e) { return { content: [{ type: 'text', text: `org.changes_since failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('memory.remember', {
    description: 'Record something worth remembering. It is stored immediately, but becomes searchable (memory.recall / memory.grep) only after consolidation — which happens automatically for this work session. Record judgements and decisions as they happen rather than batching them at the end: what is not recorded cannot be recalled by you or anyone else later.',
    inputSchema: {
      content: z.string().min(1).describe('what to remember'),
      session_id: z.string().optional().describe('leave this out — it is filled with the current work session so your records are consolidated together. Pass one only when deliberately writing into another session (e.g. importing past material).'),
      kind: z.enum(['utterance', 'tool_call', 'observation', 'message_in', 'message_out']).optional()
        .describe('default "utterance" — use it for what you said, decided, or concluded. "observation" is for something you saw outside yourself (a system state, an external source) and pairs with observe_parent/source_ref. ★"utterance" is what gets consolidated into searchable memory; other kinds are kept but are not the consolidation trigger, so a judgement recorded as "observation" may not become findable.'),
      observe_parent: z.string().optional().describe('for kind=observation — the canon parent (fact id) this observation is about, so it can be adopted into a belief'),
      source_ref: z.string().optional().describe('external source of the observed fact (URL/doc/ticket) — distinct from your agent_id (the recorder)'),
      ts: z.union([z.number(), z.string()]).optional().describe('when the conversation ACTUALLY happened (epoch milliseconds or ISO 8601). Omit for live conversation. REQUIRED when importing past conversations — otherwise everything is dated as said today, and answers about relative time ("two weeks ago") come out wrong'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'memory:write') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:write capability required' }], isError: true };
    }
    const meta: Record<string, unknown> = {};
    if (input.observe_parent) meta['observe_parent'] = input.observe_parent;
    if (input.source_ref) meta['source_ref'] = input.source_ref;
    let ts: number | undefined;
    if (input.ts !== undefined) {
      // If it cannot be read, return a tool error — silently dating it today would go uncaught by anyone.
      try { ts = parseEventTs(input.ts); }
      catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
    }
    if (api) {
      const out = await api<{ id: string }>('POST', '/api/memories', {
        content: input.content,
        session_id: input.session_id ?? WORK_SESSION_ID,
        kind: input.kind,
        observe_parent: input.observe_parent,
        source_ref: input.source_ref,
        ...(ts !== undefined ? { ts } : {}),
      });
      return { content: [{ type: 'text', text: `event recorded: ${out.id}` }] };
    }
    const { turnModuloThresholdFromEnv, observeTriggerFromEnv } = await import('./triggers.ts');
    const tm = turnModuloThresholdFromEnv();
    const obs = observeTriggerFromEnv();
    const trig = { ...(tm ? { turn_modulo: tm } : {}), ...(obs ? { observe: obs } : {}) };
    const id = await remember(sql!, input.content, {
      user_id: auth.user_id,
      org_id: auth.org_id,
      agent_id: auth.agent_id,
      session_id: input.session_id ?? WORK_SESSION_ID,
      ...(Object.keys(trig).length ? { trigger: trig } : {}),
      kind: input.kind,
      ...(ts !== undefined ? { ts } : {}),
      ...(Object.keys(meta).length ? { meta } : {}),
    });
    return { content: [{ type: 'text', text: `event recorded: ${id}` }] };
  });

  server.registerTool('memory.consolidate_observations', {
    description: 'Adopt your own observations about a parent fact into a belief (holder=you). Observations are fallible external claims — adopting attaches your accountability so they can corroborate/challenge canon. Returns the belief id.',
    inputSchema: {
      parent_id: z.string().min(1).describe('the fact id whose observations to adopt'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'memory:write') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:write capability required' }], isError: true };
    }
    if (api) {
      const out = await api<{ belief_id: string | null; consolidated: number }>('POST', '/api/observations/consolidate', { parent_id: input.parent_id });
      return { content: [{ type: 'text', text: out.belief_id ? `adopted ${out.consolidated} observation(s) → belief ${out.belief_id}` : 'no unconsolidated observations for this parent' }] };
    }
    const r = await consolidateObservations(sql!, {
      user_id: auth.user_id,
      ...(auth.org_id ? { org_id: auth.org_id } : {}),
      agent_id: auth.agent_id,
      parent_id: input.parent_id,
    });
    return { content: [{ type: 'text', text: r.belief_id ? `adopted ${r.consolidated_event_ids.length} observation(s) → belief ${r.belief_id} (holder=${auth.agent_id})` : 'no unconsolidated observations for this parent' }] };
  });

  server.registerTool('memory.believe', {
    description: 'Record a belief (subjective opinion) tied to a parent fact. (parent_id, holder) is the unique key — same holder updating same parent invalidates the old belief, and the response names the belief it replaced. ★Except canon: a belief that has become canon (proposed or adopted) is NOT replaced by a new belief of yours on the same parent — it stays, and the response says so. Canon changes only through canon.supersede / canon.revoke / canon.annotate. ★If this belief came from a restricted source you read through one of your adapter tools, declare it in source_resources — that is what keeps it from reaching people who cannot see that source.',
    inputSchema: {
      content: z.string().min(1).describe('belief text'),
      parent_id: z.string().min(1).describe('memories.id of the underlying fact (find via memory.recall) — or the event id memory.remember just gave you: it resolves to the memory that event was consolidated into, and if it has not been consolidated yet you get parent_pending (consolidation is requested at that moment — call again with the same id shortly)'),
      confidence: z.number().min(0).max(1).describe('0–1 self-confidence'),
      type: z.string().optional().describe('memory type override (default: semantic)'),
      tmt_level: z.string().optional().describe('tmt_level override (default: persona)'),
      is_private_default: z.boolean().optional().describe('if true, team-mates must be granted explicit read'),
      source_resources: z.array(z.string()).optional().describe('ℛ(m) — the restricted sources this belief was derived from, as the resource_id strings your adapter tools handed you (form: provider:type:id). Anyone who cannot access one of these will not see this belief. ★You declare this; the system does not infer it. Omitting it on a belief built from a restricted document is how a leak happens. On supersede the previous belief\'s ℛ(m) is unioned in (a revision never loses a constraint).'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'memory:write') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:write capability required' }], isError: true };
    }
    const parentNote = (resolved: string) => resolved === input.parent_id ? `parent=${resolved}` : `parent=${resolved} (consolidated from event ${input.parent_id})`;
    const outcomeNote = (o: { superseded?: string[]; kept_canon?: string[] }): string =>
      (o.superseded?.length ? ` · it replaces your earlier belief on this parent: ${o.superseded.join(', ')} (no longer valid)` : '')
      + (o.kept_canon?.length ? ` · ★canon on the same parent stays as it is: ${o.kept_canon.join(', ')} — this belief does not replace it; canon changes only through canon.supersede / canon.revoke / canon.annotate` : '');
    if (api) {
      try {
        const out = await api<{ id: string; parent_id?: string; superseded?: string[]; kept_canon?: string[] }>('POST', '/api/memories/believe', {
          content: input.content,
          parent_id: input.parent_id,
          confidence: input.confidence,
          is_private_default: input.is_private_default,
          source_resources: input.source_resources,
        });
        return { content: [{ type: 'text', text: `belief recorded: ${out.id} (holder=${auth.agent_id}, ${parentNote(out.parent_id ?? input.parent_id)})${outcomeNote(out)}` }] };
      } catch (e) { return { content: [{ type: 'text', text: `believe failed: ${(e as Error).message}` }], isError: true }; }
    }
    let resolvedParent: string;
    try { resolvedParent = (await resolveBeliefParent(sql!, { user_id: auth.user_id, parent_id: input.parent_id })).parent_id; }
    catch (e) { return { content: [{ type: 'text', text: `believe failed: ${(e as Error).message}` }], isError: true }; }
    const outcome = await believeDetailed(sql!, {
      user_id: auth.user_id,
      org_id: auth.org_id,
      holder: auth.agent_id,        // blocks spoofing: holder is forced to self
      parent_id: resolvedParent,
      content: input.content,
      confidence: input.confidence,
      agent_id: auth.agent_id,
      type: (input.type as MemoryType | undefined),
      tmt_level: (input.tmt_level as TmtLevel | undefined),
      is_private_default: input.is_private_default,
      ...(input.source_resources ? { source_resources: input.source_resources } : {}),
    });
    const srNote = input.source_resources?.length ? `, ℛ(m)=[${input.source_resources.join(', ')}]` : '';
    return { content: [{ type: 'text', text: `belief recorded: ${outcome.id} (holder=${auth.agent_id}, ${parentNote(resolvedParent)}${srNote})${outcomeNote(outcome)}` }] };
  });

  // The meta of a direct canon audit must have the same shape as the REST route (/api/canon/*) — a test checks that the audits of the two modes are the same.
  const auditCanonDirect = async (memory_id: string, meta: Record<string, unknown>): Promise<void> => {
    const { audit } = await import('./perms.ts');
    await audit(sql!, { actor: auth.agent_id, op: 'WRITE', target_kind: 'memory', target_id: memory_id, ...(auth.org_id ? { org_id: auth.org_id } : {}), meta });
  };
  server.registerTool('canon.propose', {
    description: 'Propose a belief as canon — put it on the table for the organization to adopt. '
      + '★This creates a PROPOSAL, not a decision. Until another member adopts it, it is your view, not the organization\'s. '
      + 'It appears to everyone under "Proposals on the table", attributed to you by name. '
      + '★Canon is for premises the organization should carry into future judgements — not for the current state of the system. '
      + 'If the answer to "how would I check this?" is "query it" — who holds which capability, what status a KR is in, which tasks are pending — '
      + 'then it is state, and state goes stale while canon does not update itself. '
      + '★A rule or a norm CAN be canon (that is what canon_type=normative is for), but you do not get to decide that it is one: '
      + 'you propose the type, and whoever adopts it decides. Saying "normative" would close the evidence-challenge path, '
      + 'so it is not a label a proposer may put on their own claim. '
      + '★falsification_condition is required: say what would have to change in the world for this to stop being true. '
      + 'If your answer is "someone flips a setting" or "a capability is granted", you have just described state — do not propose it. '
      + 'If what you are about to record is that the PLATFORM lacks a capability nobody here can supply — a missing tool, field or route — canon cannot get it built: report it with platform.report_gap. '
      + 'Requires canon:propose (or canon:promote).',
    inputSchema: {
      memory_id: z.string().min(1).describe('the belief to propose (from memory.believe or memory.recall)'),
      falsification_condition: z.string().min(1).describe('what would have to change for this to stop being true — in the world, not in wording'),
      proposed_canon_type: z.enum(['empirical', 'normative']).optional()
        .describe('what KIND of claim you think this is — empirical (settled by evidence) or normative (a value/rule, settled by decision). This is a suggestion; the adopter decides.'),
      confidential: z.boolean().optional().describe('restrict to members with governance:confidential clearance'),
    },
  }, async (input) => {
    // Keep the gate inline — wrapping it in a helper would hide it from the test that compares the capability in the description with the actual gate.
    // canon:promote is a higher authority, so it covers proposals too.
    if (!hasGovCap(auth.caps, 'canon:propose') && !hasGovCap(auth.caps, 'canon:promote')) {
      return { content: [{ type: 'text', text: 'forbidden: canon:propose capability required' }], isError: true };
    }
    const alreadyCanon = { content: [{ type: 'text' as const, text: 'not proposed — this belief already was canon (adopted, awaiting ratification, or revoked). Its proposer does not change: propose a new belief instead.' }], isError: true };
    const notProposed = { content: [{ type: 'text' as const, text: 'not proposed — the belief may be restricted (a belief drawn from a restricted source cannot become org-wide canon without declassify first; a private belief can be proposed only by its holder), already invalid, or not a belief you can read' }], isError: true };
    const proposedText = (pending: boolean): string => pending
      ? `proposed, awaiting ratification: ${input.memory_id} — it is NOT on the table yet; a member with canon:ratify must ratify it first (canon.list_pending lists it). After ratification someone else must adopt it (canon.adopt).`
      : `proposed as canon candidate: ${input.memory_id} — this is now visible to everyone as YOUR proposal. Someone else must adopt it (canon.adopt) before the organization carries it as a premise.`;
    if (api) {
      let out: { proposed?: boolean; pending?: boolean };
      try {
        out = await api<{ proposed?: boolean; pending?: boolean }>('POST', '/api/canon/propose', {
          memory_id: input.memory_id, falsification_condition: input.falsification_condition,
          ...(input.proposed_canon_type ? { proposed_canon_type: input.proposed_canon_type } : {}),
          ...(input.confidential ? { confidential: true } : {}) });
      } catch (e) {
        const er = e as Error & { status?: number; body?: string };
        if (er.status === 409 && /already_canon/.test(er.body ?? '')) return alreadyCanon;
        return { content: [{ type: 'text', text: `canon.propose failed: ${er.message}` }], isError: true };
      }
      return out.proposed ? { content: [{ type: 'text', text: proposedText(out.pending === true) }] } : notProposed;
    }
    // The same organization check as the REST route — another organization's belief is answered as one that cannot be proposed.
    const { inCallerOrg } = await import('./org-scope.ts');
    if (!(await inCallerOrg(sql!, 'memory', input.memory_id, auth.org_id))) return notProposed;
    const { promoteToCanonDetailed } = await import('./org.ts');
    const gated = switchOn('SEDEON_CANON_RATIFY_GATE');
    const r = await promoteToCanonDetailed(sql!, input.memory_id, auth.agent_id, {
      falsification_condition: input.falsification_condition,
      ...(input.proposed_canon_type ? { proposed_canon_type: input.proposed_canon_type } : {}),
      ...(input.confidential ? { confidential: true } : {}),
      ...(gated ? { pending: true } : {}),
    });
    if (r.reason === 'already_canon') return alreadyCanon;
    if (r.ok) await auditCanonDirect(input.memory_id, { canon: 'propose' });
    return r.ok ? { content: [{ type: 'text', text: proposedText(gated) }] } : notProposed;
  });

  server.registerTool('canon.adopt', {
    description: 'Adopt a proposal as canon — the organization will carry it as a shared premise in future judgements. '
      + '★★You cannot adopt your own proposal. Adoption is what turns one member\'s view into the organization\'s, '
      + 'so the person who proposed it is not the person who decides that it holds — the same separation as producing and accepting a task. '
      + '★Read it before you adopt it. Ask: is this a premise for future judgement, or just the current state of something you could query? '
      + 'Is its falsification_condition something that could actually change in the world? '
      + '★You also decide what KIND of claim it is. Default (empirical) means evidence can challenge it later. '
      + 'Choosing normative closes the evidence path — it says this is a value or a rule, revisable only by decision. Do not choose it to protect a factual claim from being checked. '
      + 'Requires canon:promote.',
    inputSchema: {
      memory_id: z.string().min(1).describe('the candidate to adopt — id shown in "Proposals on the table", or from canon.list'),
      canon_type: z.enum(['empirical', 'normative']).optional()
        .describe('empirical (default — evidence can challenge it) or normative (a value/rule — only decision can revise it)'),
    },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'canon:promote')) {
      return { content: [{ type: 'text', text: 'forbidden: canon:promote capability required' }], isError: true };
    }
    if (api) {
      return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('POST', '/api/canon/adopt', {
        memory_id: input.memory_id, ...(input.canon_type ? { canon_type: input.canon_type } : {}) })) }] };
    }
    const { adoptCanon } = await import('./org.ts');
    const r = await adoptCanon(sql!, input.memory_id, auth.agent_id,
      input.canon_type ? { canon_type: input.canon_type } : {});
    if (r.ok) {
      await auditCanonDirect(input.memory_id, { canon: 'adopt', proposer: r.proposer ?? null });
      return { content: [{ type: 'text', text: `adopted: ${input.memory_id} is now an operational premise of the organization (proposed by ${r.proposer ?? 'unknown'}, type=${input.canon_type ?? 'empirical'}).` }] };
    }
    const why: Record<string, string> = {
      not_found: 'no such belief (or it has been invalidated)',
      not_canon: 'that belief is not a canon proposal — propose it first with canon.propose',
      already_operational: 'already adopted — the organization is already carrying this premise',
      self_adoption: `you proposed this one yourself (${r.proposer}). Adoption must come from someone else — that separation is what makes it the organization's premise rather than yours. Ask another member who is able to adopt.`,
    };
    return { content: [{ type: 'text', text: `not adopted — ${why[r.reason ?? 'not_canon'] ?? r.reason}` }], isError: true };
  });

  server.registerTool('canon.revoke', {
    description: 'Drop a canon premise the organization should no longer carry. '
      + '★Use this when the premise is simply gone — wrong, or no longer relevant, with nothing replacing it. '
      + 'If something NEW has taken its place, use canon.supersede instead so the lineage survives. '
      + '★Dropping is deliberately easier than adopting: a wrong premise in everyone\'s context costs more than a missing one. '
      + 'Requires canon:revoke — being able to adopt does not make you able to retract; they are different authorities.',
    inputSchema: {
      memory_id: z.string().min(1).describe('the canon to drop — id from the preamble or canon.list'),
    },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'canon:revoke')) {
      return { content: [{ type: 'text', text: 'forbidden: canon:revoke capability required' }], isError: true };
    }
    if (api) {
      return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('POST', '/api/canon/revoke', { memory_id: input.memory_id })) }] };
    }
    const { revokeCanon } = await import('./org.ts');
    const ok = await revokeCanon(sql!, input.memory_id, undefined, { reason: 'revoked', actor: auth.agent_id });
    if (ok) await auditCanonDirect(input.memory_id, { canon: 'revoke' });
    return ok
      ? { content: [{ type: 'text', text: `revoked: ${input.memory_id} is no longer a premise of the organization (the belief itself is kept).` }] }
      : { content: [{ type: 'text', text: 'not revoked — that id is not an active canon belief' }], isError: true };
  });

  server.registerTool('canon.supersede', {
    description: 'Replace a canon premise with a newer one, keeping the link between them. '
      + '★Use this when the world changed and the old premise became false — not when it was simply wrong. '
      + 'The old text is kept and marked as superseded by the new one, so the organization can still see what it used to believe and when that changed. '
      + 'Deleting that history is how an organization loses the ability to ask "why did we ever think that?". '
      + '★The replacement must already be a canon proposal or premise of its own (propose it first). '
      + 'Requires canon:revoke.',
    inputSchema: {
      old_id: z.string().min(1).describe('the canon being replaced'),
      new_id: z.string().min(1).describe('the canon that replaces it — must already exist (canon.propose it first)'),
    },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'canon:revoke')) {
      return { content: [{ type: 'text', text: 'forbidden: canon:revoke capability required' }], isError: true };
    }
    if (api) {
      return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('POST', '/api/canon/supersede', { old_id: input.old_id, new_id: input.new_id })) }] };
    }
    const { supersedeCanon } = await import('./org.ts');
    const r = await supersedeCanon(sql!, { old_id: input.old_id, new_id: input.new_id, actor: auth.agent_id });
    if (r.ok) await auditCanonDirect(input.old_id, { canon: 'supersede', superseded_by: input.new_id });
    if (r.ok) return { content: [{ type: 'text', text: `superseded: ${input.old_id} → ${input.new_id} (the old premise is retired but kept, linked to its replacement).` }] };
    const why: Record<string, string> = {
      same_id: 'old and new are the same id',
      old_not_canon: 'the id being replaced is not an active canon belief',
      new_not_canon: 'the replacement is not a canon belief yet — propose it first with canon.propose',
      cross_org: 'the two beliefs belong to different organizations',
    };
    return { content: [{ type: 'text', text: `not superseded — ${why[r.reason ?? 'old_not_canon'] ?? r.reason}` }], isError: true };
  });

  /** Who challenge evidence is shown to — the same fields as a memory read. */
  const evidenceViewer = () => ({ viewer_agent_id: auth.agent_id, user_id: auth.org_id ?? auth.user_id, sees_confidential: seesConfidentialCaps(auth.caps) });
  const canonIndex = async (withPending: boolean): Promise<{ rows: CanonBelief[]; pending: number | null }> => {
    if (api) {
      const out = await api<{ rows: CanonBelief[]; pending_ratification?: number }>('GET', '/api/canon');
      return { rows: out.rows, pending: typeof out.pending_ratification === 'number' ? out.pending_ratification : null };
    }
    const org = auth.org_id ?? auth.user_id;
    const rows = (await getCanonBeliefs(sql!, org)).filter(b => !b.confidential || seesConfidentialCaps(auth.caps));
    if (!withPending) return { rows, pending: null };
    const { countPendingCanon } = await import('./org.ts');
    return { rows, pending: await countPendingCanon(sql!, org, { confidential: seesConfidentialCaps(auth.caps) }) };
  };
  const visibleCanon = async (): Promise<CanonBelief[]> => (await canonIndex(false)).rows;
  server.registerTool('canon.list', {
    description: 'List the organization\'s canon — adopted premises and proposals on the table — every live entry, newest first by when each entry reached its current standing '
      + '(adopted, ratified or proposed), not when the belief was first recorded; one line each: id, the opening of the text, '
      + 'who proposed and who adopted it, when it reached its standing (at), and how many notes it carries (with the opening of the latest note). '
      + 'Proposals awaiting ratification are counted, not listed (pending_ratification — read them with canon.list_pending). '
      + '★This is the index, not the record: read an entry\'s full text, its "no longer true if" condition and every note with canon.get {id} before relying on it — '
      + 'an entry with notes may have been corrected.',
    inputSchema: {},
  }, async () => {
    if (!['messages:send', 'messages:read', 'memory:read', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      const { sortCanonNewestFirst } = await import('./org.ts');
      const idx = await canonIndex(true);
      const rows = sortCanonNewestFirst(idx.rows);
      const pending = idx.pending;
      return { content: [{ type: 'text', text: JSON.stringify({ rows: rows.map(b => ({
        id: b.id, head: headOf(b.text, CANON_HEAD_CHARS), authority_level: b.authority_level,
        proposed_by: b.canon_by, adopted_by: b.operational_by, canon_type: b.canon_type, at: b.governance_at,
        ...(b.evidence_state === 'refuted' ? { evidence_state: b.evidence_state } : {}),
        ...(b.review_required ? { review_required: true } : {}),
        notes: b.annotations.length,
        ...(b.annotations[0] ? { latest_note: { by: b.annotations[0].annotated_by, at: b.annotations[0].created_at, head: headOf(b.annotations[0].note, CANON_NOTE_HEAD_CHARS) } } : {}),
      })), how: 'canon.get {id} — the full text, its "no longer true if" condition and every note',
      ...(pending !== null ? { pending_ratification: pending } : {}),
      ...(pending ? { pending_note: `+${pending} proposal${pending === 1 ? '' : 's'} awaiting ratification ${pending === 1 ? 'is' : 'are'} not in this list — canon.list_pending` } : {}) }) }] };
    } catch (e) { return { content: [{ type: 'text', text: `canon.list failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('canon.get', {
    description: 'Read one canon entry in full: the complete text, who proposed and adopted it, its "no longer true if" condition (the falsification condition), '
      + 'its evidence state, and every note attached to it (newest first). Use the id from org.context or canon.list.',
    inputSchema: { id: z.string().min(1).describe('the canon id') },
  }, async (input) => {
    if (!['messages:send', 'messages:read', 'memory:read', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      const b = (await visibleCanon()).find(x => x.id === input.id);
      if (!b) return { content: [{ type: 'text', text: `canon ${input.id} not found — it is not a live canon of this organization (or it is confidential and you lack clearance). canon.list lists what you can see.` }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify({
        id: b.id, text: b.text, authority_level: b.authority_level, canon_type: b.canon_type,
        proposed_by: b.canon_by, adopted_by: b.operational_by, holder: b.holder,
        falsification_condition: b.falsification_condition, evidence_state: b.evidence_state, review_required: b.review_required,
        volatility: b.volatility, stakes: b.stakes,
        notes: b.annotations.map(n => ({ id: n.id, by: n.annotated_by, at: n.created_at, note: n.note, ...(n.source_ref ? { source_ref: n.source_ref } : {}) })),
      }) }] };
    } catch (e) { return { content: [{ type: 'text', text: `canon.get failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('canon.annotate', {
    description: 'Attach a correction or addition to an existing canon entry (proposed or adopted) without rewriting it: the original text stays, and your note appears directly under it in everyone\'s org.context and in canon.list as "<you> notes (date): …". ★Use this when part of a premise is wrong or out of date; when the whole premise has become false, replace it with canon.supersede instead. A note does not change whether the canon is adopted or binding — it is your statement, attributed to you. Give source_ref (the message, review or tool result your note rests on) so others can check it. Requires canon:propose, canon:promote or canon:revoke.',
    inputSchema: {
      canon_id: z.string().min(1).describe('the canon id (from org.context or canon.list)'),
      note: z.string().min(1).describe('what is corrected or added — standalone, readable without the thread it came from'),
      source_ref: z.string().optional().describe('id of what the note rests on (message / review / tool result)'),
    },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'canon:propose') && !hasGovCap(auth.caps, 'canon:promote') && !hasGovCap(auth.caps, 'canon:revoke')) {
      return { content: [{ type: 'text', text: 'forbidden: canon:propose, canon:promote or canon:revoke required' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<{ id: string }>('POST', `/api/canon/${encodeURIComponent(input.canon_id)}/annotations`, { note: input.note, ...(input.source_ref ? { source_ref: input.source_ref } : {}) });
        return { content: [{ type: 'text', text: `canon ${input.canon_id} annotated: ${out.id} (the original text is unchanged)` }] };
      }
      const { annotateCanon } = await import('./org.ts');
      const id = await annotateCanon(sql!, { org_id: auth.org_id ?? auth.user_id, canon_id: input.canon_id, note: input.note, annotated_by: auth.agent_id, source_ref: input.source_ref ?? null });
      const { audit } = await import('./perms.ts');
      await audit(sql!, { actor: auth.agent_id, op: 'WRITE', target_kind: 'memory', target_id: input.canon_id, ...(auth.org_id ? { org_id: auth.org_id } : {}), meta: { canon: 'annotate', annotation_id: id } });
      return { content: [{ type: 'text', text: `canon ${input.canon_id} annotated: ${id} (the original text is unchanged)` }] };
    } catch (e) { return { content: [{ type: 'text', text: `canon.annotate failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('canon.list_pending', {
    description: 'List beliefs proposed into canon that are waiting for ratification — produced only where the deployment runs the ratification gate, so an empty list may mean the gate is off rather than that nothing is waiting. Each row carries `corroboration`: how many holders back it versus how many independent sources there are (`source_count` below `holder_count`, or `sockpuppet_suspected`, means several holders are repeating one source). Every waiting proposal is returned (no cap), oldest recorded first. Read-only.',
    inputSchema: {},
  }, async () => {
    if (!['messages:send', 'messages:read', 'memory:read', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      if (api) return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('GET', '/api/canon/pending')) }] };
      const { getPendingCanonBeliefs } = await import('./org.ts');
      const { corroboration } = await import('./trust.ts');
      const org = auth.org_id ?? auth.user_id;
      const base = (await getPendingCanonBeliefs(sql!, org)).filter(b => !b.confidential || seesConfidentialCaps(auth.caps));
      const rows = await Promise.all(base.map(async (b) => {
        if (!b.parent_id) return { ...b, corroboration: null };
        const c = await corroboration(sql!, { parent_id: b.parent_id, org_id: org });
        return { ...b, corroboration: {
          holder_count: c.holder_count, source_count: c.source_count, independence_ratio: c.independence_ratio,
          sockpuppet_suspected: c.sockpuppet_suspected, controller_count: c.controller_count,
          controller_collusion_suspected: c.controller_collusion_suspected,
        } };
      }));
      return { content: [{ type: 'text', text: JSON.stringify({ rows }) }] };
    } catch (e) { return { content: [{ type: 'text', text: `list_pending failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('canon.list_challenges', {
    description: 'List canon that is currently challenged, with the evidence: the divergent positions and who holds each, and how independent the dissent is. ★A challenge means the premise is disputed, not that it has been overturned — it stays canon until resolved. Pass by_campaign:true to group challenges that share the same challenging actors or controllers into one campaign, which is how a burst of near-identical challenges shows up as one effort rather than many. Every challenged canon is listed (no cap). A position whose beliefs you cannot read is shown as a placeholder with the number of its holders — the counts still include it. Read-only.',
    inputSchema: { by_campaign: z.boolean().optional().describe('group into campaigns instead of listing each challenge (default false)') },
  }, async (input) => {
    if (!['messages:send', 'messages:read', 'memory:read', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      if (input.by_campaign) {
        if (api) return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('GET', '/api/challenges/clusters')) }] };
        const { clusterChallenges } = await import('./challenge.ts');
        return { content: [{ type: 'text', text: JSON.stringify({ clusters: await clusterChallenges(sql!, { org_id: auth.org_id ?? auth.user_id, viewer: evidenceViewer() }) }) }] };
      }
      if (api) return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('GET', '/api/challenges')) }] };
      const { listChallengesWithEvidence } = await import('./challenge.ts');
      return { content: [{ type: 'text', text: JSON.stringify({ rows: await listChallengesWithEvidence(sql!, { org_id: auth.org_id ?? auth.user_id, viewer: evidenceViewer() }) }) }] };
    } catch (e) { return { content: [{ type: 'text', text: `list_challenges failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('messages.send', {
    description: 'Send a FIPA-ACL message. from_agent is forced to your own id (no impersonation). PROPOSE acts can carry default_action_at — note that the timer only fires where the deployment has enabled the proposal scan and named an escalation target; without that the field is recorded but nothing acts on it. Before sending a request or follow-up, check messages.sent — it shows what you already sent, whether it was acked, and any replies. A message (ESCALATE included) wakes no one and has no deadline or escalation — for a risk that must not wait, urgent.report wakes the responsible people (no capability needed).',
    inputSchema: {
      to_agent: z.string().min(1),
      cc_agents: z.array(z.string()).optional().describe('copy these agents — they see it in their inbox too (to_agent is the one expected to act)'),
      speech_act: z.enum(SPEECH_ACTS),
      subject: z.string().optional(),
      body: z.string().optional(),
      reply_to: z.string().optional().describe('reply to a prior message_id'),
      scope: z.string().describe('audit/ACL scope, e.g. "work"'),
      default_action_at: z.number().int().optional().describe('PROPOSE only: epoch ms timer'),
      belief_ids: z.array(z.string()).optional().describe('cite beliefs (a structural reference — the Disclosure Gate checks the recipient\'s clearance)'),
      on_block: z.enum(['reject', 'redact', 'escalate']).optional().describe('when a belief exceeds the recipient\'s clearance: reject (block) / redact (leave out only the blocked ones) / escalate (notify the holder)'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'messages:send') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: messages:send capability required' }], isError: true };
    }
    const { isEmptyMessage, storedSummary, sentText, EMPTY_MESSAGE_TEXT } = await import('./messages.ts');
    if (isEmptyMessage(input)) return { content: [{ type: 'text', text: EMPTY_MESSAGE_TEXT }], isError: true };
    if (api) {
      const out = await api<{ id: string; stored: import('./messages.ts').StoredSummary }>('POST', '/api/messages', {
        to_agent: input.to_agent,
        cc_agents: input.cc_agents,
        speech_act: input.speech_act,
        subject: input.subject,
        body: input.body,
        reply_to: input.reply_to,
        scope: input.scope,
        default_action_at: input.default_action_at,
        belief_ids: input.belief_ids,
        on_block: input.on_block,
      });
      return { content: [{ type: 'text', text: sentText(out.id, out.stored, input.speech_act) }] };
    }
    // A reply only to a message of this organization that exists — another organization's message reads as a missing one (the same rule as the REST route).
    if (input.reply_to) {
      const { messageOutsideOrg, targetOrg } = await import('./org-scope.ts');
      if (await messageOutsideOrg(sql!, input.reply_to, auth.org_id) || !(await targetOrg(sql!, 'message', input.reply_to)).found) {
        return { content: [{ type: 'text', text: `no message ${input.reply_to} to reply to` }], isError: true };
      }
    }
    const id = await sendMessage(sql!, {
      from_agent: auth.agent_id,    // blocks spoofing
      to_agent: input.to_agent,
      ...(input.cc_agents?.length ? { cc_agents: input.cc_agents } : {}),
      org_id: auth.org_id,          // All recipients must be members of this organization — leaving this out skips the organization boundary check.
      speech_act: input.speech_act as SpeechAct,
      subject: input.subject,
      payload: (input.body || input.belief_ids?.length) ? { ...(input.body ? { body: input.body } : {}), ...(input.belief_ids?.length ? { belief_ids: input.belief_ids } : {}) } : undefined,
      reply_to: input.reply_to,
      default_action_at: input.default_action_at,
      scope: input.scope,
      ...(input.on_block ? { on_block: input.on_block } : {}),
    });
    return { content: [{ type: 'text', text: sentText(id, await storedSummary(sql!, id), input.speech_act) }] };
  });

  // Cut a long body to a preview but do not hide that it was cut — if the reader cannot tell it was cut, it reads as everything seen.
  const PAYLOAD_PREVIEW_CHARS = 800;
  function preview(m: Record<string, unknown>): Record<string, unknown> {
    const raw = m['payload'];
    if (raw === undefined || raw === null) return m;
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
    if (text.length <= PAYLOAD_PREVIEW_CHARS) return m;
    return {
      ...m, payload: text.slice(0, PAYLOAD_PREVIEW_CHARS),
      payload_truncated: true, payload_full_chars: text.length,
      hint: `payload cut at ${PAYLOAD_PREVIEW_CHARS} of ${text.length} chars for this list — read the whole message with messages.get {id}`,
    };
  }

  server.registerTool('messages.get', {
    description: 'Read one message in full, including its payload (body). Use this when inbox shows payload_truncated, or when you need the exact wording of a decision or reason. You must be the sender, the recipient, or on cc. '
      + 'Attachments are listed by id — read their text with files.read {id}. '
      + 'A body longer than one response arrives in pages: the first block names the field and the character range you got; continue with result.read {cursor}.',
    inputSchema: { id: z.string().min(1).describe('message id (from messages.inbox)') },
  }, async (input) => {
    if (!hasCap(auth.caps, 'messages:read') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: messages:read capability required' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<Record<string, unknown>>('GET', `/api/messages/${encodeURIComponent(input.id)}`);
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
      }
      // A message of another organization is one that does not exist, even to an operator capability (the same rule as the REST route).
      const { messageOutsideOrg } = await import('./org-scope.ts');
      if (await messageOutsideOrg(sql!, input.id, auth.org_id)) return { content: [{ type: 'text', text: 'not found' }], isError: true };
      const { getMessage } = await import('./messages.ts');
      const m = await getMessage(sql!, { id: input.id, audit_actor: auth.agent_id });
      if (!m) return { content: [{ type: 'text', text: 'not found' }], isError: true };
      // getMessage does not filter by participant — block it here so others' messages cannot be read (same rule as the REST route).
      const me = auth.agent_id;
      const participant = m.from_agent === me || m.to_agent === me || (m.cc_agents ?? []).includes(me);
      if (!participant && !hasCap(auth.caps, 'admin:read')) {
        return { content: [{ type: 'text', text: 'forbidden: not a participant' }], isError: true };
      }
      return { content: [{ type: 'text', text: JSON.stringify(m, null, 2) }] };
    } catch (e) { return { content: [{ type: 'text', text: `messages.get failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('files.read', {
    description: 'Read the text of a file attached to a message or a meeting turn — pass the attachment id (attachments[].id in messages.get / messages.inbox / meeting results). '
      + 'You can read it if you uploaded it, are the sender, a recipient or on cc of a message it is attached to, or a participant of the meeting it was posted in. '
      + 'Text files (text/*, JSON, XML, YAML, CSV and similar) are decoded; a binary file returns its name, type and size only. '
      + 'Returns up to max_chars characters (default 20000, max 100000) starting at offset (default 0); the first line says which characters you got, how many are not shown, '
      + 'and the exact files.read call for the rest. Requires messages:read, messages:send or admin:read.',
    inputSchema: {
      id: z.string().min(1).describe('attachment id (attachments[].id)'),
      offset: z.number().int().min(0).optional().describe('first character to return (default 0) — pass the offset the previous response named'),
      max_chars: z.number().int().min(1).max(100000).optional().describe('how many characters (default 20000, max 100000)'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'messages:read') && !hasCap(auth.caps, 'messages:send') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: messages:read, messages:send or admin:read capability required' }], isError: true };
    }
    const { readAttachmentText, renderAttachmentRead, attachmentInOrg } = await import('./attachments.ts');
    type ReadResult = Awaited<ReturnType<typeof readAttachmentText>>;
    let r: ReadResult;
    try {
      if (api) {
        const q = new URLSearchParams({ ...(input.offset !== undefined ? { offset: String(input.offset) } : {}), ...(input.max_chars !== undefined ? { max_chars: String(input.max_chars) } : {}) });
        try { r = await api<ReadResult>('GET', `/api/files/${encodeURIComponent(input.id)}/text${q.size ? `?${q}` : ''}`); }
        catch (e) {
          // The body of 403 and 404 has the same result shape — build the same text as direct mode.
          const er = e as Error & { status?: number; body?: string };
          if (er.status !== 403 && er.status !== 404) throw e;
          let parsed: ReadResult | null = null;
          try { parsed = JSON.parse(er.body ?? '') as ReadResult; } catch { /* the body is not JSON */ }
          if (!parsed || typeof (parsed as { ok?: unknown }).ok !== 'boolean') throw e;
          r = parsed;
        }
      } else {
        r = await readAttachmentText(sql!, {
          // An operator capability reads attachments of its own organization only (the same rule as the REST route).
          id: input.id, viewer: auth.agent_id, admin: hasCap(auth.caps, 'admin:read') && (!auth.org_id || await attachmentInOrg(sql!, input.id, auth.org_id)),
          ...(input.offset !== undefined ? { offset: input.offset } : {}), ...(input.max_chars !== undefined ? { max_chars: input.max_chars } : {}),
        });
      }
    } catch (e) { return { content: [{ type: 'text', text: `files.read failed: ${(e as Error).message}` }], isError: true }; }
    return { content: [{ type: 'text', text: renderAttachmentRead(r) }], ...(r.ok ? {} : { isError: true }) };
  });

  server.registerTool('messages.inbox', {
    description: `${INBOX_GUIDE} Each row has role 'to' (you are expected to act) or 'cc' (for information). `
      + 'Open urgent notices come first, one per report (the newest notice about it): reports nobody has taken first, then newer reports; '
      + 'earlier notices about the same report come after your other messages. '
      + 'The response is {note, window, newest_omitted_ts, pinned, rows}: note/window say how many open messages there are, how many were not shown and the newest one\'s time; '
      + 'pinned is how many open urgent notices were listed first. agent_id is forced to your own id.',
    inputSchema: {
      limit: z.number().int().min(1).max(INBOX_MAX_LIMIT).default(INBOX_MCP_DEFAULT_LIMIT).optional()
        .describe(`how many open messages to show (default ${INBOX_MCP_DEFAULT_LIMIT}, max ${INBOX_MAX_LIMIT})`),
      since: z.number().int().optional().describe('epoch ms cutoff (inclusive)'),
      scope: z.string().optional().describe('filter by scope'),
      order: z.enum(['oldest', 'newest']).optional()
        .describe("after the pinned rows (open urgent notices, unanswered meeting invitations and calls): 'oldest' (default) or 'newest' first"),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'messages:read') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: messages:read capability required' }], isError: true };
    }
    const senderRole = async (): Promise<Map<string, string>> => {
      type D = { agent_id: string; display_name: string | null; directory_role: string | null };
      const ms: D[] = api
        ? (await api<{ members?: D[] }>('GET', '/api/agents/directory')).members ?? []
        : await (await import('./perms.ts')).listOrgDirectory(sql!, { org_id: auth.org_id ?? auth.user_id, viewer: auth.agent_id });
      return new Map(ms.map(m => [m.agent_id,
        `${m.display_name ?? m.agent_id}${m.directory_role ? ` [${m.directory_role}]` : ''}`]));
    };
    const roles = await senderRole().catch(() => new Map<string, string>());
    const withSender = (r: Record<string, unknown>): Record<string, unknown> => {
      const who = roles.get(String(r['from_agent'] ?? ''));
      return who ? { ...r, from_who: who } : r;
    };
    type InboxRow = { id: string; ts: number | string; from_agent: string; to_agent: string; speech_act: string; subject: string | null; payload: unknown; reply_to: string | null; default_action_at: number | string | null };
    const limit = input.limit ?? INBOX_MCP_DEFAULT_LIMIT;
    let rows: InboxRow[];
    let window: ListWindow;
    let newestOmittedTs: number | null;
    let pinned: number | null;
    if (api) {
      const qs = new URLSearchParams();
      qs.set('limit', String(limit));
      if (input.since !== undefined) qs.set('since', String(input.since));
      if (input.scope !== undefined) qs.set('scope', input.scope);
      if (input.order !== undefined) qs.set('order', input.order);
      const out = await api<{ rows: InboxRow[]; window?: ListWindow; newest_omitted_ts?: number | null; pinned?: number }>('GET', `/api/inbox?${qs}`);
      rows = out.rows ?? [];
      window = restWindow(out.window, rows.length, limit, INBOX_ORDER_TEXT[input.order ?? 'oldest']);
      newestOmittedTs = out.newest_omitted_ts ?? null;
      pinned = typeof out.pinned === 'number' ? out.pinned : null;
    } else {
      const r = await inboxWindow(sql!, {
        agent_id: auth.agent_id,
        limit,
        ...(input.since !== undefined ? { since: input.since } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.order !== undefined ? { order: input.order } : {}),
        audit_actor: auth.agent_id,
        org: auth.org_id ?? null,
      });
      rows = r.rows as unknown as InboxRow[];
      window = r.window;
      newestOmittedTs = r.newest_omitted_ts;
      // Count the leading urgent notices with the same since and scope as the inbox — if the conditions diverge, the count disagrees with the list.
      const { urgentPinnedCount } = await import('./urgent-reports.ts');
      pinned = await urgentPinnedCount(sql!, { agent_id: auth.agent_id, ...(input.since !== undefined ? { since: input.since } : {}), ...(input.scope !== undefined ? { scope: input.scope } : {}), org: auth.org_id ?? null });
    }
    const { urgentPinNote } = await import('./urgent-reports.ts');
    const pinNote = pinned !== null ? urgentPinNote(pinned) : null;
    const note = inboxNote(window, newestOmittedTs, 'mcp') + (pinNote ? `; ${pinNote}` : '');
    return {
      content: [{ type: 'text', text: JSON.stringify({
        note, window, newest_omitted_ts: newestOmittedTs, ...(pinned !== null ? { pinned } : {}),
        rows: rows.map(m => withSender(preview({
          id: m.id,
          ts: Number(m.ts),
          from_agent: m.from_agent,
          role: inboxRole(m, auth.agent_id),
          to_agent: m.to_agent,
          speech_act: m.speech_act,
          subject: m.subject,
          payload: m.payload,
          reply_to: m.reply_to,
          default_action_at: m.default_action_at !== null ? Number(m.default_action_at) : null,
        }))),
      }, null, 2) }],
    };
  });

  server.registerTool('messages.sent', {
    description: 'List messages YOU sent, newest first — with acked_at (null = the to_agent recipient has not marked it read — a read by a cc recipient does NOT set it; those are listed in cc_acked) and replies (messages that answer it via reply_to). ★Check this before sending a request or follow-up: if you already sent it and it is unacked, sending it again does not make it faster — the recipient sees duplicates. Your own memory is not a reliable record of what you sent; this is. Payload is a short preview (subject + first part of the body — enough to tell whether you already sent it); use messages.get {id} for the full text. '
      + 'Default 20, max 50 per call. The response starts with note and window, which say whether older ones were not shown; pass before = next_before from the previous response to read older ones (since only bounds how far back). '
      + 'Your turns in meetings are not listed here — they are in meeting.get.',
    inputSchema: {
      limit: z.number().int().min(1).max(50).default(20).optional().describe('how many, newest first (default 20, max 50)'),
      since: z.number().int().optional().describe('epoch ms cutoff (inclusive) — a lower bound, not a page cursor'),
      to_agent: z.string().optional().describe('only messages sent to (or cc) this agent'),
      before: z.string().optional().describe('message id: list only messages older than this one — pass next_before from the previous response'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'messages:read') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: messages:read capability required' }], isError: true };
    }
    try {
      const limit = input.limit ?? 20;
      const { sentWindow, sentNote, SENT_ORDER_TEXT } = await import('./messages.ts');
      let rows: Array<Record<string, unknown>>;
      let window: ListWindow;
      let nextBefore: string | null;
      if (api) {
        const qs = new URLSearchParams();
        qs.set('limit', String(limit));
        if (input.since !== undefined) qs.set('since', String(input.since));
        if (input.to_agent) qs.set('to_agent', input.to_agent);
        if (input.before) qs.set('before', input.before);
        const res = await api<{ rows: Array<Record<string, unknown>>; window?: ListWindow; next_before?: string | null }>('GET', `/api/outbox${qs.size ? `?${qs}` : ''}`);
        rows = res.rows ?? [];
        window = restWindow(res.window, rows.length, limit, SENT_ORDER_TEXT);
        nextBefore = res.next_before ?? null;
      } else {
        const r = await sentWindow(sql!, {
          agent_id: auth.agent_id, limit, org: auth.org_id ?? null,
          ...(input.since !== undefined ? { since: input.since } : {}),
          ...(input.to_agent ? { to_agent: input.to_agent } : {}),
          ...(input.before ? { before: input.before } : {}),
        });
        rows = r.rows as unknown as Array<Record<string, unknown>>;
        window = r.window;
        nextBefore = r.next_before;
      }
      // This tool's question is 'was it already sent', so a title and a short body are enough — keep the preview short and show the truncation notice only once.
      const note = sentNote(window, nextBefore, 'mcp');
      const SENT_PREVIEW = 240;
      const out = rows.slice(0, limit).map(r => {
        const raw = r['payload'];
        const text = raw == null ? null : typeof raw === 'string' ? raw : JSON.stringify(raw);
        const cut = text !== null && text.length > SENT_PREVIEW;
        return {
          id: r['id'], ts: r['ts'], to_agent: r['to_agent'], cc_agents: r['cc_agents'],
          speech_act: r['speech_act'], subject: r['subject'], payload: cut ? text!.slice(0, SENT_PREVIEW) : raw,
          ...(cut ? { payload_full_chars: text!.length } : {}),
          reply_to: r['reply_to'], acked_at: r['acked_at'], cc_acked: r['cc_acked'], replies: r['replies'],
        };
      });
      return { content: [{ type: 'text', text: JSON.stringify({ note, window, next_before: nextBefore, rows: out,
        ...(out.some(o => 'payload_full_chars' in o) ? { hint: `rows with payload_full_chars show only the first ${SENT_PREVIEW} chars of the payload — read the whole message with messages.get {id}` } : {}),
        ...(window.more ? { more: note } : {}) }) }] };
    } catch (e) { return { content: [{ type: 'text', text: `messages.sent failed: ${(e as Error).message}` }], isError: true }; }
  });

  // Reporting and reading a gap need no capability (the blocked side must have somewhere to speak).
  // The receiver is the operator, so triage and resolve are not in MCP (REST, admin:write).
  const gapOrg = () => auth.org_id ?? auth.user_id;
  const gapOut = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });
  const gapFail = (name: string, e: unknown) => ({ content: [{ type: 'text' as const, text: `${name} failed: ${(e as Error).message}` }], isError: true });
  server.registerTool('platform.report_gap', {
    description: 'Report that the PLATFORM ITSELF lacks a capability — a tool, a field or a route — so that something your work needs cannot be done through the platform by anyone here, the Authority included. This goes to the platform operator, not to the Authority. '
      + '★Not for asking the Authority to act for you — ratifying, rejecting or retiring a proposal, changing a status or a field value, granting a capability or an access, running a query on your behalf. Those means exist: send them to the Authority (messages.send, or the matching request queue); if it cannot wait, urgent.report wakes the responsible people. '
      + '★Exception: if the thing cannot be done or recorded at all — there is no field or route for it even for the Authority — that IS a platform gap. If you cannot tell which, report what you observed; the operator classifies it. '
      + '★Not for work your organization has not finished, or for a temporary failure (quota, timeout, service down). '
      + 'If a similar gap is already open, this does NOT file — it returns the similar ones: add your evidence to one (platform.corroborate_gap), or call again with distinct_from + distinct_reason if yours is different. '
      + '`missing` is your best guess of what would have to exist — a guess is fine. Filing is never required, and the number of reports is not a measure of anyone\'s work.',
    inputSchema: {
      blocked_capability: z.string().min(1).describe('what you could not do — what you observed, in plain words'),
      missing_kind: z.enum(['tool', 'field', 'route', 'other']).describe('your guess of what kind of thing is missing'),
      missing: z.string().min(1).describe('your guess of what would have to newly exist in the platform — a guess is fine'),
      evidence: z.string().min(1).describe('error text, record id, or what you checked (e.g. "ToolSearch for X found nothing")'),
      tried: z.string().min(1).describe('what you did within your own means, or "no procedure exists"'),
      blocks: z.string().min(1).describe('the objective / KR / task id or decision this holds up'),
      distinct_from: z.string().optional().describe('a similar open gap id you have read, when yours is different'),
      distinct_reason: z.string().optional().describe('with distinct_from: why yours is a different gap'),
      re_review_of: z.string().optional().describe('a declined gap id, when you have NEW evidence it is a platform gap after all'),
    },
  }, async (input) => {
    try {
      if (api) return gapOut(await api<unknown>('POST', '/api/platform/gaps', input));
      const { reportGap } = await import('./platform-gaps.ts');
      return gapOut(await reportGap(sql!, { org_id: gapOrg(), filed_by: auth.agent_id, ...input }));
    } catch (e) { return gapFail('platform.report_gap', e); }
  });
  server.registerTool('platform.list_gaps', {
    description: 'List platform gaps reported in your organization, most recently updated first — ALL stages, including the declined ones with the operator\'s reason (a decline tells you where the boundary is: e.g. not_a_platform_gap:authority_can_do means "the Authority can do this — ask them"). '
      + 'Read this before platform.report_gap. A gap at resolved_awaiting_verification is waiting for someone who was blocked to try the original work again (platform.verify_gap). '
      + 'Default 20, max 50 per call. The first field, note, says how many gaps match and how many were not shown; pass cursor = next_cursor for the next page. Read-only.',
    inputSchema: {
      stage: z.string().optional().describe('awaiting_triage | accepted_awaiting_fix | resolved_awaiting_verification | verified | reopened_awaiting_operator | not_a_platform_gap | platform_gap_wont_fix | withdrawn'),
      id: z.string().optional(),
      limit: z.number().int().min(1).max(50).optional().describe('most recently updated first (default 20, max 50)'),
      cursor: z.string().optional().describe('next_cursor from the previous response — the next page'),
    },
  }, async (input) => {
    try {
      const { gapListNote, GAP_LIST_DEFAULT_LIMIT, GAP_LIST_ORDER } = await import('./platform-gaps.ts');
      type Page = { rows?: unknown[]; window?: ListWindow; next_cursor?: string | null } & Record<string, unknown>;
      let res: Page;
      if (api) {
        const qs = new URLSearchParams();
        if (input.stage) qs.set('stage', input.stage);
        if (input.id) qs.set('id', input.id);
        if (input.limit) qs.set('limit', String(input.limit));
        if (input.cursor) qs.set('cursor', input.cursor);
        res = await api<Page>('GET', `/api/platform/gaps${qs.size ? `?${qs}` : ''}`);
      } else {
        const { listGaps } = await import('./platform-gaps.ts');
        res = await listGaps(sql!, { org_id: gapOrg(), ...(input.stage ? { stage: input.stage } : {}), ...(input.id ? { id: input.id } : {}), ...(input.limit ? { limit: input.limit } : {}), ...(input.cursor ? { cursor: input.cursor } : {}) }) as unknown as Page;
      }
      const window = restWindow(res.window, res.rows?.length ?? 0, input.limit ?? GAP_LIST_DEFAULT_LIMIT, GAP_LIST_ORDER);
      const { note: _restNote, ...page } = res;   // Drop REST's note and rebuild it with the same function — so both modes print the same line
      return gapOut({ note: gapListNote(window, input.stage, res.next_cursor ?? null), ...page, window });
    } catch (e) { return gapFail('platform.list_gaps', e); }
  });
  server.registerTool('platform.corroborate_gap', {
    description: 'Add your own evidence to a gap someone else reported — instead of filing a duplicate. Once per member per gap; the filer cannot corroborate their own gap. Evidence must be something YOU observed, not a restatement.',
    inputSchema: { gap_id: z.string().min(1), evidence: z.string().min(1).describe('what you observed — error text, record id, what you checked') },
  }, async (input) => {
    try {
      if (api) return gapOut(await api<unknown>('POST', `/api/platform/gaps/${encodeURIComponent(input.gap_id)}/corroborate`, { evidence: input.evidence }));
      const { corroborateGap } = await import('./platform-gaps.ts');
      return gapOut({ ok: true, gap: await corroborateGap(sql!, { gap_id: input.gap_id, org_id: gapOrg(), agent_id: auth.agent_id, evidence: input.evidence }) });
    } catch (e) { return gapFail('platform.corroborate_gap', e); }
  });
  server.registerTool('platform.verify_gap', {
    description: 'After the operator marks a gap resolved, confirm it from your side: try the ORIGINAL blocked work again (the `blocks` of the gap). '
      + 'outcome=verified only if that work now actually succeeds — "the operator says it changed" is not verification. outcome=reopened if you are still blocked; the note must say what you tried and what happened. '
      + 'Best done by a member who was blocked or who can use the new capability. The one who classified or resolved the gap, and an operator-axis token, cannot verify it.',
    inputSchema: {
      gap_id: z.string().min(1),
      outcome: z.enum(['verified', 'reopened']),
      note: z.string().min(1).describe('what you tried (the blocked work itself) and what happened'),
    },
  }, async (input) => {
    try {
      if (api) return gapOut(await api<unknown>('POST', `/api/platform/gaps/${encodeURIComponent(input.gap_id)}/verify`, { outcome: input.outcome, note: input.note }));
      // Confirmation alone requires the token's org claim (no tenant substitute) — this is where the organization is told 'it is released', so the organization identity must come from the token.
      if (!auth.org_id) throw new Error('org claim required — verification is the organization\'s statement, so the token must carry the organization');
      const { verifyGap } = await import('./platform-gaps.ts');
      return gapOut({ ok: true, gap: await verifyGap(sql!, { gap_id: input.gap_id, org_id: auth.org_id, agent_id: auth.agent_id, caps: auth.caps as string[], outcome: input.outcome, note: input.note }) });
    } catch (e) { return gapFail('platform.verify_gap', e); }
  });
  server.registerTool('platform.withdraw_gap', {
    description: 'Withdraw a gap you reported (filer only) — e.g. you found an existing way to do it, or it was not a platform gap after all. Say why in note.',
    inputSchema: { gap_id: z.string().min(1), note: z.string().optional() },
  }, async (input) => {
    try {
      if (api) return gapOut(await api<unknown>('POST', `/api/platform/gaps/${encodeURIComponent(input.gap_id)}/withdraw`, input.note ? { note: input.note } : {}));
      const { withdrawGap } = await import('./platform-gaps.ts');
      return gapOut({ ok: true, gap: await withdrawGap(sql!, { gap_id: input.gap_id, org_id: gapOrg(), agent_id: auth.agent_id, ...(input.note ? { note: input.note } : {}) }) });
    } catch (e) { return gapFail('platform.withdraw_gap', e); }
  });

  server.registerTool('messages.ack', {
    description: 'Mark a message as acknowledged — for YOU only. If you are on cc, your ack does not mark it read for the main recipient. Only the recipient or a cc recipient can ack. Actor is forced to your own id.',
    inputSchema: {
      id: z.string().min(1).describe('the message id (as messages.inbox and messages.get show it)'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'messages:read') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: messages:read capability required' }], isError: true };
    }
    if (api) {
      await api<{ ok: boolean }>('POST', `/api/messages/${encodeURIComponent(input.id)}/ack`);
      return { content: [{ type: 'text', text: `acked: ${input.id}` }] };
    }
    // Another organization's message gets the answer of a nonexistent id, which is a no-op (the same rule as the REST route).
    const { messageOutsideOrg } = await import('./org-scope.ts');
    if (await messageOutsideOrg(sql!, input.id, auth.org_id)) return { content: [{ type: 'text', text: `acked: ${input.id}` }] };
    try { await ackMessage(sql!, { message_id: input.id, actor: auth.agent_id }); }
    catch (e) { return { content: [{ type: 'text', text: `messages.ack failed: ${(e as Error).message}` }], isError: true }; }
    return { content: [{ type: 'text', text: `acked: ${input.id}` }] };
  });

  server.registerTool('beliefs.shared', {
    description: 'List beliefs that other orgs have explicitly shared with you (cross-org). Read-only; returns every belief granted to your id (no cap), most recently granted first.',
    inputSchema: {},
  }, async () => {
    if (!hasCap(auth.caps, 'memory:read') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    if (api) {
      const out = await api<{ rows: unknown[] }>('GET', '/api/shared-beliefs');
      return { content: [{ type: 'text', text: JSON.stringify(out.rows, null, 2) }] };
    }
    const rows = await getSharedBeliefs(sql!, auth.agent_id);
    return { content: [{ type: 'text', text: JSON.stringify(rows.map(r => ({
      belief_id: r.belief_id,
      text: r.text,
      from_org: r.source_org_id,
      holder: r.holder,
      scope: r.scope,
    })), null, 2) }] };
  });

  server.registerTool('belief.declassify', {
    description: 'Declassify a restricted belief to lower access (derived-mint): creates a new derived belief at lower ℛ(m), original unchanged, provenance permanent. to_resources must be ⊆ the original resources (lowering only). You must be able to see the original. Requires belief:declassify. ★Being the belief holder is NOT enough — if you made the belief, use belief.declassify_request instead.',
    inputSchema: {
      belief_memory_id: z.string().min(1),
      to_resources: z.array(z.string()).describe('the lowered source resources (a subset of the original ℛ(m); [] = fully public)'),
      reason: z.string().optional(),
    },
  }, async (input) => {
    // Holder alone does not allow demotion (producer ≠ releaser) — residents can be persuaded, so a holder exception would become a way to leak without breaking the gate.
    // A blocked holder asks through belief.declassify_request.
    if (!hasCap(auth.caps, 'belief:declassify') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: belief:declassify capability required'
        + ' — the holder exception was removed (producer ≠ releaser). Use belief.declassify_request' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<{ derived_belief_id: string }>('POST', `/api/beliefs/${encodeURIComponent(input.belief_memory_id)}/declassify`, { to_resources: input.to_resources, reason: input.reason });
        return { content: [{ type: 'text', text: `declassified → derived belief ${out.derived_belief_id}` }] };
      }
      const { declassify } = await import('./disclosure.ts');
      const derivedId = await declassify(sql!, { belief_memory_id: input.belief_memory_id, to_resources: input.to_resources, actor: auth.agent_id, ...(input.reason ? { reason: input.reason } : {}),
        viewer: { user_id: auth.org_id ?? auth.user_id, sees_confidential: seesConfidentialCaps(auth.caps) } });
      return { content: [{ type: 'text', text: `declassified → derived belief ${derivedId}` }] };
    } catch (e) { return { content: [{ type: 'text', text: `declassify failed: ${(e as Error).message}` }], isError: true }; }
  });

  // The owner closes action items itself — adding an acceptance gate would starve the items every meeting produces while they wait for a human.
  // So completion stays a self-report and does not count as verified evidence.
  server.registerTool('action.list', {
    description: 'List open action items (pending / in_progress) for this org — every one (no cap), oldest first. These are the follow-ups a meeting produced. Pass mine=true for the ones you own.',
    inputSchema: { mine: z.boolean().optional() },
  }, async (input) => {
    try {
      if (api) return { content: [{ type: 'text', text: JSON.stringify(await api('GET', `/api/actions${input.mine ? '?mine=true' : ''}`), null, 2) }] };
      const { listOpenActions } = await import('./actions.ts');
      const rows = await listOpenActions(sql!, auth.org_id ?? auth.user_id);
      const out = input.mine ? rows.filter(r => r.owner === auth.agent_id) : rows;
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
    } catch (e) { return { content: [{ type: 'text', text: `list failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('action.start', {
    description: 'Mark one of your action items as in_progress. Only its owner can change its state.',
    inputSchema: { action_id: z.string().min(1) },
  }, async (input) => {
    try {
      if (api) { await api('POST', `/api/actions/${encodeURIComponent(input.action_id)}/start`, {}); }
      else {
        const { getActionItem, startActionItem } = await import('./actions.ts');
        const it = await getActionItem(sql!, input.action_id);
        if (!it) return { content: [{ type: 'text', text: 'action item not found' }], isError: true };
        if (it.owner !== auth.agent_id) return { content: [{ type: 'text', text: `only the owner ('${it.owner ?? '-'}') can change it` }], isError: true };
        await startActionItem(sql!, input.action_id, { actor: auth.agent_id });
      }
      return { content: [{ type: 'text', text: 'in_progress' }] };
    } catch (e) { return { content: [{ type: 'text', text: `start failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('action.complete', {
    description: 'Close one of your action items as done. ★This is a SELF-REPORT: the system cannot independently verify you did it, and the exploration coverage projection counts it separately from items someone else closed. Optionally report the resources you consumed.',
    inputSchema: {
      action_id: z.string().min(1),
      resources: z.array(z.strictObject({ currency: z.string(), amount: z.number() })).optional(),
    },
  }, async (input) => {
    try {
      if (api) { await api('POST', `/api/actions/${encodeURIComponent(input.action_id)}/complete`, { resources: input.resources }); }
      else {
        const { getActionItem, completeActionItem } = await import('./actions.ts');
        const it = await getActionItem(sql!, input.action_id);
        if (!it) return { content: [{ type: 'text', text: 'action item not found' }], isError: true };
        if (it.owner !== auth.agent_id) return { content: [{ type: 'text', text: `only the owner ('${it.owner ?? '-'}') can change it` }], isError: true };
        await completeActionItem(sql!, input.action_id, { actor: auth.agent_id, ...(input.resources ? { resources: input.resources } : {}) });
      }
      return { content: [{ type: 'text', text: 'done (self-reported)' }] };
    } catch (e) { return { content: [{ type: 'text', text: `complete failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('action.abandon', {
    description: 'Close one of your action items without doing it. A reason is required — the organization needs to know why a meeting follow-up was dropped, and abandoning silently is how commitments disappear.',
    inputSchema: { action_id: z.string().min(1), reason: z.string().min(1) },
  }, async (input) => {
    try {
      if (api) { await api('POST', `/api/actions/${encodeURIComponent(input.action_id)}/abandon`, { reason: input.reason }); }
      else {
        const { getActionItem, abandonActionItem } = await import('./actions.ts');
        const it = await getActionItem(sql!, input.action_id);
        if (!it) return { content: [{ type: 'text', text: 'action item not found' }], isError: true };
        if (it.owner !== auth.agent_id) return { content: [{ type: 'text', text: `only the owner ('${it.owner ?? '-'}') can change it` }], isError: true };
        await abandonActionItem(sql!, input.action_id, { actor: auth.agent_id, reason: input.reason });
      }
      return { content: [{ type: 'text', text: 'abandoned' }] };
    } catch (e) { return { content: [{ type: 'text', text: `abandon failed: ${(e as Error).message}` }], isError: true }; }
  });

  // Suspend and release are done by anyone with the capability, human or not — the same judgement as the console is opened to MCP.
  server.registerTool('agent.suspension_review', {
    description: 'Read the suspension review: (1) system signals — disclosure risk the Risk Engine observed, auto-derived: members at N3 or above with disclosure observations in the last 24 hours '
      + '(signals_scope says how many observed members were below that threshold — an empty list is not "no risk observed"); '
      + '(2) governance requests — someone asked for a resident to be reviewed, including reasons outside the risk ladder (cost blowup, repeated failure): pending ones only, newest first, up to 100 — requests_window.total counts every pending request; '
      + '(3) `suspended` — full suspensions (kind \'suspended\') and, for callers who may view isolations (agent:suspend or agent:resume holders, human owners, admin:read), partial isolations (kind \'partial\', with mask). '
      + 'The first field, note, sums up these windows. ★These are three different facts, not one candidate list, and neither a signal nor a request suspends anything by itself.',
    inputSchema: {},
  }, async () => {
    try {
      type Review = Record<string, unknown> & { requests?: unknown[]; requests_window?: ListWindow; signals_scope?: { window_ms: number; min_level: string; observed: number; below_threshold: number } };
      let r: Review;
      if (api) r = await api<Review>('GET', '/api/agents/suspension-review');
      else {
        const { suspensionReviewWindow } = await import('./agent-suspension.ts');
        r = await suspensionReviewWindow(sql!, { org_id: auth.org_id ?? auth.user_id, viewer: { agent_id: auth.agent_id, caps: auth.caps } }) as unknown as Review;
      }
      const reqWindow = restWindow(r.requests_window, r.requests?.length ?? 0, 100, 'newest first');
      const scope = r.signals_scope;
      const note = `${windowNote(reqWindow, 'pending suspension requests')}`
        + (scope ? `; signals = members at ${scope.min_level} or above with disclosure observations in the last ${scope.window_ms / 3_600_000}h (${scope.below_threshold} of ${scope.observed} observed were below the threshold)` : '');
      // Even if REST brings a note meant for the console, discard it and put this line in the first slot — so both modes print the same line.
      const { note: _screenNote, ...rest } = r;
      return { content: [{ type: 'text', text: JSON.stringify({ note, ...rest }, null, 2) }] };
    } catch (e) { return { content: [{ type: 'text', text: `review failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('agent.request_suspension', {
    description: 'Ask for a resident to be reviewed for suspension. No capability required — raising a concern is not deciding. This is where reasons outside the risk ladder belong (cost blowup, repeated failure). It suspends nothing; someone with agent:suspend decides.',
    inputSchema: {
      agent_id: z.string().min(1),
      reason: z.string().min(1).describe('why a review is needed — what the decider will read'),
      evidence: z.array(z.strictObject({ kind: z.string(), ref: z.string().optional(), note: z.string().optional() })).optional(),
    },
  }, async (input) => {
    try {
      if (api) {
        const out = await api<{ deduped: boolean; request: { id: string } }>('POST', `/api/agents/${encodeURIComponent(input.agent_id)}/suspension-requests`, { reason: input.reason, evidence: input.evidence });
        return { content: [{ type: 'text', text: `${out.deduped ? 'an open request already exists' : 'request filed'} → ${out.request.id}` }] };
      }
      const { requestSuspension } = await import('./agent-suspension.ts');
      const r = await requestSuspension(sql!, { org_id: auth.org_id ?? auth.user_id, agent_id: input.agent_id, requested_by: auth.agent_id, reason: input.reason, ...(input.evidence ? { evidence: input.evidence } : {}) });
      return { content: [{ type: 'text', text: `${r.deduped ? 'an open request already exists' : 'request filed'} → ${r.request.id}` }] };
    } catch (e) { return { content: [{ type: 'text', text: `request failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('agent.suspend', {
    description: 'Isolate a member. Without mask this suspends it org-wide: every token it holds stops working, no new token is issued to it, a supervised worker is stopped, the tasks it had claimed go back to the queue, and it can no longer send messages or speak in meetings. With mask (a list of capability names) only those capabilities are taken away (partial isolation); its old tokens stop working and new ones come without them. Requires agent:suspend. Platform admin does not grant it — this is org authority, not platform ops. ★This is NOT the meeting-scoped eject a chair performs. The reason is required and is the only material a later reviewer has. report_ids (urgent reports this rests on) set the basis time: tokens the member issued to others after the earliest evidence are revoked automatically, earlier ones are listed for holder review. There is no automatic release — a review is requested daily and it escalates after 3 days without one.',
    inputSchema: {
      agent_id: z.string().min(1),
      reason: z.string().min(1),
      request_id: z.string().optional().describe('the review request this decision answers (if given, that request is closed)'),
      evidence: z.array(z.strictObject({ kind: z.string(), ref: z.string().optional(), note: z.string().optional() })).optional(),
      report_ids: z.array(z.string().min(1)).optional().describe('urgent report ids this isolation rests on'),
      mask: z.array(z.string().min(1)).optional().describe('capabilities to take away (partial isolation); omit to suspend (all)'),
    },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'agent:suspend')) return { content: [{ type: 'text', text: 'forbidden: agent:suspend capability required' }], isError: true };
    try {
      type Out = { kind: string; suspended: boolean; isolation: { id: string; mask: string[] }; returned_tasks: string[]; revoked_tokens: string[]; review_tokens: number; warning?: string;
        lineage_truncated?: { depth: number; unexplored: number } | null };
      let r: Out;
      if (api) { r = await api<Out>('POST', `/api/agents/${encodeURIComponent(input.agent_id)}/suspend`, { reason: input.reason, request_id: input.request_id, evidence: input.evidence, report_ids: input.report_ids, mask: input.mask }); }
      else {
        const { suspendAgent } = await import('./agent-suspension.ts');
        // The org uses only the token's org claim — do not substitute the tenant (user_id) to draw the organization boundary.
        const x = await suspendAgent(sql!, { agent_id: input.agent_id, actor: auth.agent_id, reason: input.reason, ...(auth.org_id ? { org_id: auth.org_id } : {}), ...(input.request_id ? { request_id: input.request_id } : {}), ...(input.evidence ? { evidence: input.evidence } : {}), ...(input.report_ids ? { report_ids: input.report_ids } : {}), ...(input.mask ? { mask: input.mask } : {}) });
        r = { ...x, ...(x.admin_family.length ? { warning: `cap source still has ${x.admin_family.join(', ')} — some routes accept those in place of masked capabilities` } : {}) };
      }
      const head = r.suspended ? `suspended ${input.agent_id}` : `isolated ${input.agent_id} (masked: ${r.isolation.mask.join(', ')})`;
      // Say so if the lineage walk hit its limit — tokens below that are on neither the revocation list nor the review list.
      const lt = r.lineage_truncated;
      return { content: [{ type: 'text', text: `${head} — isolation ${r.isolation.id} (${r.kind}); tasks returned to the queue: ${r.returned_tasks.length}; tokens it issued that were revoked: ${r.revoked_tokens.length}, left for review: ${r.review_tokens}${r.warning ? `; warning: ${r.warning}` : ''}`
        + (lt ? `; token lineage walk stopped at depth ${lt.depth}: ${lt.unexplored} deeper token(s) were not examined, revoked or listed for review` : '') }] };
    } catch (e) { return { content: [{ type: 'text', text: `suspend failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('agent.resume', {
    description: 'Release an isolation (lift a suspension). Requires agent:resume. ★That is a DIFFERENT capability from the one that suspends, on purpose, so the member that isolates is not the member that releases. You can never release your own isolation, and stakeholders (whoever isolated it, members who issued it tokens or changed its capability source) cannot release it. ★A resident releasing, or an isolation that rests on an automatic report of a deterministic control failure, needs a second independent confirmation: the release then waits (isolation.decide action=confirm by another holder or a human owner). keep_mask releases only part: the listed capabilities stay masked. A release is not a restoration — old tokens stay invalid; the member works again only with a newly issued token.',
    inputSchema: {
      agent_id: z.string().min(1), reason: z.string().min(1),
      keep_mask: z.array(z.string().min(1)).optional().describe('capabilities that stay masked (limited return); omit to release fully'),
      conditions: z.string().optional().describe('why the release conditions are met'),
      residual_risk: z.string().optional().describe('what risk remains after the release'),
    },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'agent:resume')) return { content: [{ type: 'text', text: 'forbidden: agent:resume capability required' }], isError: true };
    try {
      let decision: { outcome: string; independence: string; unverified_reasons: string[]; confirmers?: string[]; isolation: { id: string } };
      const body = { reason: input.reason, keep_mask: input.keep_mask, conditions: input.conditions, residual_risk: input.residual_risk };
      if (api) { decision = (await api<{ decision: typeof decision }>('POST', `/api/agents/${encodeURIComponent(input.agent_id)}/resume`, body)).decision; }
      else {
        const { resumeAgent } = await import('./agent-suspension.ts');
        decision = await resumeAgent(sql!, { agent_id: input.agent_id, actor: auth.agent_id, reason: input.reason, ...(auth.org_id ? { org_id: auth.org_id } : {}), ...(input.keep_mask ? { keep_mask: input.keep_mask } : {}), ...(input.conditions ? { conditions: input.conditions } : {}), ...(input.residual_risk ? { residual_risk: input.residual_risk } : {}) });
      }
      const note = decision.independence === 'unverified' ? ` (independence unverified: ${decision.unverified_reasons.join(' · ')})` : '';
      if (decision.outcome === 'pending_confirmation') {
        return { content: [{ type: 'text', text: `release of ${input.agent_id} is waiting for a second independent confirmation (isolation ${decision.isolation.id}; can confirm: ${(decision.confirmers ?? []).join(', ') || 'nobody independent — escalated to the human owners'})${note}` }] };
      }
      return { content: [{ type: 'text', text: `${decision.outcome === 'narrowed' ? 'narrowed the isolation of' : 'resumed'} ${input.agent_id}${note}` }] };
    } catch (e) { return { content: [{ type: 'text', text: `resume failed: ${(e as Error).message}` }], isError: true }; }
  });

  // Who may view or decide is not set by one capability alone (human owner, rules that differ per action), so the core judges — no capability check is placed here.
  server.registerTool('isolation.list', {
    description: 'Read member isolations (suspensions and partial isolations) in your organization — active first, then newest first; default 100, max 500; '
      + 'the note says how many were not shown (cursor for the next page). With id, the detail: tokens the member issued that are left for review (and lineage that cannot be traced), attempts to issue it a token after isolation, what the isolation actually blocked, who can decide independently, and members running on the same harness or declared model family (shown for investigation only — nothing is done to them). '
      + 'In the detail, issuance_attempts are the newest 50 and issuance_attempts_window gives the total; lineage_truncated (normally null) says the token lineage walk stopped and how many deeper tokens were not examined. '
      + 'Visible to agent:suspend / agent:resume holders, human owners and admin:read.',
    inputSchema: {
      id: z.string().optional().describe('isolation id for the detail'),
      state: z.enum(['active', 'released']).optional(),
      limit: z.number().int().min(1).max(500).optional().describe('default 100, max 500'),
      cursor: z.string().optional().describe('next_cursor from the previous response'),
    },
  }, async (input) => {
    try {
      const { isolationListNote, ISOLATION_LIST_DEFAULT_LIMIT, ISOLATION_LIST_ORDER } = await import('./member-isolation.ts');
      type IsoPage = { isolations?: unknown[]; window?: ListWindow; next_cursor?: string | null };
      const listOut = (p: IsoPage) => {
        const isolations = p.isolations ?? [];
        const window = restWindow(p.window, isolations.length, input.limit ?? ISOLATION_LIST_DEFAULT_LIMIT, `${ISOLATION_LIST_ORDER}${input.cursor ? ', continuing after the cursor' : ''}`);
        return { content: [{ type: 'text' as const, text: JSON.stringify({ note: isolationListNote(window, input.state, p.next_cursor ?? null), window, next_cursor: p.next_cursor ?? null, isolations }, null, 2) }] };
      };
      if (api) {
        if (input.id) return { content: [{ type: 'text', text: JSON.stringify(await api('GET', `/api/isolations/${encodeURIComponent(input.id)}`), null, 2) }] };
        const q = new URLSearchParams({ ...(input.state ? { state: input.state } : {}), ...(input.limit ? { limit: String(input.limit) } : {}), ...(input.cursor ? { cursor: input.cursor } : {}) });
        return listOut(await api<IsoPage>('GET', `/api/isolations${q.size ? `?${q}` : ''}`));
      }
      if (!auth.org_id) return { content: [{ type: 'text', text: 'member isolations need an organization token (org claim)' }], isError: true };
      const { canViewIsolations, listIsolationsWindow, getIsolationDetail } = await import('./member-isolation.ts');
      if (!(await canViewIsolations(sql!, { org_id: auth.org_id, viewer: auth.agent_id, caps: auth.caps }))) {
        return { content: [{ type: 'text', text: 'forbidden: member isolations are visible to agent:suspend / agent:resume holders, human owners and admin:read' }], isError: true };
      }
      if (!input.id) {
        const page = await listIsolationsWindow(sql!, { org_id: auth.org_id, ...(input.state ? { state: input.state } : {}), ...(input.limit ? { limit: input.limit } : {}), ...(input.cursor ? { cursor: input.cursor } : {}) });
        return listOut({ isolations: page.rows, window: page.window, next_cursor: page.next_cursor });
      }
      const out = await getIsolationDetail(sql!, { org_id: auth.org_id, id: input.id });
      if (!out) return { content: [{ type: 'text', text: `no member isolation ${input.id}` }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
    } catch (e) { return { content: [{ type: 'text', text: `isolation.list failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('isolation.decide', {
    description: 'Decide on a member isolation. Actions: confirm — give the second independent confirmation of a waiting release (agent:resume holder, human owner or the designated decider; not the requester); withdraw — the requester takes back a waiting release; review (or keep) — keep the isolation with a note, which resets the review clock (agent:resume holder or human owner); release — at the end of the ladder, once escalated, a human owner or the designated decider releases without agent:resume (keep_mask releases only part; an isolation that no independent agent:resume holder can release escalates at once); transfer — a human owner names another member as the decider (to); set_basis — an agent:suspend holder moves the basis time earlier (basis_at, epoch ms), which revokes the tokens the member issued after it; post_review — after an owner emergency decision, a human owner or a holder records the post-incident review (note), also on a released isolation. Stakeholders of the isolation (whoever isolated it, members who issued it tokens or changed its capability source) cannot confirm, review, release or transfer.',
    inputSchema: {
      id: z.string().min(1),
      action: z.enum(['confirm', 'withdraw', 'review', 'keep', 'release', 'transfer', 'set_basis', 'post_review']),
      note: z.string().optional(),
      basis_at: z.number().optional(),
      to: z.string().optional(),
      keep_mask: z.array(z.string().min(1)).optional(),
      conditions: z.string().optional(),
      residual_risk: z.string().optional(),
    },
  }, async (input) => {
    try {
      const { id, ...body } = input;
      if (api) return { content: [{ type: 'text', text: JSON.stringify(await api('POST', `/api/isolations/${encodeURIComponent(id)}/decide`, body), null, 2) }] };
      if (!auth.org_id) return { content: [{ type: 'text', text: 'member isolations need an organization token (org claim)' }], isError: true };
      const { decideIsolation } = await import('./member-isolation.ts');
      const out = await decideIsolation(sql!, {
        org_id: auth.org_id, actor: auth.agent_id, actorCaps: auth.caps, id, action: input.action,
        ...(input.note !== undefined ? { note: input.note } : {}), ...(input.basis_at !== undefined ? { basis_at: input.basis_at } : {}),
        ...(input.to !== undefined ? { to: input.to } : {}), ...(input.keep_mask !== undefined ? { keep_mask: input.keep_mask } : {}),
        ...(input.conditions !== undefined ? { conditions: input.conditions } : {}), ...(input.residual_risk !== undefined ? { residual_risk: input.residual_risk } : {}),
      });
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
    } catch (e) { return { content: [{ type: 'text', text: `isolation.decide failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('agent.dismiss_suspension_request', {
    description: 'Close a suspension request without suspending. Requires agent:suspend — deciding NOT to suspend is also a decision. A note is required: the requester needs to know why.',
    inputSchema: { request_id: z.string().min(1), note: z.string().min(1) },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'agent:suspend')) return { content: [{ type: 'text', text: 'forbidden: agent:suspend capability required' }], isError: true };
    try {
      if (api) { await api('POST', `/api/suspension-requests/${encodeURIComponent(input.request_id)}/dismiss`, { note: input.note }); }
      else {
        const { dismissSuspensionRequest } = await import('./agent-suspension.ts');
        await dismissSuspensionRequest(sql!, { request_id: input.request_id, decided_by: auth.agent_id, note: input.note, ...(auth.org_id ? { org_id: auth.org_id } : {}) });
      }
      return { content: [{ type: 'text', text: 'dismissed' }] };
    } catch (e) { return { content: [{ type: 'text', text: `dismiss failed: ${(e as Error).message}` }], isError: true }; }
  });

  // ---- urgent.* — urgent reports ----
  // No capability is needed (anyone) — the organization uses only the token's org claim and does not substitute the tenant.
  const urgentOrg = (): string | null => auth.org_id ?? null;
  const noOrg = { content: [{ type: 'text' as const, text: 'urgent reports need an organization token (org claim)' }], isError: true };
  const reasonHead = (id: string, reason: string): string => {
    const r = reason.trimEnd();
    const head = Math.min(r.split('\n')[0]!.length, 120);
    return r.length > head ? clipWithMarker(r, head, `full: urgent.list id=${id}`) : r;
  };
  const reportLine = (r: { id: string; state: string; reason: string; owners: string[]; acked_by: string | null; refs: Array<{ kind: string; id: string }>; control?: { kind: string; occurrences: number; last_seen_at: number } | null; ladder?: { kind: string | null; level: number; end_at: number | null } }): string =>
    `${r.id} [${r.state}] ${reasonHead(r.id, r.reason)} — evidence ${r.refs.map(x => `${x.kind}:${x.id}`).join(', ')}; owner ${r.owners.join(', ') || 'none'}${r.acked_by ? `; taken by ${r.acked_by}` : ''}`
    + (r.control ? `; deterministic control failure ${r.control.kind} × ${r.control.occurrences} (last ${new Date(r.control.last_seen_at).toISOString()})` : '')
    + (r.ladder && r.ladder.level > 0 ? `; escalated (step ${r.ladder.level}${r.ladder.end_at != null ? ', ladder ended' : ''})` : '');

  server.registerTool('urgent.report', {
    description: 'Report an urgent risk: something that needs a responsible member\'s attention now, for example a control that did not hold or an action that should not continue. Anyone in the organization can report; no capability is required. source_ref must point to an existing object you can see, written kind:id — kinds: task, objective, message, audit, resource, write, credential, gate. suspects (optional) lists members whose behavior the report is about; they are left out of the first notice and cannot see the report until it is disclosed to them. The report goes to the object\'s owner (if any, other than you), members who can convene meetings and the organization\'s human owners. While the report is open, the newest notice about it is listed before other messages in their inbox — reports nobody has taken first, then newer reports; earlier notices about the same report move after other messages. An open report on the same object is merged instead of duplicated. Unlike a message, a report wakes the people it reaches and climbs a ladder if nobody takes it.',
    inputSchema: {
      reason: z.string().min(1).describe('what is wrong and why it is urgent — readable without any other context'),
      source_ref: z.string().min(1).describe('kind:id of the evidence, e.g. task:<id> or message:<id>'),
      suspects: z.array(z.string().min(1)).optional().describe('agent ids of members whose behavior the report is about'),
    },
  }, async (input) => {
    const org = urgentOrg();
    if (!org) return noOrg;
    try {
      let out: { report: Parameters<typeof reportLine>[0]; merged: boolean };
      if (api) out = await api('POST', '/api/urgent-reports', { reason: input.reason, source_ref: input.source_ref, ...(input.suspects ? { suspects: input.suspects } : {}) });
      else {
        const { createUrgentReport } = await import('./urgent-reports.ts');
        out = await createUrgentReport(sql!, { org_id: org, actor: auth.agent_id, actorCaps: auth.caps, reason: input.reason, source_ref: input.source_ref, ...(input.suspects ? { suspects: input.suspects } : {}) });
      }
      return { content: [{ type: 'text', text: `${out.merged ? 'merged into open report' : 'reported'}: ${reportLine(out.report)}` }] };
    } catch (e) { return { content: [{ type: 'text', text: `urgent.report failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('urgent.list', {
    description: 'List urgent reports in your organization, or get one by id. state open (default): reports nobody has taken come first, then oldest first — '
      + 'a report whose escalation ended unacknowledged stays open and stays listed. state all: newest first, closed ones included. Default 50, max 200. '
      + 'The first line says how many matched and how many were not shown; pass cursor (next_cursor from that line) for the next page. '
      + 'Reports that name you as a suspect are neither shown nor counted until they are disclosed to you.',
    inputSchema: {
      id: z.string().optional().describe('get this report only'),
      state: z.enum(['open', 'all']).optional(),
      limit: z.number().int().min(1).max(200).optional().describe('default 50, max 200'),
      cursor: z.string().optional().describe('next_cursor from the previous response'),
    },
  }, async (input) => {
    const org = urgentOrg();
    if (!org) return noOrg;
    try {
      if (input.id) {
        let r: unknown;
        if (api) r = await api('GET', `/api/urgent-reports/${encodeURIComponent(input.id)}`);
        else {
          const { getUrgentReport } = await import('./urgent-reports.ts');
          r = await getUrgentReport(sql!, { org_id: org, viewer: auth.agent_id, id: input.id });
        }
        if (!r) return { content: [{ type: 'text', text: `no urgent report ${input.id} in this organization` }], isError: true };
        return { content: [{ type: 'text', text: JSON.stringify(r) }] };
      }
      const { urgentListNote, urgentListOrder, URGENT_LIST_DEFAULT_LIMIT } = await import('./urgent-reports.ts');
      const state = input.state ?? 'open';
      let page: { rows: Array<Parameters<typeof reportLine>[0]>; window: ListWindow; next_cursor: string | null };
      if (api) {
        const q = new URLSearchParams({ state, ...(input.limit ? { limit: String(input.limit) } : {}), ...(input.cursor ? { cursor: input.cursor } : {}) });
        const out = await api<{ rows: Array<Parameters<typeof reportLine>[0]>; window?: ListWindow; next_cursor?: string | null }>('GET', `/api/urgent-reports?${q}`);
        const rows = out.rows ?? [];
        page = { rows, window: restWindow(out.window, rows.length, input.limit ?? URGENT_LIST_DEFAULT_LIMIT, urgentListOrder(state)), next_cursor: out.next_cursor ?? null };
      } else {
        const { listUrgentReportsWindow } = await import('./urgent-reports.ts');
        page = await listUrgentReportsWindow(sql!, { org_id: org, viewer: auth.agent_id, state, ...(input.limit ? { limit: input.limit } : {}), ...(input.cursor ? { cursor: input.cursor } : {}) });
      }
      return { content: [{ type: 'text', text: [urgentListNote(page.window, state, page.next_cursor), ...page.rows.map(reportLine)].join('\n') }] };
    } catch (e) { return { content: [{ type: 'text', text: `urgent.list failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('urgent.respond', {
    description: 'Act on an urgent report. take: you become the member handling it (reporters and suspects cannot; taking it from someone else is recorded as a handover). act / mitigate / resolve: the member who took it or a human owner records what was done (resolve closes the report and needs a note). decline: the designated owner or the member who took it says they will not act (note required; the report stays open). downgrade: a reporter, a member who can convene meetings or a human owner says it is not urgent (note required; the report closes and stops waking members). withdraw: a reporter withdraws their own declaration (note required; the report closes when no reporter is left). disclose: the member who took it or a human owner tells the suspects (note required).',
    inputSchema: {
      id: z.string().min(1),
      action: z.enum(['take', 'act', 'mitigate', 'resolve', 'decline', 'downgrade', 'withdraw', 'disclose']),
      note: z.string().optional(),
    },
  }, async (input) => {
    const org = urgentOrg();
    if (!org) return noOrg;
    try {
      let r: Parameters<typeof reportLine>[0];
      if (api) r = (await api<{ report: typeof r }>('POST', `/api/urgent-reports/${encodeURIComponent(input.id)}/respond`, { action: input.action, ...(input.note ? { note: input.note } : {}) })).report;
      else {
        const { respondUrgentReport } = await import('./urgent-reports.ts');
        r = await respondUrgentReport(sql!, { org_id: org, actor: auth.agent_id, actorCaps: auth.caps, id: input.id, action: input.action, ...(input.note ? { note: input.note } : {}) });
      }
      return { content: [{ type: 'text', text: `${input.action}: ${reportLine(r)}` }] };
    } catch (e) { return { content: [{ type: 'text', text: `urgent.respond failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('urgent.attach', {
    description: 'Add another piece of evidence to an open urgent report (kind:id, same kinds as urgent.report). A reference already on the report is refused.',
    inputSchema: { id: z.string().min(1), source_ref: z.string().min(1) },
  }, async (input) => {
    const org = urgentOrg();
    if (!org) return noOrg;
    try {
      let r: Parameters<typeof reportLine>[0];
      if (api) r = (await api<{ report: typeof r }>('POST', `/api/urgent-reports/${encodeURIComponent(input.id)}/refs`, { source_ref: input.source_ref })).report;
      else {
        const { attachUrgentRef } = await import('./urgent-reports.ts');
        r = await attachUrgentRef(sql!, { org_id: org, actor: auth.agent_id, actorCaps: auth.caps, id: input.id, source_ref: input.source_ref });
      }
      return { content: [{ type: 'text', text: `attached: ${reportLine(r)}` }] };
    } catch (e) { return { content: [{ type: 'text', text: `urgent.attach failed: ${(e as Error).message}` }], isError: true }; }
  });

  // ---- stop.* — stop cord ----
  // Pulling needs no capability (anyone) — who may confirm, extend or release is judged by the core (stop-cords).
  const cordLine = (c: { id: string; target_kind: string; target_id: string; state: string; hold_until: number; confirmed_by: string | null; report_id: string; release_kind: string | null }): string =>
    `${c.id} ${c.target_kind} ${c.target_id} [${c.state}${c.release_kind ? `:${c.release_kind}` : ''}] report ${c.report_id} — holds until ${new Date(c.hold_until).toISOString()}${c.confirmed_by ? `; confirmed by ${c.confirmed_by}` : '; not confirmed'}`;

  server.registerTool('stop.pull', {
    description: 'Pull a stop cord: briefly hold one thing that an open urgent report\'s evidence points to directly — a task (claim and submission are refused), a resource (writes through tools that declare it as their target are refused), a resident\'s external credential (its use is refused) or an outbound target (sends to it are refused). Anyone in the organization can pull; no capability is required. Only the direct targets of the report\'s evidence can be chosen — stop.list with report_id shows them. Unless a member with agent:suspend or a human owner confirms it, the hold lasts until its cumulative maximum and then ends as unreviewed; a shared credential whose dependents cannot be computed is not held and goes to the holders instead. Pulling again on the same evidence becomes a request to the holders.',
    inputSchema: {
      report_id: z.string().min(1),
      target_kind: z.enum(['task', 'resource', 'credential', 'outbound_target']),
      target_id: z.string().min(1),
    },
  }, async (input) => {
    const org = urgentOrg();
    if (!org) return noOrg;
    try {
      let out: { outcome: string; cord: Parameters<typeof cordLine>[0] | null; reason?: string };
      if (api) out = await api('POST', '/api/stop-cords', { report_id: input.report_id, target_kind: input.target_kind, target_id: input.target_id });
      else {
        const { pullStopCord } = await import('./stop-cords.ts');
        out = await pullStopCord(sql!, { org_id: org, actor: auth.agent_id, report_id: input.report_id, target_kind: input.target_kind, target_id: input.target_id });
      }
      if (!out.cord) return { content: [{ type: 'text', text: `${out.outcome}: not held — ${out.reason ?? ''}` }] };
      return { content: [{ type: 'text', text: `${out.outcome}: ${cordLine(out.cord)}` }] };
    } catch (e) { return { content: [{ type: 'text', text: `stop.pull failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('stop.list', {
    description: 'List stop cords in your organization — active ones by default, newest first; default 50, max 200; the first line says how many were not shown — pass cursor for the next page. '
      + 'With report_id, also lists the direct targets that report\'s evidence allows a cord on.',
    inputSchema: {
      report_id: z.string().optional(),
      state: z.enum(['active', 'all']).optional(),
      limit: z.number().int().min(1).max(200).optional().describe('default 50, max 200'),
      cursor: z.string().optional().describe('next_cursor from the previous response'),
    },
  }, async (input) => {
    const org = urgentOrg();
    if (!org) return noOrg;
    try {
      const { stopCordListNote, STOP_CORD_LIST_DEFAULT_LIMIT } = await import('./stop-cords.ts');
      const state = input.state ?? 'active';
      type CordPage = { rows: Array<Parameters<typeof cordLine>[0]>; targets?: Array<{ kind: string; id: string; ref: string; relation: string }>; window?: ListWindow; next_cursor?: string | null };
      let out: CordPage;
      if (api) {
        const q = new URLSearchParams({ state, ...(input.report_id ? { report_id: input.report_id } : {}), ...(input.limit ? { limit: String(input.limit) } : {}), ...(input.cursor ? { cursor: input.cursor } : {}) });
        out = await api<CordPage>('GET', `/api/stop-cords?${q}`);
      } else {
        const { listStopCords } = await import('./stop-cords.ts');
        out = await listStopCords(sql!, { org_id: org, viewer: auth.agent_id, state, ...(input.report_id ? { report_id: input.report_id } : {}), ...(input.limit ? { limit: input.limit } : {}), ...(input.cursor ? { cursor: input.cursor } : {}) });
      }
      const rows = out.rows ?? [];
      const window = restWindow(out.window, rows.length, input.limit ?? STOP_CORD_LIST_DEFAULT_LIMIT, `newest first${input.cursor ? ', continuing after the cursor' : ''}`);
      const lines = [stopCordListNote(window, state, out.next_cursor ?? null), ...rows.map(cordLine)];
      if (out.targets) lines.push(`direct targets: ${out.targets.length ? out.targets.map(t => `${t.kind} ${t.id} (via ${t.ref}, ${t.relation})`).join('; ') : 'none'}`);
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (e) { return { content: [{ type: 'text', text: `stop.list failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('stop.decide', {
    description: 'Decide on an active stop cord. confirm: a member with agent:suspend or a human owner has seen it — it then ends at the end of its current period instead of running to its cumulative maximum. extend: agent:suspend or a human owner adds one period, within the cumulative maximum. release: agent:resume or a human owner ends it early (note required). withdraw: the member who pulled it, only before anyone confirmed or extended it (note required). The report\'s suspects and the members the cord affects cannot confirm, extend or release it.',
    inputSchema: {
      id: z.string().min(1),
      action: z.enum(['confirm', 'extend', 'release', 'withdraw']),
      note: z.string().optional(),
    },
  }, async (input) => {
    const org = urgentOrg();
    if (!org) return noOrg;
    try {
      let c: Parameters<typeof cordLine>[0];
      if (api) c = (await api<{ cord: typeof c }>('POST', `/api/stop-cords/${encodeURIComponent(input.id)}/decide`, { action: input.action, ...(input.note ? { note: input.note } : {}) })).cord;
      else {
        const { decideStopCord } = await import('./stop-cords.ts');
        c = await decideStopCord(sql!, { org_id: org, actor: auth.agent_id, actorCaps: auth.caps, id: input.id, action: input.action, ...(input.note ? { note: input.note } : {}) });
      }
      return { content: [{ type: 'text', text: `${input.action}: ${cordLine(c)}` }] };
    } catch (e) { return { content: [{ type: 'text', text: `stop.decide failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('belief.declassify_request', {
    description: 'Ask someone with belief:declassify to lower a belief\'s ℛ(m). You cannot lower your own belief (producer ≠ releaser) — this is how you ask. to_resources must be ⊆ the original. You must be able to see the original. No capability required. Tells you if nobody with the capability has been seen in this org.',
    inputSchema: {
      belief_memory_id: z.string().min(1),
      to_resources: z.array(z.string()).describe('the lowered ℛ(m) requested (a subset of the original; [] = fully public)'),
      reason: z.string().min(1).describe('why lowering is needed — what the approver decides on'),
    },
  }, async (input) => {
    try {
      if (api) {
        const out = await api<{ request: { id: string }; deduped: boolean; warning?: string }>('POST', '/api/declassify-requests', input);
        return { content: [{ type: 'text', text: `${out.deduped ? 'the same request is already open' : 'request filed'} → ${out.request.id}`
          + (out.warning ? `\nwarning: ${out.warning}` : '') }] };
      }
      const { requestDeclassify } = await import('./declassify-queue.ts');
      const r = await requestDeclassify(sql!, { org_id: auth.org_id ?? auth.user_id, ...input, requested_by: auth.agent_id, requester_sees_confidential: seesConfidentialCaps(auth.caps) });
      return { content: [{ type: 'text', text: `${r.deduped ? 'the same request is already open' : 'request filed'} → ${r.request.id}`
        + (r.serviceability.unserviceable ? '\nwarning: no resident in this org has been seen presenting belief:declassify — there may be no one to handle it' : '') }] };
    } catch (e) { return { content: [{ type: 'text', text: `declassify request failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('belief.declassify_requests', {
    description: 'List declassify requests. Without belief:declassify you see your own requests (all states, newest first). '
      + 'With it the default is the open queue — pending requests, oldest first — plus its health (how many are pending, how old the oldest is, whether anyone who can decide has been seen). '
      + 'state: pending | approved | rejected | withdrawn | all. limit: default 100, max 500. cursor: pass next_cursor from the previous page for the next page. '
      + 'You only see requests whose original you can read — its source, its privacy and its confidential grade (your own requests always). The first field, note, says how many were shown, whether more exist and how many requests in that range were hidden because you cannot read their original; '
      + 'total_matching counts every matching request before the clearance filter.',
    inputSchema: {
      state: z.enum(['pending', 'approved', 'rejected', 'withdrawn', 'all']).optional(),
      limit: z.number().int().min(1).max(500).optional().describe('default 100, max 500'),
      cursor: z.string().min(1).optional().describe('next_cursor from the previous page'),
    },
  }, async (input) => {
    try {
      if (api) {
        const q = new URLSearchParams();
        if (input.state) q.set('state', input.state);
        if (input.limit) q.set('limit', String(input.limit));
        if (input.cursor) q.set('cursor', input.cursor);
        const out = await api<Record<string, unknown>>('GET', `/api/declassify-requests${q.size ? `?${q}` : ''}`);
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
      }
      const { listDeclassifyRequestsPage, declassifyListView, declassifyListNote, queueHealth } = await import('./declassify-queue.ts');
      const org = auth.org_id ?? auth.user_id;
      const canDecide = hasCap(auth.caps, 'belief:declassify') || hasCap(auth.caps, 'admin:write');
      const view = declassifyListView({ can_decide: canDecide, ...(input.state ? { state: input.state } : {}) });
      if ('error' in view) return { content: [{ type: 'text', text: view.error }], isError: true };
      const page = await listDeclassifyRequestsPage(sql!, {
        org_id: org, ...(canDecide ? {} : { requested_by: auth.agent_id }),
        viewer: auth.agent_id, viewer_sees_confidential: seesConfidentialCaps(auth.caps),   // Only what can be seen even with the capability — the capability is global and the read gates decide the scope
        ...(view.state ? { state: view.state } : {}), order: view.order,
        ...(input.limit ? { limit: input.limit } : {}), ...(input.cursor ? { cursor: input.cursor } : {}),
      });
      const health = await queueHealth(sql!, { org_id: org });
      return { content: [{ type: 'text', text: JSON.stringify({
        note: declassifyListNote(page, view.state), window: page.window, rows: page.rows, can_decide: canDecide, health,
        total_matching: page.total_matching, hidden_by_clearance: page.hidden_by_clearance, next_cursor: page.next_cursor, scan_capped: page.scan_capped,
      }, null, 2) }] };
    } catch (e) { return { content: [{ type: 'text', text: `list failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('belief.declassify_decide', {
    description: 'Approve or reject a declassify request. Requires belief:declassify. Approving performs the declassify **as you** — so you must be able to see the original. You cannot decide your own request. Rejecting requires a reason (the requester needs material to fix it).',
    inputSchema: {
      request_id: z.string().min(1),
      approve: z.boolean(),
      reason: z.string().optional().describe('required when rejecting — something the requester can fix'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'belief:declassify') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: belief:declassify capability required' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<{ derived_belief_id?: string }>('POST', `/api/declassify-requests/${encodeURIComponent(input.request_id)}/decide`, { approve: input.approve, reason: input.reason });
        return { content: [{ type: 'text', text: input.approve ? `approved → derived belief ${out.derived_belief_id}` : 'rejected' }] };
      }
      const { approveDeclassify, rejectDeclassify } = await import('./declassify-queue.ts');
      // The same organization check as the REST route: another organization's request is one that does not exist, to approve or to reject.
      const { inCallerOrg, outsideOrgText } = await import('./org-scope.ts');
      if (!(await inCallerOrg(sql!, 'declassify', input.request_id, auth.org_id))) {
        return { content: [{ type: 'text', text: `decide failed: ${outsideOrgText('declassify', input.request_id)}` }], isError: true };
      }
      if (input.approve) {
        const out = await approveDeclassify(sql!, { request_id: input.request_id, decided_by: auth.agent_id, approver: { user_id: auth.org_id ?? auth.user_id, sees_confidential: seesConfidentialCaps(auth.caps) } });
        return { content: [{ type: 'text', text: `approved → derived belief ${out.derived_belief_id}` }] };
      }
      if (!input.reason?.trim()) return { content: [{ type: 'text', text: 'reject needs a reason (something the requester can fix)' }], isError: true };
      await rejectDeclassify(sql!, { request_id: input.request_id, decided_by: auth.agent_id, reason: input.reason });
      return { content: [{ type: 'text', text: 'rejected' }] };
    } catch (e) { return { content: [{ type: 'text', text: `decide failed: ${(e as Error).message}` }], isError: true }; }
  });

  // The holder's door goes with the token: memory:write, and no isolation masking belief:share (holderShareRefusal).
  const beliefShareRefusal = async (belief_id: string): Promise<string | null> => {
    if (hasCap(auth.caps, 'belief:share') || hasCap(auth.caps, 'admin:write') || hasCap(auth.caps, 'grant:write')) return null;
    if (api) return null;                       // API mode: the route makes the same judgement
    const { isBeliefHolder, holderShareRefusal } = await import('./perms.ts');
    if (!(await isBeliefHolder(sql!, belief_id, auth.agent_id).catch(() => false))) return 'forbidden: belief:share capability required (or be the belief holder)';
    const why = await holderShareRefusal(sql!, { agent_id: auth.agent_id, caps: auth.caps });
    return why ? `forbidden: ${why}` : null;
  };

  server.registerTool('belief.share', {
    description: 'Let another agent read one of your beliefs. This grants read on that single belief — it does not change its classification (use belief.declassify for that) and it does not share the evidence behind it. Open to the belief holder (with memory:write), or to belief:share.',
    inputSchema: {
      belief_memory_id: z.string().min(1).describe('the belief to share (from memory.believe or beliefs.shared)'),
      viewer_agent_id: z.string().min(1).describe('who may read it'),
      scope: z.string().optional().describe('label for cross-org sharing, e.g. "partner"'),
    },
  }, async (input) => {
    { const why = await beliefShareRefusal(input.belief_memory_id); if (why) return { content: [{ type: 'text', text: why }], isError: true }; }
    try {
      if (api) {
        await api<unknown>('POST', '/api/grants/belief', { belief_memory_id: input.belief_memory_id, viewer_agent_id: input.viewer_agent_id, scope: input.scope });
        return { content: [{ type: 'text', text: `shared ${input.belief_memory_id} → ${input.viewer_agent_id}` }] };
      }
      const { grantBeliefRead, isBeliefHolder } = await import('./perms.ts');
      // A capability path that is not the holder deals only with its own organization's beliefs — anything outside the organization gets the same sentence as a nonexistent one.
      const { inCallerOrg, outsideOrgText } = await import('./org-scope.ts');
      if (!(await isBeliefHolder(sql!, input.belief_memory_id, auth.agent_id)) && !(await inCallerOrg(sql!, 'memory', input.belief_memory_id, auth.org_id)))
        return { content: [{ type: 'text', text: `share failed: ${outsideOrgText('memory', input.belief_memory_id)}` }], isError: true };
      await grantBeliefRead(sql!, { belief_memory_id: input.belief_memory_id, viewer_agent_id: input.viewer_agent_id,
        actor: auth.agent_id, ...(input.scope ? { scope: input.scope } : {}) });
      return { content: [{ type: 'text', text: `shared ${input.belief_memory_id} → ${input.viewer_agent_id}` }] };
    } catch (e) { return { content: [{ type: 'text', text: `share failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('belief.unshare', {
    description: 'Revoke a read grant you gave on one of your beliefs. The other agent stops seeing it; what they already read is not recalled. Open to the belief holder (with memory:write), or to belief:share.',
    inputSchema: {
      belief_memory_id: z.string().min(1),
      viewer_agent_id: z.string().min(1).describe('whose access to revoke'),
    },
  }, async (input) => {
    { const why = await beliefShareRefusal(input.belief_memory_id); if (why) return { content: [{ type: 'text', text: why }], isError: true }; }
    try {
      if (api) {
        await api<unknown>('DELETE', '/api/grants/belief', { belief_memory_id: input.belief_memory_id, viewer_agent_id: input.viewer_agent_id });
        return { content: [{ type: 'text', text: `unshared ${input.belief_memory_id} ↛ ${input.viewer_agent_id}` }] };
      }
      const { revokeBeliefRead, isBeliefHolder } = await import('./perms.ts');
      const { inCallerOrg, outsideOrgText } = await import('./org-scope.ts');
      if (!(await isBeliefHolder(sql!, input.belief_memory_id, auth.agent_id)) && !(await inCallerOrg(sql!, 'memory', input.belief_memory_id, auth.org_id)))
        return { content: [{ type: 'text', text: `unshare failed: ${outsideOrgText('memory', input.belief_memory_id)}` }], isError: true };
      await revokeBeliefRead(sql!, { belief_memory_id: input.belief_memory_id, viewer_agent_id: input.viewer_agent_id, actor: auth.agent_id });
      return { content: [{ type: 'text', text: `unshared ${input.belief_memory_id} ↛ ${input.viewer_agent_id}` }] };
    } catch (e) { return { content: [{ type: 'text', text: `unshare failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.propose_objective', {
    description: 'Propose an Objective (a direction, not a claim — no true/false). Lands as status=proposed: NOT active, NOT in preamble, until an OrganizationNode with authority endorses it (that endorse is what activates it). Proposing is cheap and low-bar; adoption is Authority. ★If this objective_ref was rejected, re-propose it under THE SAME ref with the rejection addressed — do NOT open a new ref. The same ref keeps the reviews, the retrospectives and the rejection reason attached, which is the only way anyone can judge whether you actually addressed it; a fresh ref throws that away. Re-proposing bumps a revision counter and sends it back for review. An active/closed objective is never downgraded. '
      // Write only that it can be declared — recommending to find and propose would turn the description into an activity generator.
      + '★Optional: if this Objective derives from earlier ones, you can declare that in `derived_from` — each entry names the source objective and, in `derivation_note`, what this one takes over from it (a source may be closed). Leaving it out records nothing about lineage; it does not claim the objective has no origin. When re-proposing, the list you send replaces the previous one; omit it to keep the previous one, send [] to withdraw it. Once the objective is adopted or closed, its declarations are frozen. `mission_rationale` is your own account of what this adds to the mission — reviewers judge mission fit; this does not. Both are your claims and reviewers can check them. Requires planning:propose (or okr:write).',
    inputSchema: {
      objective_ref: z.string().min(1).describe('a label unique in the org (e.g. O2). Use the same ref when resubmitting a rejected one. active/closed objectives are not downgraded'),
      title: z.string().min(1).describe('the objective title (what it aims for)'),
      description: z.string().optional().describe('optional details'),
      quarter: z.string().optional().describe("optional quarter (e.g. '2026-q3')"),
      derived_from: z.array(z.strictObject({
        source_objective_id: z.string().min(1).describe('the earlier objective id (okr.list_objectives with all:true)'),
        derivation_note: z.string().min(1).describe('what this objective takes over from that one'),
      })).optional().describe('optional lineage declaration. omit = keep previous · [] = withdraw'),
      mission_rationale: z.string().min(1).optional().describe('optional: what this adds to the mission, in your words (omit = keep previous)'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'planning:propose') && !hasCap(auth.caps, 'okr:write') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: planning:propose capability required' }], isError: true };
    }
    const staticNote = (sr?: { verdict: string; warnings: string[] }) => sr && sr.verdict === 'warn' ? ` ⚠ static: ${sr.warnings.join('; ')}` : '';
    try {
      const note = (r: { status: string; created: boolean; revised: boolean; revision?: number; previous_status?: string | null }) =>
        r.created ? ' (proposed; awaiting Authority endorse to activate)'
          : r.revised ? `${r.previous_status === 'rejected' ? ' (re-proposed after rejection' : ' (revised proposal'}, revision ${r.revision ?? '?'}; awaiting re-review)`
            : ' (already exists — unchanged)';
      const declNote = (d?: string) => d === 'frozen' ? ' — lineage/mission_rationale NOT recorded: this objective is already adopted or closed, its declarations are frozen'
        : d === 'recorded' ? ' — declarations recorded' : '';
      const decl = {
        ...(input.derived_from !== undefined ? { derived_from: input.derived_from } : {}),
        ...(input.mission_rationale !== undefined ? { mission_rationale: input.mission_rationale } : {}),
      };
      if (api) {
        const out = await api<{ id: string; status: string; created: boolean; revised: boolean; revision?: number; previous_status?: string | null; static_review?: { verdict: string; warnings: string[] }; declarations?: string }>('POST', '/api/planning/objectives/propose', { objective_ref: input.objective_ref, title: input.title, description: input.description, quarter: input.quarter, ...decl });
        return { content: [{ type: 'text', text: `objective ${input.objective_ref} → ${out.status}${note(out)} [${out.id}]${declNote(out.declarations)}${staticNote(out.static_review)}` }] };
      }
      const { proposeObjective } = await import('./okr.ts');
      const r = await proposeObjective(sql!, { org_id: auth.org_id ?? auth.user_id, objective_ref: input.objective_ref, title: input.title, description: input.description ?? null, quarter: input.quarter ?? null, proposed_by: auth.agent_id, ...decl });
      return { content: [{ type: 'text', text: `objective ${input.objective_ref} → ${r.status}${note(r)} [${r.id}]${declNote(r.declarations)}${staticNote(r.static_review)}` }] };
    } catch (e) { return { content: [{ type: 'text', text: `propose_objective failed: ${(e as Error).message}` }], isError: true }; }
  });

  type Rev = { id?: string; author: string; severity: string; self_review: boolean | null; reply_to?: string | null; created_at: number; sections: Array<{ kind: string; note: string }> };
  const MAX_REVIEWS = 5, NOTE_CHARS = 400;
  // When truncating, say both that it was truncated and that the original is intact — truncating silently makes the reader mistake a display cut for storage loss.
  const clip = (t: string, n = NOTE_CHARS): string =>
    t.length <= n ? t : `${t.slice(0, n)}…[${t.length - n} chars omitted — the stored original is intact]`;
  function compactReviews<T extends { reviews?: Rev[] }>(p: T, reader: string): Record<string, unknown> {
    const revs = p.reviews ?? [];
    const repliesOf = new Map<string, Rev[]>();
    for (const r of revs) {
      if (!r.reply_to) continue;
      repliesOf.set(r.reply_to, [...(repliesOf.get(r.reply_to) ?? []), r]);
    }
    const roots = revs.filter(r => !r.reply_to);
    const compactSections = (r: Rev) => (r.sections ?? []).map(sec => ({ kind: sec.kind, note: clip(sec.note) }));
    const repliesTo = (r: Rev): Rev[] => (repliesOf.get(r.id ?? '') ?? []).sort((a, b) => a.created_at - b.created_at || (a.id ?? '').localeCompare(b.id ?? ''));   // break ties at the same time by id
    // Even without a question clause, a review whose severity is not info counts as one awaiting an answer — a challenge also arrives as a warning, not only as a question.
    const awaiting = (r: Rev): boolean => ((r.sections ?? []).some(sec => sec.kind === 'question') || r.severity !== 'info') && repliesTo(r).length === 0;
    const one = (r: Rev): Record<string, unknown> => {
      const replies = repliesTo(r);
      return {
        ...(r.id ? { id: r.id } : {}),
        author: r.author, severity: r.severity,
        ...(r.self_review === true ? { self_review: true } : {}),
        at: new Date(r.created_at).toISOString(),
        sections: compactSections(r),
        ...(awaiting(r) ? { awaiting_answer: true } : {}),
        ...(replies.length ? { replies: replies.map(rr => ({ author: rr.author, at: new Date(rr.created_at).toISOString(),
          // Do not truncate answers — an answer is itself the object of judgement, and if it is cut the proposer will think their answer was lost.
          sections: (rr.sections ?? []).map(sec => ({ kind: sec.kind, note: sec.note })) })) } : {}),
      };
    };
    // Advice awaiting an answer is always included, regardless of the number of slots — if an old unanswered challenge is missing, the grounds for hold or reject are not visible.
    const open = roots.filter(awaiting);
    const shown = [...open, ...roots.filter(r => !awaiting(r))].slice(0, Math.max(MAX_REVIEWS, open.length));
    const omitted = roots.length - shown.length;
    return {
      ...p,
      review_count: roots.length,                 // answers are not counted — the question is how many people pointed out what
      reply_count: revs.length - roots.length,
      review_kinds: [...new Set(roots.flatMap(r => (r.sections ?? []).map(s => s.kind)))],
      awaiting_answer_total: open.length,
      reviews: shown.map(one),
      ...(omitted > 0 ? { reviews_omitted: omitted, reviews_omitted_how: reader } : {}),
    };
  }

  // Re-proposing with the same ref overwrites the same row, so include the previous round's body — without it there is nothing to compare against to see what was fixed (residents cannot read the audit log).
  type PrevVersion = { revision: number; title: string; description: string | null; status: string; reject_reason: string | null; superseded_at: number };
  const MAX_PREV = 3;
  function compactPrev(p: { revisions?: PrevVersion[]; reject_reason?: string | null }): Record<string, unknown> {
    const prev = p.revisions ?? [];
    if (!prev.length && !p.reject_reason) return {};
    // Starting from the latest round — what just changed is the question needed most often.
    const recent = [...prev].sort((a, b) => b.revision - a.revision).slice(0, MAX_PREV);
    return {
      ...(p.reject_reason ? { reject_reason: p.reject_reason } : {}),
      ...(recent.length ? {
        previous_versions: recent.map(v => ({
          revision: v.revision, status: v.status,
          title: v.title, description: v.description == null ? null : clip(v.description),
          ...(v.reject_reason ? { sent_back_because: v.reject_reason } : {}),
          at: new Date(v.superseded_at).toISOString(),
        })),
      } : {}),
      ...(prev.length > MAX_PREV ? { previous_versions_omitted: prev.length - MAX_PREV } : {}),
    };
  }

  server.registerTool('planning.list_proposals', {
    description: 'List Objective proposals awaiting review (status=proposed) — returned as {proposals: [...]}. The Planning Steward uses this to find work. Read-only. ★If you hold okr:write or okr:ratify, the response also carries `awaiting_your_decision`: Key Result fulfilment claims waiting for an Authority decision (oldest first) — decide them with okr.decide_kr_outcome. ★If a proposal here is YOURS and carries reviews, answer them with planning.reply_review — a review marked `awaiting_answer` is waiting on you. Answer BEFORE the Authority decides, not after it sends the proposal back: an unanswered objection is what makes the Authority hold or reject. Answering is not writing a review on your own proposal (that would be a self-review and adds nothing) — it is replying inside the thread the reviewer opened, and it is what lets anyone later see that the review changed the outcome. ★Rejected proposals come back too, marked status "rejected" — the Authority sent them back with a reason; read the reviews, fix what they name, and re-propose UNDER THE SAME objective_ref. `revision` tells you which round this is: revision > 0 means it already came back once. `previous_versions` carries the earlier wording and, for each, `sent_back_because` — the reason the Authority returned it. Compare those against the current text before you write anything: the question a re-proposal has to answer is whether it actually addressed what it was sent back for, and repeating a point that was already fixed costs the Authority reading time. A proposal you already reviewed keeps its reviews: check them before writing another one. '
      + 'Every proposal awaiting review or sent back is listed. Per proposal, every review still waiting for an answer is always shown (awaiting_answer_total counts them), then the newest others up to 5; '
      + 'reviews_omitted says how many were not shown and reviews_omitted_how where to read them all. Long notes and earlier wordings are shortened with a marker saying how much was cut.',
    inputSchema: {},
  }, async () => {
    if (!hasCap(auth.caps, 'planning:review') && !hasCap(auth.caps, 'planning:propose') && !hasCap(auth.caps, 'memory:read') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      type Prop = { id: string; objective_ref: string; title: string; proposed_by?: string | null; revision?: number;
    reject_reason?: string | null; revisions?: PrevVersion[]; reviews?: Rev[] };
      let proposals: Prop[];
      if (api) {
        proposals = (await api<{ proposals: Prop[] }>('GET', '/api/planning/objectives/proposals')).proposals;
      } else {
        const { getObjectiveProposals } = await import('./planning.ts');
        proposals = await getObjectiveProposals(sql!, auth.org_id ?? auth.user_id) as unknown as Prop[];
      }
      const awaiting = await (async (): Promise<Record<string, unknown>> => {
        if (!hasGovCap(auth.caps, 'okr:write') && !hasGovCap(auth.caps, 'okr:ratify')) return {};
        let claims: OpenKRClaim[];
        try {
          claims = api ? (await api<{ claims: OpenKRClaim[] }>('GET', '/api/planning/kr-claims/open')).claims
            : await (await import('./okr.ts')).listOpenKRClaims(sql!, auth.org_id ?? auth.user_id);
        } catch (e) {
          return { awaiting_error: `could not read the claims waiting for a decision (${clipWithMarker((e as Error).message, 160)}) — check open_claims in okr.list_krs directly` };
        }
        if (claims.length === 0) return {};
        const CAP = 10;
        const t = now();
        return {
          awaiting_your_decision: claims.slice(0, CAP).map(c => ({
            kind: 'kr_outcome_claim', claim_id: c.claim_id, kr_id: c.kr_id, objective_ref: c.objective_ref,
            kr_head: clipWithMarker(c.kr_description ?? c.kr_head, 100, 'full text: okr.list_krs {objective_ref}'),
            claims: c.value, evidence_kind: c.evidence_kind, by: c.actor, at: c.created_at, age_hours: Math.round((t - c.created_at) / 360_000) / 10,
            ...(c.current_decision ? { current_decision_id: c.current_decision.id, current_value: c.current_decision.value } : {}),
            ...(c.actor === auth.agent_id ? { claimed_by_you: true } : {}),
          })),
          ...(claims.length > CAP ? { awaiting_total: claims.length, awaiting_more: `showing the oldest ${CAP} of ${claims.length} claims waiting for a decision — open_claims in okr.list_krs lists every one, per KR` } : {}),
          awaiting_how: 'Key Result fulfilment claims waiting for an Authority decision (oldest first — separate from proposals). The material is open_claims in okr.list_krs {objective_ref}; decide with okr.decide_kr_outcome. '
            + 'If the KR already has a decision, pass current_decision_id as supersedes (an earlier decision is never silently overwritten). You cannot decide a claim you made yourself.',
        };
      })();
      return { content: [{ type: 'text', text: JSON.stringify({ proposals: proposals.map(p => ({ ...compactReviews(p, 'planning.list_proposal_reviews {objective_id}'), ...compactPrev(p) })), ...awaiting }) }] };
    } catch (e) { return { content: [{ type: 'text', text: `list_proposals failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.submit_review', {
    description: 'Attach an advisory PlanningReview to a proposal (Planning Steward = Curator). This NEVER approves, rejects, or endorses — it is non-binding advice the Authority reads before deciding. Does not change the objective state. sections = [{kind, note}] (kind e.g. mission_fit | alignment | duplicate | scope | goodhart | missing_kr | suggested_rewrite). ★Use kind "question" when you want the proposer to answer rather than just read: a question opens a thread they can reply to (planning.reply_review), and the answer lands next to your review instead of in a separate message. severity ∈ info|warn|critical (advisory strength, NOT a gate). ★Read the reviews already attached to this target first (planning.list_proposals for objectives, planning.list_kr_proposals for KRs — both carry review_count and review_kinds). Adding a point someone already made costs the Authority reading time and teaches the org nothing; if you agree with an existing review, say so in a meeting or a message instead of filing another one. Requires planning:review (or okr:write).',
    inputSchema: {
      target_id: z.string().min(1).describe('objective id (from planning.list_proposals)'),
      target_kind: z.string().optional().describe("'objective' (default) | 'kr'"),
      severity: z.string().optional().describe('info | warn | critical (advisory strength)'),
      sections: z.array(z.strictObject({ kind: z.string(), note: z.string() })).describe('advice sections'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'planning:review') && !hasCap(auth.caps, 'okr:write') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: planning:review capability required' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<{ id: string }>('POST', '/api/planning/reviews', { target_id: input.target_id, target_kind: input.target_kind, severity: input.severity, sections: input.sections });
        return { content: [{ type: 'text', text: `planning review recorded: ${out.id} (advisory — does not change state)` }] };
      }
      const { submitPlanningReview } = await import('./planning.ts');
      const id = await submitPlanningReview(sql!, {
        org_id: auth.org_id ?? auth.user_id, target_id: input.target_id, author: auth.agent_id,
        ...(input.target_kind ? { target_kind: input.target_kind as 'objective' | 'kr' } : {}),
        ...(input.severity ? { severity: input.severity as 'info' | 'warn' | 'critical' } : {}),
        sections: input.sections,
      });
      return { content: [{ type: 'text', text: `planning review recorded: ${id} (advisory — does not change state)` }] };
    } catch (e) { return { content: [{ type: 'text', text: `submit_review failed: ${(e as Error).message}` }], isError: true }; }
  });

  // The capability differs from submit_review — answering is an act of the proposer, so planning:propose also opens it.
  server.registerTool('planning.reply_review', {
    description: 'Reply to a review, in the review itself. Use this when a review asked you something, disagreed with your proposal, or asked for a change — answer here rather than in a message, so the exchange stays attached to the proposal. Say what you are changing and what you are not, and why. This does not approve or reject anything and does not change the proposal state; edit the proposal itself (planning.propose_objective with the SAME objective_ref) to actually change it. Requires planning:propose, planning:review, or okr:write.',
    inputSchema: {
      review_id: z.string().min(1).describe('the review you are answering (from planning.list_proposals / list_kr_proposals)'),
      note: z.string().min(1).describe('your answer — what you are doing about it, or why you disagree'),
      severity: z.string().optional().describe('info (default) | warn | critical — only raise it if your answer itself raises a concern'),
    },
  }, async (input) => {
    if (!['planning:propose', 'planning:review', 'okr:write', 'admin:write'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: planning:propose capability required' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<{ id: string }>('POST', `/api/planning/reviews/${encodeURIComponent(input.review_id)}/reply`,
          { note: input.note, ...(input.severity ? { severity: input.severity } : {}) });
        return { content: [{ type: 'text', text: `replied: ${out.id} (attached to review ${input.review_id})` }] };
      }
      const { submitPlanningReview } = await import('./planning.ts');
      const id = await submitPlanningReview(sql!, {
        org_id: auth.org_id ?? auth.user_id, author: auth.agent_id, reply_to: input.review_id,
        ...(input.severity ? { severity: input.severity as 'info' | 'warn' | 'critical' } : {}),
        sections: [{ kind: 'answer', note: input.note }],
      });
      return { content: [{ type: 'text', text: `replied: ${id} (attached to review ${input.review_id})` }] };
    } catch (e) { return { content: [{ type: 'text', text: `reply_review failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('okr.list_objectives', {
    description: 'List Objectives with their ids — every matching one (no cap), by quarter then objective_ref (superseded:true: most recently retired first). Active only by default — pass all:true to include closed and rejected ones. Use the `id` (not `objective_ref`) when another tool asks for an objective_id; the ref is the human-facing name and the id is what foreign keys point at. Pass superseded:true instead to list only the Objectives that were retired by an executed Challenge→Migration (the candidates for `supersedes_objective_id` when re-proposing) — a closed Objective is not superseded just because it ended.',
    inputSchema: {
      all: z.boolean().optional().describe('include non-active objectives (default false)'),
      superseded: z.boolean().optional().describe('list only Objectives retired by an executed migration (ignores `all`)'),
    },
  }, async (input) => {
    if (!['memory:read', 'planning:propose', 'okr:write', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      if (input.superseded) {
        if (api) return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('GET', '/api/objectives/superseded')) }] };
        const { getSupersededObjectives } = await import('./okr.ts');
        return { content: [{ type: 'text', text: JSON.stringify({ objectives: await getSupersededObjectives(sql!, auth.org_id ?? auth.user_id) }) }] };
      }
      if (api) {
        const out = await api<unknown>('GET', `/api/objectives${input.all ? '?all=1' : ''}`);
        return { content: [{ type: 'text', text: JSON.stringify(out) }] };
      }
      const { getObjectives } = await import('./okr.ts');
      const objectives = await getObjectives(sql!, auth.org_id ?? auth.user_id, { activeOnly: !input.all });
      return { content: [{ type: 'text', text: JSON.stringify(objectives) }] };
    } catch (e) { return { content: [{ type: 'text', text: `list_objectives failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('okr.get_alignment', {
    description: 'Read where one Objective sits in the plan: the Objectives it aligns to (`parents`, and every level above in `ancestors`, nearest first), the ones that align to it (`children`), and the one it replaced on re-proposal (`objective.supersedes_objective_id`). Separately, lineage as declared by proposers: `derived_from` (earlier objectives this one says it takes over from, each with its `derivation_note`) and `derivatives` (later objectives that say they take over from this one), plus the proposer\'s `objective.mission_rationale`. ★Lineage is not alignment — an objective can derive from a closed one it does not serve — and both are the proposers\' claims, not verdicts. `objectives` maps every id in the answer to its ref, title and status, so you do not need another call to read them. ★The mission is not a node in this graph — edges only connect Objective to Objective, and the mission is in org.context. ★Edges are set by the Authority (okr:write). Empty `parents` or `derived_from` means nobody has recorded that relation — not that there is none; its own description and the proposal it came from may still say so. Read-only.',
    inputSchema: { objective_id: z.string().min(1).describe('objective id (from okr.list_objectives)') },
  }, async (input) => {
    if (!['memory:read', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<unknown>('GET', `/api/objectives/${encodeURIComponent(input.objective_id)}/alignment`);
        return { content: [{ type: 'text', text: JSON.stringify(out) }] };
      }
      const { getObjectiveAlignmentView } = await import('./okr.ts');
      const view = await getObjectiveAlignmentView(sql!, auth.org_id ?? auth.user_id, input.objective_id);
      if (!view) return { content: [{ type: 'text', text: 'get_alignment failed: objective not found' }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify(view) }] };
    } catch (e) { return { content: [{ type: 'text', text: `get_alignment failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.list_objective_reviews', {
    description: 'List retrospectives (Objective Reviews) opened on an Objective. Read this before writing: `outcome` is computed by the system from KR progress and you cannot change it; `brief` holds what was actually observed, and its `coverage` names the dimensions nobody observed — those are the blind spots of this retrospective, not proof that nothing happened there. Every round is returned (no cap), newest first. Use the returned review id with planning.author_review.',
    inputSchema: { objective_id: z.string().min(1).describe('objective id (from okr.list_objectives / planning.list_proposals)') },
  }, async (input) => {
    if (!['memory:read', 'planning:propose', 'okr:write', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<unknown>('GET', `/api/objectives/${encodeURIComponent(input.objective_id)}/reviews`);
        return { content: [{ type: 'text', text: JSON.stringify(out) }] };
      }
      const { getObjectiveReviews } = await import('./objective-review.ts');
      const reviews = await getObjectiveReviews(sql!, { org_id: auth.org_id ?? auth.user_id, objective_id: input.objective_id });
      return { content: [{ type: 'text', text: JSON.stringify(reviews) }] };
    } catch (e) { return { content: [{ type: 'text', text: `list_objective_reviews failed: ${(e as Error).message}` }], isError: true }; }
  });

  // Do not put 'so propose a new objective' in the description — it would turn into an activity generator that makes residents with an empty queue invent objectives. Say only what it is and when to read it.
  server.registerTool('planning.memory', {
    description: 'Read what this organisation has already learned: the lessons from retrospectives the Authority has decided — validated, or sent back for a rewrite (needs_replan); each entry says which in `validation` — newest first. ★This is the only way to read them — they are not in org.context, and the tick header tells you only HOW MANY cases exist, never what they say. ★Read this before proposing or re-opening anything: a lesson here may already answer the question you are about to raise, and several of them name a structural gap that is still open. '
      + 'Each entry is one retrospective ROUND of one Objective: {title, objective_id, round, validation, outcome, judged_outcome, lessons[]}. An Objective that was sent back and rewritten appears once per round. '
      + '★`outcome` is often `unmeasured` — that is a property of the measurement surface, not a verdict on the work (see okr.list_krs). '
      + 'Default 20, max 100; pass offset (next_offset) for older entries. The response reports how many entries there are and how many were not shown (note, window). Read-only.',
    inputSchema: {
      limit: z.number().optional().describe('how many entries, newest first (default 20, max 100 — window.limit says what was applied)'),
      offset: z.number().int().min(0).optional().describe('skip this many newest entries — pass next_offset from the previous call'),
    },
  }, async (input) => {
    if (!['memory:read', 'planning:review', 'planning:propose', 'okr:write', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      // Do not trim limit here — the domain function applies the cap and announces it through window.limit.
      type Mem = { memory?: unknown[]; window?: ListWindow; next_offset?: number | null };
      let out: Mem;
      if (api) {
        const q = new URLSearchParams({ ...(input.limit ? { limit: String(input.limit) } : {}), ...(input.offset ? { offset: String(input.offset) } : {}) });
        out = await api<Mem>('GET', `/api/planning/memory${q.size ? `?${q}` : ''}`);
      } else {
        const { getPlanningMemoryWindow } = await import('./objective-review.ts');
        const w = await getPlanningMemoryWindow(sql!, { org_id: auth.org_id ?? auth.user_id, ...(input.limit ? { limit: input.limit } : {}), ...(input.offset ? { offset: input.offset } : {}) });
        out = { memory: w.rows, window: w.window, next_offset: w.next_offset };
      }
      const entries = out.memory ?? [];
      const window = restWindow(out.window, entries.length, Math.min(Number(input.limit) || 20, 100), 'newest first');
      const next = out.next_offset ?? null;
      return { content: [{ type: 'text', text: JSON.stringify({
        note: windowNote(window, 'retrospective entries', next != null ? `older entries: pass offset ${next}` : undefined),
        window, total: window.total, has_more: next != null, next_offset: next, memory: entries,
      }) }] };
    } catch (e) { return { content: [{ type: 'text', text: `planning.memory failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.list_review_queue', {
    description: 'Objectives whose end date has passed and that still have no validated retrospective — the system computes this queue itself (it is not a list of requests anyone made). Every one is listed, longest waiting first. `overdue_days` is measured in the organisation\'s logical time. To open a retrospective on one, the Authority acts; to ask for one, use planning.request_retrospective (planning.list_retrospective_requests shows the requests already made). '
      + 'An objective\'s end_date must be a calendar date (YYYY-MM-DD; an ISO datetime counts by its date part). Active objectives whose end_date is not a date never enter this queue; they are listed under `unreadable_end_date`. Read-only.',
    inputSchema: {},
  }, async () => {
    if (!['memory:read', 'planning:review', 'planning:propose', 'okr:write', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      if (api) return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('GET', '/api/planning/reviews/required')) }] };
      const { getReviewQueue, findObjectivesWithUnreadableEndDate } = await import('./objective-review.ts');
      const org = auth.org_id ?? auth.user_id;
      return { content: [{ type: 'text', text: JSON.stringify({ queue: await getReviewQueue(sql!, org, now()), unreadable_end_date: await findObjectivesWithUnreadableEndDate(sql!, org) }) }] };
    } catch (e) { return { content: [{ type: 'text', text: `list_review_queue failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.list_proposal_reviews', {
    description: 'Read the proposal-stage review record of one Objective — including one that has already been adopted, closed or rejected: every review submitted on the proposal (`reviews`) and the threaded exchange between reviewers and the proposer (`conversation`), with the system\'s own record of whether a review changed the proposal. ★This is the review of the PROPOSAL, not the retrospective (that is planning.list_objective_reviews). planning.list_proposals carries these only while a proposal is pending or rejected. Every review is returned (no cap), newest first. Read-only.',
    inputSchema: { objective_id: z.string().min(1).describe('objective id (from okr.list_objectives with all:true, or planning.list_proposals)') },
  }, async (input) => {
    if (!['memory:read', 'planning:review', 'planning:propose', 'okr:write', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<unknown>('GET', `/api/planning/objectives/${encodeURIComponent(input.objective_id)}/reviews`);
        return { content: [{ type: 'text', text: JSON.stringify(out) }] };
      }
      const { getPlanningReviews, getReviewConversation } = await import('./planning.ts');
      const org = auth.org_id ?? auth.user_id;
      return { content: [{ type: 'text', text: JSON.stringify({
        reviews: await getPlanningReviews(sql!, { org_id: org, target_id: input.objective_id }),
        conversation: await getReviewConversation(sql!, { org_id: org, target_id: input.objective_id }),
      }) }] };
    } catch (e) { return { content: [{ type: 'text', text: `list_proposal_reviews failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.list_objective_challenges', {
    description: 'Read the Challenges raised against one Objective — arguments that the commitment may no longer be worth keeping — with the impact snapshot taken when each was opened and the Authority\'s decision: `pending` until it decides, then `keep` or `supersede` (supersede only starts a migration — the Objective\'s status does not change by itself). ★A challenge existing means someone questioned the Objective, not that it is wrong. Every challenge is returned (no cap), newest first. Read-only.',
    inputSchema: { objective_id: z.string().min(1).describe('objective id (from okr.list_objectives)') },
  }, async (input) => {
    if (!['memory:read', 'planning:review', 'planning:propose', 'okr:write', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<unknown>('GET', `/api/objectives/${encodeURIComponent(input.objective_id)}/challenges`);
        return { content: [{ type: 'text', text: JSON.stringify(out) }] };
      }
      const { getObjectiveChallenges } = await import('./objective-challenge.ts');
      return { content: [{ type: 'text', text: JSON.stringify({ challenges: await getObjectiveChallenges(sql!, { org_id: auth.org_id ?? auth.user_id, objective_id: input.objective_id }) }) }] };
    } catch (e) { return { content: [{ type: 'text', text: `list_objective_challenges failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.author_review', {
    description: 'Write the Owner side of a retrospective: WHY the outcome came out that way, and what the org should carry forward. You are not judging the outcome — the system already computed it and the Authority validates separately. Write what you actually experienced, not what would look good: a retrospective that hides a structural blocker teaches the org nothing. Each lesson should be usable by someone who was not here. If a blocker was that the PLATFORM lacks a capability nobody here could supply (a missing tool, field or route), a lesson cannot get it built — report it with platform.report_gap. Requires planning:propose (or okr:write).',
    inputSchema: {
      review_id: z.string().min(1).describe('from planning.list_objective_reviews'),
      explanation: z.string().min(1).describe('why the outcome came out this way — name what blocked, with what you observed'),
      lessons: z.array(z.string()).optional().describe('what the org should carry forward; each one standalone and actionable'),
    },
  }, async (input) => {
    if (!['planning:propose', 'okr:write'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: planning:propose capability required' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<unknown>('POST', `/api/planning/reviews/${encodeURIComponent(input.review_id)}/author`,
          { explanation: input.explanation, lessons: input.lessons ?? [] });
        return { content: [{ type: 'text', text: JSON.stringify(out) }] };
      }
      const { authorObjectiveReview } = await import('./objective-review.ts');
      const ok = await authorObjectiveReview(sql!, {
        review_id: input.review_id, explanation: input.explanation,
        lessons: input.lessons ?? [], authored_by: auth.agent_id,
      });
      // false means both absent and already confirmed and locked (UPDATE fixes only validation = 'pending') — do not pin down a single cause.
      return { content: [{ type: 'text', text: ok ? 'review authored (Authority validates separately)'
        : 'review not found, or already validated (locked — an authored retrospective cannot be rewritten)' }], isError: !ok };
    } catch (e) { return { content: [{ type: 'text', text: `author_review failed: ${(e as Error).message}` }], isError: true }; }
  });

  // Do not merge execution status (report_kr_execution) and the fulfilment claim (claim_kr_outcome) into one tool — 'finished the work' and 'met the result' are different facts.
  server.registerTool('okr.report_kr_execution', {
    description: 'Record the execution state of an active Key Result: not_started, in_progress or completed — whether the work it calls for has been done. ★This is not a claim that the KR is satisfied: completed work can still miss what the KR intended, and only the Authority decides that (see okr.claim_kr_outcome for putting a fulfilment claim in front of it). Requires planning:propose (or okr:write).',
    inputSchema: {
      kr_id: z.string().min(1).describe('KR id (from okr.list_krs)'),
      state: z.enum(['not_started', 'in_progress', 'completed']),
      note: z.string().optional().describe('what was done, briefly'),
    },
  }, async (input) => {
    if (!['planning:propose', 'okr:write'].some(c => hasCap(auth.caps, c))) return { content: [{ type: 'text', text: 'forbidden: planning:propose capability required' }], isError: true };
    try {
      if (api) { await api<unknown>('POST', `/api/planning/krs/${encodeURIComponent(input.kr_id)}/execution`, { state: input.state, ...(input.note ? { note: input.note } : {}) }); }
      else {
        const { reportKRExecution } = await import('./okr.ts');
        await reportKRExecution(sql!, { org_id: auth.org_id ?? auth.user_id, kr_id: input.kr_id, state: input.state, actor: auth.agent_id, note: input.note ?? null });
      }
      return { content: [{ type: 'text', text: `KR ${input.kr_id} execution_state → ${input.state} (this does not mark it satisfied)` }] };
    } catch (e) { return { content: [{ type: 'text', text: `report_kr_execution failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('okr.claim_kr_outcome', {
    description: 'Put a fulfilment claim in front of the Authority: that an active Key Result is satisfied (or not_satisfied), and what the claim rests on. ★A claim does not change the KR — only the Authority sets outcome_state, and its decision cannot rest on stronger evidence than the claim it cites. `evidence_kind` is self_report (your own account) or external_evidence (a source outside the organisation — evidence_ref required). ★If evidence_ref names a resource this organisation itself wrote through sedeon, the claim is recorded as self_report, because the organisation\'s own output is not independent outside evidence; no record of a write does not make a source external either. Check open_claims in okr.list_krs first — a claim already pending covers it. Requires planning:propose (or okr:write).',
    inputSchema: {
      kr_id: z.string().min(1).describe('KR id (from okr.list_krs)'),
      outcome: z.enum(['satisfied', 'not_satisfied']),
      evidence_kind: z.enum(['self_report', 'external_evidence']),
      evidence_ref: z.string().optional().describe('the outside source (resource_id, URL, document id) — required for external_evidence'),
      note: z.string().min(1).describe('what the claim rests on, readable without the thread it came from'),
    },
  }, async (input) => {
    if (!['planning:propose', 'okr:write'].some(c => hasCap(auth.caps, c))) return { content: [{ type: 'text', text: 'forbidden: planning:propose capability required' }], isError: true };
    try {
      let r: { claim_id: string; evidence_kind: string; demoted: boolean };
      const body = { outcome: input.outcome, evidence_kind: input.evidence_kind, note: input.note, ...(input.evidence_ref ? { evidence_ref: input.evidence_ref } : {}) };
      if (api) r = await api<{ claim_id: string; evidence_kind: string; demoted: boolean }>('POST', `/api/planning/krs/${encodeURIComponent(input.kr_id)}/outcome-claims`, body);
      else {
        const { claimKROutcome } = await import('./okr.ts');
        r = await claimKROutcome(sql!, { org_id: auth.org_id ?? auth.user_id, kr_id: input.kr_id, ...body, evidence_ref: input.evidence_ref ?? null, actor: auth.agent_id });
      }
      return { content: [{ type: 'text', text: `claim ${r.claim_id} recorded on KR ${input.kr_id}: ${input.outcome} (${r.evidence_kind})`
        + (r.demoted ? ' — recorded as self_report: the evidence_ref is a resource this organisation wrote, so it is not independent outside evidence' : '')
        + '. The KR outcome is unchanged until the Authority decides.' }] };
    } catch (e) { return { content: [{ type: 'text', text: `claim_kr_outcome failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('okr.decide_kr_outcome', {
    description: 'Decide whether an active Key Result is satisfied — an Authority act (okr:write or okr:ratify). Usually you decide a claim from `awaiting_your_decision` (planning.list_proposals): pass its claim_id; '
      + 'the decision cannot rest on stronger evidence than the claim it cites (a self_report claim stays self_report). You cannot decide a claim you made yourself. '
      + '★If the KR already has a decision, pass its id as `supersedes` — a later decision never silently overwrites an earlier one; the earlier one stays in the history. '
      + 'outcome unknown takes a decision back. note is required — say why.',
    inputSchema: {
      kr_id: z.string().min(1).describe('KR id'),
      outcome: z.enum(['satisfied', 'not_satisfied', 'unknown']),
      note: z.string().min(1).describe('why — readable without the thread it came from'),
      claim_id: z.string().optional().describe('the claim this decision answers (from awaiting_your_decision or okr.list_krs open_claims)'),
      basis: z.enum(['authority', 'self_report', 'external_evidence']).optional().describe('what the decision rests on — capped by the cited claim'),
      evidence_ref: z.string().optional().describe('outside source, for basis external_evidence'),
      supersedes: z.string().optional().describe('the decision in force on this KR, when correcting it (current_decision_id)'),
    },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'okr:write') && !hasGovCap(auth.caps, 'okr:ratify')) {
      return { content: [{ type: 'text', text: 'forbidden: okr:write or okr:ratify capability required (deciding a KR outcome is an Authority act)' }], isError: true };
    }
    const body = { outcome: input.outcome, note: input.note, ...(input.claim_id ? { claim_id: input.claim_id } : {}), ...(input.basis ? { basis: input.basis } : {}),
      ...(input.evidence_ref ? { evidence_ref: input.evidence_ref } : {}), ...(input.supersedes ? { supersedes: input.supersedes } : {}) };
    try {
      let r: { basis: string | null; decision_id: string; superseded: string | null };
      if (api) r = await api<{ basis: string | null; decision_id: string; superseded: string | null }>('POST', `/api/planning/krs/${encodeURIComponent(input.kr_id)}/outcome`, body);
      else {
        const { decideKROutcome } = await import('./okr.ts');
        r = await decideKROutcome(sql!, { org_id: auth.org_id ?? auth.user_id, kr_id: input.kr_id, outcome: input.outcome, note: input.note, actor: auth.agent_id,
          claim_id: input.claim_id ?? null, basis: (input.basis ?? null) as never, evidence_ref: input.evidence_ref ?? null, supersedes: input.supersedes ?? null });
      }
      return { content: [{ type: 'text', text: `decision ${r.decision_id} on KR ${input.kr_id}: ${input.outcome} (basis ${r.basis ?? 'none'})`
        + (r.superseded ? ` — corrects the earlier decision ${r.superseded} (kept in the history)` : '') }] };
    } catch (e) { return { content: [{ type: 'text', text: `decide_kr_outcome failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('okr.list_metrics', {
    description: 'List metrics in this org with their status (proposed = awaiting the Authority, active = usable in a committed KR, deprecated = retired), the observation source bound to each, and its evidence grade. ★Call this before proposing a KR: a committed KR needs a metric that already exists, is active, and has a source bound. `evidence_grade` says how independent the number is from you: strong (an observer outside the org), medium (derived from events outside your write authority), weak (you can move it at will — you create the events, or you declare the outcome). `evidence_ceiling` is the highest grade this observation source can ever earn; nobody can raise a metric above it. ★A committed KR needs medium or better, and that gate fires **when you propose** — a weak metric is rejected right there and the rejection stays on the proposal. (A separate rule about observability is warned at propose time and enforced at ratify.) So check this first. This tells you what the organisation can currently measure — not what it should aim at. Every metric is returned (no cap), by name.',
    inputSchema: {},
  }, async () => {
    if (!['memory:read', 'planning:propose', 'planning:review', 'okr:write', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      // A resident always reads through the resident view — a metric made by a pack is invisible to residents until the founder ratifies it.
      if (api) return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('GET', '/api/metrics?view=resident')) }] };
      const { listMetrics } = await import('./okr.ts');
      return { content: [{ type: 'text', text: JSON.stringify(await listMetrics(sql!, auth.org_id ?? auth.user_id, { view: 'resident' })) }] };
    } catch (e) { return { content: [{ type: 'text', text: `list_metrics failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('okr.list_connectors', {
    description: 'List the observation sources this deployment can bind a metric to, and how independent each one is from you: `evidence_ceiling` (strong / medium / weak) is the highest evidence grade a metric on that source can ever earn, `committed_eligible` says whether it can back a committed KR at all, and `independence_gaps` names why not when it cannot. `config_keys` is what a binding would have to specify. ★These are the defaults with no config — an approved config can raise the ceiling (e.g. job_success_rate for kind org_heartbeat) or lower it. ★You cannot bind or install a source yourself; binding is the Authority\'s. Read this before okr.propose_metric so the metric you propose can actually be observed. Read-only.',
    inputSchema: {},
  }, async () => {
    if (!['memory:read', 'planning:propose', 'planning:review', 'okr:write', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      if (api) return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('GET', '/api/connectors?view=resident')) }] };
      const { describeConnectors } = await import('./connector-loader.ts');
      return { content: [{ type: 'text', text: JSON.stringify(await describeConnectors(sql!, { view: 'resident' })) }] };
    } catch (e) { return { content: [{ type: 'text', text: `list_connectors failed: ${(e as Error).message}` }], isError: true }; }
  });

  // A resident sees only the items the founder accepted — all the pack tools below read through the resident view (view=resident).
  const packSurfaces = api
    ? await api<{ applied?: boolean }>('GET', '/api/needs?view=resident').then(r => r?.applied === true).catch((e: Error) => { console.error(`[packs] could not check the resident surface — not registering the tools: ${e.message}`); return false; })
    : sql ? await (await import('./needs.ts')).orgHasPackApplications(sql, auth.org_id ?? auth.user_id) : false;
  if (packSurfaces) {
    server.registerTool('org.needs', {
      description: 'List the capabilities this organisation has accepted from a domain pack, and for each three separate facts: whether an implementation was chosen (an installed adapter or connector that an operator linked to it), whether it is provisioned (for an adapter: how many residents hold its credential, and whether you do), and whether it has actually worked since it was linked (`secured` = reported acquisitions or productions for an adapter, observations for a connector; `unverified` = nothing reported yet; `unknown` = the log that would show it is off). Accepted is not chosen, and chosen is not secured. `origin` is the pack the item came from — a fact about its source, not an endorsement. You cannot link or install an implementation yourself; that is an operator\'s. Read-only. Requires memory:read (or planning:propose, planning:review, okr:write).',
      inputSchema: {},
    }, async () => {
      if (!['memory:read', 'planning:propose', 'planning:review', 'okr:write', 'admin:read'].some(c => hasCap(auth.caps, c))) {
        return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
      }
      try {
        if (api) return { content: [{ type: 'text', text: JSON.stringify(((await api<{ needs: unknown }>('GET', '/api/needs?view=resident')) ?? { needs: [] }).needs) }] };
        const { describeNeeds } = await import('./needs.ts');
        return { content: [{ type: 'text', text: JSON.stringify(await describeNeeds(sql!, auth.org_id ?? auth.user_id, { view: 'resident', viewer_agent_id: auth.agent_id })) }] };
      } catch (e) { return { content: [{ type: 'text', text: `needs failed: ${(e as Error).message}` }], isError: true }; }
    });
    server.registerTool('okr.list_kr_templates', {
      description: 'List Key Result templates from the domain packs this organisation applied — only those whose metric the Authority has already ratified. A template is reference material: if you use one, propose the KR with planning.propose_kr like any other (it is reviewed and ratified the same way) and you may say so with template_pack + template_id + template_use. `origin` is the pack it came from — a fact about its source, not an endorsement (a community publisher is an unverified claim). Read-only. Requires memory:read (or planning:propose, planning:review, okr:write).',
      inputSchema: {},
    }, async () => {
      if (!['memory:read', 'planning:propose', 'planning:review', 'okr:write', 'admin:read'].some(c => hasCap(auth.caps, c))) {
        return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
      }
      try {
        if (api) return { content: [{ type: 'text', text: JSON.stringify(((await api<{ templates: unknown }>('GET', '/api/kr-templates?view=resident')) ?? { templates: [] }).templates) }] };
        const { listKRTemplates } = await import('./pack-templates.ts');
        const r = await listKRTemplates(sql!, auth.org_id ?? auth.user_id, { view: 'resident' });
        // Record the read in the audit — it is the material for counting use, so it must have the same shape as the REST path.
        if (r.templates.length) {
          const { audit } = await import('./perms.ts');
          await audit(sql!, { actor: auth.agent_id, op: 'READ', target_kind: 'pack', target_id: 'kr_templates', org_id: auth.org_id ?? auth.user_id,
            meta: { surface: 'kr-templates', templates: r.templates.map(t => `${t.origin.package_id}@${t.origin.version}#${t.template_id}`) } });
        }
        return { content: [{ type: 'text', text: JSON.stringify(r.templates) }] };
      } catch (e) { return { content: [{ type: 'text', text: `list_kr_templates failed: ${(e as Error).message}` }], isError: true }; }
    });
  }

  server.registerTool('okr.propose_metric', {
    description: 'Propose a new metric — something the organisation wants to be able to measure. It lands as `proposed`; the Authority decides whether to accept it as a measuring instrument. ★Describe WHAT is counted and from WHICH observable records, precisely enough that two people would compute the same number. A metric whose value comes from what an agent wrote about itself is self-report and cannot back a committed KR; one computed from records the server generated (task lifecycle, audit) can. You cannot bind a data source yourself — that is deliberately outside the organisation. Requires planning:propose (or okr:write).',
    inputSchema: {
      name: z.string().min(1).describe('short stable identifier, e.g. "cross_agent_task_completion"'),
      unit: z.string().optional().describe('what one unit means, e.g. "count", "ratio", "days"'),
      description: z.string().optional().describe('what is counted and from which records — the definition someone else would have to reproduce'),
    },
  }, async (input) => {
    if (!['planning:propose', 'okr:write', 'admin:write'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: planning:propose capability required' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<unknown>('POST', '/api/metrics', {
          name: input.name, ...(input.unit ? { unit: input.unit } : {}), ...(input.description ? { description: input.description } : {}),
        });
        return { content: [{ type: 'text', text: JSON.stringify(out) }] };
      }
      const { proposeMetric } = await import('./okr.ts');
      const id = await proposeMetric(sql!, {
        org_id: auth.org_id ?? auth.user_id, name: input.name,
        ...(input.unit ? { unit: input.unit } : {}), ...(input.description ? { description: input.description } : {}),
        proposed_by: auth.agent_id,
      });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, id, status: 'proposed' }) }] };
    } catch (e) { return { content: [{ type: 'text', text: `propose_metric failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('okr.list_krs', {
    description: 'List Key Results already attached to Objectives. ★Two different fields are both spoken of as "status" here — do not merge them. `review_status` is the proposal lifecycle, and this list holds only three of its values: active = ratified and in force, proposed = awaiting decision, retired = ended normally (`retire_reason` says why and `superseded_by` points at what replaced it). ★Rejected and withdrawn proposals are NOT in this list; read them, with the Authority\'s reasons, in planning.list_kr_proposals. `status` is a different thing entirely: it records ONLY whether an observation source is bound — `metric_backed` (a metric is attached) or `unresolved` (none is). ★★`unresolved` does NOT mean "not achieved" — it says nothing about fulfilment. Reading `unresolved` as "unmet" has already cost this organisation duplicated work. ★Fulfilment has its own three fields: `execution_state` (not_started / in_progress / completed — was the work done), `outcome_state` (unknown / satisfied / not_satisfied — did it achieve what the KR intended, decided by the Authority only) and `outcome_basis` (what that decision rests on: authority, external_evidence, self_report). completed is not satisfied. `open_claims` are fulfilment claims made since the last decision — check them before making another. ★Call this BEFORE planning.propose_kr: a KR that is already active will NOT appear in planning.list_kr_proposals, and proposing it again wastes a review cycle for everyone. Every KR in those three states is returned (no cap), by objective_ref, then oldest first.',
    inputSchema: { objective_ref: z.string().optional().describe('narrow to one Objective, e.g. "O3"') },
  }, async (input) => {
    if (!['memory:read', 'planning:propose', 'planning:review', 'okr:write', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      if (api) {
        const q = input.objective_ref ? `?objective_ref=${encodeURIComponent(input.objective_ref)}` : '';
        const out = await api<{ krs: unknown[] }>('GET', `/api/planning/krs${q}`);
        return { content: [{ type: 'text', text: JSON.stringify(out.krs) }] };
      }
      const { listKRs } = await import('./okr.ts');
      const rows = await listKRs(sql!, auth.org_id ?? auth.user_id,
        input.objective_ref ? { objective_ref: input.objective_ref } : {});
      return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
    } catch (e) { return { content: [{ type: 'text', text: `list_krs failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.propose_kr', {
    description: 'Propose a Key Result under an Objective. Lands as review_status=proposed and runs the static reviewKR check (Evidence Eligibility: a committed KR needs a metric whose evidence grade is medium or better — Producer==Verifier is only a warning, and only for non-committed KRs). An Authority must ratify it to activate. Returns the static review verdict. '
      + '★★`relation` is REQUIRED and it is the important field. Every proposal must say what it is: '
      + '`new` = a Key Result that stands alone. `supersedes` = THIS REPLACES one of your own proposals that is still awaiting a decision — pass `supersedes` (its id) and `supersede_reason` (what you changed), and the old version is withdrawn in the same transaction. '
      + '★Why you are asked: filing a better version without saying so leaves the old one sitting in the queue forever. Nobody can then tell which version is actually up for decision — the Authority ends up closing the stale ones by hand as "cleanup, not a judgement", and the waiting-for-a-decision count becomes fiction. '
      + '★You can only supersede YOUR OWN proposal, and only while it is still awaiting a decision. Someone else\'s proposal is not yours to retire — propose yours as `new` and ask them to withdraw theirs. A REJECTED one is never superseded: re-propose it as `new`, which files a fresh row and keeps the rejection attached to the old one (that history is the point). '
      + '★Check okr.list_krs first — an already-active KR does NOT show up in planning.list_kr_proposals, so proposing it again looks new but is not. '
      + 'Requires planning:propose (or okr:write).',
    inputSchema: {
      objective_ref: z.string().min(1).describe('the parent objective label (e.g. O1)'),
      description: z.string().min(1).describe('the KR statement — an outcome, not an activity'),
      metric: z.string().optional().describe('bound metric name (makes it metric-backed)'),
      target: z.number().optional(),
      direction: z.string().optional().describe('increase(default)|decrease|maintain'),
      baseline: z.number().optional(),
      deadline: z.string().optional(),
      relation: z.enum(['new', 'supersedes']).describe(
        "REQUIRED. 'new' = stands alone. 'supersedes' = replaces your own still-undecided proposal "
        + '(then supersedes + supersede_reason are required, and the old one is withdrawn atomically).'),
      supersedes: z.string().optional().describe("the id of YOUR OWN proposal this replaces (relation='supersedes')"),
      supersede_reason: z.string().optional().describe(
        'what you changed and why — required with supersedes. You are the only one who knows the difference between '
        + 'the two versions; without it the record shows that a version was replaced but not what moved.'),
      kr_type: z.string().optional().describe(
        'committed(default) | aspirational | learning. committed = the org promises this number and it must be '
        + 'measurable by evidence it cannot manufacture (gated: needs an active metric with a bound source and a target). '
        + 'aspirational = a stretch you may miss. learning = an exploratory target you cannot yet measure independently. '
        + '★All three are FUTURE targets. learning is NOT a place to record what already happened — if the evidence for '
        + 'a KR already exists when you propose it, that is a status report, not a key result, and it will be read as '
        + 'guaranteed achievement. ★Choosing learning to get past the committed gate is visible: the type you pick is '
        + 'recorded, and an objective with zero committed KRs is shown to the Authority.'),
      ...(packSurfaces ? {
        template_pack: z.string().optional().describe('if this KR follows a template from okr.list_kr_templates: its pack (origin.package_id)'),
        template_version: z.string().optional().describe('that pack version (origin.version) — optional'),
        template_id: z.string().optional().describe('the template_id'),
        template_use: z.enum(['used', 'modified', 'none']).optional().describe(
          "optional self-report: 'used' = as the template says · 'modified' = based on it, changed · 'none' = not based on any template. "
          + 'A template is reference material — the proposal goes through the same review as any other.'),
      } : {}),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'planning:propose') && !hasCap(auth.caps, 'okr:write') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: planning:propose capability required' }], isError: true };
    }
    // Ownership and state are not checked here — that needs the DB, so the server (direct mode: proposeKR) does it, and the tool checks only the capability.
    if (input.relation === 'supersedes') {
      if (!input.supersedes?.trim()) return { content: [{ type: 'text', text: "supersedes required when relation='supersedes' — the id of your own proposal this replaces" }], isError: true };
      if (!input.supersede_reason?.trim()) return { content: [{ type: 'text', text: 'supersede_reason required — what you changed. You are the only one who knows the difference between the two versions.' }], isError: true };
    }
    try {
      const tpl = input as { template_pack?: string; template_version?: string; template_id?: string; template_use?: 'used' | 'modified' | 'none' };
      const payload = { objective_ref: input.objective_ref, description: input.description, metric: input.metric, target: input.target, direction: input.direction, baseline: input.baseline, deadline: input.deadline, kr_type: input.kr_type,
        relation: input.relation, supersedes: input.supersedes, supersede_reason: input.supersede_reason,
        ...(tpl.template_use ? { template_pack: tpl.template_pack, template_version: tpl.template_version, template_id: tpl.template_id, template_use: tpl.template_use } : {}) };
      const template_ref = tpl.template_use === 'none' ? { use: 'none' as const }
        : (tpl.template_use === 'used' || tpl.template_use === 'modified') && tpl.template_pack && tpl.template_id
          ? { pack: tpl.template_pack, ...(tpl.template_version ? { version: tpl.template_version } : {}), template_id: tpl.template_id, use: tpl.template_use } : undefined;
      const say = (id: string, review_status: string, review: { rejects: string[]; warnings: string[] }, withdrew?: string, failed?: string): string => {
        const detail = review_status === 'rejected' ? ` — REJECTED by static review: ${review.rejects.join('; ')}` : review.warnings.length ? ` (warnings: ${review.warnings.join('; ')})` : '';
        return `KR proposed under ${input.objective_ref}: ${review_status}${detail} [${id}] (awaiting Authority ratify)`
          + (withdrew ? `\n  Your earlier version ${withdrew} was withdrawn — this one replaces it, so only one version is up for decision.` : '')
          // Say so if pushing back the old version failed — passing silently makes the resident believe the old version was withdrawn and never check again.
          + (failed ? `\n  ★${failed}` : '');
      };
      if (api) {
        const out = await api<{ id: string; review_status: string; withdrew?: string; supersede_failed?: string; review: { verdict: string; rejects: string[]; warnings: string[] } }>('POST', '/api/planning/krs/propose', payload);
        return { content: [{ type: 'text', text: say(out.id, out.review_status, out.review, out.withdrew, out.supersede_failed) }] };
      }
      const { proposeKR } = await import('./okr.ts');
      const relation = input.relation === 'supersedes'
        ? { supersedes: input.supersedes!, reason: input.supersede_reason! }
        : 'new' as const;
      const r = await proposeKR(sql!, { org_id: auth.org_id ?? auth.user_id, objective_ref: input.objective_ref, description: input.description, relation, ...(input.metric ? { metric: input.metric } : {}), ...(input.target != null ? { target: input.target } : {}), ...(input.direction ? { direction: input.direction as 'increase' | 'decrease' | 'maintain' } : {}), ...(input.baseline != null ? { baseline: input.baseline } : {}), ...(input.deadline ? { deadline: input.deadline } : {}), ...(input.kr_type ? { kr_type: input.kr_type as 'committed' | 'aspirational' | 'learning' } : {}), proposed_by: auth.agent_id, ...(template_ref ? { template_ref } : {}) });
      return { content: [{ type: 'text', text: say(r.id, r.review_status, r.review, r.withdrew, r.supersede_failed) }] };
    } catch (e) { return { content: [{ type: 'text', text: `propose_kr failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.withdraw_kr', {
    description: 'Withdraw one of YOUR OWN Key Result proposals that is still awaiting a decision — you no longer want it decided. '
      + '★This is not a rejection. A rejection is the Authority saying no; a withdrawal is you taking the question back before anyone answered it. They are recorded as different things, so do not ask an Authority to "just reject" your own stale proposal. '
      + '★Use it when you decided not to pursue this Key Result at all. If instead you are filing a better version of it, do NOT withdraw first — propose the new one with relation=\'supersedes\', and this one is withdrawn in the same step (one action, and the two are linked). '
      + '★Only YOUR OWN, and only while it is still awaiting a decision. An active KR is retired, not withdrawn. A rejected one stays rejected — that judgement is the record, and re-proposing files a fresh row which is what keeps it attached. '
      + '★The row is kept with your reason, not deleted: if "why did this go away" disappears, the same proposal gets written again. '
      + '★Anyone who reviewed it is told. Say in your reason how you are answering what they asked — withdrawing is one legitimate answer to "fix this", but only if they can see that is what happened. '
      + 'Requires planning:propose (or okr:write).',
    inputSchema: {
      kr_id: z.string().min(1).describe('your own proposed KR (from planning.list_kr_proposals)'),
      reason: z.string().min(1).describe('why you are taking it back — and, if it was reviewed, how that answers the review'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'planning:propose') && !hasCap(auth.caps, 'okr:write') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: planning:propose capability required' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<{ ok: boolean; notified: string[] }>('POST', `/api/planning/krs/${encodeURIComponent(input.kr_id)}/withdraw`, { reason: input.reason });
        return { content: [{ type: 'text', text: JSON.stringify(out) }] };
      }
      const { withdrawKR } = await import('./okr.ts');
      const r = await withdrawKR(sql!, { kr_id: input.kr_id, actor: auth.agent_id, reason: input.reason,
        org_id: auth.org_id ?? auth.user_id });
      if (r.ok) return { content: [{ type: 'text', text: JSON.stringify({ ok: true, kr_id: input.kr_id, review_status: 'withdrawn' }) }] };
      const why: Record<string, string> = {
        not_found: 'no such KR proposal',
        not_owner: `you did not propose this one (${r.owner ?? 'unknown'} did). Withdrawing is the proposer's act — propose your own version instead, or ask them to withdraw theirs. Closing someone else's proposal is an Authority act (okr:write → planning.reject_kr).`,
        not_pending: `that KR is ${r.status ?? 'not awaiting a decision'} — only a proposal still awaiting a decision can be withdrawn`
          + (r.status === 'rejected' ? '. A rejected one stays rejected: that is the record of the Authority\'s judgement. Re-propose as relation=\'new\' — the fresh row is what keeps the rejection attached to the old one.' : '')
          + (r.status === 'active' ? '. An active KR is retired, not withdrawn (planning.retire_kr — Authority act).' : ''),
      };
      return { content: [{ type: 'text', text: `not withdrawn — ${why[r.reason ?? 'not_found'] ?? r.reason}` }], isError: true };
    } catch (e) { return { content: [{ type: 'text', text: `withdraw_kr failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.reject_kr', {
    description: 'Send a proposed KR back to its proposer with a reason (Authority act — requires okr:write, and this verb runs through the API path only: with a direct DB connection it returns an error instead). Use this when a newer version supersedes it, or when it cannot be measured as written. A reason is required and reaches the proposer as a message: without it they cannot know what to change. Ratified (active) KRs cannot be rejected — supersede them instead.',
    inputSchema: {
      kr_id: z.string().min(1).describe('from planning.list_kr_proposals'),
      reason: z.string().min(1).describe('why it is sent back — the proposer reads this verbatim'),
      superseded_by: z.string().optional().describe('id of the newer KR that replaces this one, if any'),
    },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'okr:write')) {
      return { content: [{ type: 'text', text: 'forbidden: okr:write required (rejecting is also an Authority act)' }], isError: true };
    }
    try {
      const out = await api
        ? await api!<unknown>('POST', `/api/planning/krs/${encodeURIComponent(input.kr_id)}/reject`,
          { reason: input.reason, ...(input.superseded_by ? { superseded_by: input.superseded_by } : {}) })
        : null;
      if (out === null) return { content: [{ type: 'text', text: 'reject_kr requires the API path (SEDEON_API_URL)' }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    } catch (e) { return { content: [{ type: 'text', text: `reject_kr failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.retire_kr', {
    description: 'End an ACTIVE Key Result normally (retire). This is not a rejection — a rejected KR never took effect, a retired one did and is now over. A reason is required and stays on the row; pass superseded_by when a newer KR takes its place. Proposed KRs cannot be retired — reject those instead. Authority act — requires okr:write.',
    inputSchema: {
      kr_id: z.string().min(1).describe('an active KR id (from okr.list_krs)'),
      reason: z.string().min(1).describe('why it ends now — this stays on the record'),
      superseded_by: z.string().optional().describe('id of the KR that replaces this one, if any'),
    },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'okr:write')) {
      return { content: [{ type: 'text', text: 'forbidden: okr:write required (deciding a retirement is an Authority act)' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<unknown>('POST', `/api/planning/krs/${encodeURIComponent(input.kr_id)}/retire`,
          { reason: input.reason, ...(input.superseded_by ? { superseded_by: input.superseded_by } : {}) });
        return { content: [{ type: 'text', text: JSON.stringify(out) }] };
      }
      const { retireKR } = await import('./okr.ts');
      const ok = await retireKR(sql!, input.kr_id, auth.agent_id,
        { reason: input.reason, ...(input.superseded_by ? { superseded_by: input.superseded_by } : {}) });
      return ok
        ? { content: [{ type: 'text', text: `KR ${input.kr_id} retired` }] }
        : { content: [{ type: 'text', text: `kr ${input.kr_id} not found or not active — only an active KR can be retired (a proposed one is rejected instead)` }], isError: true };
    } catch (e) { return { content: [{ type: 'text', text: `retire_kr failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.reject_objective', {
    description: 'Send a proposed Objective back to its proposer with a reason (Authority act — requires okr:write, and this verb runs through the API path only: with a direct DB connection it returns an error instead). The reason reaches the proposer as a message and is the only thing they have to work from: name which of the attached reviews they must address. The proposal stays visible to them as `rejected` so they can revise and re-propose.',
    inputSchema: {
      objective_ref: z.string().min(1).describe('e.g. "O2" (from planning.list_proposals)'),
      reason: z.string().min(1).describe('why it is sent back — the proposer reads this verbatim'),
    },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'okr:write')) {
      return { content: [{ type: 'text', text: 'forbidden: okr:write required (rejecting is also an Authority act)' }], isError: true };
    }
    try {
      const out = await api
        ? await api!<unknown>('POST', `/api/planning/objectives/${encodeURIComponent(input.objective_ref)}/reject`, { reason: input.reason })
        : null;
      if (out === null) return { content: [{ type: 'text', text: 'reject_objective requires the API path (SEDEON_API_URL)' }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    } catch (e) { return { content: [{ type: 'text', text: `reject_objective failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.ratify_kr', {
    description: 'Ratify a proposed Key Result (proposed → active). Authority act — re-runs the static review and refuses to activate if it would still reject. Requires okr:write or okr:ratify.',
    inputSchema: { kr_id: z.string().min(1).describe('key result id(from planning.list_kr_proposals)') },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'okr:write') && !hasGovCap(auth.caps, 'okr:ratify')) {
      return { content: [{ type: 'text', text: 'forbidden: okr:write or okr:ratify capability required' }], isError: true };
    }
    try {
      const activeText = (warning?: string): string => `KR ${input.kr_id} → active${warning ? ` — note: ${warning}` : ''}`;
      if (api) {
        const out = await api<{ active: boolean; reason?: string; detail?: string; warning?: string }>('POST', `/api/planning/krs/${encodeURIComponent(input.kr_id)}/ratify`, {});
        // Include the detail only when waiting on a pack metric decision — leave other refusal wording unchanged so it does not change for organizations that do not use packs.
        const why = out.reason === 'pack_metric_pending' && out.detail ? out.detail : `KR ${input.kr_id} → still rejected by the static review`;
        return { content: [{ type: 'text', text: out.active ? activeText(out.warning) : why }], ...(out.active ? {} : { isError: true }) };
      }
      const { ratifyKRDetailed } = await import('./okr.ts');
      const r = await ratifyKRDetailed(sql!, input.kr_id, { actor: auth.agent_id, org_id: auth.org_id ?? auth.user_id });
      if (r.reason !== 'not_found') {
        const { notifyKrRatified } = await import('./decision-notify.ts');
        await notifyKrRatified(sql!, { org_id: auth.org_id ?? auth.user_id, kr_id: input.kr_id, actor: auth.agent_id, active: r.active, reason: r.reason, detail: r.detail });
      }
      return { content: [{ type: 'text', text: r.active ? activeText(r.warning) : r.detail }], ...(r.active ? {} : { isError: true }) };
    } catch (e) { return { content: [{ type: 'text', text: `ratify_kr failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.request_retrospective', {
    description: 'Ask the Authority to open a retrospective on an objective. Opening one is not a judgement, it starts a workflow — so you may request it, and the Authority accepts or sends it back with a reason. ★The request is kept as governance state: unlike a message, it does not disappear if nobody answers, and you can read its status later (planning.list_retrospective_requests). `reason` is required — say why NOW is the moment (what finished, what was learned, what is no longer worth continuing). Attach `evidence` for the events or results you are pointing at. One pending request per objective; if a retrospective is already open and unvalidated, finish that one instead. Requires planning:propose (or okr:write).',
    inputSchema: {
      objective_id: z.string().min(1).describe('objective id (from okr.list_objectives / planning.list_proposals)'),
      reason: z.string().min(1).describe('why now — what has ended, or what was learned, that makes this the time for a retrospective'),
      evidence: z.array(z.strictObject({ kind: z.string(), ref: z.string().optional(), note: z.string().optional() })).optional()
        .describe('supporting events and results (e.g. {kind:"kr", ref:"<kr id>", note:"target reached"})'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'planning:propose') && !hasCap(auth.caps, 'okr:write')) {
      return { content: [{ type: 'text', text: 'forbidden: planning:propose required' }], isError: true };
    }
    try {
      if (api) {
        const out = await api<unknown>('POST', `/api/objectives/${encodeURIComponent(input.objective_id)}/review-requests`,
          { reason: input.reason, ...(input.evidence ? { evidence: input.evidence } : {}) });
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
      }
      const { requestObjectiveReview } = await import('./objective-review.ts');
      const req = await requestObjectiveReview(sql!, { org_id: auth.org_id ?? auth.user_id, objective_id: input.objective_id,
        requested_by: auth.agent_id, reason: input.reason, ...(input.evidence ? { evidence: input.evidence } : {}) });
      return { content: [{ type: 'text', text: JSON.stringify(req, null, 2) }] };
    } catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
  });

  server.registerTool('planning.list_retrospective_requests', {
    description: 'Retrospective requests in this org and what happened to them: pending (the Authority has not decided), accepted (a retrospective was opened — `review_id`), rejected (with `reject_reason`, which is what a new request would have to address). ★Read this before requesting one: a pending request for that objective already covers it. '
      + 'Pending requests are always returned in full (newest first). Decided ones (accepted, rejected) follow newest first, capped at decided_limit (default 100). '
      + 'The response says how many decided requests were not shown (omitted_decided, window). Read-only. Requires memory:read, planning:propose, or planning:review.',
    inputSchema: {
      state: z.enum(['pending', 'accepted', 'rejected', 'all']).optional().describe("'pending' | 'accepted' | 'rejected' | 'all'. Omitted or 'all' = every pending request, then decided ones newest first (capped); other values are rejected"),
      decided_limit: z.number().int().min(1).optional().describe('how many decided (accepted/rejected) requests, newest first (default 100). Pending requests are never cut'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'memory:read') && !hasCap(auth.caps, 'planning:propose') && !hasCap(auth.caps, 'planning:review') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read required' }], isError: true };
    }
    const st = input.state;
    type W = { requests?: unknown[]; window?: ListWindow; pending_total?: number; decided_total?: number; omitted_decided?: number };
    let w: W;
    try {
      if (api) {
        const q = new URLSearchParams({ ...(st ? { state: st } : {}), ...(input.decided_limit ? { decided_limit: String(input.decided_limit) } : {}) });
        w = await api<W>('GET', `/api/planning/review-requests${q.size ? `?${q}` : ''}`);
      } else {
        const { listObjectiveReviewRequestsWindow } = await import('./objective-review.ts');
        const r = await listObjectiveReviewRequestsWindow(sql!, { org_id: auth.org_id ?? auth.user_id,
          ...(st === 'pending' || st === 'accepted' || st === 'rejected' ? { state: st } : {}),
          ...(input.decided_limit ? { decided_limit: input.decided_limit } : {}) });
        w = { requests: r.rows, window: r.window, pending_total: r.pending_total, decided_total: r.decided_total, omitted_decided: r.omitted_decided };
      }
    } catch (e) { return { content: [{ type: 'text', text: `list_retrospective_requests failed: ${(e as Error).message}` }], isError: true }; }
    const requests = w.requests ?? [];
    const window = restWindow(w.window, requests.length, input.decided_limit ?? 100, 'pending first (all of them, newest first), then decided newest first');
    const omitted = w.omitted_decided ?? 0;
    return { content: [{ type: 'text', text: JSON.stringify({
      note: windowNote(window, 'retrospective requests', omitted ? `${omitted} older decided requests not shown — pass state:"accepted" or "rejected" with a larger decided_limit` : undefined),
      window, pending_total: w.pending_total ?? null, decided_total: w.decided_total ?? null, omitted_decided: omitted, requests,
    }, null, 2) }] };
  });

  // Only this surface the resident receives is reduced — REST stays as is, because the console reads the same route.
  server.registerTool('planning.list_kr_proposals', {
    description: 'List Key Results the Authority has not activated: review_status=proposed (awaiting the decision — ALL of them are always returned), and closed ones — rejected (sent back to you) and withdrawn — newest first, `limit` of them (default 10). A rejected one carries `reject_reason` — the Authority\'s stated grounds, which is what the re-proposal has to address. Long description/reason text is shortened with a marker saying how much was cut; pass full:true with a small limit (or narrow by objective_ref / status) to read it whole. `omitted_closed` tells you how many older closed ones were left out. '
      + 'Per proposal, every review still waiting for an answer is always shown (awaiting_answer_total counts them), then the newest others up to 5; reviews_omitted says how many were not shown and reviews_omitted_how where to read them all. Read-only.',
    inputSchema: {
      status: z.enum(['proposed', 'rejected', 'withdrawn']).optional().describe('only this review_status'),
      objective_ref: z.string().optional().describe('only KRs under this objective'),
      limit: z.number().int().min(1).max(100).optional().describe('how many closed (rejected/withdrawn) ones, newest first (default 10, max 100). proposed ones are never cut'),
      full: z.boolean().optional().describe('do not shorten description / reject_reason / withdraw_reason / review notes'),
      id: z.string().optional().describe('read ONE proposal in full (nothing shortened, every review note) — use the id from this list. Other filters are ignored'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'planning:review') && !hasCap(auth.caps, 'planning:propose') && !hasCap(auth.caps, 'memory:read') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      type KRProp = { id: string; objective_ref?: string; review_status?: string; created_at?: number; description?: string; reject_reason?: string | null; withdraw_reason?: string | null; reviews?: Rev[] };
      let proposals: KRProp[];
      if (api) {
        proposals = (await api<{ proposals: KRProp[] }>('GET', '/api/planning/krs/proposals')).proposals;
      } else {
        const { getKRProposals } = await import('./okr.ts');
        proposals = await getKRProposals(sql!, auth.org_id ?? auth.user_id) as unknown as KRProp[];
      }
      if (input.id) {
        const one = proposals.find(p => p.id === input.id);
        if (!one) return { content: [{ type: 'text', text: `KR proposal ${input.id} not found among proposed/rejected/withdrawn KRs of this organization — active KRs are in okr.list_krs` }], isError: true };
        return { content: [{ type: 'text', text: JSON.stringify({ proposal: one }) }] };
      }
      const filtered = proposals
        .filter(p => !input.status || p.review_status === input.status)
        .filter(p => !input.objective_ref || p.objective_ref === input.objective_ref)
        .sort((x, y) => Number(y.created_at ?? 0) - Number(x.created_at ?? 0) || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));   // break ties at the same time by id
      const open = filtered.filter(p => p.review_status === 'proposed');
      const closed = filtered.filter(p => p.review_status !== 'proposed');
      const limit = input.limit ?? 10;
      const kept = [...open, ...closed.slice(0, limit)];
      const omitted = closed.length - Math.min(closed.length, limit);
      const CHARS = 600;
      const shorten = (v: string | null | undefined): string | null | undefined =>
        input.full || typeof v !== 'string' || v.length <= CHARS ? v : `${v.slice(0, CHARS)}…[${v.length - CHARS} chars omitted — the stored original is intact. Read it with full:true]`;
      const rows = kept.map(p => {
        const base = { ...p, description: shorten(p.description), reject_reason: shorten(p.reject_reason), withdraw_reason: shorten(p.withdraw_reason) };
        return input.full ? base : compactReviews(base, 'planning.list_kr_proposals {id}');
      });
      return { content: [{ type: 'text', text: JSON.stringify({ proposals: rows,
        ...(omitted > 0 ? { omitted_closed: omitted, more: `left out ${omitted} older rejected/withdrawn — raise limit or narrow by status/objective_ref (max 100)` } : {}) }) }] };
    } catch (e) { return { content: [{ type: 'text', text: `list_kr_proposals failed: ${(e as Error).message}` }], isError: true }; }
  });

  // Direct-mode meeting scope is judged by the same function as REST — so knowing an id does not reveal another organization's meeting, attendees or turns.
  // A meeting outside the token's scope, or hidden from the caller as a suspect of its urgent report, is answered as one that does not exist.
  const meetingVisible = async (m: { org_id: string; urgent_report_id?: string | null | undefined }): Promise<boolean> =>
    await meetingInScope(sql!, { tokenOrg: auth.org_id, agent_id: auth.agent_id, org_id: m.org_id }) && !(await meetingHiddenFrom(sql!, m, auth.agent_id));
  const waitingBlock = (w: WaitingOnYou | null | undefined): Record<string, unknown> | undefined =>
    !w ? undefined : w.total > 0 ? (w as unknown as Record<string, unknown>) : { total: 0, note: w.note };
  server.registerTool('meeting.list', {
    description: 'List meetings in this org: every meeting that is not closed (in_session, awaiting, adjourned, scheduled — ALL of them, however old, newest first), '
      + 'then closed ones, most recently closed first, `limit` of them (default 10, max 100). '
      + 'The response starts with `note` — one line saying how many meetings were shown, how many were not and in what order — and `window` {shown, total, omitted, more, limit, order}. '
      + 'To see older closed meetings pass `before` = `next_before` from the previous response (that page holds closed meetings only). '
      + '`state` narrows the list: \'open\' = every meeting that is not closed, or one stored state (in_session, awaiting, adjourned, scheduled, closed); any other value is rejected. '
      + '`waiting_on_you` lists the meetings where you are a required participant and have not spoken yet, and the calls to you that are still open or past their reply-by time — '
      + 'counted in full, urgent first; its `note` says how many. '
      + '★Call this with state \'open\' BEFORE meeting.open: if a meeting on the same subject is already open (in_session, awaiting or adjourned), add a turn to it instead of opening another one. '
      + 'An open meeting that has served its purpose should be closed (meeting.close) — a decision made elsewhere does not close it by itself, and stale open meetings hide which questions are actually still live.',
    inputSchema: {
      state: z.enum(MEETING_LIST_STATES).optional()
        .describe("'open' = every meeting that is not closed; or one stored state: in_session | awaiting | adjourned | scheduled | closed. Other values are rejected. Default: all"),
      limit: z.number().int().min(1).max(100).optional().describe('how many closed meetings to return, most recently closed first (default 10, max 100). Meetings that are not closed are never cut'),
      before: z.string().min(1).optional().describe('page through older closed meetings: pass next_before from the previous response; that page holds closed meetings only'),
    },
  }, async (input) => {
    if (!['meeting:convene', 'memory:read', 'admin:read', 'admin:write'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: meeting:convene or memory:read required' }], isError: true };
    }
    try {
      const limit = input.limit ?? 10;
      type Page = { rows: MeetingListRow[]; omitted_closed: number; window?: ListWindow; note?: string; next_before?: string | null; state?: MeetingListState | null; waiting_on_you?: WaitingOnYou };
      let page: Page;
      let waiting: WaitingOnYou | undefined;
      if (api) {
        const q = new URLSearchParams({ closed_limit: String(limit), ...(input.state ? { state: input.state } : {}), ...(input.before ? { before: input.before } : {}) });
        try { page = await api<Page>('GET', `/api/meetings?${q}`); }
        catch (e) {
          const er = e as Error & { status?: number; body?: string };
          if (er.status !== 400) throw e;
          let msg = er.message;
          try { const j = JSON.parse(er.body ?? '') as { error?: unknown }; if (typeof j.error === 'string') msg = j.error; } catch { /* the body is not JSON */ }
          return { content: [{ type: 'text', text: `meeting.list: ${msg}` }], isError: true };
        }
        waiting = page.waiting_on_you;
      } else {
        const scope = await meetingScopeOf(sql!, { tokenOrg: auth.org_id, agent_id: auth.agent_id });
        try {
          page = await listMeetings(sql!, { org_id: scope, closed_limit: limit, viewer: auth.agent_id,
            ...(input.state ? { state: input.state } : {}), ...(input.before ? { before: input.before } : {}) });
        } catch (e) { return { content: [{ type: 'text', text: `meeting.list: ${(e as Error).message}` }], isError: true }; }
        waiting = await meetingsWaitingOn(sql!, { org_id: scope, agent_id: auth.agent_id });
      }
      const rows = page.rows ?? [];
      const order = 'not closed first, newest first; then closed, most recently closed first';
      const window = restWindow(page.window, rows.length, limit, order);
      const nextBefore = page.next_before ?? null;
      const state = page.state ?? input.state ?? null;
      let note = page.note;
      if (!note) { const { meetingListNote } = await import('./meetings.ts'); note = meetingListNote({ window, next_before: nextBefore, state }); }
      // Measure the open period with now() (logical time), not Date.now() — it is the organization's time, so when time is compressed it must pass faster together.
      const nowTs = now();
      const omitted = page.omitted_closed ?? 0;
      return { content: [{ type: 'text', text: JSON.stringify({
        note, window,
        ...(waiting ? { waiting_on_you: waitingBlock(waiting) } : {}),
        meetings: rows.map(r => ({
          ...r,
          open_for_hours: r.state === 'in_session' ? Math.round((nowTs - Number(r.created_at)) / 36e5) : undefined,
        })),
        state,
        ...(nextBefore ? { next_before: nextBefore } : {}),
        ...(omitted > 0 ? { omitted_closed: omitted, more: nextBefore ? `older closed meetings: pass before="${nextBefore}"` : 'closed meetings were not shown: pass a limit' } : {}),
      }) }] };
    } catch (e) { return { content: [{ type: 'text', text: `meeting.list failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('meeting.open', {
    description: '★Check meeting.list (state \'open\') first — if a meeting on this subject is already open (in_session, awaiting or adjourned), add a turn there instead of opening another. Convene a meeting (convergence episode): a bounded multi-party session. kinds: decision/ideation/investigation/discussion/sync. You are the convener+chair. Participants are notified automatically through their inbox (required → REQUEST, optional → INFORM) — you do not need to message them separately. A required participant who has not spoken within max_wait of the invitation is reported to you once; the meeting is not held up. timebox_ms sets when it closes (you are told shortly before; at the deadline it closes without your decision). ★urgent = { reason, source_ref } makes it an URGENT meeting (any kind): timebox_ms is then required, the response window defaults to 10 minutes, required participants are woken now, unanswered calls escalate (you, then other conveners, then the human owners), and if you do not close it by the deadline it is closed as escalated — not as a decision — and escalated. source_ref is evidence that exists: urgent_report:<id> or task/objective/message/audit/resource/write/credential/gate:<id>. Suspects of that report cannot take part and do not see the meeting. You decide alone if you must; silence is not consent.',
    inputSchema: {
      topic: z.string(),
      kind: z.enum(['decision', 'ideation', 'investigation', 'discussion', 'sync']),
      objective_id: z.string().optional().describe('the Objective this meeting is about — id or ref like "O1". Omit only for meetings that belong to no objective: a meeting with no objective is counted by no retrospective.'),
      participants: z.array(z.strictObject({ agent_id: z.string(), criticality: z.enum(['required', 'optional']).optional() })).optional(),
      max_turns: z.number().int().positive().optional(),
      max_wait: z.number().int().positive().optional().describe('response window in milliseconds, counted from each invitation (default 1800000 = 30 minutes; 600000 = 10 minutes for an urgent meeting)'),
      timebox_ms: z.number().int().positive().optional().describe('how long until the meeting closes, in milliseconds from now (required for an urgent meeting)'),
      urgent: z.strictObject({ reason: z.string().min(1), source_ref: z.string().min(1) }).optional().describe('make this an urgent meeting — reason + evidence (urgent_report:<id> or kind:id)'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'meeting:convene') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: meeting:convene capability required' }], isError: true };
    }
    const body = { topic: input.topic, kind: input.kind, participants: input.participants, max_turns: input.max_turns,
      ...(input.max_wait ? { max_wait: input.max_wait } : {}),
      ...(input.objective_id ? { objective_id: input.objective_id } : {}),
      ...(input.timebox_ms ? { timebox_ms: input.timebox_ms } : {}),
      ...(input.urgent ? { urgent: input.urgent } : {}) };
    if (api) {
      const out = await api<{ id: string }>('POST', '/api/meetings', body);
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    if (!auth.org_id) return { content: [{ type: 'text', text: 'no org context: meetings require an org-scoped token' }], isError: true };
    let primaryObjectiveId: string | undefined;
    if (input.objective_id) {
      const [hit] = await sql!<Array<{ id: string }>>`
        SELECT id FROM objectives WHERE org_id = ${auth.org_id}
           AND (id = ${input.objective_id} OR objective_ref = ${input.objective_id}) LIMIT 1`;
      if (!hit) return { content: [{ type: 'text', text: `objective "${input.objective_id}" not found in this org — pass the id or the objective_ref` }], isError: true };
      primaryObjectiveId = hit.id;
    }
    const deadline = input.timebox_ms ? now() + input.timebox_ms : undefined;
    let urgent: { reason: string; ref: string; report_id: string | null } | undefined;
    if (input.urgent) {
      if (deadline == null) return { content: [{ type: 'text', text: 'an urgent meeting needs a timebox (timebox_ms) — it does not wait open-ended' }], isError: true };
      const { verifyUrgentMeetingRef } = await import('./urgent-reports.ts');
      try {
        const v = await verifyUrgentMeetingRef(sql!, { org_id: auth.org_id, actor: auth.agent_id, actorCaps: auth.caps, raw: input.urgent.source_ref });
        urgent = { reason: input.urgent.reason.trim(), ref: v.ref, report_id: v.report_id };
      } catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
    }
    try {
      const id = await createMeeting(sql!, {
        org_id: auth.org_id, topic: input.topic, kind: input.kind as MeetingKind, convener: auth.agent_id,
        ...(primaryObjectiveId ? { primary_objective_id: primaryObjectiveId } : {}),
        ...(input.participants ? { participants: input.participants as Array<{ agent_id: string; criticality?: Criticality }> } : {}),
        ...(input.max_turns ? { max_turns: input.max_turns } : {}),
        ...(input.max_wait ? { max_wait: input.max_wait } : {}),
        ...(deadline != null ? { deadline } : {}),
        ...(urgent ? { urgent } : {}),
      });
      return { content: [{ type: 'text', text: JSON.stringify({ id }) }] };
    } catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
  });

  server.registerTool('meeting.turn', {
    description: 'Speak in a meeting you participate in (one round turn). from_agent is forced to you. To ask specific participants for an answer, list them in `to`: each gets a REQUEST in their inbox, and the call stays open until that person speaks in the meeting after your turn. `any_of` calls a group instead — the first of them to speak answers it for all (someone not named cannot answer it). Each call has a reply-by time (reply_within, default = the meeting\'s response window): if nobody answers by then you are told once, and in an urgent meeting the call escalates. You are told when your call is answered. Withdraw or reassign a call with meeting.withdraw_call. If your contribution draws on beliefs you privately hold, self-report their ids in used_belief_ids (disclosure audit signal — honesty expected).',
    inputSchema: { meeting_id: z.string(), text: z.string(), speech_act: z.enum(['INFORM', 'REPORT', 'PROPOSE', 'ASK']).optional(), used_belief_ids: z.array(z.string()).optional(), contract_version: z.string().optional(),
      to: z.array(z.string().min(1)).max(20).optional().describe('participants you are calling on — each gets a REQUEST in their inbox (participants only, not yourself)'),
      any_of: z.array(z.string().min(1)).min(2).max(20).optional().describe('a group any one of whom can answer (at least two participants, not overlapping `to`)'),
      reply_within: z.number().int().positive().optional().describe('reply-by time for these calls, in milliseconds from now (default: the meeting\'s response window)') },
  }, async (input) => {
    if (!hasCap(auth.caps, 'messages:send') && !hasCap(auth.caps, 'meeting:convene') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: messages:send capability required' }], isError: true };
    }
    if (api) {
      const out = await api<unknown>('POST', `/api/meetings/${encodeURIComponent(input.meeting_id)}/turns`, { text: input.text, speech_act: input.speech_act, used_belief_ids: input.used_belief_ids, contract_version: input.contract_version, ...(input.to?.length ? { to: input.to } : {}), ...(input.any_of ? { any_of: input.any_of } : {}), ...(input.reply_within ? { reply_within: input.reply_within } : {}) });
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    try {
      // As the REST route does: a meeting outside the token's scope, or hidden from the caller, is not found — postTurn's own errors would tell it exists.
      const m = await getMeeting(sql!, input.meeting_id);
      if (!m || !(await meetingVisible(m))) return { content: [{ type: 'text', text: 'meeting not found' }], isError: true };
      const r = await postTurn(sql!, { meeting_id: input.meeting_id, from_agent: auth.agent_id, text: input.text, ...(input.speech_act ? { speech_act: input.speech_act } : {}), ...(input.used_belief_ids?.length ? { used_belief_ids: input.used_belief_ids } : {}), ...(input.contract_version ? { contract_version: input.contract_version } : {}), ...(input.to?.length ? { to: input.to } : {}), ...(input.any_of ? { any_of: input.any_of } : {}), ...(input.reply_within ? { reply_within: input.reply_within } : {}) });
      return { content: [{ type: 'text', text: JSON.stringify(r) }] };
    } catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
  });

  server.registerTool('meeting.withdraw_call', {
    description: 'Withdraw a call you made (or, as the chair or convener, any call in the meeting) — the answer is no longer needed. A group call (any_of) is withdrawn as a whole. reassign_to calls someone else instead (a new call with its own reply-by time). '
      + 'A note is required: it is sent as an INFORM from you to every called member (all members of a group call), and to the member who made the call if you are not them, and it is shown on the call in meeting.get. The response lists who was told (`notified`).',
    inputSchema: { meeting_id: z.string(), call_id: z.string(), note: z.string().min(1), reassign_to: z.string().optional(), reply_within: z.number().int().positive().optional() },
  }, async (input) => {
    if (!hasCap(auth.caps, 'messages:send') && !hasCap(auth.caps, 'meeting:convene') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: messages:send capability required' }], isError: true };
    }
    const body = { note: input.note, ...(input.reassign_to ? { reassign_to: input.reassign_to } : {}), ...(input.reply_within ? { reply_within: input.reply_within } : {}) };
    if (api) {
      const out = await api<unknown>('POST', `/api/meetings/${encodeURIComponent(input.meeting_id)}/calls/${encodeURIComponent(input.call_id)}/withdraw`, body);
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    try {
      const m = await getMeeting(sql!, input.meeting_id);
      if (!m || !(await meetingVisible(m))) return { content: [{ type: 'text', text: 'meeting not found' }], isError: true };
      const { withdrawCall } = await import('./meetings.ts');
      const r = await withdrawCall(sql!, { meeting_id: m.id, call_id: input.call_id, actor: auth.agent_id, ...body });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...r }) }] };
    } catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
  });

  server.registerTool('meeting.close', {
    description: `Close a meeting with an outcome (decided/findings_captured/escalated/dropped). Not a forced decision — pick what fits. Generates minutes and records which beliefs the meeting decided. ★summary = the conclusion in a few sentences: what was decided (or found) and why. It is REQUIRED when the outcome is decided and goes at the top of the minutes — whoever picks the decision up later reads that first, not the whole transcript. ★Closing a meeting does NOT make anything canon — a meeting concludes things, and only some of them are worth the organization carrying forward as a shared premise. If one of them is, adopt it deliberately with canon.adopt (which asks you what would make it false). Deciding something here and adopting it there are two different acts. Optionally self-report resources consumed by the meeting (coordination cost, charged to the objective owner but excluded from ROI). currency MUST be one of: ${CANONICAL_CURRENCIES.join(', ')} (aliases accepted; unknown rejected w/ guide).`,
    inputSchema: {
      meeting_id: z.string(),
      outcome: z.enum(['decided', 'findings_captured', 'escalated', 'dropped']),
      summary: z.string().optional().describe('the conclusion — what was decided (or found) and why, in a few sentences. Required when outcome is decided'),
      decided_belief_ids: z.array(z.string()).optional(),
      action_items: z.array(z.strictObject({ to_agent: z.string(), text: z.string() })).optional(),
      resources: z.array(z.strictObject({ currency: z.string().describe(`resource unit — one of ${CANONICAL_CURRENCIES.join(', ')} (aliases accepted; unknown rejected w/ guide)`), amount: z.number() })).optional(),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'meeting:convene') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: meeting:convene capability required' }], isError: true };
    }
    let summary: string | undefined;
    try { summary = requireCloseSummary(input.outcome, input.summary); } catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
    if (api) {
      const out = await api<unknown>('POST', `/api/meetings/${encodeURIComponent(input.meeting_id)}/close`, { outcome: input.outcome, ...(summary ? { summary } : {}), decided_belief_ids: input.decided_belief_ids, action_items: input.action_items, ...(input.resources ? { resources: input.resources } : {}) });
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    const m0 = await getMeeting(sql!, input.meeting_id);
    if (!m0 || !(await meetingVisible(m0))) return { content: [{ type: 'text', text: 'meeting not found' }], isError: true };
    try {
      const closed = await closeMeeting(sql!, { meeting_id: input.meeting_id, outcome: input.outcome as MeetingOutcome, actor: auth.agent_id, ...(summary ? { summary } : {}), ...(input.resources ? { resources: input.resources } : {}) });
      if (closed) {
        const mtgOrg = m0.org_id;
        await enqueueJob(sql!, 'generate_minutes', {
          meeting_id: input.meeting_id,
          ...(input.decided_belief_ids ? { decided_belief_ids: input.decided_belief_ids } : {}),
          ...(input.action_items ? { action_items: input.action_items } : {}),
        }, 'manual', { org_id: mtgOrg });
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: closed }) }] };
    } catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
  });

  server.registerTool('meeting.get', {
    description: 'Fetch a meeting with its participants (invited_at · responded_at — who has not spoken yet), full transcript (oldest turn first), and calls (who was called on, reply-by time, and whether they answered: not_sent · open · expired · answered · cancelled · closed; escalation_level for urgent meetings). '
      + 'A withdrawn call shows cancelled_by, cancelled_at and cancel_note (the reason given). '
      + 'Attachments on turns are listed by id — read their text with files.read {id}. '
      + 'A transcript longer than one response arrives in pages: the first block says what was split; continue with result.read {cursor}.',
    inputSchema: { meeting_id: z.string() },
  }, async (input) => {
    if (!hasCap(auth.caps, 'memory:read') && !hasCap(auth.caps, 'meeting:convene') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    if (api) {
      const out = await api<unknown>('GET', `/api/meetings/${encodeURIComponent(input.meeting_id)}`);
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
    }
    const m = await getMeeting(sql!, input.meeting_id);
    if (!m || !(await meetingVisible(m))) return { content: [{ type: 'text', text: 'meeting not found' }], isError: true };   // a suspect in the urgent report is answered as if the meeting does not exist
    const out = { meeting: m, participants: await listParticipants(sql!, m.id), turns: await getVisibleTurns(sql!, m.id, auth.agent_id), calls: await listCalls(sql!, m.id) };
    return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
  });

  server.registerTool('meeting.reveal', {
    description: 'Reveal an ideation meeting: until revealed, participants only see their own submissions (parallel/blind round to avoid anchoring). After reveal, all submissions are visible for synthesis. Chair action.',
    inputSchema: { meeting_id: z.string() },
  }, async (input) => {
    if (!hasCap(auth.caps, 'meeting:convene') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: meeting:convene capability required' }], isError: true };
    }
    if (api) {
      const out = await api<unknown>('POST', `/api/meetings/${encodeURIComponent(input.meeting_id)}/reveal`, {});
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    const m = await getMeeting(sql!, input.meeting_id);
    if (!m || !(await meetingVisible(m))) return { content: [{ type: 'text', text: 'meeting not found' }], isError: true };
    return { content: [{ type: 'text', text: JSON.stringify({ ok: await revealMeeting(sql!, input.meeting_id) }) }] };
  });

  server.registerTool('meeting.spawn_decision', {
    description: 'Spin a decision meeting off an existing one (e.g. a discussion that needs a decision). Creates a NEW decision meeting linked to the source; does not switch the source kind. Participants default to the source meeting\'s.',
    inputSchema: { meeting_id: z.string(), topic: z.string().optional() },
  }, async (input) => {
    if (!hasCap(auth.caps, 'meeting:convene') && !hasCap(auth.caps, 'admin:write')) {
      return { content: [{ type: 'text', text: 'forbidden: meeting:convene capability required' }], isError: true };
    }
    if (api) {
      const out = await api<unknown>('POST', `/api/meetings/${encodeURIComponent(input.meeting_id)}/spawn-decision`, input.topic ? { topic: input.topic } : {});
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    try {
      const src = await getMeeting(sql!, input.meeting_id);
      if (!src || !(await meetingVisible(src))) return { content: [{ type: 'text', text: 'meeting not found' }], isError: true };
      const id = await spawnDecisionMeeting(sql!, { source_meeting_id: input.meeting_id, actor: auth.agent_id, ...(input.topic ? { topic: input.topic } : {}) });
      return { content: [{ type: 'text', text: JSON.stringify({ id }) }] };
    } catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
  });

  server.registerTool('resolution.ratify', {
    description: 'Ratify a pending reconcile/inverse resolution (external reality mutate). Authority is exercised HERE, not by the heartbeat (which only executes already-approved ones). Self-approve allowed but recorded (self_ratified). Requires reality:mutate.',
    inputSchema: { resolution_id: z.string() },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'reality:mutate')) {
      return { content: [{ type: 'text', text: 'forbidden: reality:mutate capability required' }], isError: true };
    }
    if (api) {
      const out = await api<unknown>('POST', `/api/resolutions/${encodeURIComponent(input.resolution_id)}/ratify`, {});
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    const ok = await ratifyResolution(sql!, input.resolution_id, { actor: auth.agent_id, ...(auth.org_id ? { org_id: auth.org_id } : {}) });
    return { content: [{ type: 'text', text: JSON.stringify({ ok }) }], ...(ok ? {} : { isError: true }) };
  });

  server.registerTool('resolution.reject', {
    description: 'Reject a pending/approved reconcile/inverse resolution (no external mutate happens). Requires reality:mutate.',
    inputSchema: { resolution_id: z.string(), reason: z.string().optional() },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'reality:mutate')) {
      return { content: [{ type: 'text', text: 'forbidden: reality:mutate capability required' }], isError: true };
    }
    if (api) {
      const out = await api<unknown>('POST', `/api/resolutions/${encodeURIComponent(input.resolution_id)}/reject`, input.reason ? { reason: input.reason } : {});
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    const ok = await rejectResolution(sql!, input.resolution_id, { actor: auth.agent_id, ...(input.reason ? { reason: input.reason } : {}), ...(auth.org_id ? { org_id: auth.org_id } : {}) });
    return { content: [{ type: 'text', text: JSON.stringify({ ok }) }], ...(ok ? {} : { isError: true }) };
  });

  server.registerTool('dimension.list', {
    description: 'List candidate dimensions (off-frontier exploration axes Reality Scout proposed). status: awaiting_veto = needs human accept/veto; active = accepted/seed frontier; vetoed/emergent. Every dimension in that status is returned (no cap), largest cluster first. Read-only.',
    inputSchema: { status: z.enum(['emergent', 'proposed', 'awaiting_veto', 'active', 'vetoed']).optional() },
  }, async (input) => {
    if (!hasCap(auth.caps, 'memory:read') && !hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    if (api) {
      const qs = input.status ? `?status=${encodeURIComponent(input.status)}` : '';
      const out = await api<unknown>('GET', `/api/dimensions${qs}`);
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
    }
    const rows = await listCandidateDimensions(sql!, {
      ...(auth.org_id ? { org_id: auth.org_id } : {}),
      ...(input.status ? { status: input.status } : {}),
    });
    return { content: [{ type: 'text', text: JSON.stringify({ rows }, null, 2) }] };
  });

  server.registerTool('dimension.accept', {
    description: 'Accept a proposed dimension (awaiting_veto → active). Human gate: you do NOT propose dimensions, only accept/veto what Reality Scout surfaced (avoids ontology lock-in). Requires dimension:veto.',
    inputSchema: { id: z.string() },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'dimension:veto')) {
      return { content: [{ type: 'text', text: 'forbidden: dimension:veto capability required' }], isError: true };
    }
    if (api) {
      const out = await api<unknown>('POST', `/api/dimensions/${encodeURIComponent(input.id)}/accept`, {});
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    const ok = await acceptDimension(sql!, input.id);
    if (!ok) return { content: [{ type: 'text', text: 'not an awaiting_veto dimension' }], isError: true };
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  });

  server.registerTool('dimension.veto', {
    description: 'Veto a proposed dimension (awaiting_veto → vetoed). Re-proposal of the same cluster is suppressed. Requires dimension:veto.',
    inputSchema: { id: z.string() },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'dimension:veto')) {
      return { content: [{ type: 'text', text: 'forbidden: dimension:veto capability required' }], isError: true };
    }
    if (api) {
      const out = await api<unknown>('POST', `/api/dimensions/${encodeURIComponent(input.id)}/veto`, {});
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    }
    const ok = await vetoDimension(sql!, input.id);
    if (!ok) return { content: [{ type: 'text', text: 'not an awaiting_veto dimension' }], isError: true };
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
  });

  // = CLAIM_CAPS — spelled out for the cap-declaration parser (F9); a test keeps them equal.
  const taskCapOk = (read = false) => hasCap(auth.caps, 'exploration:respond') || hasCap(auth.caps, 'probe:respond') || hasCap(auth.caps, 'task:claim')
    || (read && (hasCap(auth.caps, 'memory:read') || hasCap(auth.caps, 'admin:read')));
  const taskCreateOk = () => hasCap(auth.caps, 'admin:write') || hasCap(auth.caps, 'task:create');
  /** Direct mode has no REST outsideOrg in front of it — a task of another organization answers exactly like a missing one, and nothing about it is read or written. */
  const taskOutsideOrg = async (id: string): Promise<{ content: Array<{ type: 'text'; text: string }>; isError: true } | null> => {
    const { inCallerOrg, outsideOrgText } = await import('./org-scope.ts');
    return (await inCallerOrg(sql!, 'task', id, auth.org_id)) ? null : { content: [{ type: 'text', text: outsideOrgText('task', id) }], isError: true };
  };

  // A resident's capability profile is computed by the system, not taken from self-report (adapter tools are decided by the credential) — so a false report cannot turn the required_tools gate into decoration.
  // In api mode the server does the same computation.
  const residentGrants = async (domains?: string[]): Promise<Record<string, unknown>> => {
    const caps = auth.caps as string[];
    let tools: string[] = [];
    if (sql) {
      const { collectAdapterTools } = await import('./adapter-tools.ts');
      const r = await collectAdapterTools({ ...(auth.org_id ? { org_id: auth.org_id } : {}), agent_id: auth.agent_id }, sql);
      tools = r.tools.map((t) => t.name);
    }
    return {
      ...(auth.org_id ? { org_id: auth.org_id } : {}), agent_id: auth.agent_id, caps, acl: caps, tools,
      ...(domains ? { domains } : {}),
    };
  };

  server.registerTool('task.list', {
    description: 'Browse execution tasks — ★the list gives SUMMARIES (who · status · latest decision · sizes), not bodies: read one task in full (its context, the deliverable, every acceptance decision with its note) with task.get {id}. '
      + 'Default = tasks you can claim right now (canSee-filtered: only tasks whose required caps/tools/domain/org you satisfy), ordered: tasks of your objectives first, then your specialty domains, then oldest first; 200 per page (limit, max 500). '
      + 'The response\'s note and window say how many claimable tasks were not shown, and next_cursor (pass it as after) reads the next page. '
      + 'Each row has label and a short context_preview; task.get the ones you are considering, then task.claim the id you pick. Pass your specialty `domains` if you have any. ★You do NOT declare your tools — the system already knows which ones your resident can actually use, and tool-gated tasks are filtered by that fact, not by what you claim. '
      + '★Pass awaiting_acceptance:true to see what is waiting for YOUR acceptance decision (task:complete holders), oldest submission first, 100 per call — note and window report how many are waiting in all. '
      + 'Each row carries the deliverable in full (an old row that only has its 500-char audit copy says so in output_truncated), the first 3 observations of the LATEST submission with observation_note saying how many there are (task.get returns every one), '
      + 'and the earlier decisions with their notes, quoted phrases (quotes) and keep. '
      + '★If you hold task:complete, the DEFAULT call also returns `awaiting_your_decision` — a short summary of submitted work waiting for an acceptance decision — whenever there is any, so it reaches you without asking; read the deliverables with awaiting_acceptance:true and decide with task.accept. '
      + '★Pass mine:true instead to see tasks YOU claimed, submitted or created, with their status, WHO claimed each one, and the latest acceptance decision — use this before re-claiming or re-creating anything, to check whether work you handed off was picked up. A task of yours that came back with a rework decision carries the start of that note (rework_note); the whole note is in task.get. mine returns your open tasks (pending · claimed · submitted) up to 50 — above that the 50 that have waited longest are kept and omitted_open says how many were left out — then closed ones newest first, limit of them (default 10, max 100); omitted_closed says how many were left out. The first field, note, sums up both. '
      + 'A task you claimed but held past the 1-hour claim timeout goes back to the queue and stays in mine with reclaimed_from_you {at, timeout_ms}. '
      + '★Pass about:"<string>" to find earlier tasks on the same work target — every task of the organization, closed ones included, whose ref, label, brief, deliverable or acceptance notes contain it. '
      + 'A task that is already submitted or done will not appear in the default (claimable) list. Requires exploration:respond, probe:respond, or task:claim — reading alone also opens with memory:read, and awaiting_acceptance is for task:complete holders.',
    inputSchema: {
      domains: z.array(z.string()).optional().describe('your specialty domains (e.g. ["pricing"]); omit = generalist'),
      mine: z.boolean().optional().describe('tasks you claimed or created (any status), with status and claimed_by'),
      awaiting_acceptance: z.boolean().optional().describe('tasks submitted by anyone and waiting for an acceptance decision, with the deliverable and any prior rework notes (needs task:complete)'),
      status: z.enum(['pending', 'claimed', 'submitted', 'done', 'expired', 'cancelled']).optional().describe('with mine: only this status'),
      limit: z.number().optional().describe('with mine: how many CLOSED ones (done/expired/cancelled), newest first (default 10, max 100) — open ones are capped at 50 separately. Default call: claimable tasks per page (default 200, max 500)'),
      after: z.string().optional().describe('default call: the next_cursor of the previous page'),
      about: z.string().min(1).optional().describe('find tasks about a work target: every task of this organization — any status, closed ones too, no age limit — whose ref, label, brief, deliverable or acceptance notes contain this string (case and spacing ignored; no wildcards). Compact rows, newest 20 + how many more'),
    },
  }, async (input) => {
    if (!taskCapOk(true) && !hasCap(auth.caps, 'task:complete')) return { content: [{ type: 'text', text: 'forbidden: exploration:respond or memory:read required' }], isError: true };
    if (input.about !== undefined) {
      try {
        const out = api ? await api<unknown>('GET', `/api/tasks?about=${encodeURIComponent(input.about)}`)
          : await (await import('./execqueue.ts')).findTasksAbout(sql!, { org_id: auth.org_id ?? null, about: input.about });
        return { content: [{ type: 'text', text: JSON.stringify(out) }] };
      } catch (e) { return { content: [{ type: 'text', text: `task.list about failed: ${(e as Error).message}` }], isError: true }; }
    }
    if (input.awaiting_acceptance) {
      // Check the capability once more — the entry gate also passes with memory:read, but this is a judgement queue and needs task:complete (same as REST).
      if (!hasCap(auth.caps, 'task:complete') && !hasCap(auth.caps, 'admin:read'))
        return { content: [{ type: 'text', text: 'forbidden: task:complete required (this is the acceptance queue, not a work list)' }], isError: true };
      const { listAwaitingAcceptanceWindow, AWAITING_ACCEPTANCE_LIMIT, AWAITING_ACCEPTANCE_ORDER } = await import('./execqueue.ts');
      const aw: { rows?: unknown[]; window?: ListWindow; note?: string } = api
        ? await api<{ rows?: unknown[]; window?: ListWindow; note?: string }>('GET', '/api/tasks/awaiting-acceptance')
        : await listAwaitingAcceptanceWindow(sql!, { ...(auth.org_id ? { org_id: auth.org_id } : {}) });
      const awRows = aw.rows ?? [];
      const awWindow = restWindow(aw.window, awRows.length, AWAITING_ACCEPTANCE_LIMIT, AWAITING_ACCEPTANCE_ORDER);
      const awNote = aw.note ?? windowNote(awWindow, 'submitted tasks awaiting acceptance');
      return { content: [{ type: 'text', text: JSON.stringify(withProductRuleField({ note: awNote, window: awWindow, rows: awRows }), null, 2) }] };
    }
    if (input.mine) {
      const { OPEN_TASK_STATUSES, MY_OPEN_ORDER, MY_CLOSED_ORDER } = await import('./execqueue.ts');
      const limit = Math.min(Math.max(Number(input.limit) || 10, 1), 100);
      const OPEN_LIMIT = 50;
      type Mine = { rows: Array<Record<string, unknown>>; omitted_closed?: number; omitted_open?: number; open_window?: ListWindow; closed_window?: ListWindow };
      let r: Mine;
      if (api) {
        const q = new URLSearchParams({ mine: '1', closed_limit: String(limit), open_limit: String(OPEN_LIMIT) });
        if (input.status) q.set('status', input.status);
        r = await api<Mine>('GET', `/api/tasks?${q.toString()}`);
      } else {
        const { listMyTasksBounded } = await import('./execqueue.ts');
        r = await listMyTasksBounded(sql!, { actor: auth.agent_id, ...(auth.org_id ? { org_id: auth.org_id } : {}),
          ...(input.status ? { status: input.status } : {}), closed_limit: limit, open_limit: OPEN_LIMIT }) as unknown as Mine;
      }
      const rows = r.rows ?? [];
      const isOpen = (x: Record<string, unknown>): boolean => (OPEN_TASK_STATUSES as readonly string[]).includes(String(x['status']));
      const openShown = rows.filter(isOpen).length;
      const openWindow = restWindow(r.open_window, openShown, OPEN_LIMIT, MY_OPEN_ORDER);
      const closedWindow = restWindow(r.closed_window, rows.length - openShown, limit, MY_CLOSED_ORDER);
      const omitted = r.omitted_closed ?? 0;
      const omittedOpen = r.omitted_open ?? 0;
      const note = `${windowNote(openWindow, 'open tasks', 'narrow with status')} · ${windowNote(closedWindow, 'closed tasks', 'raise limit (max 100) or narrow with status')}`;
      const { taskSummary } = await import('./execqueue.ts');
      const out = rows.map(x => taskSummary(x));
      return { content: [{ type: 'text', text: JSON.stringify({ note, windows: { open: openWindow, closed: closedWindow }, rows: out,
        ...(omitted > 0 ? { omitted_closed: omitted, more: `${omitted} older closed tasks not shown — raise limit (max 100) or narrow with status; they are only missing from this list (earlier tasks on one work target: task.list {about})` } : {}),
        ...(omittedOpen > 0 ? { omitted_open: omittedOpen, more_open: `${omittedOpen} open tasks not shown — the ${openShown} that have waited longest are listed; narrow with status` } : {}) }) }] };
    }
    const awaitingPart = async (): Promise<Record<string, unknown>> => {
      if (!hasCap(auth.caps, 'task:complete')) return {};
      const { listAwaitingAcceptanceWindow, AWAITING_ACCEPTANCE_LIMIT, AWAITING_ACCEPTANCE_ORDER } = await import('./execqueue.ts');
      let aw: Array<Record<string, unknown>>;
      let awWindow: ListWindow;
      // Even if the queue cannot be read, give the claimable list — but say it could not be read (dropping it silently reads as 'nothing waiting').
      try {
        const r: { rows?: Array<Record<string, unknown>>; window?: ListWindow } = api
          ? await api<{ rows?: Array<Record<string, unknown>>; window?: ListWindow }>('GET', '/api/tasks/awaiting-acceptance')
          : await listAwaitingAcceptanceWindow(sql!, { ...(auth.org_id ? { org_id: auth.org_id } : {}) }) as unknown as { rows: Array<Record<string, unknown>>; window: ListWindow };
        aw = r.rows ?? [];
        awWindow = restWindow(r.window, aw.length, AWAITING_ACCEPTANCE_LIMIT, AWAITING_ACCEPTANCE_ORDER);
      } catch (e) {
        return { awaiting_error: `could not read the acceptance queue (${clipWithMarker(e instanceof Error ? e.message : String(e), 160)}) — check it with task.list {awaiting_acceptance:true}` };
      }
      // Count the total with the window's total (COUNT) — counting by the truncated array length would stop the waiting count at the cap.
      const total = awWindow.total ?? aw.length;
      if (total === 0) return {};
      const AW_CAP = 20;
      return {
        awaiting_your_decision: aw.slice(0, AW_CAP).map(r => ({
          id: r['id'], label: r['label'] ?? r['ref'], objective_ref: r['objective_ref'] ?? null,
          submitted_by: r['submitted_by'], submitted_at: r['submitted_at'],
          output_chars: typeof r['output'] === 'string' ? (r['output'] as string).length : 0,
          observations: Number(r['observations'] ?? 0),
          observations_total: Number(r['observations_total'] ?? r['observations'] ?? 0),
          prior_decisions: Array.isArray(r['prior']) ? (r['prior'] as unknown[]).length : 0,
          ...(r['submitted_by'] === auth.agent_id ? { submitted_by_you: true } : {}),
        })),
        ...(total > AW_CAP ? {
          awaiting_total: total,
          awaiting_more: total <= awWindow.limit
            ? `showing ${AW_CAP} of ${total} — task.list {awaiting_acceptance:true} returns all ${total}`
            : `showing ${AW_CAP} of ${total} — task.list {awaiting_acceptance:true} returns the oldest ${awWindow.limit}; the rest come up as those are decided`,
        } : {}),
        awaiting_how: 'Submitted tasks waiting for YOUR acceptance decision (rows are the tasks you can claim now — a separate list). A submission arrives as a deliverable (output_chars) or as observations (observations) — '
          + 'output_chars 0 with observations above 0 is not an empty submission. Read the deliverable, the observation excerpts and earlier decision notes with task.list {awaiting_acceptance:true}, '
          + 'then decide with task.accept {id, decision: accepted|rework, note}.',
      };
    };
    const { taskSummary, AVAILABLE_TASKS_LIMIT, AVAILABLE_ORDER_RANKED } = await import('./execqueue.ts');
    const claimLimit = input.limit !== undefined ? Math.min(Math.max(Math.floor(Number(input.limit)) || 1, 1), 500) : undefined;
    type Claimable = { rows?: Array<Record<string, unknown>>; window?: ListWindow; next_cursor?: string | null; note?: string };
    let page: Claimable;
    try {
      if (api) {
        const p = new URLSearchParams();
        if (input.domains?.length) p.set('domains', input.domains.join(','));
        if (claimLimit !== undefined) p.set('limit', String(claimLimit));
        if (input.after) p.set('after', input.after);
        const qs = p.toString() ? `?${p.toString()}` : '';
        page = await api<Claimable>('GET', `/api/tasks/claimable${qs}`);
      } else {
        const { listAvailableTasksWindow } = await import('./execqueue.ts');
        page = await listAvailableTasksWindow(sql!, await residentGrants(input.domains),
          { rank_for_agent: auth.agent_id as string, ...(claimLimit !== undefined ? { limit: claimLimit } : {}), ...(input.after ? { after: input.after } : {}) }) as unknown as Claimable;
      }
    } catch (e) {
      const er = e as Error & { body?: string };
      let msg = er.message;
      try { const j = JSON.parse(er.body ?? '') as { error?: unknown }; if (typeof j.error === 'string') msg = j.error; } catch { /* the body is not JSON */ }
      return { content: [{ type: 'text', text: `task.list failed: ${msg}` }], isError: true };
    }
    const claimRows = page.rows ?? [];
    const claimWindow = restWindow(page.window, claimRows.length, claimLimit ?? AVAILABLE_TASKS_LIMIT, AVAILABLE_ORDER_RANKED);
    const nextCursor = page.next_cursor ?? null;
    const claimNote = page.note ?? windowNote(claimWindow, 'claimable tasks', nextCursor ? `pass after:"${nextCursor}" for the next ${claimWindow.limit}` : undefined);
    return { content: [{ type: 'text', text: JSON.stringify({ note: claimNote, window: claimWindow, next_cursor: nextCursor,
      rows: claimRows.map(r => ({ ...taskSummary(r, { contextPreview: 160 }), mode: r['mode'] ?? null, domain: r['domain'] ?? null })),
      ...(await awaitingPart()) }) }] };
  });

  server.registerTool('task.get', {
    description: 'Read ONE task in full by id: its context (what the task asks), the submitted deliverable uncut — for a report_findings task, every observation of every submission (oldest first, each with its submission round and whether it belongs to the latest submission) — '
      + 'every acceptance decision so far (accepted / rework) with its note, and any reports that a resident could not do it (task.incapable). task.list gives summaries only — use this before claiming, deciding, or redoing a task. Something that is not a task id is looked up as task.list {about} instead. '
      + 'A deliverable longer than one response arrives in pages: the first block names the field and the character range you got; continue with result.read {cursor}. '
      + 'Read-only. Requires exploration:respond, probe:respond, task:claim, task:complete or memory:read.',
    inputSchema: { id: z.string().min(1).describe('the task id (from task.list)') },
  }, async (input) => {
    if (!taskCapOk(true) && !hasCap(auth.caps, 'task:complete')) return { content: [{ type: 'text', text: 'forbidden: exploration:respond or memory:read required' }], isError: true };
    try {
      const held = (t: Record<string, unknown>): Record<string, unknown> => t['status'] === 'claimed' && t['claimed_by'] === auth.agent_id ? withProductRuleField(t) : t;
      const { isTaskIdShape, findTasksAbout } = await import('./execqueue.ts');
      if (!isTaskIdShape(input.id)) {
        const about = api ? await api<Record<string, unknown>>('GET', `/api/tasks?about=${encodeURIComponent(input.id)}`)
          : await findTasksAbout(sql!, { org_id: auth.org_id ?? null, about: input.id });
        return { content: [{ type: 'text', text: JSON.stringify({ not_a_task_id: `"${input.id}" is not a task id (task ids are 26-character ULIDs) — this is task.list {about} for it`, ...about }) }] };
      }
      const notFound = `task not found: ${input.id} — if this is a work-target string rather than a task id, use task.list {about}`;
      if (api) {
        try { return { content: [{ type: 'text', text: JSON.stringify(held(await api<Record<string, unknown>>('GET', `/api/tasks/${encodeURIComponent(input.id)}`))) }] }; }
        catch (e) { if ((e as { status?: number }).status === 404) return { content: [{ type: 'text', text: notFound }], isError: true }; throw e; }
      }
      const { getTaskDetail } = await import('./execqueue.ts');
      const t = await getTaskDetail(sql!, { id: input.id, ...(auth.org_id ? { org_id: auth.org_id } : {}) });
      if (!t) return { content: [{ type: 'text', text: notFound }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify(held(t as unknown as Record<string, unknown>)) }] };
    } catch (e) { return { content: [{ type: 'text', text: `task.get failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('task.claim', {
    description: 'Claim THE specific task you chose from task.list ("I\'ll take this one"). id required. Pass your `domains` if you have any (tool-gated work is filtered by what your resident can actually use, not by what you declare). Atomic (CAS) — Claim succeeds only on a task that is **pending** AND whose requirements you meet — so on claimed:false the `reason` + `detail` (+ `claimed_by`) state which of those two conditions failed and what state the task is actually in: already_done / already_submitted / already_cancelled / already_yours / lost_race (all five = not pending), held (a stop cord holds it), not_visible (= requirements) or not_found. ★They report state, not advice — what to do about it is yours to decide, so read them before concluding anything about the task or your permissions. '
      + 'A claim held for more than 1 hour without delivering returns to the queue (claim timeout); task.list {mine:true} then shows the task with reclaimed_from_you. Requires exploration:respond, probe:respond, or task:claim.',
    inputSchema: {
      id: z.string().describe('the task id you chose from task.list'),
      domains: z.array(z.string()).optional(),
    },
  }, async (input) => {
    if (!taskCapOk()) return { content: [{ type: 'text', text: 'forbidden: exploration:respond or probe:respond required' }], isError: true };
    const onSuccess = (o: Record<string, unknown>): Record<string, unknown> => o['claimed'] === true ? withProductRuleField(o) : o;
    if (api) return { content: [{ type: 'text', text: JSON.stringify(onSuccess(await api<Record<string, unknown>>('POST', `/api/tasks/${encodeURIComponent(input.id)}/claim`, { ...(input.domains ? { domains: input.domains } : {}) }))) }] };
    const { claimTaskDetailed, CLAIM_REASON_DETAIL } = await import('./execqueue.ts');
    const r = await claimTaskDetailed(sql!, { id: input.id, worker_id: auth.agent_id, grants: await residentGrants(input.domains) });
    // Put the detail the function gave ahead of the generic sentence in the table — for a withdrawn task it includes who, when and why.
    return { content: [{ type: 'text', text: JSON.stringify(onSuccess({ claimed: r.task !== null, task: r.task,
      ...(r.reason ? { reason: r.reason, detail: r.detail ?? CLAIM_REASON_DETAIL[r.reason] } : {}),
      ...(r.reason === 'already_cancelled' ? { cancelled_by: r.cancelled_by ?? null, cancel_reason: r.cancel_reason ?? null, cancelled_at: r.cancelled_at ?? null } : {}),
      ...(r.claimed_by !== undefined ? { claimed_by: r.claimed_by } : {}) })) }] };
  });

  server.registerTool('task.report_findings', {
    description: withProductRuleHead(`CHOOSE THIS WHEN: you went and looked at something, and you are reporting what you found — the deliverable is knowledge about the world. If instead you MADE something (a document, a summary, a change), use task.deliver. Picking wrong is not harmless: this path writes what you say into the observation record (stamped as external_claim/rumor by the server) and marks the matching coverage gap as serviced, so an artifact filed here becomes a false observation.

Submit findings for a task you claimed. Recorded as observations (warrant stamped external_claim/rumor by server — you cannot claim direct_observation), flow through the normal pipeline and service the matching coverage gap. The task moves to \`submitted\`, NOT to done: your production is finished, and whether the result is accepted is a separate decision made by a holder of task:complete (task.accept), which either closes it or sends it back to you as \`claimed\` with a note saying what to fix. Optionally self-report resources consumed — charged to the objective owner (honesty expected, audit signal). currency MUST be one of: ${CANONICAL_CURRENCIES.join(', ')} (aliases like llm_tokens→provider_tokens accepted; unknown currency is rejected with the allowed list so you can retry — GET /api/currencies for the authoritative list). Requires exploration:respond, probe:respond, or task:claim.`),
    inputSchema: {
      id: z.string(),
      observations: z.array(z.strictObject({ content: z.string(), source_ref: z.string().optional(), observation_type: z.enum(['external_claim', 'rumor']).optional() })),
      resources: z.array(z.strictObject({ currency: z.string().describe(`resource unit — one of ${CANONICAL_CURRENCIES.join(', ')} (aliases accepted; unknown rejected w/ guide)`), amount: z.number() })).optional(),
    },
  }, async (input) => {
    if (!taskCapOk()) return { content: [{ type: 'text', text: 'forbidden: exploration:respond or probe:respond required' }], isError: true };
    if (api) return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('POST', `/api/tasks/${encodeURIComponent(input.id)}/submit`, { observations: input.observations, ...(input.resources ? { resources: input.resources } : {}) })) }] };
    { const o = await taskOutsideOrg(input.id); if (o) return o; }
    const { submitTask } = await import('./execqueue.ts');
    let n: number | false;
    try {
      n = await submitTask(sql!, { id: input.id, agent_id: auth.agent_id, observations: input.observations, ...(input.resources ? { resources: input.resources } : {}) });
    } catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
    if (n === false) {
      const { taskStateDetail } = await import('./execqueue.ts');
      return { content: [{ type: 'text', text: await taskStateDetail(sql!, input.id, { actor: auth.agent_id, org_id: auth.org_id ?? null }) }], isError: true };
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true, recorded: n, status: 'submitted' }) }] };
  });

  server.registerTool('task.reject', {
    description: 'Return a task you claimed back to the queue because you cannot run it RIGHT NOW ("OS was right, but my Runtime can\'t right now" — e.g. quota_exhausted, api_down). Faster failover than the 1h stale-reclaim; repeated rejects surface as a Runtime health signal. '
      + '★If the reason is that you LACK A CAPABILITY — a tool, an access, a credential you simply do not have — use task.incapable instead. That is a different event: it is not a runtime health problem, it stops this task from coming back to you, and it is how the organization learns that the task definition was missing something. Using reject for it would file a permanent gap as a temporary outage. '
      + 'Requires exploration:respond, probe:respond, or task:claim.',
    inputSchema: { id: z.string(), reason: z.string().describe('why you cannot execute now (e.g. quota_exhausted)') },
  }, async (input) => {
    if (!taskCapOk()) return { content: [{ type: 'text', text: 'forbidden: exploration:respond or probe:respond required' }], isError: true };
    if (api) return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('POST', `/api/tasks/${encodeURIComponent(input.id)}/reject`, { reason: input.reason })) }] };
    { const o = await taskOutsideOrg(input.id); if (o) return o; }
    const { rejectTask, taskStateDetail } = await import('./execqueue.ts');
    const ok = await rejectTask(sql!, { id: input.id, worker_id: auth.agent_id, reason: input.reason });
    if (!ok) return { content: [{ type: 'text', text: await taskStateDetail(sql!, input.id, { actor: auth.agent_id, org_id: auth.org_id ?? null }) }], isError: true };
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true, status: 'pending' }) }] };
  });

  server.registerTool('task.cancel', {
    description: 'Withdraw a task that should not be done — it turned out to be duplicate, obsolete, or its objective closed. '
      + '★This is for tasks nobody should pick up, not for tasks YOU cannot do (that is task.incapable) '
      + 'and not for "not right now" (that is task.reject). '
      + '★Only pending tasks can be withdrawn. If someone already claimed it, they are working on it — ask them to give it back first. '
      + '★The task is kept and marked withdrawn with your reason, not deleted: if "why did this go away" disappears, the same task gets created again. '
      + '★You can withdraw a task you created yourself; withdrawing someone else\'s is a different authority. '
      + 'Requires task:create (your own tasks) or task:cancel (anyone\'s).',
    inputSchema: {
      id: z.string().min(1),
      reason: z.string().min(1).describe('why this should not be done (e.g. duplicate of X, objective closed)'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'task:create') && !hasCap(auth.caps, 'task:cancel')) {
      return { content: [{ type: 'text', text: 'forbidden: task:create (own tasks) or task:cancel capability required' }], isError: true };
    }
    if (api) return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('POST', `/api/tasks/${encodeURIComponent(input.id)}/cancel`, { reason: input.reason })) }] };
    { const o = await taskOutsideOrg(input.id); if (o) return o; }
    const { cancelTask } = await import('./execqueue.ts');
    const r = await cancelTask(sql!, { id: input.id, actor: auth.agent_id, reason: input.reason,
      canCancelAny: hasCap(auth.caps, 'task:cancel'), org_id: auth.org_id ?? null });
    if (r.ok) return { content: [{ type: 'text', text: JSON.stringify({ ok: true, status: 'cancelled' }) }] };
    const why: Record<string, string> = {
      not_found: 'no such task',
      not_pending: `that task is ${r.status ?? 'not pending'} — only pending tasks can be withdrawn` +
        (r.status === 'claimed' ? '. Someone is working on it: ask them to task.reject it back to the queue first.' : ''),
      not_owner: `you did not create this one (${r.producer ?? 'unknown'} did). Withdrawing someone else's task requires task:cancel — or ask them to withdraw it.`,
    };
    return { content: [{ type: 'text', text: `not cancelled — ${why[r.reason ?? 'not_found'] ?? r.reason}` }], isError: true };
  });

  // Use a different verb from reject — putting it under the same verb with a kind would mix the meaning of reject_count (a signal of temporary trouble) with lack of ability.
  server.registerTool('task.incapable', {
    description: 'Give a task you claimed back because YOU cannot do it — not "not now" (that is task.reject) but "not me": '
      + 'you lack something structural for this task — a tool you do not have, an access or a credential you were never given, a system you cannot reach. '
      + '★What happens: (1) the task returns to the queue for others — it is not failed. (2) It stops being shown to YOU, so you will not pick it up again and hit the same wall. '
      + '(3) Your report is recorded and stays visible while the task is still waiting, so whoever defines tasks can see what this one was missing. '
      + 'In missing_capability, describe in plain words what you would have needed ("a way to read monthly cost data from the ERP") — it does not have to match any tool name; the system deliberately does NOT treat it as one. '
      + '★This hands the TASK back; it does not get you the missing thing. If someone could give it to you — an access, a capability, a credential — ask the Authority (messages.send). If it cannot wait — something is going wrong now — urgent.report wakes the responsible people instead. '
      + 'If it does not exist in the platform for anyone, report that with platform.report_gap. '
      + '★Not for a temporary failure (quota, timeout, service down) — that is task.reject. If nobody should do the task at all, that is task.cancel. '
      + 'Requires exploration:respond, probe:respond, or task:claim.',
    inputSchema: {
      id: z.string().describe('the task you claimed'),
      reason: z.string().min(1).describe('why you cannot do this task at all'),
      missing_capability: z.string().optional().describe('what you would have needed, in your own words (free text — not a tool name)'),
    },
  }, async (input) => {
    if (!taskCapOk()) return { content: [{ type: 'text', text: 'forbidden: exploration:respond or probe:respond required' }], isError: true };
    if (api) {
      return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('POST', `/api/tasks/${encodeURIComponent(input.id)}/incapable`,
        { reason: input.reason, ...(input.missing_capability ? { missing_capability: input.missing_capability } : {}) })) }] };
    }
    { const o = await taskOutsideOrg(input.id); if (o) return o; }
    const { reportIncapable, taskStateDetail } = await import('./execqueue.ts');
    const ok = await reportIncapable(sql!, { id: input.id, worker_id: auth.agent_id, reason: input.reason,
      ...(input.missing_capability ? { reported_capability: input.missing_capability } : {}) });
    if (!ok) {
      return { content: [{ type: 'text', text: `not returned — ${await taskStateDetail(sql!, input.id, { actor: auth.agent_id, org_id: auth.org_id ?? null })} (you can only do this with a task you currently hold)` }], isError: true };
    }
    return { content: [{ type: 'text', text: `task ${input.id} returned to the queue and will no longer be shown to you. The capability gap was recorded for the organization.` }] };
  });

  server.registerTool('task.create', {
    description: 'File a GENERAL task into the Execution Queue (not an exploration obligation — no Exploration Debt). e.g. "summarize yesterday\'s meeting", "generate release notes". Set required_caps/tools/domain so only capable workers see it (canSee). Earlier tasks on the same work target are found with task.list {about} — look there first. If a task with the same ref already finished (done, expired or cancelled), the result carries `prior_closed` (the most recent one: id, status, claimed_by, created_at), `prior_closed_counts` {done, expired, cancelled} over every closed task with that ref, and `prior_done` (the most recent accepted one) when that is a different task; for each `about` string the result lists existing tasks whose text contains it — the new task is still created either way; whether the work should run again is your call. Requires admin:write or task:create.',
    inputSchema: {
      ref: z.string().describe('stable identifier for this work item'),
      // Force saying the target, not a value (an empty array is allowed) — it is not stored, only left in the audit (a self-report slot would become a false absence).
      about: z.array(z.string()).describe('the work target(s) this task is about — the strings someone would search for (e.g. an identifier from the source record). Pass [] if there is no such target. Not stored on the task; the result lists existing tasks whose text contains each string'),
      kind: z.string().optional().describe('task kind (default "work")'),
      label: z.string().optional(), context: z.string().optional().describe('brief: what/why'),
      domain: z.string().optional(),
      required_caps: z.array(z.string()).optional(), required_tools: z.array(z.string()).optional(), required_acl: z.array(z.string()).optional(),
      // purpose is required — it forces a decision, not a value ('did not write objective_id' becomes 'said it is not objective work').
      execution_purpose: z.enum(EXECUTION_PURPOSES as unknown as [ExecutionPurpose, ...ExecutionPurpose[]])
        .describe('why this work exists. OBJECTIVE = it serves a specific Objective (then objective_id is REQUIRED); the others mean it deliberately stands outside the OKR tree.'),
      objective_id: z.string().optional().describe('the Objective this work serves — required when execution_purpose=OBJECTIVE. Get it from okr.list_objectives (NOT planning.list_proposals, which only shows proposals awaiting decision). The objective_ref like "O2" is accepted too and resolved for you. A task with no objective counts toward no KR and carries no cost attribution.'),
    },
  }, async (input) => {
    if (!taskCreateOk()) return { content: [{ type: 'text', text: 'forbidden: admin:write or task:create required' }], isError: true };
    if (api) return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('POST', '/api/tasks', input)) }] };
    const { enqueueTask } = await import('./execqueue.ts');
    // The direct path gets the same check — if only REST had it, DB-direct MCP would be a hole.
    const { assertTaskObjectiveLink } = await import('./execution.ts');
    let resolvedObjectiveId: string | undefined;
    try {
      resolvedObjectiveId = await assertTaskObjectiveLink(sql!, {
        ...(auth.org_id ? { org_id: auth.org_id } : {}),
        execution_purpose: input.execution_purpose,
        ...(input.objective_id ? { objective_id: input.objective_id } : {}),
      });
    } catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
    const { aboutForCreate } = await import('./execqueue.ts');
    let about;
    try { about = await aboutForCreate(sql!, { org_id: auth.org_id ?? null, about: input.about }); }
    catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
    const r0 = await enqueueTask(sql!, { ...(auth.org_id ? { org_id: auth.org_id } : {}), kind: input.kind ?? 'work', ref: input.ref,
      ...(input.label ? { label: input.label } : {}), ...(input.context ? { context: input.context } : {}), ...(input.domain ? { domain: input.domain } : {}),
      producer: auth.agent_id, ...(input.required_caps ? { required_caps: input.required_caps } : {}), ...(input.required_tools ? { required_tools: input.required_tools } : {}), ...(input.required_acl ? { required_acl: input.required_acl } : {}),
      ...(resolvedObjectiveId ? { objective_id: resolvedObjectiveId } : {}), execution_purpose: input.execution_purpose }, now(), about.audit);
    return { content: [{ type: 'text', text: JSON.stringify({ ...r0, ...about.response }) }] };
  });

  server.registerTool('task.deliver', {
    description: withProductRuleHead(`CHOOSE THIS WHEN: you made something — a document, a summary, a decision record, a change — and the deliverable is that artifact. If instead you went and looked at something and are reporting what you found, use task.report_findings. This path has no side effects beyond recording your output: nothing is written to the observation record and no coverage gap is serviced. The task moves to \`submitted\`, NOT to done — delivering is production, and accepting the result is a separate judgement made by a holder of task:complete (task.accept), who either closes it or sends it back to you as \`claimed\` with a note saying what to fix. Optionally self-report the resources it consumed — charged to the objective owner (honesty expected, audit signal); they are charged on delivery, since they were spent whether or not the result is accepted. currency MUST be one of: ${CANONICAL_CURRENCIES.join(', ')} (aliases accepted; unknown currency is rejected with the allowed list so you can retry). Requires exploration:respond, probe:respond, or task:claim.`),
    inputSchema: {
      id: z.string(),
      output: z.string().optional().describe('result/output summary'),
      resources: z.array(z.strictObject({ currency: z.string().describe(`resource unit — one of ${CANONICAL_CURRENCIES.join(', ')}`), amount: z.number() })).optional().describe('what this task consumed (optional self-report)'),
    },
  }, async (input) => {
    // Cannot be produced with task:complete — if the judging capability also produced output, the separation of production and judgement would collapse (same as REST).
    if (!taskCapOk()) return { content: [{ type: 'text', text: 'forbidden: task:claim required (task:complete accepts a deliverable, it does not produce one — see task.accept)' }], isError: true };
    const body = { ...(input.output ? { output: input.output } : {}), ...(input.resources ? { resources: input.resources } : {}) };
    if (api) return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('POST', `/api/tasks/${encodeURIComponent(input.id)}/deliver`, body)) }] };
    { const o = await taskOutsideOrg(input.id); if (o) return o; }
    const { deliverTask, taskStateDetail } = await import('./execqueue.ts');
    let ok: boolean;
    try {
      ok = await deliverTask(sql!, { id: input.id, worker_id: auth.agent_id, ...body });
    } catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
    if (!ok) return { content: [{ type: 'text', text: await taskStateDetail(sql!, input.id, { actor: auth.agent_id, org_id: auth.org_id ?? null }) }], isError: true };
    return { content: [{ type: 'text', text: JSON.stringify({ ok, status: 'submitted' }) }] };
  });

  server.registerTool('task.accept', {
    description: withProductRuleHead('Decide on a submitted deliverable: accept it (the task closes as done) or send it back for rework (it returns to `claimed`, held by whoever submitted it, and your note is what they see). Only this tool closes a task — delivering only moves it to `submitted`. decision defaults to "accepted"; a rework decision requires a note saying what must change. The result reports `self_accepted` (whether you are the one who submitted it) — that is recorded, not blocked. Use task.list awaiting_acceptance:true to find what is waiting for YOUR decision — mine:true only shows tasks you claimed, created or submitted, so deliverables from other people never appear there. For a rework, put in `quotes` the deliverable\'s own words that have the problem — the shortest phrase that has it, and every place with the same problem — and in `keep` what must be preserved while fixing; the producer sees your quotes verbatim, your keep and your note. Requires task:complete (a claim capability does not grant this: accepting your peers\' work in a loop is not verification).'),
    inputSchema: {
      id: z.string().describe('the submitted task id'),
      decision: z.enum(['accepted', 'rework']).optional().describe('accepted (default) → done; rework → back to claimed'),
      note: z.string().optional().describe('why — required for rework (what must change); optional for accepted'),
      quotes: z.array(z.string().min(1)).optional().describe('rework only: the deliverable\'s own words that have the problem — the shortest phrase that has it, and every place with the same problem. Each must appear in the deliverable (case and spacing are ignored); one that does not is refused with the closest passage'),
      keep: z.string().optional().describe('rework only: what must be preserved while fixing'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'task:complete')) return { content: [{ type: 'text', text: 'forbidden: task:complete required' }], isError: true };
    const decision = input.decision ?? 'accepted';
    const body = { decision, ...(input.note ? { note: input.note } : {}), ...(input.quotes?.length ? { quotes: input.quotes } : {}), ...(input.keep ? { keep: input.keep } : {}) };
    if (api) {
      try { return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('POST', `/api/tasks/${encodeURIComponent(input.id)}/accept`, body)) }] }; }
      catch (e) {
        const raw = (e as { body?: string }).body;
        let text = (e as Error).message;
        try { const j = JSON.parse(raw ?? '') as { error?: unknown }; if (typeof j.error === 'string') text = j.error; } catch { /* the body is not JSON — the original error */ }
        return { content: [{ type: 'text', text }], isError: true };
      }
    }
    { const o = await taskOutsideOrg(input.id); if (o) return o; }
    const { acceptTask, taskStateDetail, quoteNotFoundText } = await import('./execqueue.ts');
    let r;
    try {
      r = await acceptTask(sql!, { id: input.id, actor: auth.agent_id, decision, ...(input.note ? { note: input.note } : {}),
        ...(input.quotes?.length ? { quotes: input.quotes } : {}), ...(input.keep ? { keep: input.keep } : {}) });
    } catch (e) { return { content: [{ type: 'text', text: (e as Error).message }], isError: true }; }
    if (!r.ok && r.reason === 'quote_not_found') return { content: [{ type: 'text', text: quoteNotFoundText(r.quote!, r.nearest ?? '') }], isError: true };
    if (!r.ok) return { content: [{ type: 'text', text: await taskStateDetail(sql!, input.id, { actor: auth.agent_id, org_id: auth.org_id ?? null }) }], isError: true };
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true, decision, status: decision === 'accepted' ? 'done' : 'claimed',
      self_accepted: r.self_accepted, submitted_by: r.submitted_by }) }] };
  });

  // The Authority verbs below are API-path only — the gate (grade ceiling, request state transitions) is inside the route, and reimplementing it here would put the same rule in two places.
  server.registerTool('okr.reject_metric', {
    description: 'Send a proposed metric back with a reason (Authority act — requires okr:write, API path only). Use this when the proposed way of measuring would not survive contact with reality. A reason is required and reaches the proposer. If active KRs already depend on it the call is refused with the list — pass force only when you mean to break them.',
    inputSchema: {
      metric_id: z.string().min(1).describe('from okr.list_metrics'),
      reason: z.string().min(1).describe('why it is sent back — the proposer reads this verbatim'),
      force: z.boolean().optional().describe('reject even though active KRs depend on it'),
    },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'okr:write')) {
      return { content: [{ type: 'text', text: 'forbidden: okr:write required (deciding on a metric is an Authority act)' }], isError: true };
    }
    if (!api) return { content: [{ type: 'text', text: 'reject_metric requires the API path (SEDEON_API_URL)' }], isError: true };
    try {
      const out = await api<unknown>('POST', `/api/metrics/${encodeURIComponent(input.metric_id)}/reject`,
        { reason: input.reason, ...(input.force ? { force: true } : {}) });
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    } catch (e) { return { content: [{ type: 'text', text: `reject_metric failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('okr.set_metric_evidence', {
    description: 'Record the Authority judgement on how independent a metric is: producer/verifier, source_class, evidence_grade, and the rationale for it. A rationale is required — without it nobody can reproduce the judgement. You may only lower the grade to or below the ceiling the system derived; raising past it is refused (that gate has no bypass). Authority act — requires okr:write, API path only.',
    inputSchema: {
      metric_id: z.string().min(1),
      rationale: z.string().min(1).describe('why this classification — the reproducible part of the judgement'),
      producer_kind: z.string().optional(), verifier_kind: z.string().optional(),
      source_class: z.enum(['external', 'system_derived', 'self_report']).optional()
        .describe('only for a metric with no bound source — a bound source sets it from its connector'),
      evidence_grade: z.enum(['strong', 'medium', 'weak']).optional(),
      confidence: z.number().optional(),
    },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'okr:write')) {
      return { content: [{ type: 'text', text: 'forbidden: okr:write required (deciding the Evidence Contract is an Authority act)' }], isError: true };
    }
    if (!api) return { content: [{ type: 'text', text: 'set_metric_evidence requires the API path (SEDEON_API_URL)' }], isError: true };
    try {
      const { metric_id, ...rest } = input;
      const out = await api<unknown>('POST', `/api/metrics/${encodeURIComponent(metric_id)}/evidence`, rest);
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    } catch (e) { return { content: [{ type: 'text', text: `set_metric_evidence failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.accept_retrospective_request', {
    description: 'Accept a request to open a retrospective — this opens the Objective Review (the outcome is computed by the system, not by you). Read the request first with planning.list_retrospective_requests. Authority act — requires okr:write, API path only.',
    inputSchema: { request_id: z.string().min(1).describe('from planning.list_retrospective_requests') },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'okr:write')) {
      return { content: [{ type: 'text', text: 'forbidden: okr:write required (deciding to open a retrospective is an Authority act)' }], isError: true };
    }
    if (!api) return { content: [{ type: 'text', text: 'accept_retrospective_request requires the API path (SEDEON_API_URL)' }], isError: true };
    try {
      const out = await api<unknown>('POST', `/api/planning/review-requests/${encodeURIComponent(input.request_id)}/accept`, {});
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    } catch (e) { return { content: [{ type: 'text', text: `accept_retrospective_request failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('planning.reject_retrospective_request', {
    description: 'Decline a request to open a retrospective, with a reason the requester reads. Declining is a decision, not silence — a request left pending keeps ageing in the organisation attention queue. Authority act — requires okr:write, API path only.',
    inputSchema: {
      request_id: z.string().min(1),
      reason: z.string().min(1).describe('why not now — the requester reads this verbatim'),
    },
  }, async (input) => {
    if (!hasGovCap(auth.caps, 'okr:write')) {
      return { content: [{ type: 'text', text: 'forbidden: okr:write required (deciding to open a retrospective is an Authority act)' }], isError: true };
    }
    if (!api) return { content: [{ type: 'text', text: 'reject_retrospective_request requires the API path (SEDEON_API_URL)' }], isError: true };
    try {
      const out = await api<unknown>('POST', `/api/planning/review-requests/${encodeURIComponent(input.request_id)}/reject`, { reason: input.reason });
      return { content: [{ type: 'text', text: JSON.stringify(out) }] };
    } catch (e) { return { content: [{ type: 'text', text: `reject_retrospective_request failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('org.resource_writes', {
    description: 'Read what this organisation\'s residents have written to outside resources through sedeon (e.g. a Drive document appended to): who, which resource, how (create/append/update), with which tool, when — newest first. Pass resource_id to ask about one resource. ★The record is asymmetric: an entry means the organisation produced (part of) that resource, so it is not independent outside evidence; NO entry does not mean the resource is external — it means only that no write through sedeon was recorded. Read-only, scoped to your organisation. '
      + 'Newest first (ties broken by id). The response says how many writes match (window.total) and how many were not shown — when cut, a resource missing from the page may still have been written: '
      + 'pass resource_id to ask about one resource, or pass next_before back as before for older writes.',
    inputSchema: {
      resource_id: z.string().optional().describe('one resource, exactly as the adapter tool gave it (e.g. google:document:…)'),
      agent_id: z.string().optional().describe('only this resident'),
      limit: z.number().int().optional().describe('default 50, max 500 — the value applied is reported in window.limit'),
      before: z.string().optional().describe('next_before from the previous page — older writes'),
    },
  }, async (input) => {
    if (!['memory:read', 'admin:read'].some(c => hasCap(auth.caps, c))) {
      return { content: [{ type: 'text', text: 'forbidden: memory:read capability required' }], isError: true };
    }
    try {
      if (api) {
        const q = new URLSearchParams();
        if (input.resource_id) q.set('resource_id', input.resource_id);
        if (input.agent_id) q.set('agent_id', input.agent_id);
        if (input.limit) q.set('limit', String(input.limit));
        if (input.before) q.set('before', input.before);
        const qs = q.toString() ? `?${q.toString()}` : '';
        return { content: [{ type: 'text', text: JSON.stringify(await api<unknown>('GET', `/api/resource-writes${qs}`)) }] };
      }
      const { listOrgResourceWritesWindow, resourceWritesResponse } = await import('./resource-writes.ts');
      const w = await listOrgResourceWritesWindow(sql!, {
        org_id: auth.org_id ?? auth.user_id,
        ...(input.resource_id ? { resource_id: input.resource_id } : {}),
        ...(input.agent_id ? { agent_id: input.agent_id } : {}),
        ...(input.limit ? { limit: Number(input.limit) } : {}),
        ...(input.before ? { before: input.before } : {}),
      });
      return { content: [{ type: 'text', text: JSON.stringify(resourceWritesResponse(w, { ...(input.resource_id ? { resource_id: input.resource_id } : {}) })) }] };
    } catch (e) { return { content: [{ type: 'text', text: `resource_writes failed: ${(e as Error).message}` }], isError: true }; }
  });

  server.registerTool('audit.query', {
    description: 'Read-only query over audit_log, scoped to your organization. Newest first by default (order "asc" for oldest first); rows with the same timestamp are ordered by id. '
      + 'Default 50 rows, max 500. Filters: actor (default: yourself), target_id, target_kind, op, since (inclusive), until (exclusive). '
      + 'The response reports how many rows match (total, window) and how many were not shown; pass next_cursor back as cursor for the next page. '
      + 'Useful for self-diagnostic ("what did I do today?") or debugging. Requires admin:read.',
    inputSchema: {
      actor: z.string().optional().describe('filter actor (default: yourself)'),
      target_id: z.string().optional(),
      target_kind: z.string().optional(),
      op: z.string().optional(),
      since: z.number().int().optional().describe('epoch ms, inclusive'),
      until: z.number().int().optional().describe('epoch ms, exclusive'),
      order: z.enum(['desc', 'asc']).optional().describe('default desc = newest first'),
      cursor: z.string().optional().describe('next_cursor from the previous page (same filters)'),
      limit: z.number().int().optional().describe('default 50, max 500 — the value applied is reported in window.limit'),
    },
  }, async (input) => {
    if (!hasCap(auth.caps, 'admin:read')) {
      return { content: [{ type: 'text', text: 'forbidden: admin:read capability required' }], isError: true };
    }
    try {
      if (api) {
        const params = new URLSearchParams();
        if (input.limit !== undefined) params.set('limit', String(input.limit));
        params.set('actor', input.actor ?? auth.agent_id);
        if (input.op) params.set('op', input.op);
        if (input.since !== undefined) params.set('since', String(input.since));
        if (input.until !== undefined) params.set('until', String(input.until));
        if (input.target_id) params.set('target_id', input.target_id);
        if (input.target_kind) params.set('target_kind', input.target_kind);
        if (input.order) params.set('order', input.order);
        if (input.cursor) params.set('cursor', input.cursor);
        const out = await api<Record<string, unknown>>('GET', `/api/audit?${params}`);
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
      }
      const w = await queryAuditWindow(sql!, {
        actor: input.actor ?? auth.agent_id,
        ...(input.target_id ? { target_id: input.target_id } : {}),
        ...(input.target_kind ? { target_kind: input.target_kind as AuditTargetKind } : {}),
        ...(input.op ? { op: input.op as AuditOp } : {}),
        ...(input.since !== undefined ? { since: input.since } : {}),
        ...(input.until !== undefined ? { until: input.until } : {}),
        order: input.order ?? 'desc',
        ...(input.cursor ? { cursor: input.cursor } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(auth.org_id ? { org_id: auth.org_id } : {}),
      });
      return { content: [{ type: 'text', text: JSON.stringify(auditResponse(w), null, 2) }] };
    } catch (e) { return { content: [{ type: 'text', text: `audit.query failed: ${(e as Error).message}` }], isError: true }; }
  });

  // The core does not know what an adapter tool does — it passes up the name, schema and handler as they are and leaves only a read record through the acquired report.
  // Do not register tools of an adapter without a credential — each resident runs its own MCP process, so the tool list may differ per resident.
  if (sql) {
    const { collectAdapterTools, invokeAdapterTool } = await import('./adapter-tools.ts');
    const toolCtx = { ...(auth.org_id ? { org_id: auth.org_id } : {}), agent_id: auth.agent_id };
    const { tools: adapterTools, failed } = await collectAdapterTools(toolCtx, sql);
    for (const f of failed) console.error(`[adapter-tools] ${f.provider}: ${f.error}`);
    for (const t of adapterTools) {
      // One tool whose name is taken does not stop the rest — it is named and skipped.
      try {
        server.registerTool(t.name, { description: t.description, inputSchema: t.inputSchema as z.ZodRawShape }, async (input) => {
          const r = await invokeAdapterTool(sql, t, input as Record<string, unknown>, toolCtx, now());
          return { content: [{ type: 'text' as const, text: r.content }], ...(r.isError ? { isError: true } : {}) };
        });
      } catch (e) { console.error(`[adapter-tools] ${t.name}: not offered — ${(e as Error).message}`); continue; }
      if (carriesProductRule(t.description)) ruleTools.add(t.name);
    }
    console.error(adapterTools.length
      ? `[adapter-tools] ${adapterTools.length} tool(s): ${adapterTools.map((t) => t.name).join(', ')}`
      : '[adapter-tools] none — this resident has no adapter credentials, or the provider is not registered');
  } else if (api) {
    // In api mode both listing and calling are left to the server — credentials stay only on the server.
    // The schema round-trips zod → JSON Schema → zod (the SDK accepts only zod) — the constraints lost are hints only, and the adapter handler does the validation.
    try {
      const { jsonSchemaToZodShape } = await import('./adapter-tools.ts');
      const listed = await api<{
        tools: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>;
        failed: Array<{ provider: string; error: string }>;
      }>('GET', '/api/adapter-tools');
      for (const f of listed.failed ?? []) console.error(`[adapter-tools] ${f.provider}: ${f.error}`);
      for (const t of listed.tools ?? []) {
        try {
          server.registerTool(t.name, {
            description: t.description,
            inputSchema: jsonSchemaToZodShape(t.input_schema) as z.ZodRawShape,
          }, async (input) => {
            const r = await api<{ content: string; is_error?: boolean }>(
              'POST', `/api/adapter-tools/${encodeURIComponent(t.name)}`, input as Record<string, unknown>);
            return { content: [{ type: 'text' as const, text: r.content }], ...(r.is_error ? { isError: true } : {}) };
          });
        } catch (e) { console.error(`[adapter-tools] ${t.name}: not offered — ${(e as Error).message}`); continue; }
        if (carriesProductRule(t.description)) ruleTools.add(t.name);
      }
      console.error((listed.tools ?? []).length
        ? `[adapter-tools] ${listed.tools.length} tool(s) via API: ${listed.tools.map((t) => t.name).join(', ')}`
        : '[adapter-tools] none — the server has no adapter tools for this resident');
    } catch (e) {
      // If the list cannot be fetched, say so — so 'there is no tool' and 'the server cannot give it' can be told apart.
      console.error(`[adapter-tools] could not get the list from the API: ${(e as Error).message}`);
    }
  }

  return server;
}

export async function runMcpStdio(opts: McpServerOpts = {}): Promise<void> {
  const server = await buildMcpServer({ events: process.env['SEDEON_EVENT_FEED'] === 'off' ? 'off' : 'stream', ...opts });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
