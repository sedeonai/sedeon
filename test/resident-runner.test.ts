import { test, expect, describe, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { generateTestKeyPair, issueToken } from '../src/auth.ts';
import { buildMcpServer } from '../src/mcp-server.ts';
import { EventFeed } from '../src/event-feed.ts';
import { apiResidentEnv, residentMcpEnv } from '../src/resident-runner/resident-env.ts';
import { seedOrg, startTestServer } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

async function serverWith(sql: DB, env: Record<string, string> = {}) {
  process.env['SEDEON_API_REQUIRE_TOKEN'] = 'on';
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  const { privateKey, publicKey } = await generateTestKeyPair();
  const { handle, base } = await startTestServer(sql, publicKey);
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const tok = async (sub: string, org: string) => (await issueToken(sql, { sub, caps: ['messages:read', 'messages:send'], org, privateKey })).token;
  return { handle, base, tok };
}

type Frame = { event: string; data: Record<string, unknown> };
async function open(base: string, token: string, q: string) {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/events/stream?${q}`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
  const frames: Frame[] = [];
  if (res.ok && res.body) {
    void (async () => {
      const reader = res.body!.getReader(); const dec = new TextDecoder(); let buf = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const raw = buf.slice(0, i); buf = buf.slice(i + 2);
            const f: Frame = { event: 'message', data: {} };
            let fields = 0;
            for (const line of raw.split('\n')) {
              if (!line || line.startsWith(':')) continue;
              fields += 1;
              const k = line.indexOf(':'); const field = line.slice(0, k); const val = line.slice(k + 1).replace(/^ /, '');
              if (field === 'event') f.event = val; else if (field === 'data') f.data = JSON.parse(val);
            }
            if (fields > 0) frames.push(f);   // a frame with only comments is not an event (SSE spec)
          }
        }
      } catch { /* disconnected */ }
    })();
  }
  const next = async (pred: (f: Frame) => boolean, ms = 5000): Promise<Frame | undefined> => {
    const end = Date.now() + ms;
    while (Date.now() < end) { const f = frames.find(pred); if (f) return f; await new Promise((r) => setTimeout(r, 30)); }
    return undefined;
  };
  return { res, frames, next, close: () => ac.abort() };
}

describe('one runner per resident', () => {
  test('a holder is required · another holder gets 409 · the same holder may reconnect · the resident consumer stays as is · only the same holder can release', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr1', ['agent:s1']);
    const { handle, base, tok } = await serverWith(sql);
    const t = await tok('agent:s1', 'org:sr1');
    const opened: Array<{ close(): void }> = [];
    try {
      const noHolder = await fetch(`${base}/api/events/stream?consumer=runner`, { headers: { authorization: `Bearer ${t}` } });
      expect(noHolder.status).toBe(400);
      const a = await open(base, t, 'consumer=runner&holder=runner-AAAA1111'); opened.push(a);
      expect(a.res.status).toBe(200);
      expect(await a.next((f) => f.event === 'summary')).toBeDefined();
      const b = await open(base, t, 'consumer=runner&holder=runner-BBBB2222'); opened.push(b);
      expect(b.res.status).toBe(409);
      expect(await b.res.text()).toContain('one per resident');
      const a2 = await open(base, t, 'consumer=runner&holder=runner-AAAA1111'); opened.push(a2);
      expect(a2.res.status).toBe(200);
      const resident = await open(base, t, 'consumer=resident'); opened.push(resident);
      expect(resident.res.status).toBe(200);
      const [row] = await sql<Array<{ stream_holder: string }>>`SELECT stream_holder FROM agent_event_cursors WHERE agent_id = 'agent:s1' AND consumer = 'runner'`;
      expect(row!.stream_holder).toBe('runner-AAAA1111');
      const rel = (holder: string) => fetch(`${base}/api/events/stream/release`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: JSON.stringify({ consumer: 'runner', holder }) }).then((r) => r.json() as Promise<{ released: boolean }>);
      expect((await rel('runner-BBBB2222')).released).toBe(false);
      expect((await rel('runner-AAAA1111')).released).toBe(true);
      const b2 = await open(base, t, 'consumer=runner&holder=runner-BBBB2222'); opened.push(b2);
      expect(b2.res.status).toBe(200);
    } finally { for (const o of opened) o.close(); await handle.stop(); }
  }, 30_000);

  test('when the lease ends another runner takes it · the stream handed over is closed as superseded', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr2', ['agent:s2']);
    const { handle, base, tok } = await serverWith(sql, { SEDEON_EVENT_KEEPALIVE_MS: '150', SEDEON_RUNNER_STREAM_LEASE_MS: '450' });
    const t = await tok('agent:s2', 'org:sr2');
    const opened: Array<{ close(): void }> = [];
    try {
      const a = await open(base, t, 'consumer=runner&holder=runner-AAAA1111'); opened.push(a);
      expect(a.res.status).toBe(200);
      a.close();
      const early = await open(base, t, 'consumer=runner&holder=runner-BBBB2222'); opened.push(early);
      expect(early.res.status).toBe(409);
      await new Promise((r) => setTimeout(r, 600));
      const b = await open(base, t, 'consumer=runner&holder=runner-BBBB2222'); opened.push(b);
      expect(b.res.status).toBe(200);
      await sql`UPDATE agent_event_cursors SET stream_holder = 'runner-CCCC3333', stream_lease_until = ${Date.now() + 60_000} WHERE agent_id = 'agent:s2' AND consumer = 'runner'`;
      const closed = await b.next((f) => f.event === 'closed', 3000);
      expect(closed).toBeDefined();
      expect(String(closed!.data['reason'])).toStartWith('superseded');
    } finally { for (const o of opened) o.close(); await handle.stop(); }
  }, 30_000);
});

describe('resident-side connection (EventFeed)', () => {
  test('409 → conflict (retry) · once acquired the conflict clears · superseded → denied (does not reattach)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr3', ['agent:s3']);
    const { handle, base, tok } = await serverWith(sql, { SEDEON_EVENT_KEEPALIVE_MS: '150', SEDEON_RUNNER_STREAM_LEASE_MS: '450' });
    const t = await tok('agent:s3', 'org:sr3');
    const a = await open(base, t, 'consumer=runner&holder=runner-AAAA1111');
    const feed = new EventFeed({ apiUrl: base, token: t, consumer: 'runner', holder: 'runner-BBBB2222' });
    try {
      expect(a.res.status).toBe(200);
      feed.start();
      let end = Date.now() + 3000;
      while (!feed.state.conflict && Date.now() < end) await new Promise((r) => setTimeout(r, 30));
      expect(feed.state.conflict?.message).toContain('one per resident');
      expect(feed.state.connected).toBe(false);
      a.close();
      end = Date.now() + 8000;
      while (!feed.state.connected && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
      expect(feed.state.connected).toBe(true);
      expect(feed.state.conflict).toBeNull();
      await sql`UPDATE agent_event_cursors SET stream_holder = 'runner-CCCC3333', stream_lease_until = ${Date.now() + 60_000} WHERE agent_id = 'agent:s3' AND consumer = 'runner'`;
      end = Date.now() + 3000;
      while (!feed.state.denied && Date.now() < end) await new Promise((r) => setTimeout(r, 30));
      expect(feed.state.denied).toContain('superseded');
    } finally { feed.stop(); a.close(); await handle.stop(); }
  }, 30_000);
});

describe('resident MCP under the runner', () => {
  const connect = async (underRunner: boolean, base: string, token: string, org: string) => {
    const server = await buildMcpServer({ apiUrl: base, apiToken: token, userId: org, underRunner });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: 'sr', version: '0' });
    await c.connect(ct);
    return c;
  };
  type R = { content: Array<{ type: string; text: string }>; isError?: boolean };

  test('connection guidance · events.wait time-limit sentence — under a runner the turn may end · otherwise call again and wait', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr4', ['agent:s4']);
    const { handle, base, tok } = await serverWith(sql);
    const t = await tok('agent:s4', 'org:sr4');
    const cs: Client[] = [];
    try {
      const run = await connect(true, base, t, 'org:sr4'); cs.push(run);
      expect(run.getInstructions()).toContain('end your turn — the runner starts a new turn');
      const r1 = (await run.callTool({ name: 'events.wait', arguments: { timeout_s: 1 } })) as R;
      expect(JSON.parse(r1.content[0]!.text).note).toContain('you can end your turn');
      const plain = await connect(false, base, t, 'org:sr4'); cs.push(plain);
      expect(plain.getInstructions()).toContain('it is the way to wait when you have nothing to do');
      const r2 = (await plain.callTool({ name: 'events.wait', arguments: { timeout_s: 1 } })) as R;
      expect(JSON.parse(r2.content[0]!.text).note).toContain('call events.wait again to keep waiting');
    } finally { for (const c of cs) await c.close(); await handle.stop(); }
  }, 30_000);
});

describe('resident env via the server', () => {
  test("behind the HTTPS proxy's own CA the MCP server gets the CA file the container was given — through its MCP settings, not the runtime's env", () => {
    const env = residentMcpEnv({ NODE_EXTRA_CA_CERTS: '/sedeon-ca/root.crt', SEDEON_RESIDENT_MCP_API_URL: 'https://sedeon.test' }, { token: 't', apiUrl: 'https://other.test' });
    expect(env['NODE_EXTRA_CA_CERTS']).toBe('/sedeon-ca/root.crt');
    expect(env['SEDEON_API_URL']).toBe('https://sedeon.test');
    expect(env['SEDEON_RESIDENT_RUNNER']).toBe('1');
  });
  test('the MCP env is exactly the token and the API address — the organization is the token\'s — and the runner marker only when asked', () => {
    const env = apiResidentEnv({ token: 't', apiUrl: 'http://host.docker.internal:8787', runner: true });
    expect(Object.keys(env).sort()).toEqual(['SEDEON_AGENT_TOKEN', 'SEDEON_API_URL', 'SEDEON_RESIDENT_RUNNER']);
    expect(env['SEDEON_RESIDENT_RUNNER']).toBe('1');
    expect(Object.keys(residentMcpEnv({ PATH: '/bin', SEDEON_DATABASE_URL: 'postgres://x' }, { token: 't', apiUrl: 'u' })).sort())
      .toEqual(['SEDEON_AGENT_TOKEN', 'SEDEON_API_URL', 'SEDEON_RESIDENT_RUNNER']);
    expect(Object.keys(apiResidentEnv({ token: 't', apiUrl: 'u' })).sort()).toEqual(['SEDEON_AGENT_TOKEN', 'SEDEON_API_URL']);
  });
});

import { mkdtempSync, readFileSync as readF, existsSync as exists } from 'node:fs';
import { join as pjoin } from 'node:path';
import { tmpdir as tmp } from 'node:os';
import { ResidentRunner } from '../src/resident-runner/runner.ts';
import { claudeCodeAdapter, claudeArgs, providerErrorOf, runtimeEnv, signalsOf } from '../src/resident-runner/claude-code.ts';
import { sendMessage } from '../src/messages.ts';
import { createWakeIntent } from '../src/wake-intents.ts';

const FAKE = pjoin(import.meta.dir, 'fixtures', 'fake-claude-stream.ts');
const until = async (f: () => boolean, ms = 8000): Promise<boolean> => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await new Promise((r) => setTimeout(r, 50)); } return f(); };
const jsonl = (p: string): Array<Record<string, unknown>> => (exists(p) ? readF(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : []);

async function startRunner(o: { base: string; token: string; resident: string; mode: string; dir?: string; extra?: Partial<ConstructorParameters<typeof ResidentRunner>[0]>; fakeEnv?: Record<string, string> }) {
  const dir = o.dir ?? mkdtempSync(pjoin(tmp(), 'resident-runner-'));
  const inputs = pjoin(dir, 'inputs.jsonl');
  process.env['SEDEON_RESIDENT_RUNTIME_BIN'] = `bun ${FAKE}`;
  process.env['FAKE_MODE'] = o.mode; process.env['FAKE_STATE_DIR'] = dir; process.env['FAKE_INPUTS_OUT'] = inputs;
  for (const [k, v] of Object.entries(o.fakeEnv ?? {})) process.env[k] = v;
  const runner = new ResidentRunner({ resident: o.resident, apiUrl: o.base, token: o.token, adapter: claudeCodeAdapter, persona: 'persona', stateDir: pjoin(dir, 'state'),
    mcp: { command: ['true'], env: {} }, tickMs: 100, livenessMs: 60_000, backoffMs: 200, ...(o.extra ?? {}) });
  const run = runner.run();
  return { runner, run, dir, inputs: () => jsonl(inputs), ledger: () => jsonl(pjoin(dir, 'state', 'runner-ledger.jsonl')) };
}
const cleanEnv = (): void => { for (const k of ['SEDEON_RESIDENT_RUNTIME_BIN', 'FAKE_MODE', 'FAKE_STATE_DIR', 'FAKE_INPUTS_OUT', 'FAKE_RUNAWAY_N', 'FAKE_RUNAWAY_END', 'FAKE_REFUSE_AT']) delete process.env[k]; };

describe('resident runner', () => {
  test('an event on an idle session starts a new turn — input is one line built by the server + events.wait · once per new event · not added when there is none', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr6', ['agent:s6', 'agent:x6']);
    const { handle, base, tok } = await serverWith(sql);
    const r = await startRunner({ base, token: await tok('agent:s6', 'org:sr6'), resident: 'agent:s6', mode: 'rest' });
    try {
      expect(await until(() => r.inputs().length === 1)).toBe(true);
      await new Promise((x) => setTimeout(x, 300));
      await sendMessage(sql, { from_agent: 'agent:x6', to_agent: 'agent:s6', org_id: 'org:sr6', speech_act: 'REQUEST', scope: 'work', subject: 'HIDDEN-SUBJ', payload: { body: 'HIDDEN-BODY' } });
      expect(await until(() => r.inputs().length === 2)).toBe(true);
      const wake = String(r.inputs()[1]!['content']);
      expect(wake).toContain('message from agent:x6 (REQUEST)');
      expect(wake).toContain('events.wait');
      expect(wake).not.toContain('HIDDEN');
      await new Promise((x) => setTimeout(x, 800));
      expect(r.inputs().length).toBe(2);
      await sendMessage(sql, { from_agent: 'agent:x6', to_agent: 'agent:s6', org_id: 'org:sr6', speech_act: 'INFORM', scope: 'work', subject: 's', payload: { body: 'b' } });
      expect(await until(() => r.inputs().length === 3)).toBe(true);
      const wakes = r.ledger().filter((x) => x['event'] === 'input' && x['kind'] === 'wake');
      expect(wakes.map((x) => x['upto'])).toEqual([1, 2]);
    } finally { await r.runner.stop('test'); await r.run; cleanEnv(); await handle.stop(); }
  }, 40_000);

  test('while waiting (inside events.wait) it does not wake · at shutdown it closes that turn with an interrupt request (no forced kill)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr7', ['agent:s7', 'agent:x7']);
    const { handle, base, tok } = await serverWith(sql);
    const r = await startRunner({ base, token: await tok('agent:s7', 'org:sr7'), resident: 'agent:s7', mode: 'wait' });
    try {
      expect(await until(() => r.ledger().some((x) => x['event'] === 'state' && x['to'] === 'waiting'))).toBe(true);
      await sendMessage(sql, { from_agent: 'agent:x7', to_agent: 'agent:s7', org_id: 'org:sr7', speech_act: 'REQUEST', scope: 'work', subject: 's', payload: { body: 'b' } });
      await new Promise((x) => setTimeout(x, 1200));
      expect(r.inputs().length).toBe(1);
    } finally {
      await r.runner.stop('test'); await r.run;
      const led = r.ledger();
      expect(led.some((x) => x['event'] === 'interrupt' && x['why'] === 'shutdown')).toBe(true);
      expect(led.some((x) => x['event'] === 'killed_at_shutdown')).toBe(false);
      cleanEnv(); await handle.stop();
    }
  }, 40_000);

  test('does not wake for an event already delivered to the resident (server resident cursor)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr8', ['agent:s8', 'agent:x8']);
    const { handle, base, tok } = await serverWith(sql);
    const t8 = await tok('agent:s8', 'org:sr8');
    const r = await startRunner({ base, token: t8, resident: 'agent:s8', mode: 'rest', extra: { tickMs: 1500 } });
    try {
      expect(await until(() => r.ledger().some((x) => x['event'] === 'turn_end'))).toBe(true);
      await new Promise((x) => setTimeout(x, 300));
      await sendMessage(sql, { from_agent: 'agent:x8', to_agent: 'agent:s8', org_id: 'org:sr8', speech_act: 'REQUEST', scope: 'work', subject: 's', payload: { body: 'b' } });
      const ret = await fetch(`${base}/api/events/returned`, { method: 'POST', headers: { authorization: `Bearer ${t8}`, 'content-type': 'application/json' }, body: JSON.stringify({ consumer: 'resident', upto: 1 }) });
      expect(ret.status).toBe(200);
      await new Promise((x) => setTimeout(x, 3200));
      expect(r.inputs().length).toBe(1);
      expect(r.ledger().some((x) => x['event'] === 'input' && x['kind'] === 'wake')).toBe(false);
    } finally { await r.runner.stop('test'); await r.run; cleanEnv(); await handle.stop(); }
  }, 40_000);

  test('restart — an event that came while no runner existed is received by the next runner after the resident cursor and wakes it (resumed session)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr9', ['agent:s9', 'agent:x9']);
    const { handle, base, tok } = await serverWith(sql, { SEDEON_EVENT_KEEPALIVE_MS: '150', SEDEON_RUNNER_STREAM_LEASE_MS: '450' });
    const t9 = await tok('agent:s9', 'org:sr9');
    const dir = mkdtempSync(pjoin(tmp(), 'resident-runner-'));
    const a = await startRunner({ base, token: t9, resident: 'agent:s9', mode: 'rest', dir });
    expect(await until(() => a.ledger().some((x) => x['event'] === 'turn_end'))).toBe(true);
    await a.runner.stop('restart'); await a.run;
    await sendMessage(sql, { from_agent: 'agent:x9', to_agent: 'agent:s9', org_id: 'org:sr9', speech_act: 'REQUEST', scope: 'work', subject: 's', payload: { body: 'b' } });
    const b = await startRunner({ base, token: t9, resident: 'agent:s9', mode: 'rest', dir });
    try {
      expect(await until(() => b.inputs().some((x) => String(x['content']).includes('message from agent:x9')), 12_000)).toBe(true);
      const kinds = b.ledger().filter((x) => x['event'] === 'input').map((x) => x['kind']);
      expect(kinds).toContain('resumed');
      expect(kinds).toContain('wake');
    } finally { await b.runner.stop('test'); await b.run; cleanEnv(); await handle.stop(); }
  }, 40_000);

  test('the second runner exits without starting a session if it cannot take the stream', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr10', ['agent:s10']);
    const { handle, base, tok } = await serverWith(sql);
    const t10 = await tok('agent:s10', 'org:sr10');
    const a = await startRunner({ base, token: t10, resident: 'agent:s10', mode: 'rest' });
    try {
      expect(await until(() => a.inputs().length === 1)).toBe(true);
      const b = await startRunner({ base, token: t10, resident: 'agent:s10', mode: 'rest', extra: { conflictGiveUpMs: 800 } });
      const why = (await b.run).why;
      expect(why).toContain('another runner holds this resident');
      expect(b.ledger().some((x) => x['event'] === 'session_start')).toBe(false);
      expect(b.inputs().length).toBe(0);
    } finally { await a.runner.stop('test'); await a.run; cleanEnv(); await handle.stop(); }
  }, 40_000);

  test('budget — over the hourly limit of normal wake-ups it defers (to the ledger, not discarded)', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr11', ['agent:s11', 'agent:x11']);
    const { handle, base, tok } = await serverWith(sql);
    const r = await startRunner({ base, token: await tok('agent:s11', 'org:sr11'), resident: 'agent:s11', mode: 'rest', extra: { wakePerHour: { normal: 1, urgent: 1 } } });
    try {
      expect(await until(() => r.inputs().length === 1)).toBe(true);
      await new Promise((x) => setTimeout(x, 300));
      await sendMessage(sql, { from_agent: 'agent:x11', to_agent: 'agent:s11', org_id: 'org:sr11', speech_act: 'REQUEST', scope: 'work', subject: 's', payload: { body: 'b' } });
      expect(await until(() => r.inputs().length === 2)).toBe(true);
      await new Promise((x) => setTimeout(x, 300));
      await sendMessage(sql, { from_agent: 'agent:x11', to_agent: 'agent:s11', org_id: 'org:sr11', speech_act: 'REQUEST', scope: 'work', subject: 's2', payload: { body: 'b2' } });
      expect(await until(() => r.ledger().some((x) => x['event'] === 'wake_deferred'))).toBe(true);
      expect(r.inputs().length).toBe(2);
    } finally { await r.runner.stop('test'); await r.run; cleanEnv(); await handle.stop(); }
  }, 40_000);

  test('wake intent — the runner claims the intent of that resident (only its own, without a capability) and wakes it', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr12', ['agent:s12']);
    const { handle, base, tok } = await serverWith(sql);
    const r = await startRunner({ base, token: await tok('agent:s12', 'org:sr12'), resident: 'agent:s12', mode: 'rest' });
    try {
      expect(await until(() => r.inputs().length === 1)).toBe(true);
      await new Promise((x) => setTimeout(x, 300));
      const w = await createWakeIntent(sql, { org_id: 'org:sr12', agent_id: 'agent:s12', reason: 'urgent_report', source_kind: 'urgent_report', source_id: 'R-SR12' });
      expect(await until(() => r.inputs().length === 2)).toBe(true);
      const wake = r.ledger().find((x) => x['event'] === 'input' && x['kind'] === 'wake')!;
      expect(wake['claimed']).toEqual([w.id]);
      const [row] = await sql<Array<{ state: string; claimed_by: string }>>`SELECT state, claimed_by FROM wake_intents WHERE id = ${w.id}`;
      expect(row!.state).toBe('claimed');
      expect(row!.claimed_by).toBe('agent:s12');
    } finally { await r.runner.stop('test'); await r.run; cleanEnv(); await handle.stop(); }
  }, 40_000);

  test('a turn ended by the turn limit is continued at once · not continued when the breaker is open', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr13', ['agent:s13']);
    const { handle, base, tok } = await serverWith(sql);
    const t13 = await tok('agent:s13', 'org:sr13');
    const a = await startRunner({ base, token: t13, resident: 'agent:s13', mode: 'maxturns' });
    try {
      expect(await until(() => a.ledger().filter((x) => x['kind'] === 'max_turns_continue').length >= 2)).toBe(true);
    } finally { await a.runner.stop('test'); await a.run; cleanEnv(); }
    const b = await startRunner({ base, token: t13, resident: 'agent:s13', mode: 'runaway', extra: { breakerPerHour: 20 }, fakeEnv: { FAKE_RUNAWAY_N: '30' } });
    try {
      expect(await until(() => b.ledger().some((x) => x['event'] === 'breaker_open'), 12_000)).toBe(true);
      await new Promise((x) => setTimeout(x, 600));
      expect(b.ledger().some((x) => x['kind'] === 'max_turns_continue')).toBe(false);
    } finally { await b.runner.stop('test'); await b.run; cleanEnv(); await handle.stop(); }
  }, 60_000);
});

describe('model provider refusals', () => {
  const msg = (sql: DB, from: string, to: string, org: string) =>
    sendMessage(sql, { from_agent: from, to_agent: to, org_id: org, speech_act: 'REQUEST', scope: 'work', subject: 's', payload: { body: 'b' } });
  const span = (x: Record<string, unknown>): number => Number(x['until']) - Number(x['t']);

  test('a refused credential is an error turn in the ledger and a line in the log · wakes are held, twice as long each time · a turn that works again clears it and the next hold starts over', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr19', ['agent:s19', 'agent:x19']);
    const { handle, base, tok } = await serverWith(sql);
    let offset = 0;
    const lines: string[] = [];
    const r = await startRunner({ base, token: await tok('agent:s19', 'org:sr19'), resident: 'agent:s19', mode: 'refused', fakeEnv: { FAKE_REFUSE_AT: '1,2,4' },
      extra: { now: () => Date.now() + offset, report: (l) => { lines.push(l); } } });
    const holds = () => r.ledger().filter((x) => x['event'] === 'refused_hold');
    try {
      expect(await until(() => holds().length === 1)).toBe(true);
      expect(r.ledger().find((x) => x['event'] === 'turn_end')).toMatchObject({ outcome: 'error', text: 'Invalid API key · Fix external API key',
        error: { cause: 'credential', code: 'authentication_failed', status: 401 } });
      expect(Math.abs(span(holds()[0]!) - 15 * 60_000)).toBeLessThan(1000);
      expect(lines).toEqual([expect.stringContaining("refused this resident's credential (authentication_failed, HTTP 401): Invalid API key · Fix external API key — no wakes for 15 min")]);
      await msg(sql, 'agent:x19', 'agent:s19', 'org:sr19');
      await new Promise((x) => setTimeout(x, 1200));
      expect(r.inputs().length).toBe(1);
      offset = 16 * 60_000;
      expect(await until(() => holds().length === 2)).toBe(true);
      expect(r.inputs().length).toBe(2);
      expect(Math.abs(span(holds()[1]!) - 30 * 60_000)).toBeLessThan(1000);
      expect(lines[1]).toContain('no wakes for 30 min');
      offset = 47 * 60_000;
      await msg(sql, 'agent:x19', 'agent:s19', 'org:sr19');
      expect(await until(() => r.ledger().some((x) => x['event'] === 'refused_cleared'))).toBe(true);
      expect(r.inputs().length).toBe(3);
      expect(lines[2]).toContain("accepted this resident's turns again");
      await msg(sql, 'agent:x19', 'agent:s19', 'org:sr19');
      expect(await until(() => holds().length === 3)).toBe(true);
      expect(Math.abs(span(holds()[2]!) - 15 * 60_000)).toBeLessThan(1000);
      expect(lines[3]).toContain('no wakes for 15 min');
      expect(r.ledger().filter((x) => x['event'] === 'turn_end').map((x) => x['outcome'])).toEqual(['error', 'error', 'success', 'error']);
    } finally { await r.runner.stop('test'); await r.run; cleanEnv(); await handle.stop(); }
  }, 40_000);

  test('another error from the model provider is an error turn and a line on stderr (the container log), without holding wakes', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr20', ['agent:s20', 'agent:x20']);
    const { handle, base, tok } = await serverWith(sql);
    const seen: string[] = [];
    const stderr = console.error;
    console.error = (...a: unknown[]) => { seen.push(a.map(String).join(' ')); };
    const lines = () => seen.filter((l) => l.startsWith('resident run:'));
    const r = await startRunner({ base, token: await tok('agent:s20', 'org:sr20'), resident: 'agent:s20', mode: 'apierror' });
    try {
      expect(await until(() => r.ledger().some((x) => x['event'] === 'turn_end'))).toBe(true);
      expect(r.ledger().find((x) => x['event'] === 'turn_end')).toMatchObject({ outcome: 'error', error: { cause: 'other', code: 'server_error', status: 500 } });
      expect(lines()).toEqual(['resident run: a turn ended with an error from the model provider (server_error, HTTP 500): API Error: 500 Internal server error']);
      await msg(sql, 'agent:x20', 'agent:s20', 'org:sr20');
      expect(await until(() => r.inputs().length === 2)).toBe(true);
      expect(r.ledger().some((x) => x['event'] === 'refused_hold')).toBe(false);
    } finally { console.error = stderr; await r.runner.stop('test'); await r.run; cleanEnv(); await handle.stop(); }
  }, 40_000);

  test('the lines Claude Code writes for a refused call end the turn as an error, not a success · the code belongs to that turn only', () => {
    const turn = {};
    const refused = { type: 'assistant', error: 'authentication_failed', api_error_status: 401, message: { id: 'm9', model: '<synthetic>', content: [{ type: 'text', text: 'Invalid API key · Fix external API key' }] } };
    expect(signalsOf(refused, turn)).toEqual([{ type: 'model_call', id: 'm9' }, { type: 'generating' }]);
    expect(signalsOf({ type: 'result', subtype: 'success', is_error: true, api_error_status: 401, result: 'Invalid API key · Fix external API key' }, turn)).toEqual([
      { type: 'turn_end', outcome: 'error', text: 'Invalid API key · Fix external API key', error: { cause: 'credential', code: 'authentication_failed', status: 401 } }]);
    expect(signalsOf({ type: 'result', subtype: 'success', is_error: true, result: 'x' }, turn)).toEqual([{ type: 'turn_end', outcome: 'error', text: 'x', error: { cause: 'other', code: null, status: null } }]);
    expect(signalsOf({ type: 'result', subtype: 'success', is_error: false, result: 'done' }, turn)).toEqual([{ type: 'turn_end', outcome: 'success', text: 'done' }]);
    expect(providerErrorOf(null, 401).cause).toBe('credential');
    expect(providerErrorOf('authentication_failed', null).cause).toBe('credential');
    expect(providerErrorOf('billing_error', 400).cause).toBe('billing');
    expect(providerErrorOf('server_error', 500).cause).toBe('other');
  });
});

describe('Claude Code adapter (pure)', () => {
  test('arguments · env allowance · stream-json → signals', () => {
    const opts = { resident: 'agent:z', persona: 'PERSONA', contract: 'CONTRACT', mcp: { command: ['bun', 'x'], env: {} }, stateDir: '/state', model: 'm',
      resumeId: 'sess-1', credential: { value: 'v', kind: 'oauth' as const }, maxTurns: 200, hooks: { preCompact: "it's", afterCompact: 'b' } };
    const args = claudeArgs(opts, '/tmp/mcp.json', '/p');
    for (const f of ['--input-format', '--output-format', '--strict-mcp-config', '--max-turns', '--settings', '--plugin-dir']) expect(args).toContain(f);
    expect(args[args.indexOf('--append-system-prompt') + 1]).toBe('PERSONA\n\nCONTRACT');
    expect(args[args.indexOf('--resume') + 1]).toBe('sess-1');
    expect(args[args.indexOf('--mcp-config') + 1]).toBe('/tmp/mcp.json');
    const env = runtimeEnv(opts, { PATH: '/bin', HOME: '/h', SEDEON_DATABASE_URL: 'postgres://x', OPENROUTER_API_KEY: 'k', SEDEON_KEK: 'k' });
    expect(Object.keys(env).sort()).toEqual(['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'HOME', 'PATH']);
    expect(Object.keys(runtimeEnv({ ...opts, credential: { value: 'v', kind: 'api_key' } }, {}))).toContain('ANTHROPIC_API_KEY');
    expect(signalsOf({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'mcp__sedeon__events_wait' }] } }))
      .toEqual([{ type: 'model_call', id: 'm1' }, { type: 'tool_start', id: 't1', name: 'mcp__sedeon__events_wait', wait: true }]);
    expect(signalsOf({ type: 'result', subtype: 'error_max_turns', is_error: true })).toEqual([{ type: 'turn_end', outcome: 'max_turns' }]);
    expect(signalsOf({ type: 'result', subtype: 'error_during_execution', is_error: true })).toEqual([{ type: 'turn_end', outcome: 'interrupted' }]);
    expect(signalsOf({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your weekly limit" })[0]).toMatchObject({ outcome: 'limit', limit: 'weekly' });
    expect(signalsOf({ type: 'system', subtype: 'init', session_id: 's' })).toEqual([{ type: 'session', id: 's' }]);
    expect(signalsOf({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.4 } } } })).toEqual([{ type: 'usage', fiveHour: 0.4 }]);
  });
});

describe('wake decision · budget (pure — one place for the decision rule)', () => {
  test('idle state only · no piling up · only after the resident cursor · only what is released · not twice for the same seq · urgent marking', async () => {
    const { wakeDecision, wakeInput } = await import('../src/resident-runner/wake.ts');
    const ev = (seq: number, o: Partial<{ urgent: boolean; release_at: number; kind: string }> = {}) => ({
      seq, kind: o.kind ?? 'message', line: `message from agent:x (REQUEST) #${seq}`, source_kind: 'message', source_id: `m${seq}`, group_key: `g${seq}`,
      urgent: o.urgent ?? false, created_at: 1, ...(o.release_at !== undefined ? { release_at: o.release_at } : {}) });
    const base = { state: 'resting' as const, inputPending: false, residentReturned: 0, lastWokenSeq: 0, events: [ev(1), ev(2)], t: 1000 };
    expect(wakeDecision(base)).toMatchObject({ wake: true, upto: 2, urgent: false });
    for (const st of ['waiting', 'active', 'tool_busy', 'recovering', 'starting', 'unavailable'] as const) expect(wakeDecision({ ...base, state: st }).wake).toBe(false);
    expect(wakeDecision({ ...base, inputPending: true }).wake).toBe(false);
    expect(wakeDecision({ ...base, residentReturned: 2 }).wake).toBe(false);
    const part = wakeDecision({ ...base, residentReturned: 1 });
    expect(part.wake && part.batch.map((e) => e.seq)).toEqual([2]);
    expect(wakeDecision({ ...base, lastWokenSeq: 2 }).wake).toBe(false);
    expect(wakeDecision({ ...base, lastWokenSeq: 1 })).toMatchObject({ wake: true, upto: 2 });
    expect(wakeDecision({ ...base, events: [ev(1, { release_at: 5000 })] }).wake).toBe(false);
    expect(wakeDecision({ ...base, events: [ev(1, { release_at: 500 })] }).wake).toBe(true);
    expect(wakeDecision({ ...base, events: [ev(1), ev(2, { urgent: true })] })).toMatchObject({ urgent: true });
    expect(wakeInput([ev(1)])).toContain('events.wait');
  });

  test('budget — normal and urgent are counted separately · released after an hour', async () => {
    const { WakeBudget } = await import('../src/resident-runner/wake.ts');
    const b = new WakeBudget(pjoin(mkdtempSync(pjoin(tmp(), 'wake-budget-')), 'b.jsonl'), { normal: 1, urgent: 1 });
    expect(b.allows(false, 1000)).toBe(true);
    b.note(false, 1000);
    expect(b.allows(false, 2000)).toBe(false);
    expect(b.allows(true, 2000)).toBe(true);
    b.note(true, 2000);
    expect(b.allows(true, 3000)).toBe(false);
    expect(b.allows(false, 1000 + 3_600_001)).toBe(true);
  });
});

describe('runtime declaration', () => {
  test('does not start when the runtime cannot take live input (does not run under false pretenses)', async () => {
    let started = false;
    const adapter = { name: 'one-shot', guarantees: { liveInput: 'no' as const, interrupt: 'no' as const, resume: 'no' as const, stateSignals: 'best-effort' as const, credentialRefresh: 'restart' as const },
      start: () => { started = true; throw new Error('should not start'); } };
    const dir = mkdtempSync(pjoin(tmp(), 'resident-runner-'));
    const r = new ResidentRunner({ resident: 'agent:z', apiUrl: 'http://127.0.0.1:9', token: 't', adapter, persona: 'p', stateDir: dir, mcp: { command: ['true'], env: {} } });
    const out = await r.run();
    expect(out.why).toContain('does not accept live input');
    expect(started).toBe(false);
  });
});

describe('subscription usage · pause', () => {
  test('records the usage reported by the runtime in the ledger · stops waking at or above the threshold', async () => {
    const sql = await openTestDb();
    await seedOrg(sql, 'org:sr18', ['agent:s18', 'agent:x18']);
    const { handle, base, tok } = await serverWith(sql);
    const r = await startRunner({ base, token: await tok('agent:s18', 'org:sr18'), resident: 'agent:s18', mode: 'hot', extra: { pauseAtUtilization: 0.8, resumeAtUtilization: 0.5 } });
    try {
      expect(await until(() => r.ledger().some((x) => x['event'] === 'usage'))).toBe(true);
      expect(r.ledger().find((x) => x['event'] === 'usage')!['five_hour']).toBe(0.9);
      expect(await until(() => r.ledger().some((x) => x['event'] === 'pause'))).toBe(true);
      await sendMessage(sql, { from_agent: 'agent:x18', to_agent: 'agent:s18', org_id: 'org:sr18', speech_act: 'REQUEST', scope: 'work', subject: 's', payload: { body: 'b' } });
      await new Promise((x) => setTimeout(x, 1200));
      expect(r.ledger().some((x) => x['event'] === 'input' && x['kind'] === 'wake')).toBe(false);
    } finally { await r.runner.stop('test'); await r.run; cleanEnv(); await handle.stop(); }
  }, 40_000);
});
