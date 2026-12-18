import { adminDb } from '../../core/db';
import { authUsers as users, companies, member, entities } from '@app/schema/tables';
import { eq, and, count } from '@app/schema';
import type { ProfileEntityType } from '@app/schema/dto';
import { getUserAuthContext } from '../rbac/rbac.permission.service';
import { getMenuForUser } from '../settings/menu.service';
import { broadcastToUser } from '../../core/sse';
import { RealtimeEvents } from '@app/schema/realtime-events';
import { AuthError } from '../auth/session.service';
import { getTenantEntitlements } from '../saas/entitlements.service';

export function mapEntity(entity: { id: string; business_name: string; is_client: boolean | null; is_supplier: boolean | null; is_employee: boolean | null } | null | undefined): ProfileEntityType | undefined {
  if (!entity) return undefined;
  return {
    id: entity.id,
    businessName: entity.business_name,
    isClient: entity.is_client ?? false,
    isSupplier: entity.is_supplier ?? false,
    isEmployee: entity.is_employee ?? false,
  };
}

/**
 * Get current user profile with roles, permissions, and tenant metadata.
 * 
 * Company resolution: activeCompanyId (from auth-guard via activeOrganizationId) is the source of truth.
 * Entity resolution: member.entityId (per-org) is the source of truth, NOT user.entity_id (denormalized).
 */
export async function getMe(
  userId: string | number,
  activeCompanyId?: number | null,
  prefetchedRbac?: { roles: string[]; permissions: string[] },
) {
  const userIdStr = String(userId);
  const resolvedCompanyId = activeCompanyId || null;

  // Run user lookup, member+entity+companySlug join, RBAC context, entitlements, and (only for 0-org users) pending invitations count in PARALLEL
  const [user, memberRows, rbacContext, entitlements, pendingInviteRows] = await Promise.all([
    adminDb.query.authUsers.findFirst({
      where: eq(users.id, userIdStr),
      columns: {
        id: true,
        company_id: true,
        email: true,
        username: true,
        displayUsername: true,
        name: true,
        image: true,
        twoFactorEnabled: true,
        is_active: true,
        must_change_password: true,
        last_login: true,
        emailVerified: true,
      },
    }),
    resolvedCompanyId
      ? adminDb
          .select({
            entityId: member.entityId,
            entityBusinessName: entities.business_name,
            entityIsClient: entities.is_client,
            entityIsSupplier: entities.is_supplier,
            entityIsEmployee: entities.is_employee,
            organizationId: member.organizationId,
            membershipStatus: member.status,
            companySlug: companies.slug,
          })
          .from(member)
          .innerJoin(companies, eq(companies.organization_id, member.organizationId))
          .leftJoin(entities, and(
            eq(entities.id, member.entityId),
            eq(entities.company_id, resolvedCompanyId),
          ))
          .where(
            and(
              eq(member.userId, userIdStr),
              eq(companies.id, resolvedCompanyId),
            )
          )
          .limit(1)
      : Promise.resolve([]),
    resolvedCompanyId
      ? (prefetchedRbac ? Promise.resolve(prefetchedRbac) : getUserAuthContext(userIdStr, resolvedCompanyId))
      : Promise.resolve({ roles: [] as string[], permissions: [] as string[] }),
    resolvedCompanyId
      ? getTenantEntitlements(resolvedCompanyId)
      : Promise.resolve(null),
    !resolvedCompanyId
      ? adminDb
          .select({ total: count() })
          .from(member)
          .innerJoin(companies, eq(companies.organization_id, member.organizationId))
          .where(and(
            eq(member.userId, userIdStr),
            eq(member.status, 'PENDING'),
            eq(companies.is_active, true),
          ))
      : Promise.resolve(null),
  ]);

  if (!user) throw new AuthError('Usuario no encontrado');

  const memberRow = memberRows[0];
  let resolvedEntityId: string | null = null;
  let resolvedEntity: Parameters<typeof mapEntity>[0] = null;
  if (memberRow?.entityId) {
    resolvedEntityId = memberRow.entityId;
    resolvedEntity = {
      id: memberRow.entityId,
      business_name: memberRow.entityBusinessName || '',
      is_client: memberRow.entityIsClient,
      is_supplier: memberRow.entityIsSupplier,
      is_employee: memberRow.entityIsEmployee,
    };
  }
  const resolvedOrganizationId = memberRow?.organizationId ?? null;
  const membershipStatus = (memberRow?.membershipStatus as 'ACTIVE' | 'SUSPENDED' | 'REMOVED' | null) ?? null;

  const { roles, permissions } = rbacContext;
  const modules = resolvedCompanyId
    ? await getMenuForUser(user.id, resolvedCompanyId, { roles, permissions, entitlements })
    : [];

  return {
    id: user.id,
    companyId: resolvedCompanyId ?? 0,
    companySlug: memberRow?.companySlug ?? null,
    email: user.email,
    name: user.name,
    username: user.username || user.name,
    image: user.image ?? null,
    twoFactorEnabled: user.twoFactorEnabled ?? false,
    entityId: resolvedEntityId,
    isActive: user.is_active && (membershipStatus === null || membershipStatus === 'ACTIVE'),
    mustChangePassword: Boolean(user.must_change_password),
    organizationId: resolvedOrganizationId,
    membershipStatus,
    lastLogin: user.last_login,
    emailVerified: Boolean(user.emailVerified),
    roles,
    permissions,
    entity: mapEntity(resolvedEntity),
    modules,
    plan: entitlements?.planId ?? 'free',
    planName: entitlements?.planName ?? null,
    planStatus: entitlements?.status ?? 'ACTIVE',
    planPeriodEnd: entitlements?.currentPeriodEnd ?? null,
    gracePeriodEndsAt: entitlements?.gracePeriodEndsAt ?? null,
    features: entitlements?.features ?? {},
    ...(pendingInviteRows ? { pendingInvitationsCount: Number(pendingInviteRows[0]?.total ?? 0) } : {}),
  };
}

/**
 * User personal profile update
 * NOTE: Email changes MUST go through Better-Auth changeEmail flow (/api/auth/change-email).
 */
export async function updateProfile(
  userId: string,
  data: { username?: string; name?: string }
) {
  const userIdStr = String(userId);
  const updateData: { username?: string; name?: string } = {};

  if (data.username) {
    const normalizedUsername = data.username.trim().toLowerCase();
    // Validate that the username is not already taken by another user
    const existing = await adminDb.query.authUsers.findFirst({
      where: eq(users.username, normalizedUsername),
      columns: { id: true },
    });
    if (existing && existing.id !== userIdStr) {
      throw new AuthError('El nombre de usuario ya está en uso');
    }
    updateData.username = normalizedUsername;
  }

  if (data.name) {
    updateData.name = data.name.trim();
  }

  if (Object.keys(updateData).length === 0) {
    return { success: true, message: 'Sin cambios' } as const;
  }

  const [updated] = await adminDb.update(users).set(updateData).where(eq(users.id, userIdStr)).returning({
    id: users.id,
    email: users.email,
    username: users.username,
    name: users.name,
    image: users.image,
  });

  if (!updated) throw new AuthError('Usuario no encontrado');

  broadcastToUser(userIdStr, RealtimeEvents.USER.PROFILE_UPDATED, { id: userIdStr, userId: userIdStr, ...updateData });

  return { success: true, user: updated } as const;
}
