import { env } from '../../config/env';

// Bun 1.4.5 runtime exposes psubscribe/punsubscribe on Bun.RedisClient.prototype
// even if older @types/bun declarations omit them.
type PatternPubSubListener = (message: string, channel: string, pattern: string) => void;
type NativeRedisClient = Bun.RedisClient & {
  psubscribe(pattern: string, listener: PatternPubSubListener): Promise<number>;
  punsubscribe(pattern?: string, listener?: PatternPubSubListener): Promise<void>;
};

// Uint32 max ceiling verified in Bun 1.4.5 (Infinity / MAX_SAFE_INTEGER throw RangeError).
// At Bun's 2s max exponential backoff, 2^31-1 retries ≈ 136 years (effectively infinite).
const REDIS_MAX_RETRIES = 2_147_483_647;

// ============================================================================
// CLIENTS (Native Bun.RedisClient — Zig/Rust RESP client with auto-pipelining)
// ============================================================================

/** Main Redis/Dragonfly client for cache, sessions, rate limiting, and publishing. */
export const redis = new Bun.RedisClient(env.REDIS_URL, {
  autoReconnect: true,
  maxRetries: REDIS_MAX_RETRIES,
  enableAutoPipelining: true,
  enableOfflineQueue: true,
});

/** Dedicated subscriber client (EXCLUSIVE for SUBSCRIBE/PSUBSCRIBE — Redis protocol requirement). */
export const redisSub = new Bun.RedisClient(env.REDIS_URL, {
  autoReconnect: true,
  maxRetries: REDIS_MAX_RETRIES,
  idleTimeout: 0, // Never close idle SSE pub/sub connection
  enableAutoPipelining: false,
  enableOfflineQueue: true,
}) as NativeRedisClient;

// ============================================================================
// CENTRALIZED PUB/SUB DISPATCHERS & RECONNECT RESUBSCRIPTION
// ============================================================================

type ChannelCallback = (message: string) => void;
type PatternCallback = (pattern: string, channel: string, message: string) => void;

const channelHandlers = new Map<string, Set<ChannelCallback>>();
const channelDispatchers = new Map<string, (message: string, channel: string) => void>();

const patternHandlers = new Map<string, Set<PatternCallback>>();
const patternDispatchers = new Map<string, PatternPubSubListener>();

let subConnectedOnce = false;
let isShuttingDown = false;

function getOrCreateChannelDispatcher(channel: string) {
  let dispatcher = channelDispatchers.get(channel);
  if (!dispatcher) {
    dispatcher = (message: string, incomingChannel: string) => {
      const handlers = channelHandlers.get(incomingChannel) ?? channelHandlers.get(channel);
      if (!handlers) return;
      for (const handler of handlers) {
        try {
          handler(message);
        } catch (err) {
          console.error(`Error in Redis handler for ${incomingChannel}:`, err);
        }
      }
    };
    channelDispatchers.set(channel, dispatcher);
  }
  return dispatcher;
}

function getOrCreatePatternDispatcher(pattern: string) {
  let dispatcher = patternDispatchers.get(pattern);
  if (!dispatcher) {
    // Note: Bun.RedisClient psubscribe invokes (message, channel, pattern) — reversed vs ioredis!
    dispatcher = (message: string, channel: string, matchedPattern: string) => {
      const key = matchedPattern || pattern;
      const handlers = patternHandlers.get(key) ?? patternHandlers.get(pattern);
      if (!handlers) return;
      for (const handler of handlers) {
        try {
          handler(key, channel, message);
        } catch (err) {
          console.error(`Error in Redis pattern handler for ${key}:`, err);
        }
      }
    };
    patternDispatchers.set(pattern, dispatcher);
  }
  return dispatcher;
}

async function resubscribeAll(): Promise<void> {
  const tasks: Promise<unknown>[] = [];

  for (const [channel, handlers] of channelHandlers.entries()) {
    if (handlers.size > 0) {
      tasks.push(
        redisSub.subscribe(channel, getOrCreateChannelDispatcher(channel)).catch((err) => {
          console.error(`❌ Error re-suscribiendo al canal ${channel}:`, err);
        }),
      );
    }
  }

  for (const [pattern, handlers] of patternHandlers.entries()) {
    if (handlers.size > 0) {
      tasks.push(
        redisSub.psubscribe(pattern, getOrCreatePatternDispatcher(pattern)).catch((err) => {
          console.error(`❌ Error re-suscribiendo al patrón ${pattern}:`, err);
        }),
      );
    }
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
    console.log(`🔄 Redis Subscriber: re-suscritos ${tasks.length} canal(es)/patrón(es) tras reconexión`);
  }
}

// ============================================================================
// CONNECTION LIFECYCLE HANDLERS
// ============================================================================

redis.onconnect = () => {
  console.log('✅ Redis Client (Bun native): Conectado');
};

redis.onclose = (error) => {
  if (!isShuttingDown) {
    console.warn('⚠️ Redis Client: Desconectado', error?.message || '');
  }
};

redisSub.onconnect = () => {
  console.log('✅ Redis Subscriber (Bun native): Conectado');
  if (subConnectedOnce) {
    void resubscribeAll();
  }
  subConnectedOnce = true;
};

redisSub.onclose = (error) => {
  if (!isShuttingDown) {
    console.warn('⚠️ Redis Subscriber: Desconectado', error?.message || '');
  }
};

// ============================================================================
// TYPED COMMAND HELPERS (EX/NX, GETDEL, EVAL)
// ============================================================================

/** Atomic SET key value EX ttlSeconds NX. Returns true if the key was newly claimed. */
export async function setNxEx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
  const result = await redis.send('SET', [key, value, 'EX', String(Math.max(1, Math.ceil(ttlSeconds))), 'NX']);
  return result === 'OK';
}

/** Atomic GET + DEL using Redis 6.2+ / Dragonfly native GETDEL command (no Lua script needed). */
export async function getDel(key: string): Promise<string | null> {
  const value = await redis.getdel(key);
  return typeof value === 'string' ? value : null;
}

/** Execute a Lua script atomically via Redis EVAL command. */
export async function evalScript<T = unknown>(
  script: string,
  keys: string[],
  args: Array<string | number>,
): Promise<T> {
  return (await redis.send('EVAL', [
    script,
    String(keys.length),
    ...keys,
    ...args.map(String),
  ])) as T;
}

// ============================================================================
// SUBSCRIPTION HELPERS
// ============================================================================

/**
 * Subscribe to a Redis channel with a callback handler.
 * Supports multiple subscribers per channel safely and auto-resubscribes on reconnect.
 */
export async function subscribeToChannel(
  channel: string,
  callback: ChannelCallback,
): Promise<void> {
  try {
    let handlers = channelHandlers.get(channel);
    const isNewChannel = !handlers || handlers.size === 0;

    if (!handlers) {
      handlers = new Set();
      channelHandlers.set(channel, handlers);
    }
    handlers.add(callback);

    if (isNewChannel) {
      await redisSub.subscribe(channel, getOrCreateChannelDispatcher(channel));
      console.log(`📡 Suscrito al canal: ${channel}`);
    }
  } catch (error) {
    const handlers = channelHandlers.get(channel);
    if (handlers) {
      handlers.delete(callback);
      if (handlers.size === 0) {
        channelHandlers.delete(channel);
        channelDispatchers.delete(channel);
      }
    }
    console.error(`❌ Error al suscribirse a ${channel}:`, error);
    throw error;
  }
}

/** Unsubscribe from a Redis channel. */
export async function unsubscribeFromChannel(
  channel: string,
  callback?: ChannelCallback,
): Promise<void> {
  try {
    const handlers = channelHandlers.get(channel);
    if (!handlers) return;

    if (callback) {
      handlers.delete(callback);
    } else {
      handlers.clear();
    }

    if (handlers.size === 0) {
      channelHandlers.delete(channel);
      const dispatcher = channelDispatchers.get(channel);
      channelDispatchers.delete(channel);
      if (dispatcher) {
        await redisSub.unsubscribe(channel, dispatcher);
      } else {
        await redisSub.unsubscribe(channel);
      }
      console.log(`📡 Desuscrito del canal: ${channel}`);
    }
  } catch (error) {
    console.error(`❌ Error al desuscribirse de ${channel}:`, error);
  }
}

/**
 * Subscribe to a Redis channel pattern (e.g. sse:c:*) with a callback handler.
 * Supports multiple listeners per pattern and auto-resubscribes on reconnect.
 */
export async function subscribeToPattern(
  pattern: string,
  callback: PatternCallback,
): Promise<void> {
  try {
    let handlers = patternHandlers.get(pattern);
    const isNewPattern = !handlers || handlers.size === 0;

    if (!handlers) {
      handlers = new Set();
      patternHandlers.set(pattern, handlers);
    }
    handlers.add(callback);

    if (isNewPattern) {
      await redisSub.psubscribe(pattern, getOrCreatePatternDispatcher(pattern));
      console.log(`📡 Suscrito al patrón: ${pattern}`);
    }
  } catch (error) {
    const handlers = patternHandlers.get(pattern);
    if (handlers) {
      handlers.delete(callback);
      if (handlers.size === 0) {
        patternHandlers.delete(pattern);
        patternDispatchers.delete(pattern);
      }
    }
    console.error(`❌ Error al suscribirse al patrón ${pattern}:`, error);
    throw error;
  }
}

/** Unsubscribe from a Redis pattern. */
export async function unsubscribeFromPattern(
  pattern: string,
  callback?: PatternCallback,
): Promise<void> {
  try {
    const handlers = patternHandlers.get(pattern);
    if (!handlers) return;

    if (callback) {
      handlers.delete(callback);
    } else {
      handlers.clear();
    }

    if (handlers.size === 0) {
      patternHandlers.delete(pattern);
      const dispatcher = patternDispatchers.get(pattern);
      patternDispatchers.delete(pattern);
      if (dispatcher) {
        await redisSub.punsubscribe(pattern, dispatcher);
      } else {
        await redisSub.punsubscribe(pattern);
      }
      console.log(`📡 Desuscrito del patrón: ${pattern}`);
    }
  } catch (error) {
    console.error(`❌ Error al desuscribirse del patrón ${pattern}:`, error);
  }
}

// ============================================================================
// PUBLISH, HEALTH CHECK & GRACEFUL SHUTDOWN
// ============================================================================

/** Publish a message to a Redis channel using the main auto-pipelined client. */
export async function publishToChannel(channel: string, data: unknown): Promise<void> {
  try {
    const message = typeof data === 'string' ? data : JSON.stringify(data);
    await redis.publish(channel, message);
  } catch (error) {
    console.error(`❌ Error al publicar en ${channel}:`, error);
  }
}

export async function isRedisConnected(): Promise<boolean> {
  try {
    await redis.ping();
    return true;
  } catch {
    return false;
  }
}

export async function disconnectRedis(): Promise<void> {
  isShuttingDown = true;
  try {
    redis.close();
    redisSub.close();
    console.log('✅ Redis clients disconnected gracefully');
  } catch (error) {
    console.error('❌ Error disconnecting Redis:', error);
  }
}
