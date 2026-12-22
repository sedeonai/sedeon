// The address a request came from. Behind the HTTPS proxy every request arrives from the proxy, so the client's own address is the
// one the proxy forwards in X-Forwarded-For — believed only when the request really comes from the proxy (SEDEON_TRUSTED_PROXY, a name
// or an address). Anyone else can write that header, so from anyone else it is ignored.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const plain = (ip: string): string => ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');

export interface ClientAddress {
  (peer: string | null, forwardedFor: string | null): Promise<string | null>;
  /** The proxy's current addresses — empty while the name does not resolve (no proxy running). */
  proxyAddresses(): Promise<string[]>;
}

/** proxy unset: always the peer. A name is looked up again after ttlMs, so a restarted proxy with a new address is followed. */
export function makeClientAddress(proxy: string | undefined, o: { ttlMs?: number; resolve?: (name: string) => Promise<string[]> } = {}): ClientAddress {
  const ttlMs = o.ttlMs ?? 30_000;
  const resolve = o.resolve ?? (async (name: string) => (await lookup(name, { all: true })).map((r) => r.address));
  let cache: { at: number; ips: Set<string> } | null = null;
  const addresses = async (): Promise<Set<string>> => {
    if (!proxy) return new Set();
    if (isIP(proxy)) return new Set([plain(proxy)]);
    if (cache && Date.now() - cache.at < ttlMs) return cache.ips;
    let ips = new Set<string>();
    try { ips = new Set((await resolve(proxy)).map(plain)); } catch { /* no proxy of that name — trust nobody */ }
    cache = { at: Date.now(), ips };
    return ips;
  };
  // An IPv4 client is written one way, whether it came straight or through the proxy — the registration limit counts per address.
  const fn = (async (peer, forwardedFor) => {
    if (!peer) return null;
    const direct = plain(peer);
    if (!forwardedFor || !proxy) return direct;
    if (!(await addresses()).has(direct)) return direct;
    // The proxy writes the client's address last; take that one.
    const last = forwardedFor.split(',').map((s) => s.trim()).filter(Boolean).pop();
    return last && isIP(plain(last)) ? plain(last) : direct;
  }) as ClientAddress;
  fn.proxyAddresses = async () => [...(await addresses())];
  return fn;
}
