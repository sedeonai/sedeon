import { resolvePluginModule } from './plugin-path.ts';
import { pluginsDirFor, type PackageRead } from './extension-package.ts';
import { listToolProviders, registerToolProvider, unregisterToolProvider, installedProviderMeta, type ToolProvider, type InstalledProviderMeta } from './adapter-tools.ts';
import { SealedError } from './seal.ts';
import { listConnectorKinds, getConnector, registerConnector, unregisterConnector, type Connector } from './connectors.ts';
import { listAccessProviders, getAccessProvider, registerAccessProvider, unregisterAccessProvider, type AccessProvider } from './access.ts';
import type { ExtensionKind } from './extension-manifest.ts';

interface RegistrySnapshot {
  tools: Map<string, ToolProvider>;
  /** On rollback, restore the metadata too — without it, the installed provider looks built-in. */
  toolMeta: Map<string, InstalledProviderMeta>;
  connectors: Map<string, Connector>;
  access: Map<string, AccessProvider>;
}
function snapshot(): RegistrySnapshot {
  return {
    tools: new Map(listToolProviders().map(p => [p.provider(), p])),
    toolMeta: new Map(listToolProviders().flatMap(p => { const m = installedProviderMeta(p.provider()); return m ? [[p.provider(), m] as const] : []; })),
    connectors: new Map(listConnectorKinds().map(k => [k, getConnector(k)!])),
    access: new Map(listAccessProviders().map(a => [a, getAccessProvider(a)!])),
  };
}
// Catches an object that was replaced under the same name — blocks module top-level code from quietly swapping out a registry entry.
// This comparison cannot see a registration deferred by a timer — the seal covers that.
function diff(before: RegistrySnapshot, after: RegistrySnapshot): string[] {
  const out: string[] = [];
  const cmp = <T>(label: string, a: Map<string, T>, b: Map<string, T>): void => {
    for (const [k, v] of b) if (!a.has(k)) out.push(`${label} '${k}' added`); else if (a.get(k) !== v) out.push(`${label} '${k}' replaced`);
    for (const k of a.keys()) if (!b.has(k)) out.push(`${label} '${k}' removed`);
  };
  cmp('tool provider', before.tools, after.tools);
  cmp('tool provider meta', before.toolMeta, after.toolMeta);
  cmp('connector', before.connectors, after.connectors);
  cmp('access provider', before.access, after.access);
  return out;
}
function restore(before: RegistrySnapshot): void {
  const now = snapshot();
  for (const k of now.tools.keys()) if (!before.tools.has(k)) unregisterToolProvider(k);
  for (const [k, v] of before.tools) if (now.tools.get(k) !== v || now.toolMeta.get(k) !== before.toolMeta.get(k)) registerToolProvider(v, before.toolMeta.get(k));
  for (const k of now.connectors.keys()) if (!before.connectors.has(k)) unregisterConnector(k);
  for (const [k, v] of before.connectors) if (now.connectors.get(k) !== v) { unregisterConnector(k); if (getConnector(k) !== v) registerConnector(v); }
  for (const k of now.access.keys()) if (!before.access.has(k)) unregisterAccessProvider(k);
  for (const [k, v] of before.access) if (now.access.get(k) !== v) registerAccessProvider(v);
}

export class CodeLoadRefused extends Error {
  constructor(public readonly reason: 'registry_tampered' | 'identity_mismatch', message: string) { super(message); }
}

/** Call only for a package that passed the verdict (admitExtension) — import with the content hash appended so an old module at the same path does not run from the cache. */
export async function importAdmittedEntry(kind: Exclude<ExtensionKind, 'pack'>, read: PackageRead, entry: string, root: string = pluginsDirFor(kind)): Promise<unknown> {
  const real = resolvePluginModule(`${kind} loader`, root, `${read.package_dir}/${entry}`);
  const before = snapshot();
  let mod: unknown;
  try { mod = await import(`${real}?sha=${read.content_sha256}`); }
  catch (e) {
    if (e instanceof SealedError) throw new CodeLoadRefused('registry_tampered', `importing '${read.package_dir}' tried to change a sealed registry: ${e.what}`);
    throw e;
  }
  finally {
    const changed = diff(before, snapshot());
    if (changed.length) { restore(before); throw new CodeLoadRefused('registry_tampered', `importing '${read.package_dir}' changed the platform registries: ${changed.join('; ')} — restored`); }
  }
  return mod;
}
