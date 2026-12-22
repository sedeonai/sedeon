import type { DB } from './db.ts';
import type { AccessBootstrapResult } from './access-bootstrap.ts';

export type HostRole = 'serve' | 'run-jobs' | 'mcp' | 'access-regressions' | 'cli-metric';

export const RUNS_IN: Readonly<Record<HostRole, Readonly<{ connectors: boolean; adapters: boolean }>>> = {
  'serve':              { connectors: true,  adapters: true },
  'run-jobs':           { connectors: true,  adapters: true },
  'cli-metric':         { connectors: true,  adapters: false },
  'mcp':                { connectors: false, adapters: true },    // resident process — it holds the token · DB address · KEK, so do not widen the scope of code running without isolation to connectors
  'access-regressions': { connectors: false, adapters: true },
};

export interface ExtensionBootResult {
  role: HostRole;
  connectors: { loaded: string[]; failed: Array<{ kind: string; reason: string; error: string }> } | null;
  access: AccessBootstrapResult | null;
  sealed: boolean;
}

// Every boot point calls this function (calling separately would miss one) — it does not throw on failure, and leaves the result and stderr only (mcp's stdout is the protocol channel).
// Order is built-ins → seal → packages — sealing is turned on only by the product entry points (tests rewrite the registry in the same process).
export async function registerExtensions(sql: DB, role: HostRole, opts: { seal?: boolean } = {}): Promise<ExtensionBootResult> {
  const plan = RUNS_IN[role];
  const out: ExtensionBootResult = { role, connectors: null, access: null, sealed: false };
  // Built-in connectors are already registered when connectors.ts loads the module — only built-in access observation is turned on here.
  if (plan.adapters) {
    try {
      const { registerBuiltinAccessProviders } = await import('./access-bootstrap.ts');
      out.access = await registerBuiltinAccessProviders(sql, role, { packages: false });
    } catch (e) { console.error('access provider bootstrap:', (e as Error).message); }
  }
  if (plan.connectors) {
    try {
      const { wireConnectorCredentials } = await import('./connector-credentials.ts');
      await wireConnectorCredentials(sql);
    } catch (e) { console.error('connector credentials:', (e as Error).message); }
  }
  if (opts.seal) {
    try { const { sealBuiltins } = await import('./seal.ts'); await sealBuiltins(); out.sealed = true; }
    catch (e) {
      console.error(`[extensions] sealing failed — not loading installed packages: ${(e as Error).message}`);
      return out;
    }
  }
  if (plan.connectors) {
    try {
      const { loadEnabledConnectorPackages } = await import('./connector-loader.ts');
      out.connectors = await loadEnabledConnectorPackages(sql, role);
    } catch (e) { out.connectors = { loaded: [], failed: [{ kind: '*', reason: 'error', error: (e as Error).message }] }; }
    for (const f of out.connectors.failed) console.error(`[connectors] could not load package '${f.kind}' (${f.reason}): ${f.error}`);
  }
  if (plan.adapters && out.access) {
    try {
      const { loadEnabledAdapterPackages } = await import('./adapter-loader.ts');
      out.access.packages = await loadEnabledAdapterPackages(sql, role);
    } catch (e) { out.access.packages.failed.push({ provider: '*', reason: 'error', error: (e as Error).message }); }
    for (const f of out.access.packages.failed) console.error(`[adapters] could not load package '${f.provider}' (${f.reason}): ${f.error}`);
    if (out.access.packages.loaded.length) console.error(`[adapters] packages: ${out.access.packages.loaded.join(', ')}`);
  }
  return out;
}
