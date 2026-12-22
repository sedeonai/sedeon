// access.ts is the vendor-neutral core and does not import adapters — boot registration that knows vendors lives in this file so the dependency does not invert.
import type { DB } from './db.ts';
import { listAccessProviders } from './access.ts';

const BUILTINS: Array<{
  provider: string;
  register: (sql: DB) => Promise<void>;
}> = [
  {
    provider: 'google',
    async register(sql: DB): Promise<void> {
      const gd = await import('./adapters/google-drive.ts');
      await gd.registerGoogleDriveAccessProvider();
      // The adapter default (passes an email-shaped subject through as is) bypasses identity_bindings governance, so it is replaced with a binding lookup.
      const { makeBindingIdentityMap } = await import('./principals.ts');
      gd.setGoogleDriveIdentityMap(makeBindingIdentityMap(sql, 'google'));
      const { credentialsEnabled } = await import('./agent-credentials.ts');
      if (credentialsEnabled()) {
        gd.setGoogleDriveCredentialProvider(gd.makeGoogleDriveDbCredentialProvider(sql));
        gd.setGoogleDriveSAKeyProvider(gd.makeGoogleDriveDbSAKeyProvider(sql));
      }
    },
  },
];

function credentialBackendLabel(): string {
  return process.env['SEDEON_KEK']?.trim() ? 'db envelope (SEDEON_KEK)' : 'env (development fallback — does not separate tenants)';
}

export interface AccessBootstrapResult {
  enabled: boolean;
  registered: string[];
  failed: Array<{ provider: string; error: string }>;
  /** reason is the load refusal reason (REFUSAL_REASONS); any other failure is 'error'. */
  packages: { loaded: string[]; failed: Array<{ provider: string; reason: string; error: string }> };
}

export async function registerBuiltinAccessProviders(sql: DB, role: string = 'boot', opts: { packages?: boolean } = {}): Promise<AccessBootstrapResult> {
  const enabled = process.env['SEDEON_ACCESS_PROVIDER'] === 'on';
  const out: AccessBootstrapResult = { enabled, registered: [], failed: [], packages: { loaded: [], failed: [] } };
  if (enabled) {
    for (const b of BUILTINS) {
      try {
        await b.register(sql);
        out.registered.push(b.provider);
      } catch (e) {
        out.failed.push({ provider: b.provider, error: (e as Error).message });
      }
    }
    for (const f of out.failed) {
      console.error(`[access] failed to register provider '${f.provider}': ${f.error}`);
    }
  }
  // Third-party adapters are loaded regardless of the gate (the switch is adapter_packages.enabled) — every boot point calls this function, so it must live here to be skipped on no path.
  // Loaded after the built-ins — the verdict checks names against the built-ins already loaded. With packages: false, registerExtensions loads the packages separately after sealing.
  if (opts.packages !== false) {
    try {
      const { loadEnabledAdapterPackages } = await import('./adapter-loader.ts');
      out.packages = await loadEnabledAdapterPackages(sql, role);
    } catch (e) { out.packages.failed.push({ provider: '*', reason: 'error', error: (e as Error).message }); }
    for (const f of out.packages.failed) console.error(`[adapters] could not load package '${f.provider}' (${f.reason}): ${f.error}`);
    if (out.packages.loaded.length) console.error(`[adapters] packages: ${out.packages.loaded.join(', ')}`);
  }
  if (!enabled) return out;

  if (listAccessProviders().length === 0) {
    console.error('[access] SEDEON_ACCESS_PROVIDER=on but no provider is registered — '
      + 'ACL checks fall back to manual grants (agent_resource_grants) instead of live observation. '
      + 'Do not treat the absence of exposure as a boundary.');
  } else {
    console.error(`[access] providers: ${listAccessProviders().join(', ')} · credentials: ${credentialBackendLabel()}`);
  }
  return out;
}
