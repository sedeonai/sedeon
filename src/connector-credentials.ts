import type { DB } from './db.ts';
import { credentialsEnabled, resolveCredential } from './agent-credentials.ts';
import { loadKek } from './orgkeys.ts';
import { platformOrg } from './platform-org.ts';
import { cliCommand } from './cli-hint.ts';

/** The built-in metric connectors and the server-wide variable each one can fall back to. */
export const CONNECTOR_ENV_TOKENS = { github: 'GITHUB_TOKEN', linear: 'LINEAR_API_KEY', sentry: 'SENTRY_AUTH_TOKEN' } as const;
export type BuiltinConnector = keyof typeof CONNECTOR_ENV_TOKENS;

export interface TokenProvider { getToken(org_id: string, adapter: string): Promise<string | null> }

const warned = new Set<string>();
function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.error(message);
}
export function resetConnectorCredentialWarnings(): void { warned.clear(); }

/**
 * An organization's own credential comes first. The server-wide variable serves only the platform organization:
 * on a server with several organizations it would let one read another's private data and act with the same token.
 */
export function makeConnectorCredentialProvider(
  sql: DB, adapter: BuiltinConnector, opts: { env?: NodeJS.ProcessEnv; kek?: Buffer | null } = {},
): TokenProvider {
  const env = opts.env ?? process.env;
  const fix = (org: string): string =>
    cliCommand(`credential put --org ${org || '<id>'} --adapter ${adapter} --kind raw_token --expires-days 90`, { token: true, stdin: 'token.txt' });
  return {
    async getToken(org_id, asked): Promise<string | null> {
      if (asked !== adapter) return null;
      if (org_id && credentialsEnabled(env)) {
        const { cred, miss } = await resolveCredential(sql, { org_id, adapter }, opts.kek ?? loadKek(env));
        if (cred) {
          if (cred.kind === 'raw_token') return cred.secret;
          warnOnce(`${adapter}|${org_id}|kind`, `[connectors] ${adapter}: the credential of '${org_id}' is ${cred.kind}, and this connector takes a raw_token — not used. To fix: ${fix(org_id)}`);
          return null;
        }
        // An expired, held or unreadable credential stays refused — the server-wide token must not stand in for it.
        if (miss !== 'none') {
          warnOnce(`${adapter}|${org_id}|${miss}`, `[connectors] ${adapter}: the credential of '${org_id}' cannot be used (${miss}) — no token.`);
          return null;
        }
      }
      const shared = env[CONNECTOR_ENV_TOKENS[adapter]]?.trim();
      if (!shared) return null;
      const p = await platformOrg(sql, env);
      // A call that names no organization is the server's own only when there is no other organization it could belong to.
      const serves = org_id ? org_id === p.id || (!p.pinned && p.orgs === 0) : p.orgs <= 1;
      if (serves) return shared;
      warnOnce(`${adapter}|${org_id}|shared`,
        `[connectors] ${adapter}: organization '${org_id || '-'}' has no credential of its own, and ${CONNECTOR_ENV_TOKENS[adapter]} serves only `
        + `the platform organization (${p.pinned ? p.id : 'SEDEON_PLATFORM_ORG, or the only organization on the server'}). To fix: ${fix(org_id)}`);
      return null;
    },
  };
}

/** Boot wiring for every process that evaluates connectors or runs resolution actions (extension-bootstrap). */
export async function wireConnectorCredentials(sql: DB, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  // With no credential store and no server-wide token there is nothing to hand out, and the closed default stays.
  if (!credentialsEnabled(env) && !Object.values(CONNECTOR_ENV_TOKENS).some(k => env[k]?.trim())) return false;
  const gh = await import('./adapters/github.ts');
  const ln = await import('./adapters/linear.ts');
  const se = await import('./adapters/sentry.ts');
  gh.setCredentialProvider(makeConnectorCredentialProvider(sql, 'github'));
  ln.setLinearCredentialProvider(makeConnectorCredentialProvider(sql, 'linear'));
  se.setSentryCredentialProvider(makeConnectorCredentialProvider(sql, 'sentry'));
  return true;
}
