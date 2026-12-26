import { Elysia, t } from 'elysia';
import { register, onboardTenant } from '../auth/auth.service';
import { acceptUserInvitation } from '../rbac/rbac.invitations.service';
import {
  TenantRegisterBodySchema,
  TenantOnboardBodySchema,
  TenantRegisterResponseSchema,
  TenantBrandingResponseSchema,
  RbacAcceptInvitationBodySchema,
  RbacAcceptInvitationResponseSchema,
  TenantHandoffRequestBodySchema,
  TenantHandoffRequestResponseSchema,
  TenantHandoffConsumeBodySchema,
  TenantHandoffConsumeResponseSchema,
  TenantRucLookupResponseSchema,
} from '@app/schema/backend';
import { SriService } from '../references/sri.service';
import { registerRateLimit, checkRateLimit, sensitiveCheckRateLimit } from '../../plugins/rate-limit';
import { requireMfaStepUp } from '../../plugins/mfa-step-up';
import { ipPlugin } from '../../plugins/ip';
import { adminDb } from '../../core/db';
import { companies, user, sessions } from '@app/schema/tables';
import { eq, and } from '@app/schema';
import { resolveSlugFromHost, normalizeTenantSlug, buildTenantUrl, isHexColor, isSafeAssetUrl } from '@app/schema/utils';
import { getTenantBySlug } from '../../core/spa';
import { auth } from '../../config/better-auth';
import { UnauthorizedError, DomainError } from '../../core/errors';
import { env } from '../../config/env';
import { redis, getDel, setNxEx } from '../../core/cache/redis';
import { getCachedMembership, getCachedUserSecurityFlags } from '../../core/cache/auth-cache';
import { verifyTurnstileToken } from '../../core/security';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const HANDOFF_TTL_SECONDS = 60;

type HandoffPayload = {
  userId: string;
  organizationId: string;
  destinationSlug: string;
  nonce: string;
  expiresAt: number;
};

function signHandoff(payload: HandoffPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', env.BETTER_AUTH_SECRET)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

function verifyHandoff(ticket: string): HandoffPayload | null {
  const [encoded, signature] = ticket.split('.');
  if (!encoded || !signature) return null;
  const expected = createHmac('sha256', env.BETTER_AUTH_SECRET)
    .update(encoded)
    .digest('base64url');
  if (expected.length !== signature.length || !timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString()) as HandoffPayload;
    return payload.expiresAt > Date.now() ? payload : null;
  } catch {
    return null;
  }
}

function handoffRedisKey(ticket: string): string {
  return `auth:tenant-handoff:${createHash('sha256').update(ticket).digest('hex')}`;
}

function getExpectedOriginHostname(request: Request): string | undefined {
  try {
    const origin = request.headers.get('origin');
    return origin ? new URL(origin).hostname : undefined;
  } catch {
    return undefined;
  }
}

/** Shared verified session guard for authenticated tenant endpoints (handoff & create-company). */
async function requireVerifiedSession(request: Request, errorMessage: string) {
  const sessionData = await auth.api.getSession({ headers: request.headers });
  if (!sessionData?.user || !sessionData?.session) {
    throw new UnauthorizedError(errorMessage);
  }

  const rawUser = sessionData.user as typeof sessionData.user & {
    isActive?: boolean | null;
    is_active?: boolean | null;
    mustChangePassword?: boolean | null;
    must_change_password?: boolean | null;
    twoFactorEnabled?: boolean | null;
  };
  const flags = await getCachedUserSecurityFlags(sessionData.user.id);
  const isActive = flags ? flags.isActive : (rawUser.isActive !== false && rawUser.is_active !== false);
  const emailVerified = flags ? flags.emailVerified : Boolean(sessionData.user.emailVerified);
  const mustChangePassword = flags
    ? flags.mustChangePassword
    : Boolean(rawUser.mustChangePassword || rawUser.must_change_password);
  const twoFactorEnabled = flags
    ? flags.twoFactorEnabled
    : Boolean(rawUser.twoFactorEnabled);

  if (!isActive || !emailVerified) {
    throw new UnauthorizedError(errorMessage);
  }
  if (mustChangePassword) {
    throw new DomainError(
      'Debes actualizar tu contraseña temporal antes de continuar.',
      403,
      { code: 'PASSWORD_CHANGE_REQUIRED' },
    );
  }

  return {
    user: sessionData.user,
    session: sessionData.session,
    twoFactorEnabled,
  };
}

export const tenantRoutes = new Elysia({ prefix: '/tenants', tags: ['Tenants'] })
  .use(ipPlugin)

  // =========================================================================
  // POST /accept-invitation — Accept organization invitation & activate membership
  // =========================================================================
  .post(
    '/accept-invitation',
    async ({ body, request, set, ipAddress }) => {
      await verifyTurnstileToken(body.turnstileToken, {
        action: 'accept_invitation',
        ipAddress: ipAddress ?? undefined,
        requestId: request.headers.get('x-request-id') ?? undefined,
        expectedHostname: getExpectedOriginHostname(request),
      });

      const result = await acceptUserInvitation({
        token: body.token,
        email: body.email,
        password: body.password,
      });

      let requiresLogin = result.requiresLogin;
      // Seamless activation for brand-new invited users: issue Better Auth session cookie immediately
      // since Turnstile (accept_invitation) and the cryptographic SHA-256 invite token were already verified.
      if (!result.isExistingUser && body.password) {
        try {
          const signInRes = await auth.api.signInEmail({
            body: {
              email: result.email,
              password: body.password,
            },
            returnHeaders: true,
          });
          const rawHeaders = signInRes.headers;
          if (rawHeaders) {
            const setCookies = typeof rawHeaders.getSetCookie === 'function'
              ? rawHeaders.getSetCookie()
              : (rawHeaders.get('set-cookie') ? [rawHeaders.get('set-cookie')!] : []);
            if (setCookies.length > 0) {
              set.headers['set-cookie'] = setCookies.length === 1 ? setCookies[0] : setCookies;
              requiresLogin = false;
            }
          }
        } catch (err) {
          console.warn('[AcceptInvitation] Auto sign-in skipped, falling back to /login:', err);
        }
      }

      set.status = 200;
      return { ...result, requiresLogin };
    },
    {
      body: RbacAcceptInvitationBodySchema,
      response: { 200: RbacAcceptInvitationResponseSchema },
      beforeHandle: registerRateLimit,
    }
  )

  // =========================================================================
  // POST /handoff/request — short-lived, one-use tenant handoff ticket
  // =========================================================================
  .post(
    '/handoff/request',
    async ({ body, request }) => {
      const { user: sessionUser } = await requireVerifiedSession(
        request,
        'La sesión no está habilitada para cambiar de empresa',
      );

      const destinationSlug = normalizeTenantSlug(body.destinationSlug);
      if (!destinationSlug) throw new DomainError('Destino de tenant inválido', 400);

      const company = await getTenantBySlug(destinationSlug);
      if (!company?.isActive || !company.organizationId || company.organizationId !== body.organizationId) {
        throw new DomainError('La empresa solicitada no existe o está inactiva', 404);
      }

      const membership = await getCachedMembership(company.organizationId, sessionUser.id);
      if (!membership || membership.status !== 'ACTIVE') {
        throw new DomainError('No perteneces a esta empresa', 403);
      }

      const payload: HandoffPayload = {
        userId: sessionUser.id,
        organizationId: company.organizationId,
        destinationSlug,
        nonce: randomUUID(),
        expiresAt: Date.now() + HANDOFF_TTL_SECONDS * 1000,
      };
      const ticket = signHandoff(payload);
      const stored = await setNxEx(handoffRedisKey(ticket), JSON.stringify(payload), HANDOFF_TTL_SECONDS);
      if (!stored) throw new DomainError('No se pudo crear el handoff de tenant', 503);

      return {
        ticket,
        redirectUrl: buildTenantUrl(destinationSlug, '/dashboard', { queryParams: { handoff: ticket } }),
        expiresInSeconds: HANDOFF_TTL_SECONDS,
      };
    },
    {
      body: TenantHandoffRequestBodySchema,
      response: TenantHandoffRequestResponseSchema,
    }
  )

  // =========================================================================
  // POST /handoff/consume — validates and consumes the ticket exactly once
  // =========================================================================
  .post(
    '/handoff/consume',
    async ({ body, request }) => {
      const { user: sessionUser, session: currentSession } = await requireVerifiedSession(
        request,
        'La sesión no está habilitada para cambiar de empresa',
      );

      const signedPayload = verifyHandoff(body.ticket);
      if (!signedPayload || signedPayload.userId !== sessionUser.id) {
        throw new DomainError('El handoff es inválido o expiró', 401);
      }

      const key = handoffRedisKey(body.ticket);
      // Native atomic GETDEL guarantees one-use across concurrent API instances.
      const storedRaw = await getDel(key);
      if (!storedRaw) throw new DomainError('El handoff ya fue utilizado o expiró', 401);

      const storedPayload = JSON.parse(storedRaw) as HandoffPayload;
      if (storedPayload.nonce !== signedPayload.nonce || storedPayload.organizationId !== signedPayload.organizationId) {
        throw new DomainError('El handoff es inválido', 401);
      }

      const company = await getTenantBySlug(signedPayload.destinationSlug);
      const membership = company?.isActive && company.organizationId === signedPayload.organizationId
        ? await getCachedMembership(company.organizationId, sessionUser.id)
        : null;
      if (!company?.organizationId || !membership || membership.status !== 'ACTIVE') {
        throw new DomainError('La membresía del tenant no está activa', 403);
      }

      // Sync both Postgres and Better Auth Redis secondaryStorage via Better Auth API,
      // with direct Postgres + Redis fallback to guarantee immediate visibility on /me.
      let syncedViaBetterAuth = false;
      try {
        await auth.api.setActiveOrganization({
          headers: request.headers,
          body: { organizationId: company.organizationId },
        });
        syncedViaBetterAuth = true;
      } catch {
        syncedViaBetterAuth = false;
      }

      if (!syncedViaBetterAuth) {
        await adminDb
          .update(sessions)
          .set({ activeOrganizationId: company.organizationId })
          .where(and(
            eq(sessions.id, currentSession.id),
            eq(sessions.userId, sessionUser.id),
          ));

        const sessionToken = currentSession.token;
        if (sessionToken) {
          try {
            const cachedRaw = await redis.get(sessionToken);
            if (cachedRaw) {
              const parsed = JSON.parse(cachedRaw) as { session?: Record<string, unknown>; user?: Record<string, unknown> };
              if (parsed.session) {
                parsed.session.activeOrganizationId = company.organizationId;
                const ttl = await redis.ttl(sessionToken);
                if (ttl > 0) {
                  await redis.set(sessionToken, JSON.stringify(parsed), 'EX', ttl);
                } else if (ttl === -1) {
                  await redis.set(sessionToken, JSON.stringify(parsed), 'EX', 60 * 60 * 24 * 7);
                }
                // ttl === -2 means key already expired/removed: skip writing
              }
            }
          } catch { /* Redis best effort */ }
        }
      }

      return {
        organizationId: company.organizationId,
        companyId: company.id,
        slug: company.slug,
      };
    },
    {
      body: TenantHandoffConsumeBodySchema,
      response: TenantHandoffConsumeResponseSchema,
    }
  )

  // =========================================================================
  // POST /register — New user + new tenant (email/password)
  // =========================================================================
  .post(
    '/register',
    async ({ body, request, set, ipAddress, userAgent }) => {
      const result = await register(
        body,
        userAgent,
        ipAddress,
        getExpectedOriginHostname(request),
        request.headers.get('x-request-id') ?? undefined,
      );
      set.status = 201;
      return result;
    },
    {
      body: TenantRegisterBodySchema,
      response: { 201: TenantRegisterResponseSchema },
      beforeHandle: registerRateLimit,
    }
  )

  // =========================================================================
  // POST /create-company — Authenticated user creating an additional company
  // =========================================================================
  .post(
    '/create-company',
    async ({ body, request, set, ipAddress }) => {
      const { user: sessionUser, session: currentSession, twoFactorEnabled } = await requireVerifiedSession(
        request,
        'Debes haber iniciado sesión con una cuenta activa y verificada para registrar una empresa',
      );

      await requireMfaStepUp(sessionUser.id, currentSession.id, twoFactorEnabled);

      const result = await onboardTenant(
        sessionUser.id,
        body,
        ipAddress,
        getExpectedOriginHostname(request),
        request.headers.get('x-request-id') ?? undefined,
      );
      set.status = 201;
      return result;
    },
    {
      body: TenantOnboardBodySchema,
      response: { 201: TenantRegisterResponseSchema },
      beforeHandle: registerRateLimit,
    }
  )

  // =========================================================================
  // GET /check-slug/:slug — Slug availability check (global scope)
  // =========================================================================
  .get('/check-slug/:slug', async ({ params }) => {
    const slug = normalizeTenantSlug(params.slug);
    if (!slug) throw new DomainError('Slug inválido o reservado', 400);
    const [existing] = await adminDb
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.slug, slug))
      .limit(1);
    return { available: !existing };
  }, {
    params: t.Object({ slug: t.String() }),
    response: t.Object({ available: t.Boolean() }),
    beforeHandle: checkRateLimit,
  })

  // =========================================================================
  // GET /check-ruc/:ruc — RUC availability check (strict anti-enumeration limit)
  // =========================================================================
  .get('/check-ruc/:ruc', async ({ params }) => {
    const [existing] = await adminDb
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.ruc, params.ruc))
      .limit(1);
    return { available: !existing };
  }, {
    params: t.Object({ ruc: t.String() }),
    response: t.Object({ available: t.Boolean() }),
    beforeHandle: sensitiveCheckRateLimit,
  })

  // =========================================================================
  // GET /lookup-ruc/:ruc — Public RUC availability + graceful SRI auto-fill
  // Safe when sri_produccion is empty or unavailable (returns sri: null).
  // =========================================================================
  .get('/lookup-ruc/:ruc', async ({ params }) => {
    const cleanRuc = params.ruc.trim();
    if (!/^\d{13}$/.test(cleanRuc)) {
      throw new DomainError('El RUC debe tener 13 dígitos numéricos', 400);
    }

    const [existingRows, sriRows] = await Promise.all([
      adminDb
        .select({ id: companies.id })
        .from(companies)
        .where(eq(companies.ruc, cleanRuc))
        .limit(1),
      SriService.buscarPorRuc(cleanRuc).catch((err) => {
        console.warn('[Tenants] SRI RUC lookup unavailable (graceful fallback):', err?.message || err);
        return [];
      }),
    ]);

    const available = existingRows.length === 0;
    const match = sriRows[0];

    return {
      available,
      sri: match
        ? {
            razonSocial: match.razonSocial,
            nombreComercial: match.nombreComercial ?? null,
            city: match.city ?? null,
            isActive: Boolean(match.isActive),
            isSociedad: Boolean(match.isSociedad),
            isRimpe: Boolean(match.isRimpe),
            obligadoContabilidad: Boolean(match.obligadoContabilidad),
            isContribuyenteEspecial: Boolean(match.contribuyenteEspecial),
          }
        : null,
    };
  }, {
    params: t.Object({ ruc: t.String() }),
    response: TenantRucLookupResponseSchema,
    beforeHandle: sensitiveCheckRateLimit,
  })

  // =========================================================================
  // GET /check-email/:email — Email availability check (strict anti-enumeration limit)
  // =========================================================================
  .get('/check-email/:email', async ({ params }) => {
    const normalized = params.email.trim().toLowerCase();
    const [existing] = await adminDb
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, normalized))
      .limit(1);
    return { available: !existing };
  }, {
    params: t.Object({ email: t.String() }),
    response: t.Object({ available: t.Boolean() }),
    beforeHandle: sensitiveCheckRateLimit,
  })

  // =========================================================================
  // GET /check-domain — Domain registration validation (Caddy/proxy use)
  // =========================================================================
  .get('/check-domain', async ({ query }) => {
    const domain = query.domain?.trim();
    if (!domain) {
      throw new DomainError('domain query parameter is required', 400);
    }

    const slug = resolveSlugFromHost(domain);
    if (!slug) {
      throw new DomainError('System domain or invalid tenant host', 400);
    }

    const company = await getTenantBySlug(slug);
    if (!company || !company.isActive) {
      throw new DomainError('Domain not registered or inactive', 404);
    }

    return { status: 'ok' };
  }, {
    query: t.Object({ domain: t.String() }),
    response: t.Object({ status: t.String() }),
    beforeHandle: checkRateLimit,
  })

  // =========================================================================
  // GET /tenant-info — Tenant branding for login page (public, cached)
  // =========================================================================
  .get('/tenant-info', async ({ query, request }) => {
    const host = request.headers.get('host') || '';
    const originHost = (() => {
      try {
        const origin = request.headers.get('origin');
        return origin ? new URL(origin).hostname : '';
      } catch {
        return '';
      }
    })();
    const slug = normalizeTenantSlug(query.slug ?? '')
      || resolveSlugFromHost(host)
      || resolveSlugFromHost(originHost);

    if (!slug) {
      throw new DomainError('No tenant slug resolved from query or Host header', 400);
    }

    const company = await getTenantBySlug(slug);

    if (!company || !company.isActive) {
      throw new DomainError('Tenant not found or inactive', 404);
    }

    return {
      id: company.id,
      slug: company.slug,
      businessName: company.businessName,
      tradeName: company.tradeName,
      logoUrl: isSafeAssetUrl(company.logoUrl) ? company.logoUrl : null,
      primaryColor: isHexColor(company.primaryColor) ? company.primaryColor : '#2563eb',
      themeColor: isHexColor(company.themeColor) ? company.themeColor : '#1e40af',
      loginBgUrl: isSafeAssetUrl(company.loginBgUrl) ? company.loginBgUrl : null,
    };
  }, {
    query: t.Object({ slug: t.Optional(t.String()) }),
    response: TenantBrandingResponseSchema,
    afterHandle: ({ set }) => {
      set.headers['cache-control'] = 'public, max-age=60, s-maxage=120, stale-while-revalidate=300';
    },
  })

  // =========================================================================
  // GET /tenant-manifest — PWA manifest.json per tenant (public, cached)
  // =========================================================================
  .get('/tenant-manifest', async ({ query, request, set }) => {
    const host = request.headers.get('host') || '';
    const originHost = (() => {
      try {
        const origin = request.headers.get('origin');
        return origin ? new URL(origin).hostname : '';
      } catch {
        return '';
      }
    })();
    const slug = normalizeTenantSlug(query.slug ?? '')
      || resolveSlugFromHost(host)
      || resolveSlugFromHost(originHost);

    let companyName = 'Zelys ERP';
    let shortName = 'Zelys';
    let primaryColor = '#2563eb';
    let icon192 = '/icons/logo-blank-192x192.png';
    let icon512 = '/icons/logo-blank-512x512.png';

    if (slug) {
      const company = await getTenantBySlug(slug);
      if (company && company.isActive) {
        companyName = company.businessName;
        shortName = company.tradeName || company.businessName;
        primaryColor = isHexColor(company.primaryColor) ? company.primaryColor : '#2563eb';
        if (isSafeAssetUrl(company.logoUrl)) {
          icon192 = company.logoUrl;
          icon512 = company.logoUrl;
        }
      }
    }

    const icon192Type = icon192.endsWith('.png') ? 'image/png' : 'image/webp';
    const icon512Type = icon512.endsWith('.png') ? 'image/png' : 'image/webp';

    set.headers['content-type'] = 'application/manifest+json; charset=utf-8';
    set.headers['cache-control'] = 'public, max-age=3600, s-maxage=7200, stale-while-revalidate=86400';

    return {
      name: companyName,
      short_name: shortName,
      start_url: `/`,
      display: 'standalone',
      background_color: '#ffffff',
      theme_color: primaryColor,
      icons: [
        {
          src: icon192,
          sizes: '192x192',
          type: icon192Type,
          purpose: 'any maskable'
        },
        {
          src: icon512,
          sizes: '512x512',
          type: icon512Type,
          purpose: 'any maskable'
        }
      ]
    };
  }, {
    query: t.Object({ slug: t.Optional(t.String()) }),
  });
