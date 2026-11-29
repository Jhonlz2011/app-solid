import { Elysia } from 'elysia';
import { evalScript } from '../core/cache/redis';
import { DomainError } from '../core/errors';
import { errorHandlerPlugin } from './error-handler';
import { extractIpFromHeaders } from './ip';
import { API_ERROR_CODES, ERROR_MESSAGES_ES } from '@app/schema/errors';

// ============================================================================
// Redis Atomic Sliding Window Lua Script
// ============================================================================
// Removes out-of-window requests, counts current, and conditionally appends
// the new request timestamp in a single atomic network roundtrip.
// Returns: [allowed (1|0), remaining, retryAfterSeconds]
// ============================================================================
const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local seqKey = KEYS[2]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local max = tonumber(ARGV[3])
local clearBefore = now - window

redis.call('ZREMRANGEBYSCORE', key, 0, clearBefore)
local count = redis.call('ZCARD', key)

if count < max then
    local seq = redis.call('INCR', seqKey)
    local member = tostring(now) .. ':' .. tostring(seq)
    redis.call('ZADD', key, now, member)
    redis.call('PEXPIRE', key, window)
    redis.call('PEXPIRE', seqKey, window)
    return { 1, max - count - 1, 0 }
else
    local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    local oldestTime = tonumber(oldest[2]) or now
    local resetMs = oldestTime + window - now
    local retryAfter = math.max(1, math.ceil(resetMs / 1000))
    return { 0, 0, retryAfter }
end
`;

export interface RateLimitOptions {
  prefix?: string;
  max: number;
  windowMs: number;
  message?: string;
  keyGenerator?: (request: Request) => string;
  skipIf?: (request: Request) => boolean;
}

type RateLimitContext = {
  request: Request;
  set: {
    status?: number | string;
    headers: Record<string, string | number | undefined>;
  };
};

/**
 * Creates an enterprise-grade route guard for Elysia's beforeHandle hook.
 * Uses atomic Redis sliding window with zero TTL leak. Redis failures are
 * surfaced as a controlled 503 so public mutations do not silently lose
 * their abuse protection.
 */
export function createRateLimitGuard(options: RateLimitOptions) {
  const {
    prefix = 'rate',
    max,
    windowMs,
    message = ERROR_MESSAGES_ES.TOO_MANY_REQUESTS,
    keyGenerator = (req) => {
      const { ipAddress } = extractIpFromHeaders(req.headers);
      return ipAddress || 'unknown';
    },
    skipIf,
  } = options;

  return async ({ request, set }: RateLimitContext): Promise<void> => {
    if (skipIf?.(request)) return;

    const clientKey = keyGenerator(request);
    const key = `${prefix}:{${clientKey}}`;
    const seqKey = `${key}:seq`;
    const now = Date.now();

    let rawResult: [number, number, number];
    try {
      rawResult = await evalScript<[number, number, number]>(
        SLIDING_WINDOW_LUA,
        [key, seqKey],
        [now, windowMs, max],
      );
    } catch (error) {
      console.error(`[RateLimit] Redis unavailable for key "${key}":`, error);
      set.headers['Retry-After'] = '5';
      throw new DomainError(
        'El control anti-abuso no está disponible. Inténtalo de nuevo en unos segundos.',
        503,
        { code: API_ERROR_CODES.INTERNAL_ERROR },
      );
    }

    const allowed = Number(rawResult[0]);
    const remaining = Number(rawResult[1]);
    const retryAfter = Number(rawResult[2]);

    if (allowed === 1) {
      set.headers['X-RateLimit-Limit'] = String(max);
      set.headers['X-RateLimit-Remaining'] = String(remaining);
      return;
    }

    // Rate limit exceeded: throw structured DomainError (caught by global errorHandlerPlugin)
    set.headers['Retry-After'] = String(retryAfter);
    set.headers['X-RateLimit-Limit'] = String(max);
    set.headers['X-RateLimit-Remaining'] = '0';
    set.headers['X-RateLimit-Reset'] = String(Math.ceil((now + retryAfter * 1000) / 1000));

    throw new DomainError(message, 429, { code: API_ERROR_CODES.TOO_MANY_REQUESTS });
  };
}

// ============================================================================
// Pre-configured Guards for Application Routes
// ============================================================================

/**
 * Guard for account and tenant creation mutations (POST /tenants/register, POST /tenants/onboard).
 * 10 attempts per 60s per client IP — prevents mass account creation while allowing normal onboarding.
 */
export const registerRateLimit = createRateLimitGuard({
  prefix: 'rate:register',
  max: 10,
  windowMs: 60 * 1000,
  message: 'Demasiados intentos de registro. Por favor espera un momento antes de continuar.',
});

/**
 * Guard for live availability queries (GET /check-slug, /check-domain).
 * 60 checks per 60s per client IP — allows natural typing with debounce.
 */
export const checkRateLimit = createRateLimitGuard({
  prefix: 'rate:check',
  max: 60,
  windowMs: 60 * 1000,
  message: 'Demasiadas comprobaciones. Por favor espera un momento antes de continuar.',
});

/**
 * Stricter anti-enumeration guard for sensitive public checks (GET /check-email, /check-ruc).
 * 15 checks per 60s per client IP — supports legitimate registration forms while throttling scraping.
 */
export const sensitiveCheckRateLimit = createRateLimitGuard({
  prefix: 'rate:check-sensitive',
  max: 15,
  windowMs: 60 * 1000,
  message: 'Demasiadas comprobaciones. Espera un minuto antes de intentarlo de nuevo.',
});

// ============================================================================
// Elysia Plugin for Middleware Mounting (Scoped to Parent + Sub-routers)
// ============================================================================

/**
 * Global rate limiting plugin for Elysia sub-applications or routers.
 * Uses `as: 'scoped'` so every route mounted inside the parent Elysia instance
 * (including sub-plugins) is protected.
 */
export const rateLimit = (options?: Partial<RateLimitOptions>) => {
  const prefix = options?.prefix ?? 'rate:global';
  const max = options?.max ?? 100;
  const windowMs = options?.windowMs ?? 60 * 1000;

  const guard = createRateLimitGuard({
    prefix,
    max,
    windowMs,
    message: options?.message,
    keyGenerator: options?.keyGenerator,
    skipIf: options?.skipIf,
  });

  return new Elysia({ name: 'rate-limit', seed: { prefix, max, windowMs } })
    .use(errorHandlerPlugin)
    .onBeforeHandle({ as: 'scoped' }, async ({ request, set }) => {
      await guard({ request, set });
    });
};
