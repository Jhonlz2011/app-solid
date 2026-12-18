import { Elysia } from 'elysia';
import { DomainError, ForbiddenError, UnauthorizedError } from '../core/errors';
import { auth, resolveCompanyIdFromOrg, resolveRequestTenantSlug } from '../config/better-auth';
import {
  getCachedMembership,
  getCachedUserSecurityFlags,
  type MembershipStatusValue,
} from '../core/cache/auth-cache';
import { adminDb, tenantStorage } from '../core/db';
import { member, companies } from '@app/schema/tables';
import { eq, asc, and } from '@app/schema';
import { getTenantBySlug } from '../core/spa/spa-renderer.service';
import { getIpAndUserAgent } from './ip';
import { getUserAuthContext } from '../modules/rbac/rbac.permission.service';

// Routes allowed while `must_change_password = true` so the user can view their profile
// and complete their mandatory password change (and MFA step-up if applicable).
const MUST_CHANGE_PASSWORD_ALLOWLIST = new Set([
  '/api/profile/me',
  '/api/profile/security/password',
  '/api/profile/security/mfa/verify',
]);

function normalizePathname(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  } catch {
    return '';
  }
}

export const authGuard = new Elysia({ name: 'auth-guard' })
  .derive({ as: 'scoped' }, async ({ set, request }) => {
    // 1. Validate session with Better Auth (1 Redis GET via secondaryStorage)
    const sessionData = await auth.api.getSession({
      headers: request.headers,
    });

    if (!sessionData?.user) {
      set.status = 401;
      throw new UnauthorizedError('Sesión requerida');
    }

    const { user, session } = sessionData;
    const rawUser = user as typeof user & {
      isActive?: boolean | null;
      is_active?: boolean | null;
      mustChangePassword?: boolean | null;
      must_change_password?: boolean | null;
      twoFactorEnabled?: boolean | null;
    };

    // 2. Resolve live user security flags from O(1) Redis cache (60s TTL, invalidated immediately on mutations)
    const cachedFlags = await getCachedUserSecurityFlags(user.id);
    const isActive = cachedFlags
      ? cachedFlags.isActive
      : (rawUser.isActive !== false && rawUser.is_active !== false);
    const emailVerified = cachedFlags
      ? cachedFlags.emailVerified
      : Boolean(user.emailVerified);
    const mustChangePassword = cachedFlags
      ? cachedFlags.mustChangePassword
      : Boolean(rawUser.mustChangePassword || rawUser.must_change_password);
    const twoFactorEnabled = cachedFlags
      ? cachedFlags.twoFactorEnabled
      : Boolean(rawUser.twoFactorEnabled);

    if (!isActive) {
      set.status = 403;
      throw new ForbiddenError('La cuenta se encuentra desactivada');
    }

    if (!emailVerified) {
      set.status = 403;
      throw new ForbiddenError('Debes verificar tu correo electrónico antes de continuar');
    }

    // 3. Enforce must_change_password globally across ALL authenticated routes (not just RBAC routes)
    if (mustChangePassword) {
      const normalizedPath = normalizePathname(request.url);
      if (!MUST_CHANGE_PASSWORD_ALLOWLIST.has(normalizedPath)) {
        set.status = 403;
        throw new DomainError(
          'Debes actualizar tu contraseña temporal antes de continuar.',
          403,
          { code: 'PASSWORD_CHANGE_REQUIRED' },
        );
      }
    }

    // 4. Resolve tenant strictly:
    //    - If a tenant subdomain slug is present (Host or trusted Origin), it is the SOLE source of truth.
    //      Unknown/inactive slugs NEVER fall back to session.activeOrganizationId (prevents tenant leakage).
    //    - Only when NO slug is present (global portal in.zelys.app) do we resolve from session.activeOrganizationId
    //      or single active membership fallback.
    let resolvedCompanyId: number | null = null;
    let resolvedOrganizationId: string | null = null;
    let resolvedMembershipStatus: MembershipStatusValue | undefined;

    const slug = resolveRequestTenantSlug(request);

    if (slug) {
      const hostCompany = await getTenantBySlug(slug);

      if (hostCompany?.isActive && hostCompany.organizationId) {
        const membership = await getCachedMembership(hostCompany.organizationId, user.id);
        if (membership) {
          resolvedCompanyId = hostCompany.id;
          resolvedOrganizationId = hostCompany.organizationId;
          resolvedMembershipStatus = membership.status;
        }
      } else if (hostCompany && !hostCompany.isActive) {
        resolvedMembershipStatus = 'SUSPENDED';
      }
      // If !hostCompany (non-existent slug), all resolved tenant fields stay null/undefined.
    } else if (session.activeOrganizationId) {
      const [companyId, membership] = await Promise.all([
        resolveCompanyIdFromOrg(session.activeOrganizationId),
        getCachedMembership(session.activeOrganizationId, user.id),
      ]);

      if (companyId && membership) {
        resolvedCompanyId = companyId;
        resolvedOrganizationId = session.activeOrganizationId;
        resolvedMembershipStatus = membership.status;
      }
    }

    // Portal fallback (only when no slug and no activeOrganizationId resolved):
    // Resolve only if the user has exactly ONE active membership in an active company.
    if (!resolvedCompanyId && !slug) {
      const activeMemberRows = await adminDb
        .select({ orgId: member.organizationId, companyId: companies.id })
        .from(member)
        .innerJoin(companies, eq(companies.organization_id, member.organizationId))
        .where(and(
          eq(member.userId, user.id),
          eq(member.status, 'ACTIVE'),
          eq(companies.is_active, true),
        ))
        .orderBy(asc(member.createdAt))
        .limit(2);

      if (activeMemberRows.length === 1) {
        resolvedCompanyId = activeMemberRows[0].companyId;
        resolvedOrganizationId = activeMemberRows[0].orgId;
        resolvedMembershipStatus = 'ACTIVE';
      }
    }

    const { ipAddress, userAgent } = getIpAndUserAgent(request);

    // 5. Set tenant context in AsyncLocalStorage for db.transaction() RLS auto-injection.
    tenantStorage.enterWith({
      companyId: resolvedCompanyId || undefined,
      organizationId: resolvedOrganizationId || undefined,
      membershipStatus: resolvedMembershipStatus,
      userId: user.id,
      sessionId: session.id,
      ipAddress: ipAddress || undefined,
    });

    // 6. Load consolidated RBAC context (1 Redis GET) when a tenant is resolved
    const { roles, permissions } = resolvedCompanyId
      ? await getUserAuthContext(user.id, resolvedCompanyId)
      : { roles: [] as string[], permissions: [] as string[] };

    return {
      currentUserId: user.id,
      currentCompanyId: resolvedCompanyId,
      currentOrganizationId: resolvedOrganizationId,
      membershipStatus: resolvedMembershipStatus,
      currentSessionId: session.id,
      currentSession: session,
      currentRoles: roles,
      currentPermissions: permissions,
      currentUser: user,
      mustChangePassword,
      twoFactorEnabled,
      clientIp: ipAddress,
      userAgent,
    };
  });
