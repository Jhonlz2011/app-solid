import { createHash } from 'node:crypto';
import { adminDb, type Tx } from '../../core/db';
import { authUsers, authRoles, authRolePermissions, entities, member } from '@app/schema/tables';
import { eq, ne, and, inArray, or, type SQL } from '@app/schema';
import { DomainError } from '../../core/errors';
import { SYSTEM_ROLES } from '@app/schema/enums';
import {
    getCachedMembership,
    invalidateMembershipCache,
    invalidateUserSecurityFlagsCache,
    resolveOrgIdFromCompany,
} from '../../core/cache/auth-cache';
import {
    assertCallerContextCanManageRole,
    getUserAuthContext,
    invalidateRolesListCache,
    invalidateUserFacetsCache,
    invalidateUserRbacCache,
} from './rbac.permission.service';
import {
    canCreateUser,
    getCompanySeatUsage,
    getTenantEntitlements,
    isExclusiveAccountantRole,
} from '../saas/entitlements.service';

export interface TenantMembership {
    organizationId: string;
    status: string;
}

export async function sendEmailWithStatus(
    sendFn: () => Promise<unknown>,
    timeoutMs = 6000,
): Promise<{ emailSent: boolean; emailError?: string }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const res = await Promise.race([
            sendFn(),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('Tiempo de espera agotado al enviar el correo')), timeoutMs);
            }),
        ]);
        if (res && typeof res === 'object' && 'id' in res && (res as { id?: unknown }).id === 'mock-id') {
            return { emailSent: false, emailError: 'El servicio de correo (Resend) no está configurado en este entorno.' };
        }
        return { emailSent: true };
    } catch (err: any) {
        const msg = err?.message || 'No se pudo entregar el correo electrónico';
        console.error('[RBAC] Email delivery failed:', err);
        return { emailSent: false, emailError: msg };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

export function buildEffectiveStatusCondition(values?: string[]): SQL | undefined {
    if (!values || values.length === 0) return undefined;
    const statusOrs: SQL[] = [];
    for (const val of values) {
        if (val === 'ACTIVE' || val === 'true') {
            statusOrs.push(and(eq(member.status, 'ACTIVE'), eq(authUsers.is_active, true))!);
        } else if (val === 'PENDING') {
            statusOrs.push(eq(member.status, 'PENDING'));
        } else if (val === 'SUSPENDED' || val === 'false') {
            statusOrs.push(or(
                and(ne(member.status, 'ACTIVE'), ne(member.status, 'PENDING')),
                eq(authUsers.is_active, false),
            )!);
        }
    }
    if (statusOrs.length === 0) return undefined;
    return statusOrs.length === 1 ? statusOrs[0] : or(...statusOrs)!;
}

/**
 * Resolves organizationId for a company using the immutable 1h Redis cache (`company_to_org`).
 */
export async function getTenantOrganizationId(companyId: number): Promise<string> {
    const organizationId = await resolveOrgIdFromCompany(companyId);
    if (!organizationId) {
        throw new DomainError('La empresa no tiene una organización válida', 409);
    }
    return organizationId;
}

/**
 * Verifies user membership in a company using cached `auth:member` (O(1) Redis, 0 PG queries in steady state).
 */
export async function requireTenantMembership(
    userId: string | number,
    companyId: number,
    options: { active?: boolean } = {},
): Promise<TenantMembership> {
    const organizationId = await getTenantOrganizationId(companyId);
    const membership = await getCachedMembership(organizationId, String(userId));

    if (!membership) {
        throw new DomainError('El usuario no pertenece a esta empresa', 404);
    }
    if (options.active !== false && membership.status !== 'ACTIVE') {
        throw new DomainError('La membresía del usuario no está activa', 403, { code: 'MEMBERSHIP_SUSPENDED' });
    }

    return { organizationId, status: membership.status };
}

export function hashInvitationToken(rawToken: string): string {
    return createHash('sha256').update(rawToken).digest('hex');
}

export async function assertEntityBelongsToCompany(
    entityId: string | null | undefined,
    companyId: number,
): Promise<void> {
    if (!entityId) return;
    const [entity] = await adminDb
        .select({ id: entities.id })
        .from(entities)
        .where(and(
            eq(entities.id, entityId),
            eq(entities.company_id, companyId),
        ))
        .limit(1);

    if (!entity) {
        throw new DomainError('La entidad especificada no existe o no pertenece a esta empresa', 404);
    }
}

export async function assertRolesBelongToTenant(roleIds: number[], companyId: number) {
    const uniqueRoleIds = [...new Set(roleIds)];
    if (uniqueRoleIds.length === 0) return [];

    const roles = await adminDb
        .select({
            id: authRoles.id,
            name: authRoles.name,
            is_system: authRoles.is_system,
            priority: authRoles.priority,
        })
        .from(authRoles)
        .where(and(
            eq(authRoles.company_id, companyId),
            inArray(authRoles.id, uniqueRoleIds),
        ));

    if (roles.length !== uniqueRoleIds.length) {
        throw new DomainError('Uno o más roles no pertenecen a la empresa actual', 403);
    }
    return roles;
}

/**
 * Verifies role hierarchy and anti-escalation before assigning roles to a user — ZERO N+1.
 * Loads caller auth context ONCE, validates all target roles in memory, and checks permissions in 1 query.
 */
export async function assertCallerCanAssignRoles(
    callerUserId: string | number,
    roleIds: number[],
    companyId: number,
): Promise<void> {
    const [roles, callerCtx] = await Promise.all([
        assertRolesBelongToTenant(roleIds, companyId),
        getUserAuthContext(callerUserId, companyId),
    ]);
    if (roles.length === 0) return;

    if (callerCtx.roles.includes(SYSTEM_ROLES.SUPERADMIN)) return;

    for (const role of roles) {
        assertCallerContextCanManageRole(callerCtx, role, 'asignar');
    }

    const callerPermissions = new Set(callerCtx.permissions);
    const rolePermRows = await adminDb
        .selectDistinct({ slug: authRolePermissions.permission_slug })
        .from(authRolePermissions)
        .where(and(
            eq(authRolePermissions.company_id, companyId),
            inArray(authRolePermissions.role_id, roles.map((r) => r.id)),
        ));

    const missingPerms = rolePermRows.map((r) => r.slug).filter((slug) => !callerPermissions.has(slug));
    if (missingPerms.length > 0) {
        throw new DomainError(
            'No puedes asignar un rol que contiene permisos superiores a los tuyos',
            403
        );
    }
}

/**
 * Validates tenant seat quota before user creation or activation.
 * At most 1 active user whose ONLY role is 'contador' occupies the free accountant seat
 * (when included in the plan) and does not consume regular user quotas.
 */
export async function checkCompanySeatQuota(
    companyId: number,
    roleIds?: number[],
    dbClient: typeof adminDb | Tx = adminDb,
): Promise<void> {
    const organizationId = await resolveOrgIdFromCompany(companyId);

    const [ent, usage] = await Promise.all([
        getTenantEntitlements(companyId),
        getCompanySeatUsage(companyId, organizationId, dbClient),
    ]);

    const uniqueRoleIds = roleIds ? [...new Set(roleIds)] : [];
    const usesFreeAccountant = Boolean(
        ent.hasFreeAccountantSeat
        && !usage.accountantAssigned
        && isExclusiveAccountantRole(uniqueRoleIds, usage.accountantRoleId)
    );

    const check = await canCreateUser(companyId, usage.regularActiveUsers, usesFreeAccountant);
    if (!check.allowed) {
        throw new DomainError(
            check.reason || 'Límite de usuarios alcanzado para tu plan actual. Actualiza tu plan para agregar más usuarios.',
            403,
            { code: 'PLAN_LIMIT_EXCEEDED' }
        );
    }
}

/**
 * Single DRY helper to invalidate all tenant-scoped RBAC, membership, facet, and role-list caches
 * after any user membership or role mutation.
 */
export async function invalidateTenantMemberCaches(
    userId: string,
    organizationId: string,
    companyId: number,
    options?: { includeSecurityFlags?: boolean },
): Promise<void> {
    await Promise.all([
        invalidateUserRbacCache(userId, companyId),
        invalidateMembershipCache(organizationId, userId),
        invalidateUserFacetsCache(companyId),
        invalidateRolesListCache(companyId),
        ...(options?.includeSecurityFlags ? [invalidateUserSecurityFlagsCache(userId)] : []),
    ]);
}
