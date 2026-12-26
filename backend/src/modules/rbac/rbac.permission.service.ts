import { adminDb } from '../../core/db';
import { authUserRoles, authRoles, authRolePermissions, sessions, member } from '@app/schema/tables';
import { eq, and, ne, or, isNull, inArray } from '@app/schema';
import { redis } from '../../core/cache/redis';
import { purgeSessionsFromRedis } from '../../core/cache/session-cache';
import { invalidateMembershipCache, resolveOrgIdFromCompany } from '../../core/cache/auth-cache';
import { cacheService } from '../../core/cache';
import { DomainError } from '../../core/errors';
import { broadcastToUser } from '../../core/sse/events';
import { RealtimeEvents } from '@app/schema/realtime-events';
import { SYSTEM_ROLES } from '@app/schema/enums';

// ============================================
// SINGLE-SOURCE-OF-TRUTH RBAC CACHE
// ============================================

const RBAC_CONTEXT_TTL_SECONDS = 120;

export interface UserAuthContext {
    roles: string[];
    permissions: string[];
    maxPriority: number;
}

function rbacAuthCtxKey(userId: string, companyId: number): string {
    return `rbac:auth_ctx:${userId}:${companyId}`;
}

/**
 * Effective priority of a role row (handles legacy rows whose priority may still be 0).
 */
export function getEffectiveRolePriority(role: { name: string; priority?: number | null }): number {
    let p = role.priority ?? 0;
    if (role.name === SYSTEM_ROLES.SUPERADMIN) p = Math.max(p, 100);
    else if (role.name === SYSTEM_ROLES.ADMIN) p = Math.max(p, 80);
    return p;
}

/**
 * Consolidated User Auth Context (roles + permissions + maxPriority) stored under ONE single Redis key.
 * Eliminates triple Redis storage (roles/permissions/auth_ctx) and extra DB queries for hierarchy checks.
 */
export async function getUserAuthContext(userId: string | number, companyId: number): Promise<UserAuthContext> {
    const userIdStr = String(userId);
    const cacheKey = rbacAuthCtxKey(userIdStr, companyId);

    return cacheService.getOrSet<UserAuthContext>(cacheKey, async () => {
        const conditions = and(
            eq(authUserRoles.user_id, userIdStr),
            eq(authUserRoles.company_id, companyId),
        );

        const [roleRows, permRows] = await Promise.all([
            adminDb
                .select({
                    name: authRoles.name,
                    priority: authRoles.priority,
                })
                .from(authUserRoles)
                .innerJoin(authRoles, and(
                    eq(authUserRoles.role_id, authRoles.id),
                    eq(authUserRoles.company_id, authRoles.company_id),
                ))
                .where(conditions),
            adminDb
                .selectDistinct({ slug: authRolePermissions.permission_slug })
                .from(authUserRoles)
                .innerJoin(authRolePermissions, and(
                    eq(authUserRoles.role_id, authRolePermissions.role_id),
                    eq(authUserRoles.company_id, authRolePermissions.company_id),
                ))
                .where(conditions),
        ]);

        let maxPriority = -1;
        const roles: string[] = [];
        for (const row of roleRows) {
            roles.push(row.name);
            const effective = getEffectiveRolePriority(row);
            if (effective > maxPriority) maxPriority = effective;
        }

        return {
            roles,
            permissions: permRows.map((r) => r.slug),
            maxPriority,
        };
    }, RBAC_CONTEXT_TTL_SECONDS);
}

/** Get all roles for a user in a company (reads from consolidated auth_ctx cache). */
export async function getUserRoles(userId: string | number, companyId: number): Promise<string[]> {
    const ctx = await getUserAuthContext(userId, companyId);
    return ctx.roles;
}

/** Get all permissions for a user in a company (reads from consolidated auth_ctx cache). */
export async function getUserPermissions(userId: string | number, companyId: number): Promise<string[]> {
    const ctx = await getUserAuthContext(userId, companyId);
    return ctx.permissions;
}

/** Returns the highest role priority held by a user in a company (reads from consolidated auth_ctx cache). */
export async function getUserMaxRolePriority(userId: string | number, companyId: number): Promise<number> {
    const ctx = await getUserAuthContext(userId, companyId);
    return ctx.maxPriority;
}

/**
 * Batch O(1) invalidation of RBAC cache for one or more users (single UNLINK, zero PG queries).
 */
export async function invalidateUsersRbacCache(
    userIds: Array<string | number>,
    companyId: number,
): Promise<void> {
    const uniqueIds = [...new Set(userIds.map((id) => String(id)).filter(Boolean))];
    if (uniqueIds.length === 0) return;

    try {
        const keys = uniqueIds.map((id) => rbacAuthCtxKey(id, companyId));
        await redis.unlink(...keys);
    } catch (error) {
        console.error('RBAC cache invalidation error:', error);
    }
}

/** Invalidate RBAC cache for a single user — O(1) UNLINK. */
export async function invalidateUserRbacCache(userId: string | number, companyId: number): Promise<void> {
    await invalidateUsersRbacCache([userId], companyId);
}

/**
 * Revoke ALL sessions for a user — deletes from DB + Redis, broadcasts SSE.
 */
export async function revokeAllUserSessions(userId: string | number): Promise<void> {
    const userIdStr = String(userId);
    const activeSessions = await adminDb
        .select({ id: sessions.id, token: sessions.token })
        .from(sessions)
        .where(eq(sessions.userId, userIdStr));

    if (activeSessions.length > 0) {
        await adminDb.delete(sessions).where(eq(sessions.userId, userIdStr));
        await purgeSessionsFromRedis(userIdStr, activeSessions, { purgeAllForUser: true });
        for (const s of activeSessions) {
            broadcastToUser(userIdStr, RealtimeEvents.USER.SESSION_REVOKED, { id: userId, sessionId: s.id });
        }
    } else {
        await purgeSessionsFromRedis(userIdStr, [], { purgeAllForUser: true });
    }
}

/** Checks if a user has the superadmin role in the given company context. */
export async function isUserSuperadmin(userId: string | number, companyId: number): Promise<boolean> {
    const ctx = await getUserAuthContext(userId, companyId);
    return ctx.roles.includes(SYSTEM_ROLES.SUPERADMIN);
}

/**
 * Guard: throws 403 if userId is the superadmin / owner of the company.
 * In a multi-tenant SaaS, each organization has exactly 1 immutable superadmin (the owner).
 */
export async function assertNotSuperadmin(
    userId: string | number,
    companyId: number,
    action: string = 'modificar'
): Promise<void> {
    const isSuper = await isUserSuperadmin(userId, companyId);
    if (isSuper) {
        throw new DomainError(`No se puede ${action} al Superadmin / Propietario de la empresa`, 403);
    }
}

/**
 * Pure hierarchy check for a target role using pre-loaded caller auth context (zero extra I/O in loops).
 */
export function assertCallerContextCanManageRole(
    callerCtx: Pick<UserAuthContext, 'roles' | 'maxPriority'>,
    targetRole: { id: number; name: string; is_system?: boolean | null; priority?: number | null },
    action: string = 'gestionar',
): void {
    if (callerCtx.roles.includes(SYSTEM_ROLES.SUPERADMIN)) {
        return;
    }

    const isProtectedSystem = targetRole.is_system === true
        || targetRole.name === SYSTEM_ROLES.SUPERADMIN
        || targetRole.name === SYSTEM_ROLES.ADMIN
        || targetRole.name === SYSTEM_ROLES.CONTADOR;
    if (isProtectedSystem) {
        throw new DomainError(`Solo el Superadmin puede ${action} el rol de sistema '${targetRole.name}'`, 403);
    }

    const targetPriority = getEffectiveRolePriority(targetRole);
    if (targetPriority >= callerCtx.maxPriority) {
        throw new DomainError(`No tienes jerarquía suficiente para ${action} el rol '${targetRole.name}'`, 403);
    }
}

/**
 * Ensures the caller is allowed to manage (edit/delete/assign/update permissions of) a target role.
 */
export async function assertCanManageRole(
    callerUserId: string | number,
    targetRole: { id: number; name: string; is_system?: boolean | null; priority?: number | null },
    companyId: number,
    action: string = 'gestionar'
): Promise<void> {
    const callerCtx = await getUserAuthContext(callerUserId, companyId);
    assertCallerContextCanManageRole(callerCtx, targetRole, action);
}

/**
 * Ensures the caller has strictly higher role hierarchy than the target user in the company.
 * Resolves both users' contexts in 1 parallel Redis RTT (instead of 4 sequential DB/cache calls).
 */
export async function assertCanManageTargetUser(
    callerUserId: string | number,
    targetUserId: string | number,
    companyId: number,
    action: string = 'gestionar'
): Promise<void> {
    if (String(callerUserId) === String(targetUserId)) {
        return;
    }

    const [callerCtx, targetCtx] = await Promise.all([
        getUserAuthContext(callerUserId, companyId),
        getUserAuthContext(targetUserId, companyId),
    ]);

    if (callerCtx.roles.includes(SYSTEM_ROLES.SUPERADMIN)) {
        return;
    }

    if (targetCtx.roles.includes(SYSTEM_ROLES.SUPERADMIN)) {
        throw new DomainError(`No se puede ${action} al Superadmin / Propietario de la empresa`, 403);
    }

    if (targetCtx.maxPriority >= callerCtx.maxPriority) {
        throw new DomainError(`No tienes jerarquía suficiente para ${action} a este usuario`, 403);
    }
}

/**
 * Revoke sessions belonging to a specific company/organization for a user.
 * If the user has no other active memberships in other companies, also revokes portal sessions
 * (`activeOrganizationId IS NULL`) so suspended single-tenant users are fully signed out immediately.
 */
export async function revokeTenantUserSessions(userId: string | number, companyId: number): Promise<void> {
    const userIdStr = String(userId);
    const organizationId = await resolveOrgIdFromCompany(companyId);
    if (!organizationId) return;

    await invalidateMembershipCache(organizationId, userIdStr);

    const [otherActiveMember] = await adminDb
        .select({ id: member.id })
        .from(member)
        .where(and(
            eq(member.userId, userIdStr),
            ne(member.organizationId, organizationId),
            eq(member.status, 'ACTIVE'),
        ))
        .limit(1);

    const sessionFilter = otherActiveMember
        ? and(
            eq(sessions.userId, userIdStr),
            eq(sessions.activeOrganizationId, organizationId),
        )
        : and(
            eq(sessions.userId, userIdStr),
            or(
                eq(sessions.activeOrganizationId, organizationId),
                isNull(sessions.activeOrganizationId),
            ),
        );

    const tenantSessions = await adminDb
        .delete(sessions)
        .where(sessionFilter)
        .returning({ id: sessions.id, token: sessions.token });

    if (tenantSessions.length === 0) return;

    await purgeSessionsFromRedis(userIdStr, tenantSessions);

    for (const s of tenantSessions) {
        broadcastToUser(userIdStr, RealtimeEvents.USER.SESSION_REVOKED, { id: userIdStr, sessionId: s.id, companyId });
    }
}

/**
 * Batch-revoke tenant-scoped sessions for multiple users (eliminates N+1 DB calls in bulk deactivation).
 */
export async function revokeTenantUsersSessionsBatch(
    userIds: Array<string | number>,
    companyId: number,
): Promise<void> {
    const uniqueIds = [...new Set(userIds.map((id) => String(id)).filter(Boolean))];
    if (uniqueIds.length === 0) return;

    const organizationId = await resolveOrgIdFromCompany(companyId);
    if (!organizationId) return;

    await invalidateMembershipCache(organizationId, uniqueIds);

    const otherActiveRows = await adminDb
        .selectDistinct({ userId: member.userId })
        .from(member)
        .where(and(
            inArray(member.userId, uniqueIds),
            ne(member.organizationId, organizationId),
            eq(member.status, 'ACTIVE'),
        ));

    const multiOrgSet = new Set(otherActiveRows.map((r) => r.userId));
    const multiOrgIds = uniqueIds.filter((id) => multiOrgSet.has(id));
    const singleOrgIds = uniqueIds.filter((id) => !multiOrgSet.has(id));

    const deleteTasks: Array<Promise<Array<{ id: string; userId: string; token: string }>>> = [];

    if (multiOrgIds.length > 0) {
        deleteTasks.push(
            adminDb
                .delete(sessions)
                .where(and(
                    inArray(sessions.userId, multiOrgIds),
                    eq(sessions.activeOrganizationId, organizationId),
                ))
                .returning({ id: sessions.id, userId: sessions.userId, token: sessions.token }),
        );
    }

    if (singleOrgIds.length > 0) {
        deleteTasks.push(
            adminDb
                .delete(sessions)
                .where(and(
                    inArray(sessions.userId, singleOrgIds),
                    or(
                        eq(sessions.activeOrganizationId, organizationId),
                        isNull(sessions.activeOrganizationId),
                    ),
                ))
                .returning({ id: sessions.id, userId: sessions.userId, token: sessions.token }),
        );
    }

    const deletedGroups = await Promise.all(deleteTasks);
    const allDeleted = deletedGroups.flat();
    if (allDeleted.length === 0) return;

    const byUser = new Map<string, Array<{ id: string; token: string }>>();
    for (const s of allDeleted) {
        const list = byUser.get(s.userId) ?? [];
        list.push({ id: s.id, token: s.token });
        byUser.set(s.userId, list);
    }

    await Promise.all(
        Array.from(byUser.entries()).map(([uid, list]) => purgeSessionsFromRedis(uid, list)),
    );

    for (const s of allDeleted) {
        broadcastToUser(s.userId, RealtimeEvents.USER.SESSION_REVOKED, {
            id: s.userId,
            sessionId: s.id,
            companyId,
        });
    }
}

/** Invalidate cached user facets for a company (O(1) Redis INCR). */
export async function invalidateUserFacetsCache(companyId: number): Promise<void> {
    await cacheService.bumpNamespaceVersion(`rbac:facets:users:${companyId}`);
}

/** Invalidate cached tenant roles list for a company. */
export async function invalidateRolesListCache(companyId: number): Promise<void> {
    await cacheService.del(`rbac:roles:list:${companyId}`);
}

/** Invalidate all RBAC caches across an entire company (e.g. after a SaaS plan change). */
export async function invalidateCompanyRbacCache(companyId: number): Promise<void> {
    await Promise.all([
        cacheService.invalidate(`rbac:auth_ctx:*:${companyId}`),
        cacheService.bumpNamespaceVersion(`rbac:facets:users:${companyId}`),
        cacheService.invalidate(`rbac:role_perms:${companyId}:*`),
        cacheService.del(`rbac:roles:list:${companyId}`),
    ]);
}
