import { Elysia, t } from 'elysia';
import { getMe, updateProfile } from './profile.service';
import { getActiveSessions, revokeSession } from '../auth/session.service';
import { auth } from '../../config/better-auth';
import { markMfaStepUp, mfaStepUp } from '../../plugins/mfa-step-up';
import { createRateLimitGuard } from '../../plugins/rate-limit';
import { invalidateUserSecurityFlagsCache } from '../../core/cache/auth-cache';
import { purgeSessionsFromRedis } from '../../core/cache/session-cache';
import { broadcastToUser } from '../../core/sse';
import { RealtimeEvents } from '@app/schema/realtime-events';
import { adminDb } from '../../core/db';
import { authUsers, sessions } from '@app/schema/tables';
import { and, eq, ne } from '@app/schema';
import {
  UpdateProfileBodySchema,
  UserSessionResponseSchema,
  ProfileResponseSchema,
  UpdateProfileResponseSchema,
  SuccessResponseSchema,
  MfaVerifyBodySchema,
  MfaVerifyResponseSchema,
  ChangePasswordBodySchema,
} from '@app/schema/backend';
import { authGuard } from '../../plugins/auth-guard';

function forwardSetCookies(headers: Headers | undefined, set: { headers: Record<string, string | number | string[]> }) {
  if (!headers) return;
  const setCookies = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (headers.get('set-cookie') ? [headers.get('set-cookie')!] : []);
  if (setCookies.length > 0) {
    set.headers['set-cookie'] = setCookies.length === 1 ? setCookies[0] : setCookies;
  }
}

const mfaVerifyRateLimit = createRateLimitGuard({
  prefix: 'rate:profile:mfa-verify',
  max: 5,
  windowMs: 60 * 1000,
  message: 'Demasiados intentos de verificación MFA. Espera un minuto antes de reintentar.',
});

const passwordChangeRateLimit = createRateLimitGuard({
  prefix: 'rate:profile:password',
  max: 5,
  windowMs: 60 * 1000,
  message: 'Demasiados intentos de cambio de contraseña. Espera un minuto antes de reintentar.',
});

export const profileRoutes = new Elysia({ prefix: '/profile', tags: ['Profile'] })
  .use(authGuard)
  .use(mfaStepUp)
  .get('/me', async ({ currentUserId, currentCompanyId, currentSessionId, currentRoles, currentPermissions }) => {
    const user = await getMe(currentUserId, currentCompanyId, {
      roles: currentRoles,
      permissions: currentPermissions,
    });
    return { ...user, sessionId: currentSessionId };
  }, {
    response: ProfileResponseSchema,
  })
  .put(
    '/',
    async ({ body, currentUserId }) => {
      const result = await updateProfile(currentUserId, body);
      return result;
    },
    {
      body: UpdateProfileBodySchema,
      response: UpdateProfileResponseSchema,
    }
  )
  .get('/sessions', async ({ currentUserId, currentSessionId }) => {
    return getActiveSessions(currentUserId, undefined, currentSessionId);
  }, {
    response: t.Array(UserSessionResponseSchema),
  })
  .delete('/sessions/:id', async ({ currentUserId, params }) => {
    const result = await revokeSession(params.id, currentUserId);
    return result;
  }, {
    response: SuccessResponseSchema,
  })
  .post('/security/mfa/verify', async ({ body, request, currentSessionId, set }) => {
    const trimmedCode = body.code.trim();
    const result = body.mode === 'backup'
      ? await auth.api.verifyBackupCode({
          headers: request.headers,
          body: { code: trimmedCode, trustDevice: false, disableSession: true },
          returnHeaders: true,
        })
      : await auth.api.verifyTOTP({
          headers: request.headers,
          body: { code: trimmedCode, trustDevice: false },
          returnHeaders: true,
        });
    forwardSetCookies(result.headers, set);

    // Better Auth hooks.after already records markMfaStepUp for rotated sessions;
    // ensure the current session is also marked in case the token was not rotated.
    await markMfaStepUp(currentSessionId);
    return { success: true };
  }, {
    body: MfaVerifyBodySchema,
    response: MfaVerifyResponseSchema,
    beforeHandle: mfaVerifyRateLimit,
  })
  .post('/security/password', async ({ body, request, currentUserId, currentSessionId, set }) => {
    const userIdStr = String(currentUserId);
    // Snapshot sibling sessions BEFORE Better Auth deletes them in Postgres
    const siblingSessions = await adminDb
      .select({ id: sessions.id, token: sessions.token })
      .from(sessions)
      .where(and(
        eq(sessions.userId, userIdStr),
        ne(sessions.id, currentSessionId),
      ));

    const result = await auth.api.changePassword({
      headers: request.headers,
      body: {
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
        revokeOtherSessions: true,
      },
      returnHeaders: true,
    });
    forwardSetCookies(result.headers, set);

    await adminDb
      .update(authUsers)
      .set({ must_change_password: false, updatedAt: new Date() })
      .where(eq(authUsers.id, userIdStr));

    await Promise.all([
      invalidateUserSecurityFlagsCache(userIdStr),
      siblingSessions.length > 0 ? purgeSessionsFromRedis(userIdStr, siblingSessions) : Promise.resolve(),
    ]);

    for (const s of siblingSessions) {
      broadcastToUser(userIdStr, RealtimeEvents.USER.SESSION_REVOKED, {
        id: userIdStr,
        sessionId: s.id,
        reason: 'PASSWORD_CHANGED',
      });
    }

    return { success: true };
  }, {
    body: ChangePasswordBodySchema,
    response: SuccessResponseSchema,
    beforeHandle: passwordChangeRateLimit,
  });
