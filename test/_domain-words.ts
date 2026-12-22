// A word boundary is any character that is not alphanumeric or '_' — a snake_case metric name matches as a whole.

export const DOMAIN_WORDS = ['vellumtrack', 'deskwell', 'saas', 'active_customers', 'retention_rate'] as const;

export function domainHits(text: string): string[] {
  return DOMAIN_WORDS.filter((w) => new RegExp(`(^|[^A-Za-z0-9_])${w}([^A-Za-z0-9_]|$)`, 'i').test(text));
}
