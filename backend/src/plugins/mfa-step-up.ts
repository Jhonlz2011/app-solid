import { Elysia } from 'elysia';
import { redis } from '../core/cache/redis';
import { getCachedUserSecurityFlags } from '../core/cache/auth-cache';
import { DomainError, ForbiddenError, UnauthorizedError } from '../core/errors';

const MFA_STEP_UP_TTL_SECONDS = 15 * 60;

function stepUpKey(sessionId: string): string {
  return `auth:mfa-step-up:${sessionId}`;
}

function normalizePathname(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  } catch {
    return '';
  }
}

/**
 * Marks the Better Auth session as MFA-verified for a short period.
 * The marker is only created after Better Auth has completed its 2FA flow.
 */
export async function markMfaStepUp(sessionId: string): Promise<void> {
  await redis.set(stepUpKey(sessionId), '1', 'EX', MFA_STEP_UP_TTL_SECONDS);
}

/**
 * Sensitive tenant mutations must call this guard. Users without MFA keep
 * the normal session flow; users with MFA enabled need a recent 2FA proof.
 * Uses cached user security flags (0 PG queries in steady state) and fails
 * closed (503) if Redis is unavailable.
 */
export async function requireMfaStepUp(
  userId: string,
  sessionId: string,
  knownTwoFactorEnabled?: boolean,
): Promise<void> {
  let twoFactorEnabled = knownTwoFactorEnabled;
  if (twoFactorEnabled === undefined) {
    const flags = await getCachedUserSecurityFlags(userId);
    twoFactorEnabled = Boolean(flags?.twoFactorEnabled);
  }

  if (!twoFactorEnabled) return;

  let verified: string | null;
  try {
    verified = await redis.get(stepUpKey(sessionId));
  } catch {
    throw new DomainError('No se pudo comprobar el step-up de MFA', 503, { code: 'INTERNAL_ERROR' });
  }

  if (verified !== '1') {
    throw new ForbiddenError('Se requiere una verificación MFA reciente para esta operación');
  }
}

/**
 * Elysia plugin for sensitive mutation routes. Read-only GETs, MFA verification itself,
 * and basic personal profile edits (PUT /api/profile) are exempt; role, membership,
 * billing, company config, session revocation and security writes require MFA step-up.
 */
export const mfaStepUp = new Elysia({ name: 'mfa-step-up' })
  .onBeforeHandle({ as: 'scoped' }, async (ctx) => {
    const { request, currentUserId, currentSessionId, twoFactorEnabled } = ctx as typeof ctx & {
      currentUserId?: string | number;
      currentSessionId?: string;
      twoFactorEnabled?: boolean;
    };
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return;

    const pathname = normalizePathname(request.url);
    if (pathname.endsWith('/profile/security/mfa/verify')) return;
    // Exempt basic personal display name / username updates while protecting password & session revocations
    if (request.method === 'PUT' && (pathname === '/api/profile' || pathname === '/profile')) return;

    if (!currentUserId || !currentSessionId) {
      throw new UnauthorizedError('Sesión requerida');
    }
    await requireMfaStepUp(String(currentUserId), currentSessionId, twoFactorEnabled);
  });
