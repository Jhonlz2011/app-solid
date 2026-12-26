import { randomBytes } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from 'better-auth/api';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { organization } from 'better-auth/plugins/organization';
import { username } from 'better-auth/plugins/username';
import { twoFactor } from 'better-auth/plugins/two-factor';
import { adminDb } from '../core/db';
import { redis, getDel, setNxEx, evalScript } from '../core/cache/redis';
import { purgeSessionsFromRedis, saveSessionGeo } from '../core/cache/session-cache';
import {
  getCachedMembership,
  getCachedUserSecurityFlags,
  invalidateUserSecurityFlagsCache,
  resolveCompanyIdFromOrg,
  resolveOrgIdFromCompany,
} from '../core/cache/auth-cache';
import { broadcastToUser } from '../core/sse';
import { RealtimeEvents } from '@app/schema/realtime-events';
import { eq, and, asc, inArray, sql } from '@app/schema';
import * as schema from '@app/schema/tables';
import { emailService } from '../core/email';
import { publicStorageService } from '../core/storage/public-storage.service';
import { env } from './env';
import { hashPassword, verifyPassword, verifyTurnstileToken } from '../core/security';
import { DomainError } from '../core/errors';
import { extractGeoFromHeaders, extractIpFromHeaders } from '../plugins/ip';
import { buildTenantUrl, resolveSlugFromHost } from '@app/schema/utils';
import { markMfaStepUp, requireMfaStepUp } from '../plugins/mfa-step-up';

export { resolveCompanyIdFromOrg, resolveOrgIdFromCompany };

// ============================================================================
// 1. TENANT URL & ORIGIN HELPERS
// ============================================================================

const BASE_DOMAIN = 'zelys.app';

// Atomic INCR + EXPIRE Lua script for Better Auth secondaryStorage rate-limiting
// Prevents permanent key lockouts (TTL = -1) if process crashes between INCR and EXPIRE.
const ATOMIC_INCR_WITH_TTL_LUA = `
local count = redis.call('INCR', KEYS[1])
local ttl = tonumber(ARGV[1])
if ttl and ttl > 0 and (count == 1 or redis.call('TTL', KEYS[1]) == -1) then
  redis.call('EXPIRE', KEYS[1], ttl)
end
return count
`;

// Strict allowlist of Better Auth organization plugin endpoints exposed to clients.
// All member/role/invitation/org-deletion mutations MUST go through our RBAC + MFA + SaaS routes.
const ALLOWED_ORGANIZATION_PATHS = new Set([
  '/organization/list',
  '/organization/set-active',
]);

// Better Auth mutation paths that require a recent MFA step-up when 2FA is enabled.
const MFA_STEP_UP_AUTH_PATHS = new Set([
  '/change-email',
  '/two-factor/generate-backup-codes',
]);

// Authenticated Better Auth mutation paths blocked while must_change_password is true.
// Never includes /change-password, /sign-out, /get-session, or public auth endpoints.
const MUST_CHANGE_PASSWORD_BLOCKED_PATHS = new Set([
  '/organization/set-active',
  '/change-email',
  '/two-factor/enable',
  '/two-factor/disable',
  '/two-factor/generate-backup-codes',
  '/link-social',
  '/unlink-account',
  '/update-user',
  '/delete-user',
]);

/**
 * Construye la URL canónica del tenant para emails y redirecciones en producción (*.zelys.app).
 * Delega a la función canónica compartida buildTenantUrl.
 */
export function resolveTenantUrl(slug?: string | null): string {
  return buildTenantUrl(slug ?? '', '');
}

/**
 * Resuelve el slug del tenant y nombre del destinatario para emails desde membresías activas.
 * Prioriza búsqueda por userId (necesario en paso 2 de changeEmail, donde user.email aún no está en BD).
 */
export async function getTenantInfoForEmail(email: string, userId?: string) {
  try {
    const userPredicate = userId
      ? eq(schema.user.id, userId)
      : eq(schema.user.email, email.toLowerCase());

    const [orgRow] = await adminDb
      .select({
        name: schema.user.name,
        companySlug: schema.companies.slug,
      })
      .from(schema.user)
      .innerJoin(schema.member, eq(schema.member.userId, schema.user.id))
      .innerJoin(schema.organization, eq(schema.organization.id, schema.member.organizationId))
      .innerJoin(schema.companies, eq(schema.companies.organization_id, schema.organization.id))
      .where(and(
        userPredicate,
        eq(schema.member.status, 'ACTIVE'),
        eq(schema.companies.is_active, true),
      ))
      .limit(1);

    return {
      tenantSlug: orgRow?.companySlug || null,
      recipientName: orgRow?.name || email.split('@')[0],
    };
  } catch (err) {
    console.error('[BetterAuth] Error resolving tenant info for email:', err);
    return { tenantSlug: null, recipientName: email.split('@')[0] };
  }
}

// ============================================================================
// 2. PASSWORD — Argon2id via centralized password service
// ============================================================================

const argon2PasswordConfig = {
  hash: (password: string) => hashPassword(password),
  verify: ({ password, hash }: { password: string; hash: string }) => verifyPassword(password, hash),
};

// ============================================================================
// 3. TRUSTED ORIGINS & REQUEST TENANT SLUG — Shared across CORS, Better Auth, authGuard & SSE
// ============================================================================

const PRODUCTION_ORIGINS = [
  'https://zelys.app',
  'https://api.zelys.app',
  'https://in.zelys.app',
  'https://*.zelys.app',
];

/**
 * Validates whether a hostname belongs to an allowed origin.
 * Shared logic for CORS (Elysia) and trustedOrigins (Better Auth).
 */
export function isAllowedOrigin(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  if (normalized === BASE_DOMAIN || normalized.endsWith(`.${BASE_DOMAIN}`)) return true;

  if (env.NODE_ENV !== 'production') {
    if (
      normalized === 'localhost' ||
      normalized.endsWith('.localhost') ||
      normalized === '127.0.0.1' ||
      /^192\.168\.\d+\.\d+$/.test(normalized) ||
      /^10\.\d+\.\d+\.\d+$/.test(normalized) ||
      /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(normalized)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Validates a full Origin/Referer URL enforcing HTTPS in production.
 */
export function isAllowedOriginUrl(rawOrigin: string): boolean {
  try {
    const parsed = new URL(rawOrigin);
    if (env.NODE_ENV === 'production' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
    return isAllowedOrigin(parsed.hostname);
  } catch {
    return false;
  }
}

function getRequestTenantHost(request: Request): string {
  const host = request.headers.get('host');
  if (host) return host;

  if (!env.TRUSTED_PROXY_HEADERS) return '';

  const forwarded = request.headers.get('forwarded');
  const forwardedHost = forwarded?.match(/(?:^|;)\s*host="?([^";,\s]+)"?/i)?.[1];
  return forwardedHost ?? '';
}

/**
 * Extracts the tenant slug from Host or trusted Origin header.
 * Single source of truth shared by authGuard and SSE to guarantee identical tenant isolation.
 */
export function resolveRequestTenantSlug(request: Request, devFallbackSlug?: string | null): string | null {
  const host = getRequestTenantHost(request);
  const hostSlug = resolveSlugFromHost(host);
  if (hostSlug) return hostSlug;

  // When requests hit the shared API host (api.zelys.app), check the browser's
  // Origin header (only if it passes strict trusted-origin validation).
  const origin = request.headers.get('origin');
  if (origin && isAllowedOriginUrl(origin)) {
    try {
      const originSlug = resolveSlugFromHost(new URL(origin).hostname);
      if (originSlug) return originSlug;
    } catch { /* ignore invalid origin */ }
  }

  if (env.NODE_ENV !== 'production' && devFallbackSlug) {
    return resolveSlugFromHost('', devFallbackSlug);
  }

  return null;
}

async function dynamicTrustedOrigins(request?: Request): Promise<string[]> {
  const baseOrigins = env.NODE_ENV === 'production'
    ? PRODUCTION_ORIGINS
    : [...PRODUCTION_ORIGINS, env.FRONTEND_URL.replace(/\/$/, '')];

  if (!request) return baseOrigins;

  const rawOrigin = request.headers.get('origin') || request.headers.get('referer');
  if (!rawOrigin) return baseOrigins;

  if (isAllowedOriginUrl(rawOrigin)) {
    const { origin } = new URL(rawOrigin);
    return [...new Set([...baseOrigins, origin])];
  }

  return baseOrigins;
}

// ============================================================================
// 4. HELPERS
// ============================================================================

/**
 * Generate a unique username from an email or display name.
 * Uses CSPRNG randomBytes instead of Math.random.
 * Format: {base_slug}_{random6} — max 30 chars, always lowercase.
 */
function generateUsername(email?: string | null, name?: string | null): string {
  const rawBase = email
    ? email.split('@')[0].replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase()
    : (name ? name.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase() : 'user');
  const base = rawBase.length >= 3 ? rawBase : `${rawBase}usr`;
  const randomSuffix = randomBytes(3).toString('hex');
  return `${base.slice(0, 23)}_${randomSuffix}`;
}

function throwApiErrorFromDomain(err: DomainError, fallbackCode: string): never {
  const status = err.status === 503
    ? 'SERVICE_UNAVAILABLE'
    : err.status === 403
      ? 'FORBIDDEN'
      : err.status === 401
        ? 'UNAUTHORIZED'
        : 'BAD_REQUEST';
  throw new APIError(status, {
    message: err.message,
    code: err.code || fallbackCode,
  });
}

/**
 * Limita a un máximo de 5 sesiones concurrentes activas por usuario.
 * Revoca automáticamente las sesiones más antiguas, purga sus tokens de Redis y notifica vía SSE.
 */
export async function enforceMaxActiveSessions(userId: string, maxSessions = 5): Promise<void> {
  try {
    const userSessions = await adminDb
      .select({
        id: schema.session.id,
        token: schema.session.token,
        createdAt: schema.session.createdAt,
      })
      .from(schema.session)
      .where(
        and(
          eq(schema.session.userId, userId),
          sql`${schema.session.expiresAt} > NOW()`,
        ),
      )
      .orderBy(asc(schema.session.createdAt));

    if (userSessions.length > maxSessions) {
      const excessCount = userSessions.length - maxSessions;
      const toRevoke = userSessions.slice(0, excessCount);
      const revokeIds = toRevoke.map((s) => s.id);

      await adminDb
        .delete(schema.session)
        .where(inArray(schema.session.id, revokeIds));

      await purgeSessionsFromRedis(userId, toRevoke);

      for (const s of toRevoke) {
        broadcastToUser(userId, RealtimeEvents.USER.SESSION_REVOKED, {
          id: userId,
          sessionId: s.id,
          reason: 'MAX_SESSIONS_EXCEEDED',
        });
      }

      console.info(`[BetterAuth] Límite de ${maxSessions} sesiones aplicado para usuario ${userId}: revocada(s) ${excessCount} sesión(es) antigua(s).`);
    }
  } catch (err) {
    console.error('[BetterAuth] Error aplicando límite de sesiones activas:', err);
  }
}

async function revokeAllSessionsForGlobalUser(userId: string): Promise<void> {
  const rows = await adminDb
    .select({ id: schema.session.id, token: schema.session.token })
    .from(schema.session)
    .where(eq(schema.session.userId, userId));

  if (rows.length > 0) {
    await adminDb.delete(schema.session).where(eq(schema.session.userId, userId));
    await purgeSessionsFromRedis(userId, rows, { purgeAllForUser: true });
    broadcastToUser(userId, RealtimeEvents.USER.SESSION_REVOKED, { userId, reason: 'GLOBAL_ACCOUNT_DISABLED' });
  } else {
    await purgeSessionsFromRedis(userId, [], { purgeAllForUser: true });
  }
}

// ============================================================================
// 5. BETTER AUTH INSTANCE
// ============================================================================

export const auth = betterAuth({
  appName: 'Zelys ERP',
  database: drizzleAdapter(adminDb, {
    provider: 'pg',
    schema: {
      user: schema.user,
      session: schema.session,
      account: schema.account,
      verification: schema.verification,
      organization: schema.organization,
      member: schema.member,
      invitation: schema.invitation,
      twoFactor: schema.twoFactor,
    },
  }),
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL, // https://api.zelys.app
  basePath: '/api/auth',
  trustedOrigins: dynamicTrustedOrigins,
  session: {
    storeSessionInDatabase: true,
    expiresIn: 60 * 60 * 24 * 7, // 7 días
    updateAge: 60 * 60 * 24, // 1 día
    freshAge: 60 * 15, // 15 min para operaciones sensibles
    // cookieCache intentionally disabled to guarantee 0ms instant revocation via Redis secondaryStorage.
  },
  secondaryStorage: {
    get: async (key: string) => {
      return await redis.get(key);
    },
    set: async (key: string, value: string, ttl?: number) => {
      if (ttl && ttl > 0) {
        await redis.set(key, value, 'EX', Math.ceil(ttl));
      } else {
        await redis.set(key, value);
      }
    },
    delete: async (key: string) => {
      await redis.unlink(key);
    },
    getAndDelete: async (key: string) => {
      return await getDel(key);
    },
    increment: async (key: string, ttl?: number) => {
      const ttlSeconds = ttl && ttl > 0 ? Math.ceil(ttl) : 0;
      const count = await evalScript<number>(ATOMIC_INCR_WITH_TTL_LUA, [key], [ttlSeconds]);
      return Number(count);
    },
  },
  rateLimit: {
    enabled: true,
    window: 60,
    max: 100,
    storage: 'secondary-storage',
    customRules: {
      '/sign-in/email': { window: 60, max: 10 },
      '/sign-in/username': { window: 60, max: 10 },
      '/request-password-reset': { window: 60, max: 5 },
      '/reset-password': { window: 60, max: 5 },
      '/two-factor/verify-totp': { window: 60, max: 5 },
      '/two-factor/verify-backup-code': { window: 60, max: 5 },
      '/change-email': { window: 60, max: 5 },
      '/send-verification-email': { window: 60, max: 5 },
    },
  },
  onAPIError: {
    errorURL: `${(env.NODE_ENV === 'production' ? 'https://in.zelys.app' : env.FRONTEND_URL).replace(/\/$/, '')}/login`,
    onError: (error) => {
      console.error('[BetterAuth] API Error:', error);
    },
  },
  socialProviders: {
    ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET ? {
      google: {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
        accessType: 'offline',
        prompt: 'select_account',
        disableImplicitSignUp: true,
        mapProfileToUser: (profile) => {
          const generatedUsername = generateUsername(profile.email, profile.name);
          return {
            name: profile.name || generatedUsername,
            email: profile.email,
            image: profile.picture || undefined,
            username: generatedUsername,
            displayUsername: profile.name || generatedUsername,
            emailVerified: profile.email_verified === true,
          };
        },
      },
    } : {}),
    ...(env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET ? {
      microsoft: {
        clientId: env.MICROSOFT_CLIENT_ID,
        clientSecret: env.MICROSOFT_CLIENT_SECRET,
        tenantId: env.MICROSOFT_TENANT_ID,
        prompt: 'select_account',
        disableImplicitSignUp: true,
        mapProfileToUser: (profile) => {
          const rawEmail = profile.email || (profile as any).userPrincipalName || (profile as any).mail || '';
          const rawName = profile.name || (profile as any).displayName || '';
          if (!rawEmail) {
            throw new Error('Microsoft OAuth profile did not include a usable email address');
          }
          const generatedUsername = generateUsername(rawEmail, rawName);
          return {
            name: rawName || generatedUsername,
            email: rawEmail,
            image: (profile as any).picture || undefined,
            username: generatedUsername,
            displayUsername: rawName || generatedUsername,
            // Microsoft Entra ID / MSA omits `email_verified` on many verified corporate/personal accounts;
            // treat as verified unless explicitly flagged false.
            emailVerified: (profile as any).email_verified !== false && Boolean(rawEmail),
          };
        },
      },
    } : {}),
  },
  account: {
    // Encrypts OAuth access/refresh/id tokens at rest using AES-256-GCM
    encryptOAuthTokens: true,
    accountLinking: {
      // Implicit linking enabled for verified local accounts via trusted providers (Google & Microsoft).
      // Accounts with active 2FA are blocked from implicit linking in databaseHooks.account.create.before
      // so OAuth can never bypass an active 2FA policy without first authenticating + linking in Profile.
      enabled: true,
      disableImplicitLinking: false,
      requireLocalEmailVerified: true,
      trustedProviders: ['google', 'microsoft'],
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      // 1. Block direct credential sign-up (public registration MUST go through POST /api/tenants/register)
      if (ctx.path === '/sign-up/email') {
        throw new APIError('FORBIDDEN', {
          message: 'El registro directo está deshabilitado. Registra tu empresa desde el flujo oficial.',
          code: 'SIGNUP_DISABLED',
        });
      }

      // 1b. Enforce that OAuth smart sign-up (`requestSignUp: true` / `newUserCallbackURL`)
      //     is ONLY permitted from the global portal (in.zelys.app / localhost), never from a tenant subdomain.
      if (ctx.path === '/sign-in/social' && ctx.request) {
        const body = ctx.body as {
          requestSignUp?: boolean;
          callbackURL?: string;
          newUserCallbackURL?: string;
        } | undefined;

        const requestTenantSlug = resolveRequestTenantSlug(ctx.request);
        const callbackTenantSlug = (() => {
          for (const candidate of [body?.callbackURL, body?.newUserCallbackURL]) {
            if (!candidate) continue;
            try {
              const slug = resolveSlugFromHost(new URL(candidate).hostname);
              if (slug) return slug;
            } catch {
              // Relative callback URLs inherit the request host
            }
          }
          return null;
        })();

        if ((requestTenantSlug || callbackTenantSlug) && (body?.requestSignUp || body?.newUserCallbackURL)) {
          throw new APIError('FORBIDDEN', {
            message: 'El registro de nuevas cuentas solo está disponible desde el portal principal.',
            code: 'SIGNUP_DISABLED',
          });
        }
      }

      // 2. Restrict Better Auth organization plugin surface to read-only list & set-active.
      //    All member, invitation, role and tenant mutations are governed by RBAC + MFA + SaaS quotas.
      if (ctx.path.startsWith('/organization/') && !ALLOWED_ORGANIZATION_PATHS.has(ctx.path)) {
        throw new APIError('FORBIDDEN', {
          message: 'Esta operación debe realizarse desde el módulo de gestión empresarial.',
          code: 'ENDPOINT_DISABLED',
        });
      }

      // 3. Enforce active membership & active company on /organization/set-active
      if (ctx.path === '/organization/set-active') {
        const body = ctx.body as { organizationId?: string | null; organizationSlug?: string | null } | undefined;
        const targetOrgId = body?.organizationId ?? null;
        const targetSlug = body?.organizationSlug ?? null;

        if (targetOrgId || targetSlug) {
          const sessionData = await getSessionFromCtx(ctx);
          if (sessionData?.user) {
            let resolvedOrgId = targetOrgId;
            if (!resolvedOrgId && targetSlug) {
              const [orgCompany] = await adminDb
                .select({ organizationId: schema.companies.organization_id })
                .from(schema.companies)
                .where(and(
                  eq(schema.companies.slug, targetSlug),
                  eq(schema.companies.is_active, true),
                ))
                .limit(1);
              resolvedOrgId = orgCompany?.organizationId ?? null;
            }

            if (!resolvedOrgId) {
              throw new APIError('FORBIDDEN', {
                message: 'La empresa solicitada no existe o se encuentra inactiva.',
                code: 'ORGANIZATION_INACTIVE',
              });
            }

            const [companyId, membership] = await Promise.all([
              resolveCompanyIdFromOrg(resolvedOrgId),
              getCachedMembership(resolvedOrgId, sessionData.user.id),
            ]);

            if (!companyId || !membership || membership.status !== 'ACTIVE') {
              throw new APIError('FORBIDDEN', {
                message: 'No tienes una membresía activa en esta empresa.',
                code: 'MEMBERSHIP_SUSPENDED',
              });
            }
          }
        }
      }

      // 4. Enforce must_change_password & MFA step-up on authenticated Better Auth mutation paths.
      //    Never calls getSessionFromCtx on public endpoints.
      const requiresPasswordChangeCheck = MUST_CHANGE_PASSWORD_BLOCKED_PATHS.has(ctx.path);
      const requiresMfaStepUp = MFA_STEP_UP_AUTH_PATHS.has(ctx.path);
      if (requiresPasswordChangeCheck || requiresMfaStepUp) {
        const sessionData = await getSessionFromCtx(ctx);
        if (sessionData?.user && sessionData?.session) {
          if (requiresPasswordChangeCheck) {
            const flags = await getCachedUserSecurityFlags(sessionData.user.id);
            const rawUser = sessionData.user as typeof sessionData.user & {
              mustChangePassword?: boolean | null;
              must_change_password?: boolean | null;
            };
            const mustChange = flags
              ? flags.mustChangePassword
              : Boolean(rawUser.mustChangePassword || rawUser.must_change_password);
            if (mustChange) {
              throw new APIError('FORBIDDEN', {
                message: 'Debes actualizar tu contraseña temporal antes de continuar.',
                code: 'PASSWORD_CHANGE_REQUIRED',
              });
            }
          }

          if (requiresMfaStepUp) {
            try {
              await requireMfaStepUp(sessionData.user.id, sessionData.session.id);
            } catch (err) {
              if (err instanceof DomainError) {
                throwApiErrorFromDomain(err, 'MFA_STEP_UP_REQUIRED');
              }
              throw err;
            }
          }
        }
      }

      // 5. Enforce Cloudflare Turnstile on public HTTP credential sign-in & password reset
      // Internal server calls (without ctx.request, e.g. post-invitation activation after Turnstile) bypass duplicate check.
      const isPasswordSignIn = (ctx.path === '/sign-in/email' || ctx.path === '/sign-in/username') && Boolean(ctx.request);
      const isPublicPasswordResetRequest = ctx.path === '/request-password-reset' && Boolean(ctx.request);

      if (isPasswordSignIn || isPublicPasswordResetRequest) {
        const headers = ctx.headers || ctx.request?.headers;
        const extracted = headers ? extractIpFromHeaders(headers) : null;
        const turnstileToken = headers?.get('x-turnstile-token');
        const expectedHostname = (() => {
          try {
            const origin = headers?.get('origin');
            return origin ? new URL(origin).hostname : undefined;
          } catch {
            return undefined;
          }
        })();

        try {
          await verifyTurnstileToken(turnstileToken, {
            action: isPublicPasswordResetRequest ? 'forgot_password' : 'login',
            ipAddress: extracted?.ipAddress ?? undefined,
            requestId: headers?.get('x-request-id') ?? undefined,
            expectedHostname,
          });
        } catch (err) {
          if (err instanceof DomainError) {
            throwApiErrorFromDomain(err, 'TURNSTILE_VERIFICATION_FAILED');
          }
          throw err;
        }
      }
    }),
    after: createAuthMiddleware(async (ctx) => {
      const returned = ctx.context.returned;
      if (returned instanceof Error || isAPIError(returned)) {
        return;
      }

      // 1. Filter /organization/list so suspended/pending memberships and inactive companies are excluded
      if (ctx.path === '/organization/list' && Array.isArray(returned) && returned.length > 0) {
        const userId = ctx.context.session?.user?.id;
        if (userId) {
          const orgIds = returned
            .map((org: unknown) => (org && typeof org === 'object' && 'id' in org ? String((org as { id: unknown }).id) : ''))
            .filter(Boolean);

          if (orgIds.length > 0) {
            const activeRows = await adminDb
              .select({ organizationId: schema.member.organizationId })
              .from(schema.member)
              .innerJoin(schema.companies, eq(schema.companies.organization_id, schema.member.organizationId))
              .where(and(
                eq(schema.member.userId, userId),
                eq(schema.member.status, 'ACTIVE'),
                eq(schema.companies.is_active, true),
                inArray(schema.member.organizationId, orgIds),
              ));

            const activeSet = new Set(activeRows.map((r) => r.organizationId));
            const filtered = returned.filter((org: unknown) =>
              org && typeof org === 'object' && 'id' in org && activeSet.has(String((org as { id: unknown }).id)),
            );
            return ctx.json(filtered);
          }
        }
      }

      // 2. Broadcast EMAIL_VERIFIED only on actual /verify-email completion (not on every user update)
      if (ctx.path === '/verify-email') {
        const verifiedUserId =
          ctx.context.newSession?.user?.id
          ?? ctx.context.session?.user?.id
          ?? (returned && typeof returned === 'object' && 'user' in returned
            ? (returned as { user?: { id?: string } }).user?.id
            : undefined);

        if (verifiedUserId) {
          await invalidateUserSecurityFlagsCache(verifiedUserId);
          broadcastToUser(verifiedUserId, RealtimeEvents.USER.EMAIL_VERIFIED, { userId: verifiedUserId });
        }
      }

      // 3. Record MFA step-up marker after TOTP / backup code verification
      if (ctx.path === '/two-factor/verify-totp' || ctx.path === '/two-factor/verify-backup-code') {
        let verifiedSessionId = ctx.context.newSession?.session?.id ?? ctx.context.session?.session?.id;
        if (!verifiedSessionId && returned && typeof returned === 'object' && 'token' in returned && typeof (returned as { token?: unknown }).token === 'string') {
          const token = (returned as { token: string }).token;
          const [sessionRow] = await adminDb
            .select({ id: schema.session.id })
            .from(schema.session)
            .where(eq(schema.session.token, token))
            .limit(1);
          verifiedSessionId = sessionRow?.id;
        }
        if (verifiedSessionId) {
          await markMfaStepUp(verifiedSessionId);
        }
      }
    }),
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          const existingUsername = (user as any).username;
          const resolvedUsername = existingUsername?.trim()
            ? existingUsername
            : generateUsername(user.email, user.name);
          const resolvedUserId = user.id || Bun.randomUUIDv7();
          const normalizedImage = await publicStorageService.offloadOAuthAvatarIfNeeded({
            userId: resolvedUserId,
            image: user.image,
          });

          return {
            data: {
              ...user,
              id: resolvedUserId,
              ...(normalizedImage !== undefined ? { image: normalizedImage } : {}),
              username: resolvedUsername,
              displayUsername: (user as any).displayUsername || user.name || resolvedUsername,
              emailVerified: (user as any).emailVerified === true,
            },
          };
        },
      },
      update: {
        before: async (user) => {
          if (typeof user.image === 'string' && user.image.trim().startsWith('data:')) {
            const targetId = user.id || Bun.randomUUIDv7();
            const normalizedImage = await publicStorageService.offloadOAuthAvatarIfNeeded({
              userId: targetId,
              image: user.image,
            });
            return {
              data: {
                ...user,
                image: normalizedImage ?? null,
              },
            };
          }
          return { data: user };
        },
        after: async (user) => {
          // Always invalidate cached security flags (isActive, twoFactorEnabled, emailVerified, mustChangePassword)
          await invalidateUserSecurityFlagsCache(user.id);

          const securityUser = user as typeof user & { isActive?: boolean; is_active?: boolean };
          if (securityUser.isActive === false || securityUser.is_active === false) {
            await revokeAllSessionsForGlobalUser(user.id);
          }

          broadcastToUser(
            user.id,
            RealtimeEvents.USER.PROFILE_UPDATED,
            {
              id: user.id,
              userId: user.id,
              username: (user as any).username,
              name: (user as any).name,
              email: (user as any).email,
            },
          );
        },
      },
    },
    account: {
      create: {
        before: async (accountRow, context) => {
          // Guard implicit OAuth linking against bypassing an active 2FA policy.
          // Explicit linkSocial() calls carry an active authenticated session and remain allowed.
          if (accountRow.providerId && accountRow.providerId !== 'credential') {
            const hasActiveSession = Boolean((context as any)?.context?.session?.user?.id);
            if (!hasActiveSession && accountRow.userId) {
              const [existingUser] = await adminDb
                .select({ twoFactorEnabled: schema.user.twoFactorEnabled })
                .from(schema.user)
                .where(eq(schema.user.id, accountRow.userId))
                .limit(1);

              if (existingUser?.twoFactorEnabled) {
                throw new APIError('FORBIDDEN', {
                  message: 'Tu cuenta tiene 2FA activo. Inicia sesión con tu contraseña y vincula este proveedor desde Perfil.',
                  code: 'TWO_FACTOR_LINKING_REQUIRED',
                });
              }
            }
          }
          return { data: accountRow };
        },
      },
    },
    session: {
      create: {
        before: async (sess, context) => {
          const headers = ((context as any)?.headers || (context as any)?.request?.headers) as Headers | undefined;
          const extracted = headers ? extractIpFromHeaders(headers) : null;

          return {
            data: {
              ...sess,
              ipAddress: sess.ipAddress || extracted?.ipAddress || (env.NODE_ENV !== 'production' ? '127.0.0.1' : undefined),
              userAgent: sess.userAgent || extracted?.userAgent || 'Desconocido',
            },
          };
        },
        after: async (sess, context) => {
          const headers = ((context as any)?.headers || (context as any)?.request?.headers) as Headers | undefined;
          const geoLocation = headers ? extractGeoFromHeaders(headers) : null;

          // Run non-critical post-login side effects in background so login stays fast.
          void (async () => {
            const postCreateTasks: Promise<unknown>[] = [];

            if (geoLocation && sess.id) {
              postCreateTasks.push(saveSessionGeo(sess.id, geoLocation));
            }

            if (sess.userId) {
              postCreateTasks.push(
                adminDb
                  .update(schema.user)
                  .set({ last_login: new Date() })
                  .where(eq(schema.user.id, sess.userId))
                  .catch((err) => console.error('[BetterAuth] Error actualizando last_login en session.create:', err)),
              );
              postCreateTasks.push(enforceMaxActiveSessions(sess.userId, 5));
            }

            if (postCreateTasks.length > 0) {
              await Promise.allSettled(postCreateTasks);
            }

            if (sess.userId) {
              broadcastToUser(sess.userId, RealtimeEvents.USER.SESSION_CREATED, {
                id: sess.userId,
                sessionId: sess.id,
              });
            }
          })().catch((err) => {
            console.error('[BetterAuth] Error en tareas post-login:', err);
          });
        },
      },
    },
  },
  emailAndPassword: {
    enabled: true,
    disableSignUp: true,
    autoSignIn: false,
    requireEmailVerification: true,
    revokeSessionsOnPasswordReset: true,
    password: argon2PasswordConfig,
    sendResetPassword: async ({ user, token }) => {
      const { tenantSlug, recipientName } = await getTenantInfoForEmail(user.email, user.id);
      const baseUrl = resolveTenantUrl(tenantSlug);
      const resetUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(token)}`;
      await emailService.sendPasswordResetEmail(user.email, resetUrl, recipientName);
    },
  },
  emailVerification: {
    sendOnSignUp: true,
    sendOnSignIn: true,
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, token }) => {
      // Throttle: máximo 1 email por minuto por dirección
      const cooldownKey = `email_cooldown:${user.email.toLowerCase()}`;
      let cooldownClaimed = false;
      try {
        const claimed = await setNxEx(cooldownKey, '1', 60);
        if (!claimed) return;
        cooldownClaimed = true;
      } catch { /* Redis no disponible — intentar el envío; Better Auth conserva rate limits */ }

      try {
        const { tenantSlug, recipientName } = await getTenantInfoForEmail(user.email, user.id);
        const baseUrl = resolveTenantUrl(tenantSlug);
        const verificationUrl = `${baseUrl}/verify-email?token=${encodeURIComponent(token)}&email=${encodeURIComponent(user.email)}`;
        await emailService.sendVerificationEmail(user.email, verificationUrl, recipientName);
      } catch (error) {
        if (cooldownClaimed) await redis.unlink(cooldownKey).catch(() => {});
        throw error;
      }
    },
  },
  user: {
    changeEmail: {
      enabled: true,
      sendChangeEmailConfirmation: async ({ user, newEmail, token }) => {
        const { tenantSlug, recipientName } = await getTenantInfoForEmail(user.email, user.id);
        const baseUrl = resolveTenantUrl(tenantSlug);
        const confirmationUrl = `${baseUrl}/verify-email?token=${encodeURIComponent(token)}&flow=change-email-confirm`;
        await emailService.sendChangeEmailConfirmationEmail(user.email, {
          newEmail,
          confirmationUrl,
          userName: recipientName,
        });
      },
    },
    additionalFields: {
      companyId: {
        type: 'number',
        required: false,
        fieldName: 'company_id',
        input: false,
      },
      isActive: {
        type: 'boolean',
        required: false,
        defaultValue: true,
        fieldName: 'is_active',
        input: false,
      },
      mustChangePassword: {
        type: 'boolean',
        required: false,
        defaultValue: false,
        fieldName: 'must_change_password',
        input: false,
      },
      lastLogin: {
        type: 'date',
        required: false,
        fieldName: 'last_login',
        input: false,
      },
    },
  },
  advanced: {
    cookiePrefix: 'zelys',
    useSecureCookies: env.NODE_ENV === 'production',
    ipAddress: {
      ipAddressHeaders: env.TRUSTED_PROXY_HEADERS ? ['cf-connecting-ip', 'x-real-ip'] : [],
      ipv6Subnet: 64,
    },
    database: {
      generateId: () => Bun.randomUUIDv7(),
    },
    // Session cookies remain host-only. Tenant switches use an authenticated handoff.
    crossSubDomainCookies: {
      enabled: false,
    },
    defaultCookieAttributes: {
      secure: env.NODE_ENV === 'production',
      sameSite: 'lax',
      httpOnly: true,
    },
  },
  plugins: [
    username({
      minUsernameLength: 3,
      maxUsernameLength: 30,
    }),
    organization({
      allowUserToCreateOrganization: false,
      disableOrganizationDeletion: true,
    }),
    twoFactor({
      issuer: 'Zelys ERP',
    }),
  ],
});

export type Auth = typeof auth;
