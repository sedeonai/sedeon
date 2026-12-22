// The list is per resident and the server performs the call; the read/write log is written in one place (invokeAdapterTool), same as direct mode.
import { test, expect, describe, afterAll, beforeEach } from 'bun:test';
import { openTestDb, closeTestDb } from '../src/db.ts';
import { startServer } from '../src/server.ts';
import { issueToken, generateTestKeyPair } from '../src/auth.ts';
import { registerToolProvider, clearToolProviders } from '../src/adapter-tools.ts';
import type { AdapterHost, AdapterTool, ToolProvider } from '../src/adapter-tools.ts';
import { producedByOrg } from '../src/resource-writes.ts';
import { resourcesReadBy } from '../src/resource-reads.ts';
import { z } from 'zod';

const ORG = 'org:art';
const RESIDENT = 'agent:alice';
const OTHER = 'agent:bob';
const DOC = 'fake:doc:1';

const fake: ToolProvider = {
  provider: () => 'fake',
  async toolsFor(host: AdapterHost): Promise<AdapterTool[]> {
    if (host.ctx.agent_id !== RESIDENT) return [];
    return [{
      name: 'fake.read',
      description: 'read a fake doc',
      inputSchema: { id: z.string().min(1).describe('doc id'), limit: z.number().int().optional() },
      async handler(input) {
        if (input['id'] !== DOC) return { content: 'denied', isError: true };
        return { content: 'body', acquired: [{ resource_id: DOC }] };
      },
    }, {
      name: 'fake.write',
      description: 'write a fake doc',
      inputSchema: { id: z.string().min(1), text: z.string() },
      async handler(input) {
        return { content: 'ok', produced: [{ resource_id: String(input['id']), kind: 'append' }] };
      },
    }];
  },
};

let stop: (() => Promise<void>) | null = null;
beforeEach(async () => { await openTestDb(); clearToolProviders(); registerToolProvider(fake); });
afterAll(async () => { if (stop) await stop(); clearToolProviders(); await closeTestDb(); });

async function boot(): Promise<{ base: string; tok: (sub: string) => Promise<string>; done: () => Promise<void> }> {
  const sql = await openTestDb();
  const { privateKey, publicKey } = await generateTestKeyPair();
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const handle = await startServer({ sql, publicKey, port: 0 });   // the OS picks a free port — a random one can collide with a port in use
  const port = handle.server.port;
  stop = handle.stop;
  return {
    base: `http://localhost:${port}`,
    tok: async (sub: string) => (await issueToken(sql, { sub, caps: ['memory:read'], privateKey, org: ORG })).token,
    done: async () => { await handle.stop(); stop = null; delete process.env['SEDEON_API_REQUIRE_TOKEN']; },
  };
}

describe('adapter tool REST surface', () => {
  test('the list is **per resident** — empty for a resident without a credential', async () => {
    const { base, tok, done } = await boot();
    try {
      const mine = await (await fetch(`${base}/api/adapter-tools`, { headers: { Authorization: `Bearer ${await tok(RESIDENT)}` } })).json() as { tools: Array<{ name: string }> };
      expect(mine.tools.map((t) => t.name).sort()).toEqual(['fake.read', 'fake.write']);
      const theirs = await (await fetch(`${base}/api/adapter-tools`, { headers: { Authorization: `Bearer ${await tok(OTHER)}` } })).json() as { tools: unknown[] };
      expect(theirs.tools).toEqual([]);
    } finally { await done(); }
  });

  test('the schema crosses as JSON Schema (required/description survive)', async () => {
    const { base, tok, done } = await boot();
    try {
      const r = await (await fetch(`${base}/api/adapter-tools`, { headers: { Authorization: `Bearer ${await tok(RESIDENT)}` } })).json() as { tools: Array<{ name: string; input_schema: Record<string, unknown> }> };
      const read = r.tools.find((t) => t.name === 'fake.read')!;
      const props = read.input_schema['properties'] as Record<string, Record<string, unknown>>;
      expect(props['id']!['type']).toBe('string');
      expect(props['id']!['description']).toBe('doc id');
      expect(read.input_schema['required']).toEqual(['id']);
    } finally { await done(); }
  });

  test('the call runs on the server and **the read log is kept on the server**', async () => {
    const { base, tok, done } = await boot();
    const sql = await openTestDb();
    try {
      const res = await fetch(`${base}/api/adapter-tools/fake.read`, {
        method: 'POST', headers: { Authorization: `Bearer ${await tok(RESIDENT)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: DOC }),
      });
      const body = await res.json() as { content: string; is_error: boolean };
      expect(body.is_error).toBe(false);
      expect(body.content).toBe('body');
      const reads = await resourcesReadBy(sql, { agent_id: RESIDENT, org_id: ORG });
      expect(reads.map((r) => r.resource_id)).toContain(DOC);
    } finally { await done(); }
  });

  test('a write is kept in the write log, and **a failed call is not**', async () => {
    const { base, tok, done } = await boot();
    const sql = await openTestDb();
    try {
      const t = await tok(RESIDENT);
      await fetch(`${base}/api/adapter-tools/fake.write`, {
        method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'fake:doc:w', text: 'x' }),
      });
      expect((await producedByOrg(sql, 'fake:doc:w', { org_id: ORG })).by).toEqual([RESIDENT]);

      const bad = await fetch(`${base}/api/adapter-tools/fake.read`, {
        method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'fake:doc:nope' }),
      });
      expect((await bad.json() as { is_error: boolean }).is_error).toBe(true);
      const reads = await resourcesReadBy(sql, { agent_id: RESIDENT, org_id: ORG });
      expect(reads.map((r) => r.resource_id)).not.toContain('fake:doc:nope');
    } finally { await done(); }
  });

  test('404 means "not available to that resident"', async () => {
    const { base, tok, done } = await boot();
    try {
      const r = await fetch(`${base}/api/adapter-tools/fake.read`, {
        method: 'POST', headers: { Authorization: `Bearer ${await tok(OTHER)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: DOC }),
      });
      expect(r.status).toBe(404);
    } finally { await done(); }
  });

  test('without a token even the list cannot be seen (auth is on by default)', async () => {
    const { base, done } = await boot();
    try {
      expect((await fetch(`${base}/api/adapter-tools`)).status).toBe(401);
    } finally { await done(); }
  });
});
