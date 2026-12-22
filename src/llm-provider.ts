import { assertUnsealed } from './seal.ts';
import { openaiWaitMs, isRetryableStatus, fallbackBackoffMs, DEFAULT_MAX_RETRIES } from './openai-retry.ts';

export type LLMCapability = 'chat' | 'json' | 'web_search' | 'tool_calling' | 'vision' | 'reasoning' | 'embedding';

export interface LLMToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}
export interface LLMToolCall {
  id: string;
  function: { name: string; arguments: string };
}
export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: LLMToolCall[];
  tool_call_id?: string;
}

export interface ChatOpts {
  model: string;
  system: string;
  user: string;
  /** If present, sent as is instead of system and user (system and user are not used). */
  messages?: LLMMessage[];
  /** chat sends without checking capabilities — the caller checks the provider's tool_calling capability first. */
  tools?: LLMToolSpec[];
  json?: boolean;
  temperature?: number;
  /** If omitted, OpenRouter reserves credit for the model's maximum output and may return 402 — always set it for small structured outputs. */
  maxTokens?: number;
  seed?: number;
  providerRouting?: Record<string, unknown>;
  webSearch?: boolean;
}

export interface ChatResult {
  content: string;
  toolCalls?: LLMToolCall[];
  /** Holds only URLs the search actually returned — the basis for filtering out sources the model made up. [] if there was no search. */
  citedUrls: string[];
  servedBy?: string;
  usage?: { promptTokens?: number; completionTokens?: number; cachedTokens?: number; costUsd?: number };
}

/** apiKey is resolved with resolveKeyRef at call time — the registry and execution_profile hold only key names and store no secret. */
export interface ProviderConfig { apiKey: string; baseUrl?: string }

export interface LLMProvider {
  name: string;
  capabilities: readonly LLMCapability[];
  defaultBaseUrl: string;
  chat(opts: ChatOpts, cfg: ProviderConfig): Promise<ChatResult>;
}

const REGISTRY = new Map<string, LLMProvider>();
export function registerLLMProvider(p: LLMProvider): void { assertUnsealed('registerLLMProvider'); REGISTRY.set(p.name, p); }
export function unregisterLLMProvider(name: string): boolean { assertUnsealed('unregisterLLMProvider'); return REGISTRY.delete(name); }
export function getLLMProvider(name: string): LLMProvider | undefined { return REGISTRY.get(name); }
export function listLLMProviders(): string[] { return [...REGISTRY.keys()]; }

export interface SecretResolver {
  scheme: string;
  resolve(ref: string): Promise<string | null>;   // null = this backend has no such key
}

const SECRET_RESOLVERS = new Map<string, SecretResolver>();
export function registerSecretResolver(r: SecretResolver): void { assertUnsealed('registerSecretResolver'); SECRET_RESOLVERS.set(r.scheme, r); }
export function unregisterSecretResolver(scheme: string): boolean { assertUnsealed('unregisterSecretResolver'); return SECRET_RESOLVERS.delete(scheme); }
export function listSecretResolverSchemes(): string[] { return [...SECRET_RESOLVERS.keys()]; }

registerSecretResolver({ scheme: 'env', async resolve(ref) { return process.env[ref] || null; } });
registerSecretResolver({ scheme: 'file', async resolve(ref) {
  try { const t = (await Bun.file(ref).text()).trim(); return t || null; } catch { return null; }   // missing file / read failure = no key
} });

/** key_ref has the form 'scheme:rest'; without a scheme it is an env name. An unknown scheme is a configuration error and throws — mixed with no-key (undefined) it would fall back silently. */
export async function resolveKeyRef(key_ref: string): Promise<string | undefined> {
  const m = /^([a-z][a-z0-9_-]*):(.+)$/.exec(key_ref);
  const [scheme, ref] = m ? [m[1]!, m[2]!] : ['env', key_ref];
  const r = SECRET_RESOLVERS.get(scheme);
  if (!r) throw new Error(`key_ref "${key_ref}": unknown scheme "${scheme}" (registered: [${listSecretResolverSchemes().join(', ')}])`);
  return (await r.resolve(ref)) ?? undefined;
}

export function missingCapabilities(
  required: readonly LLMCapability[], provided: readonly LLMCapability[],
): LLMCapability[] {
  const have = new Set(provided);
  return required.filter(c => !have.has(c));
}

export function satisfiesCapabilities(
  required: readonly LLMCapability[], provided: readonly LLMCapability[],
): boolean {
  return missingCapabilities(required, provided).length === 0;
}

export function harnessRequiredCapabilities(profile: Record<string, unknown> | null): LLMCapability[] {
  const tools = Array.isArray(profile?.['tools'])
    ? (profile['tools'] as unknown[]).filter((t): t is string => typeof t === 'string') : [];
  return ['chat', 'json', ...(tools.includes('web_search') ? (['web_search'] as LLMCapability[]) : [])];
}

/** If unregistered, missing is all of required and looks like a capability shortfall — the surface tells the two apart with registered. */
export interface ProfileCompat { ok: boolean; provider: string; registered: boolean; required: LLMCapability[]; missing: LLMCapability[] }

/** null if the profile does not set a provider — then env decides at runtime, so it cannot be judged here. */
export function checkProfileCompat(profile: Record<string, unknown> | null): ProfileCompat | null {
  const raw = profile?.['provider'];
  const name = typeof raw === 'string' && raw.trim() ? raw : null;
  if (!name) return null;
  const required = harnessRequiredCapabilities(profile);
  const p = getLLMProvider(name);
  const missing = p ? missingCapabilities(required, p.capabilities) : [...required];
  return { ok: p !== undefined && missing.length === 0, provider: name, registered: p !== undefined, required, missing };
}

type HttpInit = { method?: string; headers: Record<string, string>; body?: string; signal?: AbortSignal };
export interface LLMHttpResponse {
  ok: boolean; status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>; text(): Promise<string>;
}
type HttpFetch = (url: string, init: HttpInit) => Promise<LLMHttpResponse>;
let _http: HttpFetch | null = null;
export function setLLMHttp(fn: HttpFetch | null): void { assertUnsealed('setLLMHttp'); _http = fn; }
function http(): HttpFetch {
  return _http ?? ((url, init) => fetch(url, init) as unknown as ReturnType<HttpFetch>);
}

interface Annotation { type?: string; url_citation?: { url?: string } }

// Send standard fields only — provider-specific fields are passed by that adapter as extras (whether unknown fields are accepted varies by provider).
async function chatCompletions(
  opts: ChatOpts, cfg: ProviderConfig, defaultBaseUrl: string, extras: Record<string, unknown>,
): Promise<ChatResult> {
  const baseUrl = cfg.baseUrl ?? defaultBaseUrl;
  let res: LLMHttpResponse;
  for (let attempt = 0; ; attempt++) {
    // If no response ever arrives the call stalls silently, so set a timeout — an aborted request is retried like 429 and 503.
    // Reasoning models can be slow, so the default is generous.
    const timeoutMs = Number(process.env['SEDEON_LLM_TIMEOUT_MS'] ?? '') || 180_000;
    try {
    res = await http()(`${baseUrl}/chat/completions`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: opts.model,
        messages: opts.messages
          ?? [{ role: 'system', content: opts.system }, { role: 'user', content: opts.user }],
        ...(opts.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}),
        ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(opts.maxTokens !== undefined ? { max_tokens: opts.maxTokens } : {}),
        ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
        ...extras,
      }),
    });
    } catch (e) {
      const aborted = (e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError';
      if (!aborted || attempt >= DEFAULT_MAX_RETRIES) {
        throw aborted
          ? new Error(`LLM request timed out after ${timeoutMs}ms — all ${DEFAULT_MAX_RETRIES + 1} attempts failed (adjust with SEDEON_LLM_TIMEOUT_MS)`)
          : e as Error;
      }
      console.warn(`[llm] request timed out after ${timeoutMs}ms — retry ${attempt + 1}/${DEFAULT_MAX_RETRIES}`);
      await new Promise(r => setTimeout(r, fallbackBackoffMs(attempt)));
      continue;
    }
    if (res.ok) break;
    if (!isRetryableStatus(res.status) || attempt >= DEFAULT_MAX_RETRIES) {
      throw new Error(`LLM provider ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    const wait = openaiWaitMs(res as unknown as Response) || fallbackBackoffMs(attempt);
    await new Promise(r => setTimeout(r, wait));
  }
  const body = await res.json() as {
    provider?: string;
    usage?: {
      prompt_tokens?: number; completion_tokens?: number; cost?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
    choices?: Array<{ message?: { content?: string; annotations?: Annotation[]; tool_calls?: LLMToolCall[] } }> };
  const msg = body.choices?.[0]?.message;
  const citedUrls = (msg?.annotations ?? [])
    .map(a => a.url_citation?.url)
    .filter((u): u is string => typeof u === 'string');
  const u = body.usage;
  return {
    content: msg?.content ?? '', citedUrls, toolCalls: msg?.tool_calls ?? [],
    ...(body.provider ? { servedBy: body.provider } : {}),
    ...(u ? {
      usage: {
        ...(u.prompt_tokens !== undefined ? { promptTokens: u.prompt_tokens } : {}),
        ...(u.completion_tokens !== undefined ? { completionTokens: u.completion_tokens } : {}),
        ...(u.prompt_tokens_details?.cached_tokens !== undefined
          ? { cachedTokens: u.prompt_tokens_details.cached_tokens } : {}),
        ...(u.cost !== undefined ? { costUsd: u.cost } : {}),
      },
    } : {}),
  };
}

export const openaiProvider: LLMProvider = {
  name: 'openai',
  capabilities: ['chat', 'json', 'tool_calling'],
  defaultBaseUrl: 'https://api.openai.com/v1',
  // Standard fields only — `providerRouting` and `webSearch` are ignored (OpenRouter only).
  chat(opts, cfg) { return chatCompletions(opts, cfg, this.defaultBaseUrl, {}); },
};

// One OpenRouter model name points to several backends with different quantization — pinning (allow_fallbacks: false) gains reproducibility but fails without fallback if that backend dies.
export const OPENROUTER_PIN_OPENAI = { order: ['openai'], allow_fallbacks: false, require_parameters: true } as const;

/** With require_parameters set and no matching endpoint the result is 404 — so anthropic models are not pinned, and openai models are pinned only when requireParameters is given. */
export function pinFor(
  model: string,
  opts: { requireParameters?: boolean } = {},
): Record<string, unknown> | undefined {
  if (model.startsWith('openai/')) {
    return opts.requireParameters
      ? { ...OPENROUTER_PIN_OPENAI }
      : { order: ['openai'], allow_fallbacks: false };
  }
  if (model.startsWith('anthropic/')) return undefined;
  return { allow_fallbacks: false, require_parameters: true };
}

/** Requesting a pin does not guarantee it was served there — check the result's servedBy. */
export const pinTo = (providerName: string): Record<string, unknown> =>
  ({ order: [providerName], allow_fallbacks: false });

// productRouting is a quantization filter, not a pin — pinning to one backend inherits its outages and rate limits. The default fp8 excludes fp4 and also bf16, fp16 and unknown.
// openai, anthropic, google and x-ai models have no quantization variants, so a filter would give 404 and is not set.
/** Backends where the prompt cache really applies — cannot be chosen from a price list and changes silently, so send a new prefix twice and re-check with cachedTokens. */
const CACHING_BACKENDS = ['GMICloud', 'DeepInfra', 'StreamLake', 'Alibaba'] as const;

export function productRouting(model: string): Record<string, unknown> | undefined {
  const raw = process.env['SEDEON_OPENROUTER_QUANTIZATIONS'] ?? 'fp8';
  if (raw === 'off' || !raw.trim()) return undefined;
  if (/^(openai|anthropic|google|x-ai)\//.test(model)) return undefined;
  const prefer = process.env['SEDEON_OPENROUTER_PREFER_CACHING'] !== 'off';
  return {
    quantizations: raw.split(',').map((q) => q.trim()).filter(Boolean),
    ...(prefer ? { order: [...CACHING_BACKENDS], allow_fallbacks: true } : {}),
  };
}

export const openrouterProvider: LLMProvider = {
  name: 'openrouter',
  capabilities: ['chat', 'json', 'tool_calling', 'web_search'],
  defaultBaseUrl: 'https://openrouter.ai/api/v1',
  chat(opts, cfg) {
    const routing = opts.providerRouting ?? productRouting(opts.model);
    return chatCompletions(opts, cfg, this.defaultBaseUrl, {
      ...(routing ? { provider: routing } : {}),
      // The response carries cost and cached_tokens only when requested.
      usage: { include: true },
      ...(opts.webSearch ? { plugins: [{ id: 'web', max_results: 5 }] } : {}),
    });
  },
};

registerLLMProvider(openaiProvider);
registerLLMProvider(openrouterProvider);

export const WORKER_LLM_DEFAULT_PROVIDER = 'openrouter';
export const WORKER_LLM_DEFAULT_MODEL = 'deepseek/deepseek-v4-flash';

export interface WorkerLLMSpec {
  keyRef: string;
  model: string;
  providerName: string;
  baseUrl?: string;
  /** One line printed to the log as is — holds only the key_ref name, not the key value. */
  desc: string;
}

/** Does not resolve the secret (the caller resolves it with resolveKeyRef). The default key name follows the provider — so one provider's key never goes to another. */
export function resolveWorkerLLMSpec(
  prof: (key: string) => string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): WorkerLLMSpec {
  const baseUrl = prof('base_url') ?? env['SEDEON_RESEARCH_BASE_URL'];
  // A given base_url means the destination is already chosen — if the default provider won, an openrouter model name would be sent to an OpenAI base_url.
  const providerName = prof('provider') ?? env['SEDEON_RESEARCH_PROVIDER']
    ?? (baseUrl ? (baseUrl.includes('openrouter') ? 'openrouter' : 'openai') : WORKER_LLM_DEFAULT_PROVIDER);
  const model = prof('model') ?? env['SEDEON_RESEARCH_MODEL']
    ?? (providerName === 'openai' ? 'gpt-4o-mini' : WORKER_LLM_DEFAULT_MODEL);
  const keyRef = prof('key_ref') ?? env['SEDEON_RESEARCH_API_KEY_ENV']
    ?? (providerName === 'openai' ? 'OPENAI_API_KEY' : 'OPENROUTER_API_KEY');
  return {
    keyRef, model, providerName, ...(baseUrl ? { baseUrl } : {}),
    desc: `${providerName}/${model} (key_ref=${keyRef}${baseUrl ? `, base_url=${baseUrl}` : ''})`,
  };
}

/** Returns only that provider's own key name — falling back to another provider's key would send the key and the conversation to the wrong provider. undefined for an unknown provider. */
export function providerKeyEnv(provider: string): string | undefined {
  return provider === 'openrouter' ? 'OPENROUTER_API_KEY' : provider === 'openai' ? 'OPENAI_API_KEY' : undefined;
}

export async function resolveFeatureKey(
  spec: { provider: string; keyRef?: string | undefined; keyEnv?: string | undefined },
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (spec.keyRef) return await resolveKeyRef(spec.keyRef) ?? undefined;
  if (spec.keyEnv) return env[spec.keyEnv];
  const def = providerKeyEnv(spec.provider);
  return def ? env[def] : undefined;
}

export function llmKeyAdvice(
  provider: string,
  names: { keyRef: string; keyEnv: string },
  env: NodeJS.ProcessEnv = process.env,
): string {
  const def = providerKeyEnv(provider);
  const set = `set ${def ? `${def}, ` : ''}${names.keyRef} or ${names.keyEnv}`;
  return provider === 'openrouter' && env['OPENAI_API_KEY'] && !env['OPENROUTER_API_KEY']
    ? `${set} (OPENAI_API_KEY is not sent to OpenRouter)`
    : set;
}

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const OPENAI_BASE_URL = 'https://api.openai.com/v1';

export interface OpenAICompatBinding {
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  onOpenRouter: boolean;
}

/** Sets base_url, model and key name together — OpenRouter model names have a vendor/ prefix and direct OpenAI ones do not, so overriding only one gives a mismatched combination. */
export function resolveOpenAICompatBinding(
  spec: {
    baseUrl?: string | undefined; model?: string | undefined;
    baseUrlEnv: string; modelEnv: string; keyEnvEnv: string;
    openrouterModel: string; openaiModel: string;
  },
  env: NodeJS.ProcessEnv = process.env,
): OpenAICompatBinding {
  const baseUrl = spec.baseUrl ?? env[spec.baseUrlEnv] ?? OPENROUTER_BASE_URL;
  const onOpenRouter = baseUrl.includes('openrouter');
  const model = spec.model ?? env[spec.modelEnv] ?? (onOpenRouter ? spec.openrouterModel : spec.openaiModel);
  const apiKeyEnv = env[spec.keyEnvEnv] ?? (onOpenRouter ? 'OPENROUTER_API_KEY' : 'OPENAI_API_KEY');
  return { baseUrl, model, apiKeyEnv, onOpenRouter };
}
