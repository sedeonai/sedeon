import { test, expect, describe, afterAll, beforeEach, afterEach } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { putCredential } from '../src/agent-credentials.ts';
import { registerAgent } from '../src/principals.ts';
import {
  registerToolProvider, clearToolProviders, collectAdapterTools, adapterUnavailableNote, credentialMissText,
  type ToolProvider, type AdapterTool,
} from '../src/adapter-tools.ts';

/** agents.status is the projection of an active isolation — these tests set the projection directly to exercise the readers of it. */
async function setStatusProjection(sql: DB, agent_id: string, status: 'active' | 'suspended'): Promise<void> {
  await sql`UPDATE agents SET status = ${status} WHERE agent_id = ${agent_id}`;
}

const ORG = 'org:atw', RESIDENT = 'agent:atw-resident';
const KEK = Buffer.alloc(32, 9), OTHER_KEK = Buffer.alloc(32, 3);
const DAY = 86_400_000;
let savedKek: string | undefined;

afterAll(async () => { await closeTestDb(); });
beforeEach(() => { clearToolProviders(); savedKek = process.env['SEDEON_KEK']; process.env['SEDEON_KEK'] = KEK.toString('base64'); });
afterEach(() => {
  clearToolProviders();
  if (savedKek === undefined) delete process.env['SEDEON_KEK']; else process.env['SEDEON_KEK'] = savedKek;
});

/** A provider like drive that offers no tools without a credential. Namespace 'credt' · credential adapter 'credt_store'. */
const provider: ToolProvider = {
  provider: () => 'credt',
  credentialAdapter: () => 'credt_store',
  async toolsFor(host): Promise<AdapterTool[]> {
    if (!(await host.credential())) return [];
    return [{ name: 'credt.read', description: 'read', inputSchema: {}, outbound: false, async handler() { return { content: 'ok' }; } }];
  },
};
async function put(sql: DB, opts: { ts?: number; expires_at?: number; kek?: Buffer } = {}): Promise<void> {
  const ts = opts.ts ?? now();
  await putCredential(sql, { org_id: ORG, agent_id: RESIDENT, adapter: 'credt_store', kind: 'raw_token', secret: 'tok', expires_at: opts.expires_at ?? ts + DAY, ts }, opts.kek ?? KEK);
}
const collect = (sql: DB) => collectAdapterTools({ org_id: ORG, agent_id: RESIDENT }, sql);

describe('something that existed but cannot be used carries the reason', () => {
  test('expired — credential_miss=expired · expiry time · one line the resident reads', async () => {
    const sql = await openTestDb();
    registerToolProvider(provider);
    const t0 = now() - 10 * DAY;
    await put(sql, { ts: t0, expires_at: t0 + DAY });
    const r = await collect(sql);
    expect(r.tools).toEqual([]);
    expect(r.failed).toEqual([{
      provider: 'credt', credential_miss: 'expired', expires_at: t0 + DAY,
      error: `this resident's credt_store credential expired on ${new Date(t0 + DAY).toISOString().slice(0, 10)} — its tools are not offered until an operator renews it`,
    }]);
    expect(adapterUnavailableNote(r.failed)).toBe(`Unavailable external sources: credt — ${r.failed[0]!.error}`);
  });

  test('resident suspended · cannot decrypt (key changed) · cannot open the store (no key)', async () => {
    const sql = await openTestDb();
    registerToolProvider(provider);
    await registerAgent(sql, { agent_id: RESIDENT, kind: 'service', org_id: ORG });
    await put(sql);
    await setStatusProjection(sql, RESIDENT, 'suspended');
    expect((await collect(sql)).failed.map(f => f.credential_miss)).toEqual(['agent_suspended']);
    await setStatusProjection(sql, RESIDENT, 'active');
    expect((await collect(sql)).failed).toEqual([]);
    expect((await collect(sql)).tools.map(t => t.name)).toEqual(['credt.read']);

    process.env['SEDEON_KEK'] = OTHER_KEK.toString('base64');
    expect((await collect(sql)).failed.map(f => f.credential_miss)).toEqual(['undecryptable']);
    delete process.env['SEDEON_KEK'];
    const noKey = await collect(sql);
    expect(noKey.failed.map(f => f.credential_miss)).toEqual(['unopenable']);
    expect(noKey.failed[0]!.error).toBe(credentialMissText('credt_store', 'unopenable'));
  });
});

describe('something that never existed stays quiet · when healthy, the tools appear', () => {
  test('without a credential there is no tool and no failed list · even with no key, no row stays quiet', async () => {
    const sql = await openTestDb();
    registerToolProvider(provider);
    expect(await collect(sql)).toEqual({ tools: [], failed: [] });
    delete process.env['SEDEON_KEK'];
    expect(await collect(sql)).toEqual({ tools: [], failed: [] });
    expect(adapterUnavailableNote([])).toBeNull();
  });

  test('healthy credential — the tools appear and failed is empty', async () => {
    const sql = await openTestDb();
    registerToolProvider(provider);
    await put(sql);
    const r = await collect(sql);
    expect(r.tools.map(t => t.name)).toEqual(['credt.read']);
    expect(r.failed).toEqual([]);
  });
});
