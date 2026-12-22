import { assertUnsealed } from '../seal.ts';
import { registerSecretResolver, type SecretResolver } from '../llm-provider.ts';

type HttpInit = { method?: string; headers: Record<string, string>; body?: string };
type HttpResponse = { ok: boolean; status: number; json(): Promise<unknown> };
type HttpFetch = (url: string, init: HttpInit) => Promise<HttpResponse>;
let _http: HttpFetch | null = null;
export function setInfisicalHttp(fn: HttpFetch | null): void { assertUnsealed('setInfisicalHttp'); _http = fn; _token = null; }
function http(): HttpFetch { return _http ?? ((url, init) => fetch(url, init) as unknown as ReturnType<HttpFetch>); }

interface InfisicalConfig { url: string; clientId: string; clientSecret: string; projectId: string }

function envConfig(): InfisicalConfig | null {
  const clientId = process.env['INFISICAL_CLIENT_ID'];
  const clientSecret = process.env['INFISICAL_CLIENT_SECRET'];
  const projectId = process.env['INFISICAL_PROJECT_ID'];
  if (!clientId || !clientSecret || !projectId) return null;
  return { url: process.env['INFISICAL_URL'] ?? 'http://localhost:8880', clientId, clientSecret, projectId };
}

let _token: { value: string; expiresAt: number } | null = null;
async function login(cfg: InfisicalConfig): Promise<string> {
  if (_token && Date.now() < _token.expiresAt) return _token.value;
  const r = await http()(`${cfg.url}/api/v1/auth/universal-auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: cfg.clientId, clientSecret: cfg.clientSecret }),
  });
  if (!r.ok) throw new Error(`infisical login failed: ${r.status}`);
  const body = (await r.json()) as { accessToken: string; expiresIn?: number };
  _token = { value: body.accessToken, expiresAt: Date.now() + Math.max(60, (body.expiresIn ?? 300) - 60) * 1000 };
  return body.accessToken;
}

/** ref has the form <env>/<path...>/<NAME> — a malformed one is treated as null (no key). */
export function parseInfisicalRef(ref: string): { environment: string; secretPath: string; name: string } | null {
  const parts = ref.replace(/^\//, '').split('/').filter(Boolean);
  if (parts.length < 2) return null;
  return { environment: parts[0]!, secretPath: '/' + parts.slice(1, -1).join('/'), name: parts[parts.length - 1]! };
}

export function makeInfisicalResolver(cfg: InfisicalConfig): SecretResolver {
  return {
    scheme: 'infisical',
    async resolve(ref) {
      const p = parseInfisicalRef(ref);
      if (!p) return null;
      const token = await login(cfg);
      const q = new URLSearchParams({ workspaceId: cfg.projectId, environment: p.environment, secretPath: p.secretPath });
      const r = await http()(`${cfg.url}/api/v3/secrets/raw/${encodeURIComponent(p.name)}?${q}`, {
        method: 'GET', headers: { Authorization: `Bearer ${token}` },
      });
      if (!r.ok) return null;   // not found / no permission = no key (distinct from an unregistered scheme, which is a configuration error)
      const body = (await r.json()) as { secret?: { secretValue?: string } };
      return body.secret?.secretValue ?? null;
    },
  };
}

/** Called only from the supervisor — only the supervisor knows the vault access pass, and children and containers receive only the resolved values. */
export function registerInfisicalFromEnv(): boolean {
  const cfg = envConfig();
  if (!cfg) return false;
  registerSecretResolver(makeInfisicalResolver(cfg));
  return true;
}
