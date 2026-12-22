// The MCP entrance over HTTP (Streamable HTTP, POST /api/mcp) — one entrance in the server for every client.
// Every request carries its own token and is verified on its own, exactly as the REST entrance does; a session only remembers the
// conversation (the negotiated protocol, where its events stand) and is bound to the subject and organization that opened it.
// Tools run inside the server and call REST without the network, with the token of the request that carried the call.
import { randomUUID } from 'node:crypto';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { buildMcpServer, withRequestAuth } from './mcp-server.ts';
import { issuedAtMs, type CapabilityClaims } from './auth.ts';
import { now } from './db.ts';

/** Scopes this entrance names in its challenge — `sedeon` is the whole of what the subject may do; `offline_access` asks for a refresh token. */
export const MCP_SCOPES = ['sedeon', 'offline_access'] as const;
/** A token with less life left than this is refused here, so that a long wait (events.wait) ends before the token does. */
export const MIN_TOKEN_LIFE_SEC = 60;

export type McpVerify = (token: string, detail: Record<string, unknown>) =>
  Promise<{ ok: true; claims: CapabilityClaims } | { ok: false; reason: string }>;

export interface McpHttpOpts {
  /** Verifies a bearer token as the REST entrance does (signature, expiry, revocation, cutoff, suspension, mask, org claim). */
  verify: McpVerify;
  /** Calls into the same server without the network. */
  fetch: (req: Request) => Promise<Response>;
  /** The address clients use — the resource metadata URL and the one allowed Origin are made from it. */
  publicUrl: () => string;
  /** Turns off the HTTP server's idle timeout for this request — a tool call may wait for minutes without sending a byte. */
  keepOpen?: (req: Request) => void;
  events?: 'stream' | 'off';
  /** Sessions one subject may hold at once (default 3) — each holds an event stream, and a subject has at most five. The least recently used one is closed to make room. */
  sessionsPerSubject?: number;
  /** Sessions on this server at once (default 1000) — past it a new session is refused rather than closing someone else's. */
  maxSessions?: number;
  /** A session with no request for this long is closed (default 24 h). */
  idleMs?: number;
  /** A token with less life than this is refused as expired (default 60 s) — the client refreshes before a long call instead of during it. */
  minTokenLifeSec?: number;
  /** events.wait ends this long before its request's token expires (default 30 s). */
  waitMarginMs?: number;
}

interface Session {
  id: string | null;
  sub: string;
  org: string | undefined;
  transport: WebStandardStreamableHTTPServerTransport;
  server: McpServer | null;
  latest: { token: string; issuedMs: number };
  lastSeen: number;
  listeners: Array<() => void>;
  closed: boolean;
}

export interface McpHttp {
  handle(req: Request): Promise<Response>;
  /** Closes every session (server shutdown). */
  close(): Promise<void>;
  sessionCount(): number;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const rpcError = (status: number, code: number, message: string, headers: Record<string, string> = {}): Response =>
  json(status, { jsonrpc: '2.0', error: { code, message }, id: null }, headers);

export function createMcpHttp(opts: McpHttpOpts): McpHttp {
  const sessions = new Map<string, Session>();
  const perSubject = Math.max(1, opts.sessionsPerSubject ?? 3);
  const maxSessions = Math.max(1, opts.maxSessions ?? 1000);
  const idleMs = opts.idleMs ?? 86_400_000;
  const minLifeSec = opts.minTokenLifeSec ?? MIN_TOKEN_LIFE_SEC;
  const base = (): string => opts.publicUrl().replace(/\/$/, '');

  const unauthorized = (error: 'invalid_token' | null, description: string): Response => {
    const params = [`resource_metadata="${base()}/.well-known/oauth-protected-resource/api/mcp"`, `scope="${MCP_SCOPES.join(' ')}"`,
      // A request without credentials gets no error code (RFC 6750 section 3.1). A header value carries ASCII only — anything else would fail the whole response.
      ...(error ? [`error="${error}"`, `error_description="${description.replace(/["\\]/g, "'").replace(/[^\x20-\x7e]/g, '-')}"`] : [])];
    return json(401, { error: description }, { 'WWW-Authenticate': `Bearer ${params.join(', ')}` });
  };

  const closeSession = async (s: Session): Promise<void> => {
    if (s.closed) return;
    s.closed = true;
    if (s.id) sessions.delete(s.id);
    try { await s.server?.close(); } catch { /* already closed */ }
  };

  // Initializes still being built, by subject — counted with the open sessions, so concurrent ones cannot pass the limits together.
  const starting = new Map<string, number>();
  let startingTotal = 0;

  const leastRecentlyUsed = (pick: (s: Session) => boolean): Session | null => {
    let lru: Session | null = null;
    for (const s of sessions.values()) if (pick(s) && (!lru || s.lastSeen < lru.lastSeen)) lru = s;
    return lru;
  };

  // A newer token replaces the session's latest — the event feed reattaches with it after an expiry.
  const noteToken = (s: Session, token: string, claims: CapabilityClaims): void => {
    const issuedMs = issuedAtMs(claims);
    if (token === s.latest.token || issuedMs < s.latest.issuedMs) return;
    s.latest = { token, issuedMs };
    for (const l of s.listeners) { try { l(); } catch { /* a listener must not break the request */ } }
  };

  const sweep = setInterval(() => {
    const cutoff = now() - idleMs;
    for (const s of [...sessions.values()]) if (s.lastSeen < cutoff) void closeSession(s);
  }, Math.min(Math.max(idleMs / 4, 1_000), 300_000));
  (sweep as unknown as { unref?: () => void }).unref?.();

  const allowedOrigin = (): string => new URL(base()).origin;

  async function handle(req: Request): Promise<Response> {
    // DNS rebinding: a browser page must not reach this entrance from another origin (MCP spec MUST). Clients outside a browser send no Origin.
    const origin = req.headers.get('origin');
    if (origin !== null && origin !== allowedOrigin()) {
      return rpcError(403, -32000, `origin ${origin} is not allowed — this entrance accepts browser requests from ${allowedOrigin()} only`);
    }
    // No stand-alone stream: events reach the model in tool results (events.wait and the line at the end of other results), so the server never speaks first.
    if (req.method !== 'POST' && req.method !== 'DELETE') return new Response(null, { status: 405, headers: { Allow: 'POST, DELETE' } });

    const authz = req.headers.get('authorization');
    if (!authz?.startsWith('Bearer ')) return unauthorized(null, 'token required');
    const token = authz.slice('Bearer '.length).trim();
    const v = await opts.verify(token, { method: req.method, path: '/api/mcp' });
    if (!v.ok) return unauthorized('invalid_token', `token rejected: ${v.reason}`);
    const claims = v.claims;
    const lifeSec = claims.exp - now() / 1000;
    if (lifeSec < minLifeSec) return unauthorized('invalid_token', `token expires within ${minLifeSec} s; refresh it before calling`);
    const caps = [...claims.caps];
    const authInfo: AuthInfo = {
      token, clientId: claims.sub, scopes: [MCP_SCOPES[0]], expiresAt: claims.exp,
      extra: { sub: claims.sub, org: claims.org ?? null, caps },
    };
    const reqAuth = { token, caps, expiresAt: claims.exp };

    const sid = req.headers.get('mcp-session-id');
    if (sid !== null) {
      const s = sessions.get(sid);
      // Another subject's token on this session is treated as an unknown session — the id is not a credential, and its existence does not leak.
      if (!s || s.closed || s.sub !== claims.sub || s.org !== claims.org) return rpcError(404, -32001, 'session not found — start a new session with initialize');
      noteToken(s, token, claims);
      s.lastSeen = now();
      opts.keepOpen?.(req);
      return withRequestAuth(reqAuth, () => s.transport.handleRequest(req, { authInfo }));
    }

    if (req.method !== 'POST') return rpcError(400, -32000, 'Mcp-Session-Id header required');
    let body: unknown;
    try { body = await req.json(); } catch { return rpcError(400, -32700, 'parse error — the body must be a JSON-RPC message'); }
    const initializes = Array.isArray(body) ? body.some((m) => isInitializeRequest(m)) : isInitializeRequest(body);
    if (!initializes) return rpcError(400, -32000, 'no session — the first request must be initialize, sent without Mcp-Session-Id');

    // Make room for this subject first (its own least recently used session) — another subject's session is never closed for it.
    // Everything up to taking the slot runs without an await: a check and the slot it allows are one step.
    let own = starting.get(claims.sub) ?? 0;
    for (const s of sessions.values()) if (s.sub === claims.sub) own++;
    let evicted: Promise<void> | null = null;
    if (own >= perSubject) {
      const lru = leastRecentlyUsed((s) => s.sub === claims.sub);
      if (!lru) return rpcError(503, -32000, `this subject is already starting ${perSubject} MCP sessions — try again when they are open`);
      evicted = closeSession(lru);   // it leaves the session table at once; closing its server finishes below
    }
    if (sessions.size + startingTotal >= maxSessions) {
      if (evicted) await evicted;
      return rpcError(503, -32000, `too many MCP sessions on this server (at most ${maxSessions}) — try again later`);
    }
    starting.set(claims.sub, (starting.get(claims.sub) ?? 0) + 1);
    startingTotal++;
    try {
      if (evicted) await evicted;
      return await startSession(req, claims, token, authInfo, reqAuth, body);
    } finally {
      const n = (starting.get(claims.sub) ?? 1) - 1;
      if (n > 0) starting.set(claims.sub, n); else starting.delete(claims.sub);
      startingTotal--;
    }
  }

  async function startSession(
    req: Request, claims: CapabilityClaims, token: string, authInfo: AuthInfo, reqAuth: { token: string; caps: string[]; expiresAt: number }, body: unknown,
  ): Promise<Response> {
    const s: Session = {
      id: null, sub: claims.sub, org: claims.org, server: null, transport: null as unknown as WebStandardStreamableHTTPServerTransport,
      latest: { token, issuedMs: issuedAtMs(claims) }, lastSeen: now(), listeners: [], closed: false,
    };
    s.transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => { s.id = id; sessions.set(id, s); },
      // DELETE: the transport closes itself right after this, which stops the session's event feed.
      onsessionclosed: () => { s.closed = true; if (s.id) sessions.delete(s.id); },
    });
    // Building the session reads what this subject's token may see (resident packs, adapter tools) — it is part of handling this initialize, so it runs with its token.
    s.server = await withRequestAuth(reqAuth, () => buildMcpServer({
      http: {
        sub: claims.sub, ...(claims.org ? { org: claims.org } : {}),
        fetch: opts.fetch, latestToken: () => (s.closed ? null : s.latest.token),
        onNewerToken: (l) => { s.listeners.push(l); },
        ...(opts.waitMarginMs !== undefined ? { waitMarginMs: opts.waitMarginMs } : {}),
      },
      events: opts.events ?? 'stream',
    }));
    await s.server.connect(s.transport);
    opts.keepOpen?.(req);
    const res = await withRequestAuth(reqAuth, () => s.transport.handleRequest(req, { authInfo, parsedBody: body }));
    // An initialize the transport refused leaves no session behind.
    if (s.id === null) await closeSession(s);
    return res;
  }

  return {
    handle,
    async close() {
      clearInterval(sweep);
      await Promise.allSettled([...sessions.values()].map((s) => closeSession(s)));
    },
    sessionCount: () => sessions.size,
  };
}
