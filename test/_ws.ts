import { WS_PROTOCOL, WS_BEARER_PREFIX } from '../src/ws-auth.ts';

/** How a browser authenticates a WebSocket: the plain subprotocol plus the token as a second one (src/ws-auth.ts). */
export const wsProtocols = (token: string): string[] => [WS_PROTOCOL, `${WS_BEARER_PREFIX}${token}`];
