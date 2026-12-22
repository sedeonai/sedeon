import { waitFor, settle } from './_wait.ts';
import { test, expect, describe } from 'bun:test';
import {
  createRedisPublisher, createRedisSubscriber,
  createNullPublisher, createNullSubscriber,
  makePublisher, makeSubscriber,
} from '../src/pubsub.ts';

const REDIS_URL = process.env['SEDEON_REDIS_URL'] ?? 'redis://localhost:6379';

async function redisReachable(): Promise<boolean> {
  try {
    const Redis = (await import('ioredis')).default;
    const client = new Redis(REDIS_URL, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 1000,
    });
    await client.connect();
    await client.ping();
    client.disconnect();
    return true;
  } catch { return false; }
}

describe('Phase K-2 — Redis pub/sub', () => {
  test('round trip publish → subscribe callback (needs Redis)', async () => {
    if (!(await redisReachable())) {
      console.warn('  ⚠ Redis unreachable — skip. docker run -d --name sedeon-redis -p 6379:6379 redis:7-alpine');
      return;
    }
    const pub = createRedisPublisher(REDIS_URL);
    const sub = createRedisSubscriber(REDIS_URL);
    try {
      const agent_id = `k2-agent-${Math.random().toString(36).slice(2, 10)}`;
      let received: unknown = null;
      await sub.subscribe(agent_id, (msg) => { received = msg; });
      // there is no signal that the subscribe registered, so wait with sleep — if it is too short, the publish is missed.
      await settle(50, 'time for the subscribe to register with the backend');
      await pub.publish(agent_id, { hello: 'world', n: 42 });
      await waitFor(() => received !== null, { label: 'publish message propagation' });
      expect(received).toEqual({ hello: 'world', n: 42 });
    } finally {
      await sub.close();
      await pub.close();
    }
  });

  test('null backend — publish/subscribe silently skip', async () => {
    const pub = createNullPublisher();
    const sub = createNullSubscriber();
    let cbCalled = 0;
    await sub.subscribe('any-agent', () => { cbCalled++; });
    await pub.publish('any-agent', { test: 'ignored' });
    // absence cannot be waited for by polling — if the time is short it passes falsely instead of failing.
    await settle(50, 'with a null backend, the callback must not arrive within this time');
    expect(cbCalled).toBe(0);
    await sub.close();
    await pub.close();
  });

  test('makePublisher/Subscriber branch on env', async () => {
    const nullPub = makePublisher({});
    const nullSub = makeSubscriber({});
    expect(nullPub).toBeDefined();
    expect(nullSub).toBeDefined();
    await nullPub.publish('x', { y: 1 });
    await nullSub.subscribe('x', () => {});
    await nullPub.close();
    await nullSub.close();

    if (await redisReachable()) {
      const pub = makePublisher({ SEDEON_REDIS_URL: REDIS_URL });
      await pub.close();
    }
  });
});
