import { getLLMProvider, llmKeyAdvice, resolveFeatureKey, type ProviderConfig } from './llm-provider.ts';
import type { OrgProjector } from './handlers.ts';

export const ORG_PROJECTION_ENV = {
  enabled: 'SEDEON_ORG_PROJECTION',
  provider: 'SEDEON_ORG_PROJECTION_PROVIDER',
  model: 'SEDEON_ORG_PROJECTION_MODEL',
  keyEnv: 'SEDEON_ORG_PROJECTION_API_KEY_ENV',
  keyRef: 'SEDEON_ORG_PROJECTION_KEY_REF',
  baseUrl: 'SEDEON_ORG_PROJECTION_BASE_URL',
} as const;

export function orgProjectionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[ORG_PROJECTION_ENV.enabled] === 'on';
}

/** Throws if enabled without a credential — enabled but quietly not running is the worst case. */
export async function makeOrgProjector(env: NodeJS.ProcessEnv = process.env): Promise<OrgProjector | null> {
  if (!orgProjectionEnabled(env)) return null;
  const providerName = env[ORG_PROJECTION_ENV.provider] ?? 'openrouter';
  const model = env[ORG_PROJECTION_ENV.model] ?? 'openai/gpt-4o-mini';
  const keyRef = env[ORG_PROJECTION_ENV.keyRef];
  const keyEnv = env[ORG_PROJECTION_ENV.keyEnv];
  const apiKey = await resolveFeatureKey({ provider: providerName, keyRef, keyEnv }, env);
  if (!apiKey) {
    throw new Error(`${ORG_PROJECTION_ENV.enabled}=on but there are no credentials — ${llmKeyAdvice(providerName, ORG_PROJECTION_ENV, env)}`);
  }
  const provider = getLLMProvider(providerName);
  if (!provider) throw new Error(`org-projection: unknown provider "${providerName}"`);
  const config: ProviderConfig = { apiKey, ...(env[ORG_PROJECTION_ENV.baseUrl] ? { baseUrl: env[ORG_PROJECTION_ENV.baseUrl]! } : {}) };
  return async ({ system, user }) => {
    const out = await provider.chat({ model, system, user, json: true, temperature: 0, maxTokens: 1200 }, config);
    return { content: out.content, model: `${providerName}/${model}` };
  };
}
