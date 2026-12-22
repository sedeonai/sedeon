import { test, expect, describe, afterAll, beforeAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { providerKeyEnv, resolveFeatureKey, llmKeyAdvice } from '../src/llm-provider.ts';
import { FACT_ENV } from '../src/fact-extract.ts';
import { askForViewer } from '../src/memory-ask.ts';
import { makeOrgProjector } from '../src/org-projection-llm.ts';

type Seen = { path: string; auth: string | null; model: unknown; body: Record<string, unknown> };
const seen: Seen[] = [];
let stub: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  stub = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      seen.push({ path: new URL(req.url).pathname, auth: req.headers.get('authorization'), model: body['model'], body });
      return Response.json({ id: 'stub', choices: [{ index: 0, message: { role: 'assistant', content: '{"facts":[]}' }, finish_reason: 'stop' }] });
    },
  });
});
afterAll(async () => { stub.stop(true); await closeTestDb(); });
const stubUrl = (): string => `http://127.0.0.1:${stub.port}/v1`;

const KEYS = ['OPENROUTER_API_KEY', 'OPENAI_API_KEY', 'SEDEON_FACT_EXTRACT', 'SEDEON_FACT_KEY_REF', 'SEDEON_FACT_API_KEY_ENV',
  'SEDEON_FACT_PROVIDER', 'SEDEON_FACT_MODEL', 'SEDEON_FACT_BASE_URL', 'SEDEON_OPENROUTER_QUANTIZATIONS', 'SEDEON_OPENROUTER_PREFER_CACHING'];
const noOpenRouterFields = (s: Seen): boolean => !('provider' in s.body) && !('usage' in s.body) && !('plugins' in s.body);
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of [...KEYS, ...Object.keys(vars)]) saved[k] = process.env[k];
  for (const k of KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
async function captureErrors<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]): void => { lines.push(a.map(String).join(' ')); };
  try { return { value: await fn(), lines }; } finally { console.error = orig; }
}

describe('the default key follows the provider', () => {
  test('providerKeyEnv · resolveFeatureKey — never falls back to the key of another provider', async () => {
    expect(providerKeyEnv('openrouter')).toBe('OPENROUTER_API_KEY');
    expect(providerKeyEnv('openai')).toBe('OPENAI_API_KEY');
    expect(providerKeyEnv('some-other-llm')).toBeUndefined();
    const oa = { OPENAI_API_KEY: 'sk-test-oa' }, or = { OPENROUTER_API_KEY: 'sk-test-or' };
    expect(await resolveFeatureKey({ provider: 'openrouter' }, oa)).toBeUndefined();
    expect(await resolveFeatureKey({ provider: 'openai' }, or)).toBeUndefined();
    expect(await resolveFeatureKey({ provider: 'openrouter' }, { ...oa, ...or })).toBe('sk-test-or');
    expect(await resolveFeatureKey({ provider: 'openai' }, { ...oa, ...or })).toBe('sk-test-oa');
    expect(await resolveFeatureKey({ provider: 'some-other-llm' }, { ...oa, ...or })).toBeUndefined();
    expect(await resolveFeatureKey({ provider: 'openrouter', keyEnv: 'MY_KEY' }, { ...oa, MY_KEY: 'sk-test-mine' })).toBe('sk-test-mine');
  });

  test('the missing-key message — says what to configure · says an OpenAI key alone is not sent', () => {
    const only = llmKeyAdvice('openrouter', FACT_ENV, { OPENAI_API_KEY: 'sk-test-oa' });
    expect(only).toContain('OPENROUTER_API_KEY');
    expect(only).toContain('SEDEON_FACT_KEY_REF');
    expect(only).toContain('OPENAI_API_KEY is not sent to OpenRouter');
    expect(llmKeyAdvice('openrouter', FACT_ENV, {})).not.toContain('not sent');
    expect(llmKeyAdvice('some-other-llm', FACT_ENV, {})).toBe('set SEDEON_FACT_KEY_REF or SEDEON_FACT_API_KEY_ENV');
  });
});

describe('fact extraction (compress)', () => {
  const U = 'user:lk', A = 'agent:lk';

  test('default provider + only an OpenAI key — no request goes out, the log says it is skipped · the session summary is still made', async () => {
    const sql = await openTestDb();
    const { remember, compress } = await import('../src/memory.ts');
    const before = seen.length;
    const { value: r, lines } = await withEnv({ OPENAI_API_KEY: 'sk-test-openai-only', SEDEON_FACT_BASE_URL: stubUrl() }, () =>
      captureErrors(async () => {
        await remember(sql, 'a session where only an OpenAI key is set', { user_id: U, agent_id: A, session_id: 'sess:lk1' });
        return compress(sql, { user_id: U });
      }));
    expect(seen.length).toBe(before);
    expect(r.memories_created).toBeGreaterThan(0);
    const skip = lines.find(l => l.includes('skipping fact extraction'));
    expect(skip).toBeDefined();
    expect(skip).toContain('OPENAI_API_KEY is not sent to OpenRouter');
  }, 30_000);

  test('turned on explicitly with only an OpenAI key — fails without a request and says what to configure', async () => {
    const sql = await openTestDb();
    const { remember, compress } = await import('../src/memory.ts');
    const before = seen.length;
    await withEnv({ OPENAI_API_KEY: 'sk-test-openai-only', SEDEON_FACT_EXTRACT: 'on', SEDEON_FACT_BASE_URL: stubUrl() }, async () => {
      await remember(sql, 'explicitly on with only an OpenAI key', { user_id: U + '2', agent_id: A, session_id: 'sess:lk2' });
      await expect(compress(sql, { user_id: U + '2' })).rejects.toThrow(/no credentials — set OPENROUTER_API_KEY.*OPENAI_API_KEY is not sent to OpenRouter/);
    });
    expect(seen.length).toBe(before);
  }, 30_000);

  test('with the provider set to openai the OpenAI key goes to that address, and OpenRouter-only fields are not sent', async () => {
    const sql = await openTestDb();
    const { remember, compress } = await import('../src/memory.ts');
    const before = seen.length;
    // Routing is turned on — it is the condition under which fact extraction builds and passes routing for this model name.
    await withEnv({ OPENAI_API_KEY: 'sk-test-oa', SEDEON_FACT_PROVIDER: 'openai', SEDEON_FACT_MODEL: 'gpt-test', SEDEON_FACT_BASE_URL: stubUrl(),
      SEDEON_OPENROUTER_QUANTIZATIONS: 'fp8' }, async () => {
      await captureErrors(async () => {
        await remember(sql, 'the provider is set to openai', { user_id: U + '3', agent_id: A, session_id: 'sess:lk3' });
        await compress(sql, { user_id: U + '3' });
      });
    });
    const sent = seen.slice(before);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every(s => s.auth === 'Bearer sk-test-oa' && s.model === 'gpt-test' && s.path === '/v1/chat/completions')).toBe(true);
    expect(sent.filter(s => !noOpenRouterFields(s)).map(s => Object.keys(s.body))).toEqual([]);
  }, 30_000);

  test('with OpenRouter the usage accounting request and routing are sent as before', async () => {
    const sql = await openTestDb();
    const { remember, compress } = await import('../src/memory.ts');
    const before = seen.length;
    await withEnv({ OPENROUTER_API_KEY: 'sk-test-or', SEDEON_FACT_BASE_URL: stubUrl(), SEDEON_OPENROUTER_QUANTIZATIONS: 'fp8' }, async () => {
      await captureErrors(async () => {
        await remember(sql, 'the provider is left at openrouter', { user_id: U + '4', agent_id: A, session_id: 'sess:lk4' });
        await compress(sql, { user_id: U + '4' });
      });
    });
    const sent = seen.slice(before);
    expect(sent.length).toBeGreaterThan(0);
    for (const s of sent) {
      expect(s.auth).toBe('Bearer sk-test-or');
      expect(s.body['usage']).toEqual({ include: true });
      expect((s.body['provider'] as { quantizations?: unknown } | undefined)?.quantizations).toEqual(['fp8']);
    }
  }, 30_000);
});

describe('memory.ask · organization projection', () => {
  test('memory.ask — with only an OpenAI key it returns what to configure, without a request', async () => {
    const sql = await openTestDb();
    const before = seen.length;
    const r = await askForViewer(sql, { user_id: 'user:lk', question: 'what moved?' },
      { OPENAI_API_KEY: 'sk-test-openai-only', SEDEON_MEMORY_ASK_BASE_URL: stubUrl() });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('OPENROUTER_API_KEY');
      expect(r.error).toContain('SEDEON_MEMORY_ASK_KEY_REF');
      expect(r.error).toContain('OPENAI_API_KEY is not sent to OpenRouter');
    }
    expect(seen.length).toBe(before);
  });

  test('organization projection — with only an OpenAI key it fails when turned on, and with the provider set to openai the OpenAI key goes to that address', async () => {
    const before = seen.length;
    await expect(makeOrgProjector({ SEDEON_ORG_PROJECTION: 'on', OPENAI_API_KEY: 'sk-test-openai-only', SEDEON_ORG_PROJECTION_BASE_URL: stubUrl() }))
      .rejects.toThrow(/no credentials — set OPENROUTER_API_KEY.*OPENAI_API_KEY is not sent to OpenRouter/);
    expect(seen.length).toBe(before);
    const project = await makeOrgProjector({
      SEDEON_ORG_PROJECTION: 'on', SEDEON_ORG_PROJECTION_PROVIDER: 'openai', SEDEON_ORG_PROJECTION_MODEL: 'gpt-test',
      OPENAI_API_KEY: 'sk-test-oa', OPENROUTER_API_KEY: 'sk-test-or', SEDEON_ORG_PROJECTION_BASE_URL: stubUrl(),
    });
    expect(project).not.toBeNull();
    await project!({ system: 'system text', user: 'user text' });
    const sent = seen.slice(before);
    expect(sent.length).toBe(1);
    expect(sent[0]!.auth).toBe('Bearer sk-test-oa');
    expect(sent[0]!.model).toBe('gpt-test');
    expect(Object.keys(sent[0]!.body).filter(k => ['provider', 'usage', 'plugins'].includes(k))).toEqual([]);
  });
});
