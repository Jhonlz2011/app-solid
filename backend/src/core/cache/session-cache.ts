import { redis } from './redis';

const SESSION_GEO_TTL_SECONDS = 60 * 60 * 24 * 7; // Matches Better Auth 7d session expiry

function sessionGeoKey(sessionId: string): string {
  return `session:geo:${sessionId}`;
}

/** Persists Cloudflare edge location ("City, CC") for a Better Auth session. */
export async function saveSessionGeo(sessionId: string, location: string | null): Promise<void> {
  if (!sessionId || !location) return;
  try {
    await redis.set(sessionGeoKey(sessionId), location, 'EX', SESSION_GEO_TTL_SECONDS);
  } catch {
    /* Redis best effort */
  }
}

/** Batch-fetches cached Cloudflare edge locations for a list of session IDs. */
export async function getSessionsGeoMap(sessionIds: string[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (sessionIds.length === 0) return result;

  try {
    const values = await Promise.all(sessionIds.map((id) => redis.get(sessionGeoKey(id))));
    for (let i = 0; i < sessionIds.length; i++) {
      const value = values[i];
      if (value) result.set(sessionIds[i], value);
    }
  } catch {
    /* Redis best effort */
  }

  return result;
}

/**
 * Single centralized helper to purge Better Auth session cache entries, geo metadata,
 * and active-sessions index entries from Redis/Dragonfly.
 */
export async function purgeSessionsFromRedis(
  userId: string,
  sessionsToPurge: Array<{ id: string; token: string }>,
  options: { purgeAllForUser?: boolean } = {},
): Promise<void> {
  const activeListKey = `active-sessions-${userId}`;

  try {
    if (sessionsToPurge.length === 0) {
      if (options.purgeAllForUser) {
        await redis.unlink(activeListKey);
      }
      return;
    }

    // Purge only verified Better Auth 1.7.x secondaryStorage keys + app geo/MFA markers
    const keysToDelete = sessionsToPurge.flatMap((s) => [
      s.token,
      sessionGeoKey(s.id),
      `auth:mfa-step-up:${s.id}`,
    ]);

    if (options.purgeAllForUser) {
      keysToDelete.push(activeListKey);
    }

    await redis.unlink(...keysToDelete);

    if (!options.purgeAllForUser) {
      const revokedTokens = new Set(sessionsToPurge.map((s) => s.token));
      const listRaw = await redis.get(activeListKey);
      if (listRaw) {
        const parsed = JSON.parse(listRaw) as Array<{ token: string; expiresAt: number }>;
        const remaining = parsed.filter((entry) => !revokedTokens.has(entry.token));
        if (remaining.length > 0) {
          const ttl = await redis.ttl(activeListKey);
          if (ttl > 0) {
            await redis.set(activeListKey, JSON.stringify(remaining), 'EX', ttl);
          } else if (ttl === -1) {
            // Key existed without expiry; enforce 7d TTL so it can never leak permanently
            await redis.set(activeListKey, JSON.stringify(remaining), 'EX', SESSION_GEO_TTL_SECONDS);
          }
          // ttl === -2 means key already expired/removed: skip writing
        } else {
          await redis.unlink(activeListKey);
        }
      }
    }
  } catch {
    /* Redis best effort */
  }
}
