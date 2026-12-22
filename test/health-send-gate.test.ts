import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { registerToolProvider, unregisterToolProvider, installedWriteTools, type ToolProvider, type InstalledProviderMeta } from '../src/adapter-tools.ts';

afterAll(async () => { await closeTestDb(); });

const health = async (port: number) => (await (await fetch(`http://localhost:${port}/health`)).json()) as { send_gate?: Record<string, unknown> };

describe('send gate exposure', () => {
  test('once write tools exist, /health reports that the gate is off', async () => {
    const sql = await openTestDb();
    const srv = await startServer({ sql, port: 0 });
    try {
      expect((await health(srv.server.port!)).send_gate).toEqual({ state: 'off', external_write_tools: 0, unchecked_external_writes: false });
      const p: ToolProvider = { provider: () => 'hgx', toolsFor: async () => [], call: async () => ({ content: [] }) } as unknown as ToolProvider;
      const meta: InstalledProviderMeta = { install_id: 'i', package_id: 'local/hgx', version: '1.0.0', content_sha256: 'x', origin_tier: 'local', origin_basis: 'operator_attested',
        tools: new Map([['reply', { effect: 'write', description: 'reply' }], ['read', { effect: 'read', description: 'read' }]]) } as unknown as InstalledProviderMeta;
      registerToolProvider(p, meta);
      try {
        expect(installedWriteTools()).toEqual(['hgx.reply']);
        expect((await health(srv.server.port!)).send_gate).toEqual({ state: 'off', external_write_tools: 1, unchecked_external_writes: true });
      } finally { unregisterToolProvider('hgx'); }
    } finally { await srv.stop(); }
  });
});
