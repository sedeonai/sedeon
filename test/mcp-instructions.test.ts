import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import type { ResponseGuard } from '../src/mcp-budget.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { seedOrg } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function connect(): Promise<{ instructions: string; budget: ResponseGuard['budget']; close: () => Promise<void> }> {
  const sql = await openTestDb();
  const ORG = `org:instr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  await seedOrg(sql, ORG, ['agent:me']);
  const { privateKey, publicKey } = await generateTestKeyPair();
  const token = (await issueToken(sql, { sub: 'agent:me', caps: ['memory:read'], org: ORG, privateKey })).token;
  const server = await buildMcpServer({ sql, apiToken: token, userId: ORG, publicKey });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'instr', version: '0' });
  await client.connect(ct);
  const budget = (server as unknown as { responseGuard: ResponseGuard }).responseGuard.budget;
  return { instructions: client.getInstructions() ?? '', budget, close: () => client.close() };
}

describe('connection instructions — page size and client limit', () => {
  test('default — 24,000 characters, 64,000 B · keep the Claude Code default of 25,000 tokens · below 12,000 tokens a page does not fit · same values as the guard budget', async () => {
    const c = await connect();
    try {
      expect(c.budget).toEqual({ chars: 24_000, bytes: 64_000 });
      expect(c.instructions).toContain('at most 24,000 characters (64,000 bytes)');
      expect(c.instructions).toContain('MAX_MCP_OUTPUT_TOKENS = 25,000 tokens');
      expect(c.instructions).toContain('Keep that limit at its default or higher: below about 12,000 tokens');
      expect(c.instructions).toContain('result.read');
      expect(c.instructions).toContain('report it to the operator');
    } finally { await c.close(); }
  });

  test('when the operator lowers the page size the instructions follow (the same value is computed once)', async () => {
    process.env['SEDEON_MCP_BUDGET_CHARS'] = '10000';
    try {
      const c = await connect();
      try {
        expect(c.budget.chars).toBe(10_000);
        expect(c.instructions).toContain('at most 10,000 characters');
        expect(c.instructions).toContain('below about 5,000 tokens');
      } finally { await c.close(); }
    } finally { delete process.env['SEDEON_MCP_BUDGET_CHARS']; }
  });
});
