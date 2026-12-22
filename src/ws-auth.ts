/** A browser cannot put an Authorization header on a WebSocket, and a token in the URL lands in proxy and access logs — so a browser offers the token as a subprotocol next to the plain one, and the server answers with the plain one only. agent-web/src/useOrgWS.ts spells the same two strings. */
export const WS_PROTOCOL = 'sedeon';
export const WS_BEARER_PREFIX = 'sedeon.bearer.';

export type WsTokenSource = { token: string; protocol: string | null } | { error: string; status: number };

export function wsToken(req: Request, url: URL): WsTokenSource {
  if (url.searchParams.has('token')) {
    return { status: 401, error: `token rejected: a token in the URL ends up in proxy and access logs — send it in the Authorization header, or from a browser as the WebSocket subprotocol "${WS_BEARER_PREFIX}<token>" offered together with "${WS_PROTOCOL}"` };
  }
  const offered = (req.headers.get('sec-websocket-protocol') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const bearer = offered.find((p) => p.startsWith(WS_BEARER_PREFIX));
  if (bearer && !offered.includes(WS_PROTOCOL)) {
    return { status: 400, error: `offer the subprotocol "${WS_PROTOCOL}" together with "${WS_BEARER_PREFIX}<token>" — the server answers with "${WS_PROTOCOL}" and never echoes the token` };
  }
  const auth = req.headers.get('authorization');
  const header = auth && /^Bearer\s+\S/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : null;
  const token = header ?? (bearer ? bearer.slice(WS_BEARER_PREFIX.length) : null);
  if (!token) return { status: 401, error: 'token required' };
  return { token, protocol: offered.includes(WS_PROTOCOL) ? WS_PROTOCOL : null };
}
