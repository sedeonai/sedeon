const KEY = 'sedeon.api.token';

export function getAuthToken(): string | null {
  return localStorage.getItem(KEY);
}
export function setAuthToken(token: string): void {
  localStorage.setItem(KEY, token);
}
export function clearAuthToken(): void {
  localStorage.removeItem(KEY);
}

/** Does not verify the signature — display only; the server verifies again on every request. */
export function decodeTokenSub(token: string | null): string | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(atob(parts[1]!.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.sub === 'string' ? payload.sub : null;
  } catch { return null; }
}

export function decodeTokenOrg(token: string | null): string | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(atob(parts[1]!.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.org === 'string' ? payload.org : null;
  } catch { return null; }
}

export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const token = getAuthToken();
  const headers = new Headers(init.headers);
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return fetch(input, { ...init, headers });
}

export interface ApiJsonOpts {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
}
/** Carries the status code separately — the screen must tell a 403 (no permission) from an empty list. */
export class ApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}
export async function apiJson<T>(path: string, opts: ApiJsonOpts = {}): Promise<T> {
  const method = opts.method ?? 'GET';
  const headers = new Headers();
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(opts.body);
  }
  const res = await apiFetch(path, { method, headers, body });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let msg: string;
    try { msg = (JSON.parse(text) as { error?: string }).error ?? text; } catch { msg = text || `HTTP ${res.status}`; }
    throw new ApiError(msg || `HTTP ${res.status}`, res.status);
  }
  return res.json() as Promise<T>;
}
