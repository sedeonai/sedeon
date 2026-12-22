import { test, expect, describe, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  registerLLMProvider, unregisterLLMProvider, getLLMProvider, listLLMProviders,
  resolveKeyRef, setLLMHttp, openaiProvider, openrouterProvider,
  missingCapabilities, satisfiesCapabilities, harnessRequiredCapabilities, checkProfileCompat,
  registerSecretResolver, unregisterSecretResolver, listSecretResolverSchemes,
  type LLMHttpResponse, type LLMProvider, productRouting,
} from '../src/llm-provider.ts';

afterEach(() => { setLLMHttp(null); });

function mkRes(status: number, body: unknown, headers: Record<string, string> = {}): LLMHttpResponse {
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    async json() { return body; },
    async text() { return JSON.stringify(body); },
  };
}

function chatBody(content: string, annotations?: Array<{ type: string; url_citation: { url: string } }>) {
  return { choices: [{ message: { content, ...(annotations ? { annotations } : {}) } }] };
}

describe('LLMProviderRegistry', () => {
  test('built-in openai/openrouter are registered and looked up, capabilities declared', () => {
    expect(listLLMProviders()).toContain('openai');
    expect(listLLMProviders()).toContain('openrouter');
    expect(getLLMProvider('openai')).toBe(openaiProvider);
    expect(openrouterProvider.capabilities).toContain('web_search');
    expect(openaiProvider.capabilities).not.toContain('web_search');
  });

  test('register/unregister a custom provider (the deployment defines the set)', async () => {
    const custom: LLMProvider = {
      name: 'hermes-test', capabilities: ['chat'], defaultBaseUrl: 'http://localhost:11434/v1',
      async chat() { return { content: 'local', citedUrls: [] }; },
    };
    registerLLMProvider(custom);
    expect(getLLMProvider('hermes-test')).toBe(custom);
    expect((await getLLMProvider('hermes-test')!.chat({ model: 'm', system: 's', user: 'u' }, { apiKey: 'k' })).content).toBe('local');
    expect(unregisterLLMProvider('hermes-test')).toBe(true);
    expect(getLLMProvider('hermes-test')).toBeUndefined();
  });

  test('openai chat — default base_url, auth header, json mode, no plugins', async () => {
    let seenUrl = ''; let seenBody: Record<string, unknown> = {}; let seenAuth = '';
    setLLMHttp(async (url, init) => {
      seenUrl = url; seenAuth = init.headers['Authorization'] ?? ''; seenBody = JSON.parse(init.body ?? '{}');
      return mkRes(200, chatBody('{"findings":[]}'));
    });
    const r = await openaiProvider.chat(
      { model: 'gpt-4o-mini', system: 'sys', user: 'usr', json: true, temperature: 0.4, webSearch: true },
      { apiKey: 'sk-test' });
    expect(seenUrl).toBe('https://api.openai.com/v1/chat/completions');
    expect(seenAuth).toBe('Bearer sk-test');
    expect(seenBody['model']).toBe('gpt-4o-mini');
    expect(seenBody['response_format']).toEqual({ type: 'json_object' });
    expect(seenBody['temperature']).toBe(0.4);
    expect(seenBody['plugins']).toBeUndefined();
    expect(r.content).toBe('{"findings":[]}');
    expect(r.citedUrls).toEqual([]);
  });

  test('LLMP-4: openrouter webSearch → web plugin + annotation → citedUrls', async () => {
    let seenBody: Record<string, unknown> = {};
    setLLMHttp(async (_url, init) => {
      seenBody = JSON.parse(init.body ?? '{}');
      return mkRes(200, chatBody('{"findings":[{"content":"x"}]}', [
        { type: 'url_citation', url_citation: { url: 'https://real.example/a' } },
        { type: 'url_citation', url_citation: { url: 'https://real.example/b' } },
      ]));
    });
    const r = await openrouterProvider.chat(
      { model: 'openai/gpt-4o-mini', system: 's', user: 'u', webSearch: true }, { apiKey: 'or-key' });
    expect(seenBody['plugins']).toEqual([{ id: 'web', max_results: 5 }]);
    expect(r.citedUrls).toEqual(['https://real.example/a', 'https://real.example/b']);
  });

  test('with webSearch=false openrouter has no plugin either (bare LLM)', async () => {
    let seenBody: Record<string, unknown> = {};
    setLLMHttp(async (_url, init) => { seenBody = JSON.parse(init.body ?? '{}'); return mkRes(200, chatBody('ok')); });
    await openrouterProvider.chat({ model: 'm', system: 's', user: 'u' }, { apiKey: 'k' });
    expect(seenBody['plugins']).toBeUndefined();
  });

  // OpenRouter-only fields (provider routing, usage accounting, web plugin) are carried by the openrouter adapter alone.
  test('openai carries standard fields only — it drops routing if given and does not send usage accounting · openrouter carries both', async () => {
    let seenBody: Record<string, unknown> = {};
    setLLMHttp(async (_url, init) => { seenBody = JSON.parse(init.body ?? '{}'); return mkRes(200, chatBody('ok')); });
    const routing = { order: ['SomeBackend'], allow_fallbacks: false };
    await openaiProvider.chat({ model: 'gpt-test', system: 's', user: 'u', providerRouting: routing, webSearch: true }, { apiKey: 'k' });
    expect(Object.keys(seenBody).sort()).toEqual(['messages', 'model']);
    await openrouterProvider.chat({ model: 'm', system: 's', user: 'u', providerRouting: routing }, { apiKey: 'k' });
    expect(seenBody['provider']).toEqual(routing);
    expect(seenBody['usage']).toEqual({ include: true });       // cost and cache hits come only when requested
    const Q = 'SEDEON_OPENROUTER_QUANTIZATIONS', sq = process.env[Q];
    try {
      process.env[Q] = 'fp8';
      await openrouterProvider.chat({ model: 'deepseek/deepseek-v4-flash', system: 's', user: 'u' }, { apiKey: 'k' });
      expect((seenBody['provider'] as Record<string, unknown>)['quantizations']).toEqual(['fp8']);
      await openrouterProvider.chat({ model: 'openai/gpt-4o', system: 's', user: 'u' }, { apiKey: 'k' });
      expect(seenBody['provider']).toBeUndefined();
      expect(seenBody['usage']).toEqual({ include: true });
    } finally { if (sq === undefined) delete process.env[Q]; else process.env[Q] = sq; }
  });

  test('cfg.baseUrl overrides defaultBaseUrl (local hermes/ollama path)', async () => {
    let seenUrl = '';
    setLLMHttp(async (url) => { seenUrl = url; return mkRes(200, chatBody('ok')); });
    await openaiProvider.chat({ model: 'm', system: 's', user: 'u' }, { apiKey: 'k', baseUrl: 'http://localhost:11434/v1' });
    expect(seenUrl).toBe('http://localhost:11434/v1/chat/completions');
  });

  test('a non-retryable error (400) throws immediately', async () => {
    setLLMHttp(async () => mkRes(400, { error: 'bad request' }));
    await expect(openaiProvider.chat({ model: 'm', system: 's', user: 'u' }, { apiKey: 'k' }))
      .rejects.toThrow(/LLM provider 400/);
  });

  test('429 transient retries and then succeeds (honours x-ratelimit-reset-tokens)', async () => {
    let calls = 0;
    setLLMHttp(async () => {
      calls++;
      if (calls === 1) return mkRes(429, { error: 'rate' }, { 'x-ratelimit-reset-tokens': '1ms' });
      return mkRes(200, chatBody('recovered'));
    });
    const r = await openaiProvider.chat({ model: 'm', system: 's', user: 'u' }, { apiKey: 'k' });
    expect(calls).toBe(2);
    expect(r.content).toBe('recovered');
  }, 10000);

  test('satisfies/missing — checks required is a subset of provided', () => {
    expect(satisfiesCapabilities(['chat', 'json'], ['chat', 'json', 'web_search'])).toBe(true);
    expect(satisfiesCapabilities(['chat', 'json', 'web_search'], ['chat', 'json'])).toBe(false);
    expect(missingCapabilities(['chat', 'json', 'web_search'], ['chat', 'json'])).toEqual(['web_search']);
    expect(missingCapabilities([], ['chat'])).toEqual([]);
  });

  test('harnessRequiredCapabilities — derives the requirement from the spec', () => {
    expect(harnessRequiredCapabilities(null)).toEqual(['chat', 'json']);
    expect(harnessRequiredCapabilities({ persona: 'x' })).toEqual(['chat', 'json']);
    expect(harnessRequiredCapabilities({ tools: ['web_search'] })).toEqual(['chat', 'json', 'web_search']);
    expect(harnessRequiredCapabilities({ tools: ['other', 42] })).toEqual(['chat', 'json']);
  });

  test('checkProfileCompat — judgement before binding', () => {
    expect(checkProfileCompat({ provider: 'openrouter', tools: ['web_search'] })?.ok).toBe(true);
    const bad = checkProfileCompat({ provider: 'openai', tools: ['web_search'] });
    expect(bad?.ok).toBe(false);
    expect(bad?.missing).toEqual(['web_search']);
    expect(checkProfileCompat({ provider: 'openai' })?.ok).toBe(true);
    const unk = checkProfileCompat({ provider: 'no-such', tools: ['web_search'] });
    expect(unk?.ok).toBe(false);
    expect(unk?.missing).toEqual(['chat', 'json', 'web_search']);
    expect(checkProfileCompat({ tools: ['web_search'] })).toBeNull();
    expect(checkProfileCompat(null)).toBeNull();
  });

  test('resolveKeyRef — without a scheme it is env (no regression), undefined when absent', async () => {
    process.env['LLMP_TEST_KEY'] = 'secret-123';
    expect(await resolveKeyRef('LLMP_TEST_KEY')).toBe('secret-123');
    expect(await resolveKeyRef('env:LLMP_TEST_KEY')).toBe('secret-123');
    delete process.env['LLMP_TEST_KEY'];
    expect(await resolveKeyRef('LLMP_TEST_KEY')).toBeUndefined();
    process.env['LLMP_EMPTY'] = '';
    expect(await resolveKeyRef('LLMP_EMPTY')).toBeUndefined();
    delete process.env['LLMP_EMPTY'];
  });

  test('file scheme — resolves from a mounted secret file (trimmed), undefined when absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'llmp-'));
    const p = join(dir, 'llmp-secret.txt');
    try {
      await Bun.write(p, 'file-secret-456\n');
      expect(await resolveKeyRef(`file:${p}`)).toBe('file-secret-456');
      expect(await resolveKeyRef('file:/no/such/secret')).toBeUndefined();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('an unregistered scheme is a configuration error, so it throws (distinct from null for no key)', async () => {
    await expect(resolveKeyRef('vault:prod/llm')).rejects.toThrow(/unknown scheme "vault"/);
  });

  test('register a custom resolver (the deployment defines the backend set)', async () => {
    registerSecretResolver({ scheme: 'memo', async resolve(ref) { return ref === 'k1' ? 'memo-secret' : null; } });
    expect(listSecretResolverSchemes()).toContain('memo');
    expect(await resolveKeyRef('memo:k1')).toBe('memo-secret');
    expect(await resolveKeyRef('memo:k2')).toBeUndefined();
    expect(unregisterSecretResolver('memo')).toBe(true);
  });
});

// a price list cannot pick a caching backend (advertised and actual cached_tokens differ) — pinning would die with that backend's outage, so it is a preference.
describe('productRouting — caching backend preference', () => {
  const K = 'SEDEON_OPENROUTER_PREFER_CACHING';
  const Q = 'SEDEON_OPENROUTER_QUANTIZATIONS';

  test('default: fp8 filter, caching backend preference, fallback kept', () => {
    const saved = process.env[K]; delete process.env[K];
    try {
      const r = productRouting('deepseek/deepseek-v4-flash') as Record<string, unknown>;
      expect(r['quantizations']).toEqual(['fp8']);
      expect(r['order']).toEqual(['GMICloud', 'DeepInfra', 'StreamLake', 'Alibaba']);
      // with false, the whole call fails when that backend dies
      expect(r['allow_fallbacks']).toBe(true);
    } finally { if (saved === undefined) delete process.env[K]; else process.env[K] = saved; }
  });

  test('off drops the preference and leaves only the quantization filter (escape hatch when quality is suspect)', () => {
    const saved = process.env[K];
    try {
      process.env[K] = 'off';
      const r = productRouting('deepseek/deepseek-v4-flash') as Record<string, unknown>;
      expect(r['quantizations']).toEqual(['fp8']);
      expect(r['order']).toBeUndefined();
    } finally { if (saved === undefined) delete process.env[K]; else process.env[K] = saved; }
  });

  test('a frontier model (openai/…) gets no routing — it has a single backend', () => {
    expect(productRouting('openai/gpt-4o')).toBeUndefined();
    expect(productRouting('anthropic/claude-sonnet-5')).toBeUndefined();
  });

  test('turning off the quantization filter removes the preference too (old behaviour)', () => {
    const sq = process.env[Q];
    try {
      process.env[Q] = 'off';
      expect(productRouting('deepseek/deepseek-v4-flash')).toBeUndefined();
    } finally { if (sq === undefined) delete process.env[Q]; else process.env[Q] = sq; }
  });
});
