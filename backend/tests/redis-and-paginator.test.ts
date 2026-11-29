import { afterAll, describe, expect, it } from 'bun:test';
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
