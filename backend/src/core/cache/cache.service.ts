import { redis } from './redis';

const inFlight = new Map<string, Promise<unknown>>();
const NAMESPACE_VERSION_PREFIX = 'cache:ver:';

export const cacheService = {
  async get<T>(key: string): Promise<T | null> {
    try {
      const cached = await redis.get(key);
      return cached !== null ? (JSON.parse(cached) as T) : null;
    } catch (error) {
      console.error('Cache read error:', error);
      return null;
    }
  },

  async set<T>(key: string, value: T, ttl: number = 3600): Promise<void> {
    try {
      // Cache empty arrays [] and falsy primitives (0, false, "") to prevent DB penetration.
      if (value !== null && value !== undefined) {
        const seconds = Math.max(1, Math.ceil(ttl));
        await redis.set(key, JSON.stringify(value), 'EX', seconds);
      }
    } catch (error) {
      console.error('Cache write error:', error);
    }
  },

  /**
   * Read the current O(1) version number for a cache namespace (0 if unset or Redis unavailable).
   */
  async getNamespaceVersion(namespace: string): Promise<number> {
    try {
      const raw = await redis.get(`${NAMESPACE_VERSION_PREFIX}${namespace}`);
      if (!raw) return 0;
      const parsed = Number.parseInt(raw, 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    } catch (error) {
      console.error('Cache namespace version read error:', error);
      return 0;
    }
  },

  /**
   * Atomically bump a cache namespace version via Redis INCR (O(1), replaces wildcard SCAN).
   */
  async bumpNamespaceVersion(namespace: string): Promise<number> {
    try {
      const next = await redis.incr(`${NAMESPACE_VERSION_PREFIX}${namespace}`);
      return Number(next);
    } catch (error) {
      console.error('Cache namespace version bump error:', error);
      return 0;
    }
  },

  /**
   * Get data from cache or fetch it from source and cache it.
   * Uses single-flight in-flight promise coalescing to prevent cache stampedes on cold keys.
   */
  async getOrSet<T>(key: string, fetcher: () => Promise<T>, ttl: number = 3600): Promise<T> {
    const cached = await cacheService.get<T>(key);
    if (cached !== null) {
      return cached;
    }

    const existing = inFlight.get(key) as Promise<T> | undefined;
    if (existing) {
      return existing;
    }

    const pending = (async () => {
      try {
        const data = await fetcher();
        await cacheService.set(key, data, ttl);
        return data;
      } finally {
        inFlight.delete(key);
      }
    })();

    inFlight.set(key, pending);
    return pending;
  },

  /**
   * Delete one or more specific cache keys directly (O(1) non-blocking UNLINK).
   */
  async del(...keys: string[]): Promise<void> {
    const validKeys = keys.filter(Boolean);
    if (!validKeys.length) return;
    try {
      await redis.unlink(...validKeys);
    } catch (error) {
      console.error('Cache del error:', error);
    }
  },

  /**
   * Invalidate cache keys matching a pattern.
   * Uses incremental SCAN + non-blocking UNLINK (auto-pipelined in Bun.RedisClient).
   * Fast-paths directly to UNLINK (O(1)) when pattern has no glob wildcards.
   */
  async invalidate(pattern: string): Promise<void> {
    if (!pattern) return;

    if (!pattern.includes('*') && !pattern.includes('?') && !pattern.includes('[')) {
      return cacheService.del(pattern);
    }

    try {
      let cursor = '0';
      do {
        const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
        cursor = String(nextCursor);
        if (keys.length > 0) {
          await redis.unlink(...keys);
        }
      } while (cursor !== '0');
    } catch (error) {
      console.error('Cache invalidation error:', error);
    }
  },
};
