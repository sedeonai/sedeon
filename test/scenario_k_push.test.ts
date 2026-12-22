import { wsProtocols } from './_ws.ts';
import { waitFor, settle } from './_wait.ts';
import { test, expect, describe, afterAll } from 'bun:test';
import { openTestDb, closeTestDb, now } from '../src/db.ts';
import { generateTestKeyPair, issueToken, clearRevokedForTest } from '../src/auth.ts';
import { startServer, clearConnectionsForTest } from '../src/server.ts';
import {
  createRedisPublisher, createRedisSubscriber, createNullPublisher, createNullSubscriber,
} from '../src/pubsub.ts';
import { queryAudit } from '../src/perms.ts';

afterAll(async () => { await closeTestDb(); });

const REDIS_URL = process.env['SEDEON_REDIS_URL'] ?? 'redis://localhost:6379';

async function redisReachable(): Promise<boolean> {
  try {
    const Redis = (await import('ioredis')).default;
    const client = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 1000 });
    await client.connect();
    await client.ping();
    client.disconnect();
    return true;
  } catch { return false; }
}

function randomPort(): number { return 19000 + Math.floor(Math.random() * 1000); }

async function waitWsOpen(ws: WebSocket, timeoutMs = 2000): Promise<void> {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('ws open timeout')), timeoutMs);
    ws.onopen = () => { clearTimeout(to); resolve(); };
    ws.onerror = (e) => { clearTimeout(to); reject(new Error(`ws error: ${String(e)}`)); };
  });
}

async function waitPush(ws: WebSocket, timeoutMs = 2000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('push timeout')), timeoutMs);
    const onMsg = (e: MessageEvent) => {
      try {
        const data = JSON.parse(typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data as ArrayBuffer));
        if (data?.type === 'push') {
          clearTimeout(to);
          ws.removeEventListener('message', onMsg);
          resolve(data.payload);
        }
      } catch { /* skip */ }
    };
    ws.addEventListener('message', onMsg);
  });
}

describe('end-to-end push scenario', () => {
  test('Pat→Erin send → Erin receives the push immediately (Redis)', async () => {
    if (!(await redisReachable())) {
      console.warn('  ⚠ Redis unreachable — skip');
      return;
    }
    const sql = await openTestDb();
    clearConnectionsForTest();
    clearRevokedForTest();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const publisher = createRedisPublisher(REDIS_URL);
    const subscriber = createRedisSubscriber(REDIS_URL);

    const originalEnv = process.env['SEDEON_PUSH_ENABLED'];
    process.env['SEDEON_PUSH_ENABLED'] = 'on';

    const handle = await startServer({ sql, publicKey, port, publisher, subscriber });
    try {
      const erinToken = await issueToken(sql, {
        sub: 'agent:erin', caps: ['messages:read', 'messages:send'], privateKey,
      });
      const erinWs = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(erinToken.token));
      await waitWsOpen(erinWs);
      // there is no signal that the Redis SUBSCRIBE round trip finished, so wait with sleep — if it is too short the message below is missed.
      await settle(200, 'time for the Redis SUBSCRIBE round-trip to finish');

      const patToken = await issueToken(sql, {
        sub: 'agent:pat', caps: ['messages:send'], privateKey,
      });
      const patWs = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(patToken.token));
      await waitWsOpen(patWs);

      const pushP = waitPush(erinWs, 3000);

      const scope = `k5-1:org:${Math.random().toString(36).slice(2, 10)}`;
      const sinceMark = now();
      const sendStart = Date.now();
      patWs.send(JSON.stringify({
        type: 'send', req_id: 'r1',
        payload: { to_agent: 'agent:erin', speech_act: 'ASK', subject: 'feasibility?', scope },
      }));

      const pushPayload = await pushP;
      const latency = Date.now() - sendStart;
      console.error(`  end-to-end push latency: ${latency}ms`);
      expect(pushPayload).toMatchObject({
        type: 'push',
        from_agent: 'agent:pat',
        speech_act: 'ASK',
        scope,
      });

      // fire-and-forget, so wait until the thing to assert exists.
      await waitFor(async () => (await queryAudit(sql, { op: 'PUSH_SENT', since: sinceMark })).length >= 1,
        { label: 'PUSH_SENT audit record' });
      const pushSents = await queryAudit(sql, { op: 'PUSH_SENT', since: sinceMark });
      expect(pushSents.length).toBeGreaterThanOrEqual(1);

      patWs.close();
      erinWs.close();
      await settle(200, 'time for the server to process the ws close before handle.stop()');
    } finally {
      await handle.stop();
      await publisher.close();
      await subscriber.close();
      if (originalEnv === undefined) delete process.env['SEDEON_PUSH_ENABLED'];
      else process.env['SEDEON_PUSH_ENABLED'] = originalEnv;
    }
  });

  test('null backend (Redis not configured) → push skipped, only send works', async () => {
    const sql = await openTestDb();
    clearConnectionsForTest();
    clearRevokedForTest();
    const { privateKey, publicKey } = await generateTestKeyPair();
    const port = randomPort();
    const publisher = createNullPublisher();
    const subscriber = createNullSubscriber();

    const originalEnv = process.env['SEDEON_PUSH_ENABLED'];
    process.env['SEDEON_PUSH_ENABLED'] = 'on';

    const handle = await startServer({ sql, publicKey, port, publisher, subscriber });
    try {
      const patToken = await issueToken(sql, {
        sub: 'agent:pat', caps: ['messages:send'], privateKey,
      });
      const patWs = new WebSocket(`ws://localhost:${port}/ws`, wsProtocols(patToken.token));
      await waitWsOpen(patWs);
      const scope = `k5-2:org:${Math.random().toString(36).slice(2, 10)}`;
      const respP = new Promise<{ ok: boolean; data?: unknown }>((resolve) => {
        patWs.addEventListener('message', (e) => {
          try {
            const d = JSON.parse(typeof e.data === 'string' ? e.data : new TextDecoder().decode(e.data as ArrayBuffer));
            if (d.type === 'response') resolve(d);
          } catch { /* skip */ }
        }, { once: true });
      });
      patWs.send(JSON.stringify({
        type: 'send', req_id: 'r2',
        payload: { to_agent: 'agent:erin', speech_act: 'INFORM', scope, subject: 'k5-2' },
      }));
      const resp = await respP;
      expect(resp.ok).toBe(true);
      patWs.close();
      await settle(100, 'time for the server to process the ws close before handle.stop()');
    } finally {
      await handle.stop();
      await publisher.close();
      await subscriber.close();
      if (originalEnv === undefined) delete process.env['SEDEON_PUSH_ENABLED'];
      else process.env['SEDEON_PUSH_ENABLED'] = originalEnv;
    }
  });
});
