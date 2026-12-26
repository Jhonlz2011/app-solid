import { adminDb, withTenantContext } from '../../core/db';
import { authUsers, authUserRoles, authRoles, entities, auditLogs, sessions, member, account } from '@app/schema/tables';
import { eq, ne, sql, count, and, inArray, ilike, or, asc, desc, type SQL } from '@app/schema';
import { cacheService } from '../../core/cache';
import { DomainError } from '../../core/errors';
import { isUserSuperadmin } from './rbac.permission.service';
import {
    buildEffectiveStatusCondition,
    getTenantOrganizationId,
    requireTenantMembership,
} from './rbac.tenant-helpers';

export interface UsersListFilters {
    search?: string;
    page?: number;
    limit?: number;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
    isActive?: string[];
    roles?: string[];
}

// Allowed columns for sorting (whitelist prevents SQL injection; supports camelCase & snake_case)
export const USERS_SORT_WHITELIST: Record<string, any> = {
    username: authUsers.username,
    email: authUsers.email,
    createdAt: member.createdAt,
    created_at: member.createdAt,
    lastLogin: authUsers.last_login,
    last_login: authUsers.last_login,
    isActive: sql`CASE WHEN ${member.status} = 'ACTIVE' AND ${authUsers.is_active} THEN 2 WHEN ${member.status} = 'PENDING' THEN 1 ELSE 0 END`,
    is_active: sql`CASE WHEN ${member.status} = 'ACTIVE' AND ${authUsers.is_active} THEN 2 WHEN ${member.status} = 'PENDING' THEN 1 ELSE 0 END`,
};

/**
 * Light check to see if an email is already registered in Zelys or a member of the current company.
 * Never leaks PII (username/name) of global users who are not already members of this tenant.
 */
export async function checkUserEmail(email: string, companyId: number) {
    const organizationId = await getTenantOrganizationId(companyId);
    const normalizedEmail = email.trim().toLowerCase();
    const existingUser = await adminDb.query.authUsers.findFirst({
        where: eq(authUsers.email, normalizedEmail),
        columns: { id: true, username: true, displayUsername: true, name: true },
    });

    if (!existingUser) {
        return { exists: false, isAlreadyMember: false };
    }

    const memberRow = await adminDb
        .select({ id: member.id, status: member.status })
        .from(member)
        .where(and(
            eq(member.userId, existingUser.id),
            eq(member.organizationId, organizationId)
        ))
        .limit(1);
    const isAlreadyMember = memberRow.length > 0;

    if (!isAlreadyMember) {
        return {
            exists: true,
            isAlreadyMember: false,
        };
    }

    const rawStatus = memberRow[0].status;
    const membershipStatus: 'ACTIVE' | 'PENDING' | 'SUSPENDED' =
        rawStatus === 'PENDING' || rawStatus === 'SUSPENDED' ? rawStatus : 'ACTIVE';

    return {
        exists: true,
        username: existingUser.username,
        displayUsername: existingUser.displayUsername || undefined,
        name: existingUser.name || undefined,
        isAlreadyMember: true,
        membershipStatus,
    };
}

/**
 * Get paginated users with their roles.
 * Optimized: single tenant transaction driven from indexed `member.organization_id`,
 * window function `COUNT(*) OVER()` (no separate COUNT query), and 1 batched role query.
 */
export async function getAllUsersWithRoles(filters: UsersListFilters = {}, companyId: number) {
    const organizationId = await getTenantOrganizationId(companyId);
    const page = Math.max(1, filters.page ?? 1);
    const limit = Math.min(100, Math.max(1, filters.limit ?? 15));
    const offset = (page - 1) * limit;

    const sortCol = filters.sortBy && USERS_SORT_WHITELIST[filters.sortBy]
        ? USERS_SORT_WHITELIST[filters.sortBy]
        : authUsers.username;
    const orderFn = filters.sortOrder === 'desc' ? desc : asc;

    const { rows, total, roleMap } = await withTenantContext({ companyId }, async (tx) => {
        const conditions: SQL[] = [eq(member.organizationId, organizationId)];

        if (filters.search) {
            const term = `%${filters.search}%`;
            const searchCond = or(ilike(authUsers.username, term), ilike(authUsers.email, term), ilike(authUsers.name, term));
            if (searchCond) conditions.push(searchCond);
        }

        const statusCond = buildEffectiveStatusCondition(filters.isActive);
        if (statusCond) conditions.push(statusCond);

        if (filters.roles && filters.roles.length > 0) {
            const rolesSubquery = tx
                .select({ userId: authUserRoles.user_id })
                .from(authUserRoles)
                .innerJoin(authRoles, and(
                    eq(authUserRoles.role_id, authRoles.id),
                    eq(authUserRoles.company_id, authRoles.company_id),
                ))
                .where(and(
                    eq(authUserRoles.company_id, companyId),
                    inArray(authRoles.name, filters.roles),
                ));
            conditions.push(inArray(member.userId, rolesSubquery));
        }

        const where = and(...conditions);

        const pageRows = await tx
            .select({
                id: authUsers.id,
                username: authUsers.username,
                name: authUsers.name,
                email: authUsers.email,
                image: authUsers.image,
                isActive: authUsers.is_active,
                membershipStatus: member.status,
                lastLogin: authUsers.last_login,
                entityId: entities.id,
                entityName: entities.business_name,
                entityTaxId: entities.tax_id,
                entityIsClient: entities.is_client,
                entityIsSupplier: entities.is_supplier,
                entityIsEmployee: entities.is_employee,
                totalCount: sql<number>`count(*) over()::int`,
            })
            .from(member)
            .innerJoin(authUsers, eq(authUsers.id, member.userId))
            .leftJoin(entities, and(eq(entities.id, member.entityId), eq(entities.company_id, companyId)))
            .where(where)
            .orderBy(orderFn(sortCol), asc(authUsers.id))
            .limit(limit)
            .offset(offset);

        let computedTotal = pageRows[0]?.totalCount ?? 0;
        if (pageRows.length === 0 && page > 1) {
            const [fallbackCount] = await tx
                .select({ count: sql<number>`count(*)::int` })
                .from(member)
                .innerJoin(authUsers, eq(authUsers.id, member.userId))
                .where(where);
            computedTotal = fallbackCount?.count ?? 0;
        }

        const map = new Map<string, { id: number; name: string }[]>();
        if (pageRows.length > 0) {
            const userIds = pageRows.map((u) => u.id);
            const userRoles = await tx
                .select({
                    userId: authUserRoles.user_id,
                    roleId: authRoles.id,
                    roleName: authRoles.name,
                })
                .from(authUserRoles)
                .innerJoin(authRoles, and(
                    eq(authUserRoles.role_id, authRoles.id),
                    eq(authUserRoles.company_id, authRoles.company_id),
                ))
                .where(and(
                    eq(authUserRoles.company_id, companyId),
                    inArray(authUserRoles.user_id, userIds),
                ))
                .orderBy(desc(authRoles.priority), asc(authRoles.name));

            for (const ur of userRoles) {
                let list = map.get(ur.userId);
                if (!list) {
                    list = [];
                    map.set(ur.userId, list);
                }
                list.push({ id: ur.roleId, name: ur.roleName });
            }
        }

        return { rows: pageRows, total: computedTotal, roleMap: map };
    });

    const pageCount = Math.ceil(total / limit);

    return {
        data: rows.map((user) => ({
            id: user.id,
            username: user.username || user.name,
            email: user.email,
            image: user.image ?? null,
            isActive: Boolean(user.isActive && user.membershipStatus === 'ACTIVE'),
            membershipStatus: user.membershipStatus,
            lastLogin: user.lastLogin,
            entityId: user.entityId,
            entity: user.entityId ? {
                id: user.entityId,
                businessName: user.entityName || '',
                taxId: user.entityTaxId || '',
                isClient: user.entityIsClient ?? false,
                isSupplier: user.entityIsSupplier ?? false,
                isEmployee: user.entityIsEmployee ?? false,
            } : null,
            roles: roleMap.get(user.id) ?? [],
        })),
        meta: {
            total,
            page,
            pageCount,
            hasNextPage: page < pageCount,
            hasPrevPage: page > 1,
        },
    };
}

/**
 * Get faceted filter values + counts for users (effective 3-state status + roles).
 * Uses compact Bun.hash cache key instead of raw JSON string.
 */
export async function getUserFacets(filters: { search?: string; isActive?: string[]; roles?: string[] }, companyId: number) {
    const organizationId = await getTenantOrganizationId(companyId);
    const filterHash = Bun.hash(JSON.stringify(filters)).toString(36);
    const ver = await cacheService.getNamespaceVersion(`rbac:facets:users:${companyId}`);
    const cacheKey = `rbac:facets:users:${companyId}:v${ver}:${filterHash}`;

    return cacheService.getOrSet(cacheKey, async () => {
        return withTenantContext({ companyId }, async (tx) => {
            const searchCond = filters.search
                ? or(
                    ilike(authUsers.username, `%${filters.search}%`),
                    ilike(authUsers.email, `%${filters.search}%`),
                    ilike(authUsers.name, `%${filters.search}%`),
                )
                : undefined;

            const statusConditions: SQL[] = [eq(member.organizationId, organizationId)];
            if (searchCond) statusConditions.push(searchCond);
            if (filters.roles && filters.roles.length > 0) {
                const rolesSubquery = tx
                    .select({ userId: authUserRoles.user_id })
                    .from(authUserRoles)
                    .innerJoin(authRoles, and(
                        eq(authUserRoles.role_id, authRoles.id),
                        eq(authUserRoles.company_id, authRoles.company_id),
                    ))
                    .where(and(
                        eq(authUserRoles.company_id, companyId),
                        inArray(authRoles.name, filters.roles),
                    ));
                statusConditions.push(inArray(member.userId, rolesSubquery));
            }

            const effectiveStatusExpr = sql<string>`CASE WHEN ${member.status} = 'PENDING' THEN 'PENDING' WHEN ${member.status} = 'ACTIVE' AND ${authUsers.is_active} THEN 'ACTIVE' ELSE 'SUSPENDED' END`;

            const rolesConditions: SQL[] = [eq(member.organizationId, organizationId)];
            if (searchCond) rolesConditions.push(searchCond);
            const statusFilterCond = buildEffectiveStatusCondition(filters.isActive);
            if (statusFilterCond) rolesConditions.push(statusFilterCond);

            const [statusRows, rolesRows] = await Promise.all([
                tx.select({
                    value: effectiveStatusExpr,
                    count: sql<number>`count(*)::int`,
                })
                .from(member)
                .innerJoin(authUsers, eq(authUsers.id, member.userId))
                .where(and(...statusConditions))
                .groupBy(effectiveStatusExpr)
                .orderBy(desc(sql`count(*)`)),

                tx.select({
                    value: authRoles.name,
                    count: sql<number>`count(DISTINCT ${member.userId})::int`,
                })
                .from(member)
                .innerJoin(authUsers, eq(authUsers.id, member.userId))
                .innerJoin(authUserRoles, and(
                    eq(member.userId, authUserRoles.user_id),
                    eq(authUserRoles.company_id, companyId),
                ))
                .innerJoin(authRoles, and(
                    eq(authUserRoles.role_id, authRoles.id),
                    eq(authUserRoles.company_id, authRoles.company_id),
                ))
                .where(and(...rolesConditions))
                .groupBy(authRoles.name)
                .orderBy(desc(sql`count(DISTINCT ${member.userId})`)),
            ]);

            return {
                isActive: statusRows.filter((r) => r.value !== null).map((r) => ({ value: r.value, count: Number(r.count) })),
                roles: rolesRows.filter((r) => r.value !== null).map((r) => ({ value: r.value, count: Number(r.count) })),
            };
        });
    }, 120);
}

/**
 * Get a single user by ID with their roles & per-org entity in parallel (eliminates sequential waterfall).
 */
export async function getUserById(id: string | number, companyId: number) {
    const idStr = String(id);
    const organizationId = await getTenantOrganizationId(companyId);

    const [[userRow], roles, [membershipCountRow]] = await Promise.all([
        adminDb
            .select({
                id: authUsers.id,
                username: authUsers.username,
                name: authUsers.name,
                email: authUsers.email,
                image: authUsers.image,
                isActive: authUsers.is_active,
                lastLogin: authUsers.last_login,
                membershipStatus: member.status,
                entityId: entities.id,
                entityBusinessName: entities.business_name,
                entityTaxId: entities.tax_id,
                entityIsClient: entities.is_client,
                entityIsSupplier: entities.is_supplier,
                entityIsEmployee: entities.is_employee,
            })
            .from(member)
            .innerJoin(authUsers, eq(authUsers.id, member.userId))
            .leftJoin(entities, and(eq(entities.id, member.entityId), eq(entities.company_id, companyId)))
            .where(and(eq(member.userId, idStr), eq(member.organizationId, organizationId)))
            .limit(1),
        withTenantContext({ companyId }, async (tx) => tx
            .select({ id: authRoles.id, name: authRoles.name, description: authRoles.description })
            .from(authUserRoles)
            .innerJoin(authRoles, and(
                eq(authUserRoles.role_id, authRoles.id),
                eq(authUserRoles.company_id, authRoles.company_id),
            ))
            .where(and(eq(authUserRoles.user_id, idStr), eq(authUserRoles.company_id, companyId)))
            .orderBy(desc(authRoles.priority), asc(authRoles.name))),
        adminDb
            .select({ count: count() })
            .from(member)
            .where(eq(member.userId, idStr)),
    ]);

    if (!userRow) throw new DomainError('El usuario no pertenece a esta empresa', 404);

    const entityData = userRow.entityId
        ? {
            id: userRow.entityId,
            businessName: userRow.entityBusinessName || '',
            taxId: userRow.entityTaxId || '',
            isClient: userRow.entityIsClient ?? false,
            isSupplier: userRow.entityIsSupplier ?? false,
            isEmployee: userRow.entityIsEmployee ?? false,
        }
        : null;

    return {
        id: userRow.id,
        username: userRow.username || userRow.name,
        email: userRow.email,
        image: userRow.image ?? null,
        isActive: Boolean(userRow.isActive && userRow.membershipStatus === 'ACTIVE'),
        membershipStatus: userRow.membershipStatus,
        lastLogin: userRow.lastLogin,
        entityId: userRow.entityId ?? null,
        entity: entityData,
        roles,
        isGlobalUser: Number(membershipCountRow?.count ?? 0) > 1,
    };
}

/** Get roles for a specific user scoped to a company. */
export async function getUserRolesById(userId: string | number, companyId: number) {
    const userIdStr = String(userId);
    await requireTenantMembership(userIdStr, companyId, { active: false });
    const conditions = [eq(authUserRoles.user_id, userIdStr), eq(authUserRoles.company_id, companyId)];

    return withTenantContext({ companyId }, async (tx) => tx
        .select({
            id: authRoles.id,
            name: authRoles.name,
            description: authRoles.description,
        })
        .from(authUserRoles)
        .innerJoin(authRoles, and(
            eq(authUserRoles.role_id, authRoles.id),
            eq(authUserRoles.company_id, authRoles.company_id),
        ))
        .where(and(...conditions)));
}

/** Get all users with a specific role scoped to a company. */
export async function getUsersByRole(roleId: number, companyId: number) {
    const conditions = [eq(authUserRoles.role_id, roleId), eq(authUserRoles.company_id, companyId)];
    await getTenantOrganizationId(companyId);

    const usersInRole = await withTenantContext({ companyId }, async (tx) => tx
        .select({
            id: authUsers.id,
            username: authUsers.username,
            name: authUsers.name,
            email: authUsers.email,
            image: authUsers.image,
            isActive: authUsers.is_active,
        })
        .from(authUserRoles)
        .innerJoin(authUsers, eq(authUserRoles.user_id, authUsers.id))
        .where(and(...conditions)));

    return usersInRole.map((u) => ({ ...u, username: u.username || u.name, image: u.image ?? null }));
}

/** Pre-flight check for unlinking / removing a user from the current organization. */
export async function checkUserReferences(userId: string | number, companyId: number) {
    const userIdStr = String(userId);
    await requireTenantMembership(userIdStr, companyId, { active: false });

    const [isSuper, orgId] = await Promise.all([
        isUserSuperadmin(userIdStr, companyId),
        getTenantOrganizationId(companyId),
    ]);

    const [rolesResult, sessionsResult, otherMembershipsResult, accountsResult, targetUser] = await Promise.all([
        withTenantContext({ companyId }, async (tx) => tx
            .select({ count: count() })
            .from(authUserRoles)
            .where(and(
                eq(authUserRoles.user_id, userIdStr),
                eq(authUserRoles.company_id, companyId),
            ))),
        adminDb.select({ count: count() })
            .from(sessions)
            .where(and(
                eq(sessions.userId, userIdStr),
                eq(sessions.activeOrganizationId, orgId),
            )),
        adminDb.select({ count: count() })
            .from(member)
            .where(and(
                eq(member.userId, userIdStr),
                ne(member.organizationId, orgId),
            )),
        adminDb.select({ count: count() })
            .from(account)
            .where(eq(account.userId, userIdStr)),
        adminDb.query.authUsers.findFirst({
            where: eq(authUsers.id, userIdStr),
            columns: { emailVerified: true, last_login: true },
        }),
    ]);

    const rolesCount = Number(rolesResult[0]?.count ?? 0);
    const activeSessionsCount = Number(sessionsResult[0]?.count ?? 0);
    const otherMembershipsCount = Number(otherMembershipsResult[0]?.count ?? 0);
    const accountsCount = Number(accountsResult[0]?.count ?? 0);
    const total = rolesCount + activeSessionsCount;
    const isMultiOrg = otherMembershipsCount > 0;
    const hasActivatedAccount = Boolean(targetUser?.emailVerified || targetUser?.last_login || accountsCount > 0);
    const willPurgeStubAccount = !isMultiOrg && !hasActivatedAccount;

    return {
        roles: rolesCount,
        activeSessions: activeSessionsCount,
        total,
        canDelete: !isSuper,
        isMultiOrg,
        hasActivatedAccount,
        willPurgeStubAccount,
    };
}

/** Get paginated audit log for a specific user. */
export async function getUserAuditLog(userId: string | number, companyId: number, page: number = 1, limit: number = 20) {
    const userIdStr = String(userId);
    await requireTenantMembership(userIdStr, companyId, { active: false });
    const offset = (page - 1) * limit;
    const condition = and(eq(auditLogs.userId, userIdStr), eq(auditLogs.company_id, companyId));

    const [totalResult, entries] = await withTenantContext({ companyId }, async (tx) => Promise.all([
        tx.select({ count: sql<number>`count(*)`.mapWith(Number) })
            .from(auditLogs)
            .where(condition),
        tx.select({
            id: auditLogs.id,
            tableName: auditLogs.tableName,
            recordId: auditLogs.recordId,
            action: auditLogs.action,
            oldData: auditLogs.oldData,
            newData: auditLogs.newData,
            ipAddress: auditLogs.ipAddress,
            createdAt: auditLogs.createdAt,
            userId: auditLogs.userId,
            performedByUsername: authUsers.username,
        })
            .from(auditLogs)
            .leftJoin(authUsers, eq(auditLogs.userId, authUsers.id))
            .where(condition)
            .orderBy(desc(auditLogs.createdAt))
            .limit(limit)
            .offset(offset),
    ]));

    const total = totalResult[0]?.count ?? 0;
    return {
        data: entries,
        meta: {
            total,
            page,
            pageCount: Math.ceil(total / limit),
            hasNextPage: page * limit < total,
            hasPrevPage: page > 1,
        },
    };
}
