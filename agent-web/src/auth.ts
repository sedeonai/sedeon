// The token's caps decide what the API allows, and from/actor is always stamped by the server from the token's sub (blocking impersonation).

const KEY = 'sedeon.agent.token';

export function getToken(): string | null {
  return localStorage.getItem(KEY);
}
export function setToken(token: string): void {
  localStorage.setItem(KEY, token);
}
export function clearToken(): void {
  localStorage.removeItem(KEY);
}

export interface TokenClaims {
  sub?: string;
  caps?: string[];
  iss?: string;
  iat?: number;
  exp?: number;
  jti?: string;
}

/** Decode the JWT payload without verifying — display only. */
export function decodeTokenClaims(token: string | null): TokenClaims | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(atob(parts[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as TokenClaims;
  } catch { return null; }
}

export function decodeTokenSub(token: string | null): string | null {
  return decodeTokenClaims(token)?.sub ?? null;
}

export interface ApiJsonOpts {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  // Takes objects only — serialization happens here, so passing a JSON.stringify'd string encodes twice.
  body?: object;
}
export async function apiJson<T>(path: string, opts: ApiJsonOpts = {}): Promise<T> {
  const token = getToken();
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, { method: opts.method ?? 'GET', headers, body });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let msg: string;
    try { msg = (JSON.parse(text) as { error?: string }).error ?? text; } catch { msg = text || `HTTP ${res.status}`; }
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return res.json() as Promise<T>;
}

export async function apiUpload<T>(path: string, file: File): Promise<T> {
  const token = getToken();
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const fd = new FormData();
  fd.append('file', file);
  const res = await fetch(path, { method: 'POST', headers, body: fd });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let msg: string; try { msg = (JSON.parse(text) as { error?: string }).error ?? text; } catch { msg = text || `HTTP ${res.status}`; }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

export async function apiDownload(path: string, filename: string): Promise<void> {
  const token = getToken();
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const res = await fetch(path, { headers });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let msg: string; try { msg = (JSON.parse(text) as { error?: string }).error ?? text; } catch { msg = text || `HTTP ${res.status}`; }
    throw new Error(msg);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click();
  a.remove(); URL.revokeObjectURL(url);
}

export interface Me { sub: string; caps: string[]; org?: string | null }

/** The axis is a property of the route, not of the capability name — the same okr:write appears on both axes. Each screen picks the axis of the route it calls. */

/** Operations axis — admin:* passes (the server's anyCap). */
export function capOf(me: Me, ...needed: string[]): boolean {
  if (me.caps.includes('admin:*')) return true;
  return needed.some(c => me.caps.includes(c));
}

/** Authority axis — strict membership, so admin:* does not pass (the server's hasGovCap/anyGovCap). Using capOf here shows a button while the API answers 403. */
export function govCapOf(me: Me, ...needed: string[]): boolean {
  return needed.some(c => me.caps.includes(c));
}

export function fetchMe(): Promise<Me> {
  return apiJson<Me>('/api/me');
}
