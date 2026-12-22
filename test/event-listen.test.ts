import { test, expect, afterAll } from 'bun:test';
import net from 'node:net';
import postgres from 'postgres';
import { openTestDb, closeTestDb, type DB } from '../src/db.ts';
import { startEventListen } from '../src/event-listen.ts';
import { generateTestKeyPair } from '../src/auth.ts';
import { startTestServer } from './adversarial/_helpers.ts';

afterAll(async () => { await closeTestDb(); });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (pred: () => boolean, ms: number): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return true; await sleep(25); }
  return pred();
};

/** Simulates a half-dead connection — freeze() cuts only the DB side and leaves the client socket open. */
async function halfOpenProxy(target: { host: string; port: number }) {
  const live = new Set<{ client: net.Socket; up: net.Socket; frozen: boolean }>();
  const server = net.createServer((client) => {
    const up = net.connect(target.port, target.host);
    const pair = { client, up, frozen: false };
    live.add(pair);
    client.on('data', (d) => { if (!pair.frozen) up.write(d); });
    up.on('data', (d) => { if (!pair.frozen) client.write(d); });
    up.on('close', () => { if (!pair.frozen) client.destroy(); });
    client.on('close', () => { up.destroy(); live.delete(pair); });
    client.on('error', () => undefined);
    up.on('error', () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    port: (server.address() as net.AddressInfo).port,
    freeze: (): void => { for (const p of live) { p.frozen = true; p.up.destroy(); } },
    close: async (): Promise<void> => {
      for (const p of live) { p.client.destroy(); p.up.destroy(); }
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function dbTarget(sql: DB): { host: string; port: number } {
  const o = sql.options as unknown as { host: string[]; port: number[] };
  return { host: o.host[0] === 'localhost' ? '127.0.0.1' : o.host[0]!, port: Number(o.port[0]) };
}
const listenClientVia = (sql: DB, port: number) => (): DB => postgres({
  ...(sql.options as unknown as Record<string, unknown>), host: ['127.0.0.1'], port: [port], max: 1, idle_timeout: null, max_lifetime: null, fetch_types: false,
} as unknown as postgres.Options<Record<string, postgres.PostgresType>>) as unknown as DB;

test('control — without a heartbeat a half-dead listener silently remains (notifications stop while the state stays live)', async () => {
  const sql = await openTestDb();
  const proxy = await halfOpenProxy(dbTarget(sql));
  const got: string[] = [];
  const l = await startEventListen({ sql, channels: { el_t0: (p) => got.push(p) }, heartbeatMs: 3_600_000, timeoutMs: 1000, open: listenClientVia(sql, proxy.port), log: () => undefined });
  try {
    await sql`SELECT pg_notify('el_t0', 'a')`;
    expect(await until(() => got.includes('a'), 3000)).toBe(true);
    proxy.freeze();
    await sleep(300);
    await sql`SELECT pg_notify('el_t0', 'b')`;
    await sleep(1500);
    expect(got).not.toContain('b');
    expect(l.health().state).toBe('live');
  } finally { await l.stop(); await proxy.close(); }
}, 20_000);

test('a listener whose heartbeat does not return in time is dropped and re-established — one log line each, onListen again, new notifications arrive, health', async () => {
  const sql = await openTestDb();
  const proxy = await halfOpenProxy(dbTarget(sql));
  const got: string[] = [], logs: string[] = [];
  let listens = 0;
  const l = await startEventListen({
    sql, channels: { el_t1: (p) => got.push(p) }, onListen: () => { listens += 1; },
    heartbeatMs: 200, timeoutMs: 300, open: listenClientVia(sql, proxy.port), log: (x) => logs.push(x),
  });
  try {
    expect(l.health().state).toBe('live');
    expect(await until(() => listens === 1, 2000)).toBe(true);
    expect(await until(() => l.health().last_heartbeat_at !== null, 2000)).toBe(true);
    proxy.freeze();
    expect(await until(() => l.health().reconnects === 1 && l.health().state === 'live', 6000)).toBe(true);
    expect(logs.filter((x) => x.includes('LISTEN lost')).length).toBe(1);
    expect(logs.filter((x) => x.includes('LISTEN restored')).length).toBe(1);
    expect(listens).toBe(2);
    await sql`SELECT pg_notify('el_t1', 'after')`;
    expect(await until(() => got.includes('after'), 3000)).toBe(true);
  } finally { await l.stop(); await proxy.close(); }
}, 20_000);

test('even if the first connect fails it backs off and retries', async () => {
  const sql = await openTestDb();
  const proxy = await halfOpenProxy(dbTarget(sql));
  const got: string[] = [], logs: string[] = [];
  let n = 0;
  const open = (): DB => (n++ === 0 ? listenClientVia(sql, 1)() : listenClientVia(sql, proxy.port)());   // the first attempt uses a closed port
  const l = await startEventListen({ sql, channels: { el_t2: (p) => got.push(p) }, heartbeatMs: 200, timeoutMs: 300, open, log: (x) => logs.push(x) });
  try {
    expect(l.health().state).toBe('lost');
    expect(logs.some((x) => x.includes('LISTEN failed'))).toBe(true);
    expect(await until(() => l.health().state === 'live', 6000)).toBe(true);
    await sql`SELECT pg_notify('el_t2', 'x')`;
    expect(await until(() => got.includes('x'), 3000)).toBe(true);
  } finally { await l.stop(); await proxy.close(); }
}, 20_000);

test('D7: a heartbeat or timeout setting that is not a number falls back to the default and says so', async () => {
  const sql = await openTestDb();
  const saved = [process.env['SEDEON_LISTEN_HEARTBEAT_MS'], process.env['SEDEON_LISTEN_TIMEOUT_MS']];
  process.env['SEDEON_LISTEN_HEARTBEAT_MS'] = 'fast';
  process.env['SEDEON_LISTEN_TIMEOUT_MS'] = '0';
  const logs: string[] = [];
  const l = await startEventListen({ sql, channels: { el_d7: () => {} }, log: (x) => logs.push(x) });
  try {
    expect(await until(() => l.health().state === 'live', 3000)).toBe(true);
    await sleep(800);
    expect([l.health().state, l.health().reconnects]).toEqual(['live', 0]);
    expect(logs.filter((x) => x.includes('is not a positive number')).length).toBe(2);
  } finally {
    await l.stop();
    if (saved[0] === undefined) delete process.env['SEDEON_LISTEN_HEARTBEAT_MS']; else process.env['SEDEON_LISTEN_HEARTBEAT_MS'] = saved[0];
    if (saved[1] === undefined) delete process.env['SEDEON_LISTEN_TIMEOUT_MS']; else process.env['SEDEON_LISTEN_TIMEOUT_MS'] = saved[1];
  }
}, 20_000);

test('server /health carries the listener state, and the dedicated connection is visible by application_name', async () => {
  const sql = await openTestDb();
  const { publicKey } = await generateTestKeyPair();
  const { handle, base } = await startTestServer(sql, publicKey);
  try {
    const h = await (await fetch(`${base}/health`)).json() as { ok: boolean; events_listen?: { state: string; reconnects: number } };
    expect(h.ok).toBe(true);
    expect(h.events_listen?.state).toBe('live');
    expect(h.events_listen?.reconnects).toBe(0);
    expect(h.events_listen).not.toHaveProperty('last_error');                    // unauthenticated surface — does not carry the DB error text
    const [r] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'sedeon-listen'`;
    expect(r!.n).toBeGreaterThanOrEqual(1);
  } finally { await handle.stop(); }
}, 20_000);
