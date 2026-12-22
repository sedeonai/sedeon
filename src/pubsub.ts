import Redis from 'ioredis';

export interface PubSubPublisher {
  publish(agent_id: string, payload: unknown): Promise<void>;
  close(): Promise<void>;
}

export interface PubSubSubscriber {
  subscribe(agent_id: string, cb: (msg: unknown) => void): Promise<void>;
  unsubscribe(agent_id: string): Promise<void>;
  close(): Promise<void>;
}

const CHANNEL_PREFIX = 'sedeon:agent:';
function channelFor(agent_id: string): string { return `${CHANNEL_PREFIX}${agent_id}`; }

export function createRedisPublisher(url: string): PubSubPublisher {
  const client = new Redis(url, { lazyConnect: false, maxRetriesPerRequest: 1 });
  return {
    async publish(agent_id, payload) {
      const json = JSON.stringify(payload);
      await client.publish(channelFor(agent_id), json);
    },
    async close() { client.disconnect(); },
  };
}

export function createRedisSubscriber(url: string): PubSubSubscriber {
  // a connection in subscriber mode cannot run ordinary commands, so a separate one is opened.
  const sub = new Redis(url, { lazyConnect: false, maxRetriesPerRequest: 1 });
  const callbacks = new Map<string, (msg: unknown) => void>();
  sub.on('message', (channel: string, message: string) => {
    if (!channel.startsWith(CHANNEL_PREFIX)) return;
    const agent_id = channel.slice(CHANNEL_PREFIX.length);
    const cb = callbacks.get(agent_id);
    if (!cb) return;
    try { cb(JSON.parse(message)); } catch { cb(message); }
  });
  return {
    async subscribe(agent_id, cb) {
      callbacks.set(agent_id, cb);
      await sub.subscribe(channelFor(agent_id));
    },
    async unsubscribe(agent_id) {
      callbacks.delete(agent_id);
      await sub.unsubscribe(channelFor(agent_id));
    },
    async close() { sub.disconnect(); },
  };
}

export function createNullPublisher(): PubSubPublisher {
  return {
    async publish() { },
    async close() { },
  };
}

export function createNullSubscriber(): PubSubSubscriber {
  return {
    async subscribe() { },
    async unsubscribe() { },
    async close() { },
  };
}

export function makePublisher(env: NodeJS.ProcessEnv = process.env): PubSubPublisher {
  const url = env['SEDEON_REDIS_URL'];
  return url ? createRedisPublisher(url) : createNullPublisher();
}

export function makeSubscriber(env: NodeJS.ProcessEnv = process.env): PubSubSubscriber {
  const url = env['SEDEON_REDIS_URL'];
  return url ? createRedisSubscriber(url) : createNullSubscriber();
}
