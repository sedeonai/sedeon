export const CANONICAL_CURRENCIES: readonly string[] = [
  'provider_tokens',   // LLM and API tokens in total — input and output are not separated
  'human_minutes',     // Minutes only — convert hours with ×60 before entering
  'money',             // Currency kinds are not separated (a single money)
  'gpu_seconds',
];

const CANONICAL_SET = new Set(CANONICAL_CURRENCIES);

/** Add only other names for the same unit — nothing is converted, so a name with a different scale (human_hours, etc.) would make values wrong. */
const CURRENCY_ALIASES: Record<string, string> = {
  llm_tokens: 'provider_tokens',
  provider_token: 'provider_tokens',
  tokens: 'provider_tokens',
  token: 'provider_tokens',
  usd: 'money',
  dollars: 'money',
  human_minute: 'human_minutes',
  minutes: 'human_minutes',
  gpu_second: 'gpu_seconds',
};

function canonicalForm(input: string): string {
  const k = input.trim().toLowerCase();
  return CURRENCY_ALIASES[k] ?? k;
}

export function isKnownCurrency(input: string): boolean {
  return CANONICAL_SET.has(canonicalForm(input));
}

export function unknownCurrencyError(input: string): Error {
  return new Error(`unknown currency '${input}' — allowed: ${CANONICAL_CURRENCIES.join(', ')} (no names with a different scale: e.g. convert human_hours to human_minutes ×60)`);
}

/** Writes are strict — writing under an unknown name permanently splits off a ghost account and silently undercounts the balance. */
export function normalizeCurrency(input: string): string {
  const c = canonicalForm(input);
  if (!CANONICAL_SET.has(c)) throw unknownCurrencyError(input);
  return c;
}

/** Call before commit — throwing after the state has changed makes a retry impossible. */
export function assertKnownCurrency(input: string): void {
  if (!isKnownCurrency(input)) throw unknownCurrencyError(input);
}

/** Reads are lenient — an unknown name just gives an empty result, no harm. */
export function normalizeCurrencyLenient(input: string): string {
  return canonicalForm(input);
}

export function describeCurrencyRegistry(): { canonical: readonly string[]; aliases: Record<string, string> } {
  return { canonical: CANONICAL_CURRENCIES, aliases: { ...CURRENCY_ALIASES } };
}
