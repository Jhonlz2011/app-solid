import { redis } from './redis';

export const cacheService = {
  async get<T>(key: string): Promise<T | null> {
    try {
      const cached = await redis.get(key);
      return cached ? (JSON.parse(cached) as T) : null;
    } catch (error) {
      console.error('Cache read error:', error);
      return null;
    }
  },

  async set<T>(key: string, value: T, ttl: number = 3600): Promise<void> {
    try {
      const shouldCache = Array.isArray(value) ? value.length > 0 : value != null;
      if (shouldCache) {
        const seconds = Math.max(1, Math.ceil(ttl));
        await redis.set(key, JSON.stringify(value), 'EX', seconds);
      }
    } catch (error) {
      console.error('Cache write error:', error);
    }
  },

  /**
   * Get data from cache or fetch it from source and cache it.
   */
  async getOrSet<T>(key: string, fetcher: () => Promise<T>, ttl: number = 3600): Promise<T> {
    const cached = await cacheService.get<T>(key);
    if (cached !== null) {
      return cached;
    }

    const data = await fetcher();
    await cacheService.set(key, data, ttl);
    return data;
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
