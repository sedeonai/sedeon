import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTokenFromEnv } from '../src/auth.ts';
import { mcpTokenFromEnv } from '../src/mcp-server.ts';

function homeWithToken(): string {
  const home = mkdtempSync(join(tmpdir(), 'sedeon-token-home-'));
  mkdirSync(join(home, '.sedeon'));
  writeFileSync(join(home, '.sedeon', 'token'), 'home.token.jwt');
  return home;
}

describe('MCP token source', () => {
  test('MT-1: the CLI falls back to ~/.sedeon/token, the MCP server does not', () => {
    const home = homeWithToken();
    try {
      expect(loadTokenFromEnv({}, { home })).toBe('home.token.jwt');
      expect(mcpTokenFromEnv({}, home)).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('MT-2: the MCP server reads SEDEON_AGENT_TOKEN, then SEDEON_AGENT_TOKEN_FILE', () => {
    const home = homeWithToken();
    const explicit = join(home, 'explicit-token');
    writeFileSync(explicit, 'file.token.jwt\n');
    try {
      expect(mcpTokenFromEnv({ SEDEON_AGENT_TOKEN_FILE: explicit }, home)).toBe('file.token.jwt');
      expect(mcpTokenFromEnv({ SEDEON_AGENT_TOKEN: 'env.token.jwt', SEDEON_AGENT_TOKEN_FILE: explicit }, home)).toBe('env.token.jwt');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
