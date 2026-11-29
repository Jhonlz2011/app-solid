import { adminDb } from '../../core/db';
import { sessions } from '@app/schema/tables';
import { eq, and, or, sql } from '@app/schema';
import { getSessionsGeoMap, purgeSessionsFromRedis } from '../../core/cache/session-cache';
import { getCachedMembership, resolveOrgIdFromCompany } from '../../core/cache/auth-cache';
import { broadcastToUser } from '../../core/sse';
import { RealtimeEvents } from '@app/schema/realtime-events';
import { DomainError } from '../../core/errors';

export class AuthError extends DomainError {
  constructor(message: string, status: number = 401) {
    super(message, status, { code: 'UNAUTHORIZED' });
    this.name = 'AuthError';
  }
}

function isLocalOrPrivateIp(ipAddress: string | null): boolean {
  if (!ipAddress) return false;
  return (
    ipAddress === '127.0.0.1' ||
    ipAddress === '::1' ||
    ipAddress === 'localhost' ||
    ipAddress.startsWith('192.168.') ||
    ipAddress.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ipAddress)
  );
}

/**
 * Resolves a human-friendly location string from Cloudflare edge geo headers
 * stored in Redis at session creation time (0 MB local GeoIP DB overhead).
 */
function resolveLocation(ipAddress: string | null, cachedGeo: string | undefined): string | null {
  if (cachedGeo) return cachedGeo;
  if (isLocalOrPrivateIp(ipAddress)) return 'Red local / Dev';
  return null;
}

export async function getActiveSessions(
  userId: string | number,
  companyId?: number,
  currentSessionId?: string,
) {
  const userIdStr = String(userId);
  let organizationId: string | null = null;

  if (companyId !== undefined) {
    organizationId = await resolveOrgIdFromCompany(companyId);
    if (!organizationId) throw new AuthError('Empresa no encontrada', 404);
    const membership = await getCachedMembership(organizationId, userIdStr);
    if (!membership) throw new AuthError('El usuario no pertenece a esta empresa', 404);
  }

  const tenantCondition = organizationId
    ? eq(sessions.activeOrganizationId, organizationId)
    : undefined;

  const activeSessions = await adminDb
    .select({
      id: sessions.id,
      userAgent: sessions.userAgent,
      ipAddress: sessions.ipAddress,
      createdAt: sessions.createdAt,
      expiresAt: sessions.expiresAt,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.userId, userIdStr),
        ...(tenantCondition ? [tenantCondition] : []),
        or(
          sql`${sessions.expiresAt} > NOW()`,
          currentSessionId ? eq(sessions.id, currentSessionId) : sql`false`,
        ),
      ),
    )
    .orderBy(sessions.createdAt);

  const geoMap = await getSessionsGeoMap(activeSessions.map((s) => s.id));

  const mapped = activeSessions.map((s) => ({
    id: s.id,
    user_agent: s.userAgent ?? null,
    ip_address: s.ipAddress ?? null,
    location: resolveLocation(s.ipAddress, geoMap.get(s.id)),
    created_at: s.createdAt,
    is_current: Boolean(currentSessionId && s.id === currentSessionId),
  }));

  return mapped.sort((a, b) => {
    if (a.is_current) return -1;
    if (b.is_current) return 1;
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  });
}

/**
 * Revoke single user session
 */
export async function revokeSession(sessionId: string, userId: string | number, companyId?: number) {
  const userIdStr = String(userId);
  let tenantCondition;
  if (companyId !== undefined) {
    const organizationId = await resolveOrgIdFromCompany(companyId);
    if (!organizationId) throw new AuthError('Empresa no encontrada', 404);
    tenantCondition = eq(sessions.activeOrganizationId, organizationId);
  }
  const deleted = await adminDb
    .delete(sessions)
    .where(and(
      eq(sessions.id, sessionId),
      eq(sessions.userId, userIdStr),
      ...(tenantCondition ? [tenantCondition] : []),
    ))
    .returning({ id: sessions.id, token: sessions.token });

  if (deleted.length === 0) throw new AuthError('Sesión no encontrada', 404);

  await purgeSessionsFromRedis(userIdStr, deleted);
  broadcastToUser(userIdStr, RealtimeEvents.USER.SESSION_REVOKED, { id: userId, sessionId });

  return { success: true } as const;
}
