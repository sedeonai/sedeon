import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { createOrgNode } from '../src/org-node.ts';
import { injectBudget, allocateBudget, getBalance } from '../src/budget.ts';
import { normalizeCurrency, normalizeCurrencyLenient, isKnownCurrency } from '../src/currency.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });
beforeEach(async () => { await openTestDb(); });

describe('Currency registry', () => {
  test('normalizeCurrency: alias→canonical, case/whitespace, throws on disallowed', () => {
    expect(normalizeCurrency('provider_tokens')).toBe('provider_tokens');
    expect(normalizeCurrency('  LLM_Tokens ')).toBe('provider_tokens');
    expect(normalizeCurrency('tokens')).toBe('provider_tokens');
    expect(normalizeCurrency('USD')).toBe('money');
    expect(normalizeCurrency('minutes')).toBe('human_minutes');
    // A name with a different scale is not an alias → rejected (auto-conversion is risky).
    expect(() => normalizeCurrency('human_hours')).toThrow(/unknown currency/);
    expect(() => normalizeCurrency('bananas')).toThrow(/unknown currency/);
    expect(isKnownCurrency('llm_tokens')).toBe(true);
    expect(isKnownCurrency('human_hours')).toBe(false);
  });

  test('aliases merge into one account instead of silently splitting', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cur-merge';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await injectBudget(sql, node, 'provider_tokens', 500);
    await injectBudget(sql, node, 'llm_tokens', 300);
    expect((await getBalance(sql, node, 'provider_tokens')).allocated).toBe(800);
    expect((await getBalance(sql, node, 'tokens')).allocated).toBe(800);
  });

  test('write strict: injecting a disallowed currency throws (no ghost account is created)', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cur-reject';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    await expect(injectBudget(sql, node, 'human_hours', 40)).rejects.toThrow(/unknown currency/);
    await expect(allocateBudget(sql, node, node, 'doge', 10)).rejects.toThrow(/unknown currency/);
    expect((await getBalance(sql, node, 'human_hours')).allocated).toBe(0);
  });

  test('read lenient: querying a disallowed currency returns 0 without throwing', async () => {
    const sql = await openTestDb();
    const ORG = 'org:cur-read';
    await seedOrg(sql, ORG, ['a']);
    const node = await createOrgNode(sql, { trust_domain_id: ORG, label: 'Team' });
    expect((await getBalance(sql, node, 'bananas')).allocated).toBe(0);
    expect(normalizeCurrencyLenient('unknownthing')).toBe('unknownthing');
  });
});
