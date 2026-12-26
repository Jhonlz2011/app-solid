import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { Elysia } from 'elysia';
import {
  evalScript,
  getDel,
  isRedisConnected,
  publishToChannel,
  redis,
  setNxEx,
  subscribeToChannel,
  subscribeToPattern,
  unsubscribeFromChannel,
  unsubscribeFromPattern,
} from '../src/core/cache/redis';
import { cacheService } from '../src/core/cache/cache.service';
import { getSessionsGeoMap, purgeSessionsFromRedis, saveSessionGeo } from '../src/core/cache/session-cache';
import { rateLimit } from '../src/plugins/rate-limit';
import { CursorPaginator } from '../src/core/db/paginator';
import { scrubData } from '../src/modules/audit/audit.service';
import { RealtimeEvents } from '@app/schema/realtime-events';
import { products } from '@app/schema/tables';

const TEST_PREFIX = `zelys:test:${Date.now()}:${Bun.randomUUIDv7().slice(-6)}`;

async function checkRedisReachable(): Promise<boolean> {
  return await Promise.race([
    isRedisConnected(),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1200)),
  ]);
}

const redisAvailable = await checkRedisReachable();

describe('CursorPaginator cursor encoding & Bun.hash', () => {
  const paginator = new CursorPaginator({
    table: products,
    idColumn: products.id,
    companyIdColumn: products.company_id,
    sortableColumns: { title: products.title },
    cacheNamespace: 'test-products',
    buildConditions: () => [],
  });

  it('encodes and decodes numeric and UUIDv7 cursors cleanly', () => {
    const numCursor = paginator.encodeCursor(42);
    expect(paginator.decodeCursor(numCursor)).toEqual({ id: 42 });

    const uuid = Bun.randomUUIDv7();
    const uuidCursor = paginator.encodeCursor(uuid);
    expect(paginator.decodeCursor(uuidCursor)).toEqual({ id: uuid });

    expect(paginator.decodeCursor('%%%not-valid-base64%%%')).toBeNull();
  });
});

describe('Phase 2 P1 hardening: cacheService single-flight/versioning, scrubData, and SaaS realtime event', () => {
  it('coalesces concurrent getOrSet calls (single-flight) and caches empty arrays and falsy primitives', async () => {
    const store = new Map<string, string>();
    const getSpy = spyOn(redis, 'get').mockImplementation((async (key: string) => store.get(key) ?? null) as typeof redis.get);
    const setSpy = spyOn(redis, 'set').mockImplementation((async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    }) as typeof redis.set);

    try {
      let fetchCalls = 0;
      const fetcher = async () => {
        fetchCalls += 1;
        await Bun.sleep(20);
        return [] as string[];
      };

      const [r1, r2, r3] = await Promise.all([
        cacheService.getOrSet('sf:empty', fetcher, 60),
        cacheService.getOrSet('sf:empty', fetcher, 60),
        cacheService.getOrSet('sf:empty', fetcher, 60),
      ]);

      expect(r1).toEqual([]);
      expect(r2).toEqual([]);
      expect(r3).toEqual([]);
      expect(fetchCalls).toBe(1);
      expect(store.get('sf:empty')).toBe('[]');

      // Subsequent read serves cached [] without re-invoking fetcher
      const r4 = await cacheService.getOrSet('sf:empty', fetcher, 60);
      expect(r4).toEqual([]);
      expect(fetchCalls).toBe(1);

      // Falsy primitives (0, false) are also cached
      await cacheService.set('sf:zero', 0, 60);
      await cacheService.set('sf:false', false, 60);
      expect(await cacheService.get<number>('sf:zero')).toBe(0);
      expect(await cacheService.get<boolean>('sf:false')).toBe(false);
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
    }
  });

  it('reads and bumps O(1) cache namespace versions via Redis GET/INCR', async () => {
    let current = 0;
    const getSpy = spyOn(redis, 'get').mockImplementation((async () => (current > 0 ? String(current) : null)) as typeof redis.get);
    const incrSpy = spyOn(redis, 'incr').mockImplementation((async () => {
      current += 1;
      return current;
    }) as typeof redis.incr);

    try {
      expect(await cacheService.getNamespaceVersion('brands:c1')).toBe(0);
      expect(await cacheService.bumpNamespaceVersion('brands:c1')).toBe(1);
      expect(await cacheService.getNamespaceVersion('brands:c1')).toBe(1);
      expect(await cacheService.bumpNamespaceVersion('brands:c1')).toBe(2);
    } finally {
      getSpy.mockRestore();
      incrSpy.mockRestore();
    }
  });

  it('recursively scrubs sensitive fields in nested audit payloads and arrays', () => {
    const scrubbed = scrubData({
      user: 'alice',
      password_hash: 'hash-1',
      nested: {
        access_token: 'tok-abc',
        keep: 'visible',
        items: [
          { name: 'ok', totp_secret: 'sec-xyz', backup_codes: ['1111'] },
        ],
      },
      refresh_token: 'ref-123',
    });

    expect(scrubbed).toEqual({
      user: 'alice',
      nested: {
        keep: 'visible',
        items: [{ name: 'ok' }],
      },
    });
  });

  it('exposes COMPANY.SUBSCRIPTION_UPDATED realtime event', () => {
    expect(RealtimeEvents.COMPANY.SUBSCRIPTION_UPDATED).toBe('company:subscription_updated');
  });
});

describe.skipIf(!redisAvailable)('Native Bun.RedisClient integration (setNxEx, getDel, EVAL, SCAN+UNLINK, Pub/Sub)', () => {
  afterAll(async () => {
    await cacheService.invalidate(`${TEST_PREFIX}:*`);
  });

  it('claims atomic locks with setNxEx and consumes once with getDel', async () => {
    const key = `${TEST_PREFIX}:nonce`;
    expect(await setNxEx(key, 'payload-1', 30)).toBe(true);
    expect(await setNxEx(key, 'payload-2', 30)).toBe(false);

    expect(await getDel(key)).toBe('payload-1');
    expect(await getDel(key)).toBeNull();
  });

  it('invalidates wildcard patterns via SCAN + UNLINK without touching sibling keys', async () => {
    await cacheService.set(`${TEST_PREFIX}:groupA:1`, { a: 1 }, 60);
    await cacheService.set(`${TEST_PREFIX}:groupA:2`, { a: 2 }, 60);
    await cacheService.set(`${TEST_PREFIX}:groupB:1`, { b: 1 }, 60);

    await cacheService.invalidate(`${TEST_PREFIX}:groupA:*`);

    expect(await cacheService.get(`${TEST_PREFIX}:groupA:1`)).toBeNull();
    expect(await cacheService.get(`${TEST_PREFIX}:groupA:2`)).toBeNull();
    expect(await cacheService.get<{ b: number }>(`${TEST_PREFIX}:groupB:1`)).toEqual({ b: 1 });
  });

  it('persists and reads session geo metadata and purges sessions cleanly', async () => {
    const sid = `${TEST_PREFIX}-sess-1`;
    const tok = `${TEST_PREFIX}-tok-1`;
    await saveSessionGeo(sid, 'Quito, EC');
    await redis.set(tok, JSON.stringify({ user: 'u1' }), 'EX', 60);

    const geoMap = await getSessionsGeoMap([sid, 'non-existent-sid']);
    expect(geoMap.get(sid)).toBe('Quito, EC');
    expect(geoMap.has('non-existent-sid')).toBe(false);

    await purgeSessionsFromRedis('u1', [{ id: sid, token: tok }]);
    expect(await redis.get(tok)).toBeNull();
    expect(await redis.get(`session:geo:${sid}`)).toBeNull();
  });

  it('runs rateLimit plugin (as: scoped) across sub-routers via Lua EVAL and returns 429 with headers', async () => {
    const child = new Elysia({ prefix: '/limited' }).get('/ping', () => ({ pong: true }));
    const app = new Elysia()
      .use(
        rateLimit({
          prefix: `${TEST_PREFIX}:rl`,
          max: 2,
          windowMs: 10_000,
          keyGenerator: () => 'fixed-client',
        }),
      )
      .use(child);

    const r1 = await app.handle(new Request('http://localhost/limited/ping'));
    expect(r1.status).toBe(200);
    expect(r1.headers.get('X-RateLimit-Limit')).toBe('2');
    expect(r1.headers.get('X-RateLimit-Remaining')).toBe('1');

    const r2 = await app.handle(new Request('http://localhost/limited/ping'));
    expect(r2.status).toBe(200);
    expect(r2.headers.get('X-RateLimit-Remaining')).toBe('0');

    const r3 = await app.handle(new Request('http://localhost/limited/ping'));
    expect(r3.status).toBe(429);
    expect(r3.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(Number(r3.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    const body3 = await r3.json();
    expect(body3.code).toBe('TOO_MANY_REQUESTS');
  });

  it('delivers channel and pattern Pub/Sub messages with correct (pattern, channel, message) argument order', async () => {
    const directChannel = `${TEST_PREFIX}:chan`;
    const patternPrefix = `${TEST_PREFIX}:pat:*`;
    const patternChannel = `${TEST_PREFIX}:pat:company42`;

    const directReceived = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Direct Pub/Sub timed out')), 3000);
      void subscribeToChannel(directChannel, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });

    const patternReceived = new Promise<{ pattern: string; channel: string; message: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Pattern Pub/Sub timed out')), 3000);
      void subscribeToPattern(patternPrefix, (pattern, channel, message) => {
        clearTimeout(timer);
        resolve({ pattern, channel, message });
      });
    });

    // Brief yield to ensure SUBSCRIBE/PSUBSCRIBE commands have completed
    await Bun.sleep(100);

    await publishToChannel(directChannel, { hello: 'direct' });
    await publishToChannel(patternChannel, { hello: 'pattern' });

    expect(JSON.parse(await directReceived)).toEqual({ hello: 'direct' });
    const pat = await patternReceived;
    expect(pat.pattern).toBe(patternPrefix);
    expect(pat.channel).toBe(patternChannel);
    expect(JSON.parse(pat.message)).toEqual({ hello: 'pattern' });

    await unsubscribeFromChannel(directChannel);
    await unsubscribeFromPattern(patternPrefix);
  });

  it('executes raw Lua via evalScript()', async () => {
    const res = await evalScript<number>('return tonumber(ARGV[1]) + tonumber(ARGV[2])', [], [19, 23]);
    expect(Number(res)).toBe(42);
  });
});
