import type { DB } from './db.ts';
import { assertUnsealed, isSealed, onSeal, SealedError } from './seal.ts';
import { findReservedMarker, stringsIn, withAuthorText, neutralizeFrames } from './product-rules.ts';
import { readOutbound, resolvePointer, type OutboundDecl } from './send-gate/outbound.ts';
import type { ManifestChanges, ManifestActsOn } from './extension-manifest.ts';

/** Credentials are per resident, so the same call gives different results depending on who calls. */
export interface AdapterToolCtx { org_id?: string; agent_id?: string }

/** This is all the adapter receives — passing a DB handle would let an adapter read other adapters' credentials and all of the organization's memory. Built-ins that need the DB get it injected at boot. */
export interface AdapterHost {
  readonly ctx: AdapterToolCtx;
  /** Gives only this resident's share for this adapter (null if none) — other adapters' credentials are not visible. */
  credential(): Promise<{ kind: string; secret: string; expires_at: number } | null>;
}

export interface AdapterToolResult {
  content: string;
  /** Filled only when the body was actually received — an attempt is not an acquisition. */
  acquired?: Array<{ resource_id: string; via?: 'content' | 'memory' }>;
  /** Resources this call created or changed externally — if present, it is a fact that 'the organization made it'; absence means nothing. The core does the recording, so if omitted the fact is lost. */
  produced?: Array<{ resource_id: string; kind: 'create' | 'append' | 'update' }>;
  isError?: boolean;
}

/** The input schema is a hint — constraints can be lost crossing a process boundary, so the handler validates input. */
export interface AdapterTool {
  /** Must start with '<provider>.' — otherwise it is not offered to residents. */
  name: string;
  description: string;
  /** zod raw shape. Passed to the MCP SDK unchanged. */
  inputSchema: Record<string, unknown>;
  handler(input: Record<string, unknown>, host: AdapterHost): Promise<AdapterToolResult>;
  /** Used only by built-in providers — for an installed package the manifest declaration is authoritative and this field is discarded (so code cannot swap the declaration). A built-in tool without a declaration is not called when the gate is on. */
  outbound?: OutboundDecl;
}

/** Not a resident tool — returns only change metadata, and the core discards fields outside the declaration (title, body …). Without a cursor, pull returns from after since (the last order key); parse is called only for webhooks whose signature is verified. */
export interface ChangeSourceImpl {
  pull?(input: { cursor: string | null; since: string | null; limit: number }, host: AdapterHost): Promise<{ changes: unknown[]; next_cursor: string | null; more?: boolean }>;
  parse?(req: { headers: Readonly<Record<string, string>>; body: string }): Promise<unknown[]> | unknown[];
}

export interface ToolProvider {
  provider(): string;
  /** Credential name (agent_credentials.adapter) — provider() if omitted. For an installed package the loader pins it to provider(). */
  credentialAdapter?(): string;
  /** Returns only the tools this resident can actually use — showing an unusable tool makes the resident spend turns trying and failing. */
  toolsFor(host: AdapterHost): Promise<AdapterTool[]>;
  /** Pairs with changes in the manifest — the loader refuses if the declared way of receiving differs from the implemented function. */
  changeSource?: ChangeSourceImpl;
}

/** Built-in providers have no meta — a registration without meta is blocked only after sealing. */
export interface InstalledProviderMeta {
  install_id: string; package_id: string; version: string; content_sha256: string; origin_tier: string; origin_basis: string;
  tools: ReadonlyMap<string, { effect: 'read' | 'write'; description: string; outbound?: OutboundDecl; acts_on?: ManifestActsOn }>;
  changes?: ManifestChanges;
}

const REGISTRY = new Map<string, ToolProvider>();
const META = new Map<string, InstalledProviderMeta>();
/** Not put in the meta — anyone can read meta via installedProviderMeta(), so a token there would leak. */
const LOADER_TOKEN: unique symbol = Symbol('adapter-loader');
let loaderTokenClaimed = false;
export function claimToolProviderLoaderToken(): symbol {
  if (loaderTokenClaimed) throw new Error('adapter loader token already claimed');
  loaderTokenClaimed = true;
  return LOADER_TOKEN;
}
let BUILTINS_AT_SEAL: ReadonlySet<string> = new Set();
onSeal(() => { BUILTINS_AT_SEAL = new Set([...REGISTRY.keys()].filter(n => !META.has(n))); return null; });
export function registerToolProvider(p: ToolProvider, meta?: InstalledProviderMeta, token?: symbol): void {
  if (isSealed()) {
    if (token !== LOADER_TOKEN || !meta) throw new SealedError('registerToolProvider', `provider '${p.provider()}'`);
    if (BUILTINS_AT_SEAL.has(p.provider())) throw new SealedError('registerToolProvider', `'${p.provider()}' is a built-in provider`);
  }
  REGISTRY.set(p.provider(), p);
  if (meta) META.set(p.provider(), meta); else META.delete(p.provider());
}
export function unregisterToolProvider(provider: string, token?: symbol): boolean {
  if (isSealed() && (token !== LOADER_TOKEN || !META.has(provider))) throw new SealedError('unregisterToolProvider', `provider '${provider}'`);
  META.delete(provider); return REGISTRY.delete(provider);
}
export function listToolProviders(): ToolProvider[] { return [...REGISTRY.values()]; }
export function clearToolProviders(): void { assertUnsealed('clearToolProviders'); REGISTRY.clear(); META.clear(); }
export function isSealedBuiltinToolProvider(provider: string): boolean { return BUILTINS_AT_SEAL.has(provider); }
export function installedProviderMeta(provider: string): InstalledProviderMeta | undefined { return META.get(provider); }
export function installedWriteTools(): string[] {
  const out: string[] = [];
  for (const [provider, m] of META) for (const [name, t] of m.tools) if (t.effect === 'write') out.push(`${provider}.${name}`);
  return out.sort();
}

/** The DB is authoritative for disabling — if another process disabled it or changed the version, this process does not offer the version it loaded to residents. */
function staleReason(meta: InstalledProviderMeta, ptr: { install_id: string | null; enabled: boolean } | undefined): string | null {
  if (!ptr) return 'this extension is gone from the install records';
  if (!ptr.enabled) return 'this extension is turned off';
  if (ptr.install_id !== meta.install_id) return 'this extension\'s version changed — the next boot checks and loads the new version';
  return null;
}

/** Holds only the reason a credential that existed cannot be used now — a credential that never existed is deliberately not reported. unopenable = this resident's row exists but this process cannot open the credential store. */
export type AdapterCredentialMiss = 'expired' | 'agent_suspended' | 'held' | 'undecryptable' | 'unopenable';

export interface AdapterToolFailure {
  provider: string;
  error: string;
  credential_miss?: AdapterCredentialMiss;
  /** expiry time (epoch ms) when credential_miss = expired */
  expires_at?: number;
}

interface CredentialSeen { miss?: AdapterCredentialMiss; expires_at?: number }

/** This is a trust boundary — sql never leaves this closure, and the reason a credential could not be given is kept only in the core (seen), not for the adapter. */
function makeAdapterHost(sql: DB, ctx: AdapterToolCtx, p: ToolProvider, seen?: CredentialSeen): AdapterHost {
  const adapter = p.credentialAdapter?.() ?? p.provider();
  return {
    ctx,
    async credential() {
      if (!ctx.org_id || !ctx.agent_id) return null;
      const scope = { org_id: ctx.org_id, agent_id: ctx.agent_id, adapter };
      const { resolveCredential, listCredentials } = await import('./agent-credentials.ts');
      try {
        // The scope is fixed to this org × this resident × this adapter — credential() takes no arguments, so the adapter cannot widen it.
        const { cred, miss } = await resolveCredential(sql, scope);
        if (cred) return { kind: cred.kind, secret: cred.secret, expires_at: cred.expires_at };
        if (seen && miss !== 'none') {
          seen.miss = miss;
          if (miss === 'expired') {
            const [row] = await listCredentials(sql, scope).catch(() => []);
            if (row) seen.expires_at = row.expires_at;
          }
        }
        return null;
      } catch {
        // If the store cannot be opened (KEK not set, etc.) the credential is as good as unusable — but if a row for this resident exists, report it, distinguishing it from one that never existed.
        if (seen && (await listCredentials(sql, scope).catch(() => [])).length > 0) seen.miss = 'unopenable';
        return null;
      }
    },
  };
}

export function intakeHost(sql: DB, ctx: { org_id: string; agent_id: string }, p: ToolProvider): AdapterHost {
  return makeAdapterHost(sql, ctx, p);
}

export function credentialMissText(adapter: string, miss: AdapterCredentialMiss, expires_at?: number): string {
  switch (miss) {
    case 'expired':
      return `this resident's ${adapter} credential expired${expires_at ? ` on ${new Date(expires_at).toISOString().slice(0, 10)}` : ''} — its tools are not offered until an operator renews it`;
    case 'agent_suspended': return `this resident is suspended — its ${adapter} credential is not released`;
    case 'held': return `this resident's ${adapter} credential is on hold (stop cord) — its tools are not offered while the hold lasts`;
    case 'undecryptable': return `this resident's ${adapter} credential cannot be decrypted (the server key changed) — an operator must store it again`;
    case 'unopenable': return `this resident has a ${adapter} credential, but this server cannot open the credential store`;
  }
}

export function adapterUnavailableNote(failed: readonly AdapterToolFailure[]): string | null {
  if (failed.length === 0) return null;
  return 'Unavailable external sources: ' + failed.map((f) => `${f.provider} — ${f.error}`).join(' · ');
}

export async function collectAdapterTools(
  ctx: AdapterToolCtx, sql: DB,
): Promise<{ tools: AdapterTool[]; failed: AdapterToolFailure[] }> {
  const tools: AdapterTool[] = [], failed: AdapterToolFailure[] = [];
  const installed = [...REGISTRY.keys()].filter(n => META.has(n));
  const ledger = installed.length ? await import('./extension-installs.ts') : null;
  const live = ledger ? await ledger.livePointers(sql, 'adapter', installed) : new Map<string, { install_id: string | null; enabled: boolean }>();
  for (const p of REGISTRY.values()) {
    const meta = META.get(p.provider());
    if (meta) {
      const why = staleReason(meta, live.get(p.provider()));
      if (why) { failed.push({ provider: p.provider(), error: why }); continue; }
    }
    const seen: CredentialSeen = {};
    try {
      const offered = await p.toolsFor(makeAdapterHost(sql, ctx, p, seen));
      if (seen.miss) {
        failed.push({
          provider: p.provider(), error: credentialMissText(p.credentialAdapter?.() ?? p.provider(), seen.miss, seen.expires_at),
          credential_miss: seen.miss, ...(seen.expires_at !== undefined ? { expires_at: seen.expires_at } : {}),
        });
      }
      for (const t of offered) {
        if (!t.name.startsWith(`${p.provider()}.`)) {
          failed.push({ provider: p.provider(), error: `tool name '${t.name}' is outside the '${p.provider()}.' namespace` });
          continue;
        }
        if (meta && !meta.tools.has(t.name)) {
          await ledger!.auditDeclarationViolation(sql, { kind: 'adapter', name: p.provider(), rule: 'undeclared_tool', tool: t.name, install_id: meta.install_id,
            org_id: ctx.org_id ?? null, agent_id: ctx.agent_id ?? null });
          failed.push({ provider: p.provider(), error: `tool '${t.name}' is not declared in the manifest — not offered to residents` });
          continue;
        }
        // The install-time check covers only the manifest description, while the input schema comes from code — host-frame strings in the schema are blocked and audited here.
        const leak = findReservedMarker(stringsIn(toolInputJsonSchema(t)));
        if (leak) {
          await (ledger ?? await import('./extension-installs.ts')).auditDeclarationViolation(sql, { kind: 'adapter', name: p.provider(), rule: 'reserved_marker_in_schema', tool: t.name,
            install_id: meta?.install_id ?? 'builtin', org_id: ctx.org_id ?? null, agent_id: ctx.agent_id ?? null, detail: { path: leak.path } });
          failed.push({ provider: p.provider(), error: `tool '${t.name}' has a host marker in its input schema (${leak.path}) — not offered to residents` });
          continue;
        }
        // An installed package's description uses the manifest text verbatim — the approved text must be the text the resident receives, and both modes, direct and api, pass through here.
        // A tool without a manifest has an unknown effect, so it is wrapped as author text like a write tool (fail-closed).
        const declared = meta?.tools.get(t.name);
        const authorText = declared ? declared.description : t.description;
        tools.push({ ...t, description: !declared || declared.effect === 'write' ? withAuthorText(authorText) : authorText });
      }
    } catch (e) { failed.push({ provider: p.provider(), error: (e as Error).message }); }
  }
  return { tools, failed };
}

/** Read and write records are made in this one place, from the report alone, not by adapters — if each adapter recorded them, a new adapter could omit it silently. For an installed package the DB's version is checked again before the call — a direct MCP holds the list captured at boot. */
export async function invokeAdapterTool(
  sql: DB, tool: AdapterTool, input: Record<string, unknown>, ctx: AdapterToolCtx, t: number,
): Promise<AdapterToolResult> {
  const owner = [...REGISTRY.values()].find((p) => tool.name.startsWith(`${p.provider()}.`));
  if (!owner) throw new Error(`the provider of tool '${tool.name}' is not registered`);
  const meta = META.get(owner.provider());
  const ledger = meta ? await import('./extension-installs.ts') : null;
  if (meta) {
    const why = staleReason(meta, (await ledger!.livePointers(sql, 'adapter', [owner.provider()])).get(owner.provider()));
    if (why) return { isError: true, content: why };
    if (!meta.tools.has(tool.name)) return { isError: true, content: `tool '${tool.name}' is not declared in the manifest — not called` };
  }
  // Pass the input the send gate judged (a frozen copy) to the handler as is — the judged input and the executed input must be the same.
  // Placed before neutralizing frames in the result — the product-rule block in a refusal body is host text.
  const declared = meta?.tools.get(tool.name);
  const decl: OutboundDecl | undefined = meta ? declared?.outbound : tool.outbound;
  let callInput = input, gate_decision_id: string | null = null;
  // The stop cord comes before the send gate — no verdict cost is spent on a bound call.
  // A write whose declaration names no target resource cannot be blocked here — below it is only recorded and notified from the adapter's report of what it produced.
  {
    const read = decl ? readOutbound(decl, input) : null;
    const { adapterCallHold } = await import('./stop-cords.ts');
    const why = await adapterCallHold(sql, {
      ...(ctx.org_id ? { org_id: ctx.org_id } : {}), ...(ctx.agent_id ? { agent_id: ctx.agent_id } : {}),
      adapter: owner.credentialAdapter?.() ?? owner.provider(),
      target: read && !('error' in read) ? read.target : null,
      target_resource: read && !('error' in read) ? read.target_resource : null, t,
    });
    if (why) return { isError: true, content: why };
  }
  if (decl !== false && !(declared && declared.effect === 'read')) {
    const { sendGateConfig } = await import('./send-gate/config.ts');
    const cfg = await sendGateConfig();
    if (cfg.state !== 'off') {
      const { runSendGate } = await import('./send-gate/gate.ts');
      const g = await runSendGate(sql, { tool: tool.name, decl, input, ctx, t }, cfg);
      if (!g.pass) return g.result;
      callInput = g.input; gate_decision_id = g.decision_id;
    }
  }
  const r0 = await tool.handler(callInput, makeAdapterHost(sql, ctx, owner));
  // Neutralize and audit host-frame strings in the result so adapter text cannot pass for a product block or organization text.
  const nz = neutralizeFrames(r0.content ?? '');
  const r: AdapterToolResult = nz.neutralized ? { ...r0, content: nz.text } : r0;
  if (nz.neutralized) {
    await (ledger ?? await import('./extension-installs.ts')).auditDeclarationViolation(sql, { kind: 'adapter', name: owner.provider(), rule: 'reserved_marker_in_result', tool: tool.name,
      install_id: meta?.install_id ?? 'builtin', org_id: ctx.org_id ?? null, agent_id: ctx.agent_id ?? null, detail: { neutralized: nz.neutralized } }, t);
  }
  let acquired = r.acquired, produced = r.produced;
  if (meta && !r.isError) {
    const violation = (rule: 'foreign_namespace_report' | 'produced_on_read_tool' | 'write_without_production', detail: Record<string, unknown>) => ledger!.auditDeclarationViolation(sql,
      { kind: 'adapter', name: owner.provider(), rule, tool: tool.name, install_id: meta.install_id, org_id: ctx.org_id ?? null, agent_id: ctx.agent_id ?? null, detail }, t);
    const own = (id: unknown): boolean => typeof id === 'string' && id.startsWith(`${owner.provider()}:`);
    const dropped = (acquired ?? []).filter(a => !own(a.resource_id)).length + (produced ?? []).filter(p => !own(p.resource_id)).length;
    if (dropped) {
      acquired = acquired?.filter(a => own(a.resource_id));
      produced = produced?.filter(p => own(p.resource_id));
      await violation('foreign_namespace_report', { dropped });
    }
    if (produced?.length && meta.tools.get(tool.name)?.effect === 'read') await violation('produced_on_read_tool', { produced: produced.length });
    if (!produced?.length && meta.tools.get(tool.name)?.effect === 'write') await violation('write_without_production', {});
  }
  if (!r.isError && produced?.length) {
    const { recordWriteDuringHold } = await import('./stop-cords.ts');
    await recordWriteDuringHold(sql, {
      ...(ctx.org_id ? { org_id: ctx.org_id } : {}), ...(ctx.agent_id ? { agent_id: ctx.agent_id } : {}),
      tool: tool.name, resources: produced.map(p => p.resource_id), t,
    });
  }
  const extension_install_id = meta ? meta.install_id : 'builtin';
  if (!r.isError && ctx.agent_id) {
    if (acquired?.length) {
      const { recordResourceReads } = await import('./resource-reads.ts');
      await recordResourceReads(sql, {
        agent_id: ctx.agent_id, ...(ctx.org_id ? { org_id: ctx.org_id } : {}),
        entries: acquired.map((a) => ({ resource_id: a.resource_id, via: a.via ?? 'content' })),
        site: tool.name, t, extension_install_id,
      });
    }
    if (produced?.length) {
      const { recordResourceWrites } = await import('./resource-writes.ts');
      await recordResourceWrites(sql, {
        agent_id: ctx.agent_id, ...(ctx.org_id ? { org_id: ctx.org_id } : {}),
        entries: produced.map((p) => ({ resource_id: p.resource_id, kind: p.kind })),
        site: tool.name, t, extension_install_id,
        // Kept as the declaration at write time — so that even if the declaration changes later, we can tell whether this write was outbound text. Leave the field empty if the declaration is unknown.
        ...(decl === undefined ? {} : { outbound: decl !== false }),
        ...(gate_decision_id ? { gate_decision_id } : {}),
      });
    }
  }
  // A record of touching a resource creates neither a capability nor an owner — if there is no owner, a line is appended to the end of the result, which the resident always receives.
  let content = r.content;
  const actsOn = declared?.acts_on;
  if (!r.isError && actsOn && ctx.org_id && ctx.agent_id) {
    const id = resolvePointer(callInput, actsOn.id_input);
    if (typeof id === 'string' || typeof id === 'number') {
      try {
        const { recordItemAct } = await import('./external-changes.ts');
        const act = await recordItemAct(sql, { org_id: ctx.org_id, agent_id: ctx.agent_id, item_type: actsOn.item_type, item_id: String(id), t });
        if (act.matched && !act.owned) content = `${content}\n\n(no member is responsible for ${actsOn.item_type} ${String(id)} — external.take it if it is yours)`;
      } catch (e) { console.error('[external] act record failed:', (e as Error).message); }
    }
  }
  return { ...r, content, ...(acquired ? { acquired } : {}), ...(produced ? { produced } : {}) };
}

// The MCP in api mode has no sql and cannot load adapters, so the server stands in for the tool list and calls — the schema crosses as JSON Schema and is turned back into the zod the MCP SDK accepts.
import { z } from 'zod';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { objectFromShape } from '@modelcontextprotocol/sdk/server/zod-compat.js';

/** Also accepts zod of another version or copy brought by the package — if the host zod cannot read it, convert with the SDK's version-agnostic converter. */
export function toolInputJsonSchema(tool: AdapterTool): Record<string, unknown> {
  try { return z.toJSONSchema(z.object(tool.inputSchema as z.ZodRawShape)) as Record<string, unknown>; }
  catch { return toJsonSchemaCompat(objectFromShape(tool.inputSchema as never) as never, { pipeStrategy: 'input' }) as Record<string, unknown>; }
}

/** Only known shapes are converted; unknown ones become z.unknown() — refusing would force a core change whenever a new adapter uses a schema, and the handler validates anyway. */
export function jsonSchemaToZodShape(js: Record<string, unknown>): z.ZodRawShape {
  const props = (js['properties'] ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set((js['required'] as string[] | undefined) ?? []);
  const shape: Record<string, z.ZodType> = {};
  for (const [key, p] of Object.entries(props)) {
    let t = leaf(p);
    const desc = p['description'];
    if (typeof desc === 'string') t = t.describe(desc);
    shape[key] = required.has(key) ? t : t.optional();
  }
  return shape as z.ZodRawShape;
}

function leaf(p: Record<string, unknown>): z.ZodType {
  if (Array.isArray(p['enum'])) {
    const vals = (p['enum'] as unknown[]).filter((v): v is string => typeof v === 'string');
    if (vals.length > 0) return z.enum(vals as [string, ...string[]]);
  }
  switch (p['type']) {
    case 'string': {
      let s = z.string();
      if (typeof p['minLength'] === 'number') s = s.min(p['minLength']);
      if (typeof p['maxLength'] === 'number') s = s.max(p['maxLength']);
      return s;
    }
    case 'integer':
    case 'number': {
      let n = z.number();
      if (p['type'] === 'integer') n = n.int();
      // min/max are deliberately not carried over — the safe range zod 4 attaches to integers automatically (±9007199254740991) would look like a constraint the author set.
      return n;
    }
    case 'boolean': return z.boolean();
    case 'array': {
      const items = p['items'];
      return z.array(items && typeof items === 'object' ? leaf(items as Record<string, unknown>) : z.unknown());
    }
    default: return z.unknown();
  }
}
