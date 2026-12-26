import { adminDb, withTenantContext, type Tx } from '../../core/db';
import { authUsers, authUserRoles, authRoles, member, companies, account, verification } from '@app/schema/tables';
import { eq, ne, sql, and, inArray, asc } from '@app/schema';
import { invalidateMembershipCache, invalidateUserSecurityFlagsCache } from '../../core/cache/auth-cache';
import { DomainError } from '../../core/errors';
import { broadcastToTenant, broadcastToUser } from '../../core/sse/events';
import { RealtimeEvents } from '@app/schema/realtime-events';
import { SYSTEM_ROLES } from '@app/schema/enums';
import { auth, resolveTenantUrl } from '../../config/better-auth';
import { revokeSession } from '../auth/session.service';
import {
    invalidateUserRbacCache,
    invalidateUsersRbacCache,
    invalidateUserFacetsCache,
    invalidateRolesListCache,
    revokeAllUserSessions,
    revokeTenantUserSessions,
    revokeTenantUsersSessionsBatch,
    isUserSuperadmin,
    assertNotSuperadmin,
    assertCanManageRole,
    assertCanManageTargetUser,
    getUserAuthContext,
    getEffectiveRolePriority,
} from './rbac.permission.service';
import { logAudit } from './rbac.roles.service';
import {
    canCreateUser,
    getCompanySeatUsage,
    getTenantEntitlements,
    isExclusiveAccountantRole,
} from '../saas/entitlements.service';
import {
    assertCallerCanAssignRoles,
    assertEntityBelongsToCompany,
    checkCompanySeatQuota,
    getTenantOrganizationId,
    invalidateTenantMemberCaches,
    requireTenantMembership,
} from './rbac.tenant-helpers';

/**
 * Assign roles to a user (with hierarchy, anti-escalation, seat quota transition, and min-1-role checks).
 * When `options.tx` is supplied (e.g. from `updateUser`), runs atomically inside the caller's transaction
 * to avoid nested transaction self-deadlocks on `pg_advisory_xact_lock`.
 */
export async function assignUserRoles(
    userId: string | number,
    roleIds: number[],
    currentUserId: string | number,
    companyId: number,
    options: { tx?: Tx; skipSeatQuotaCheck?: boolean } = {},
) {
    const userIdStr = String(userId);
    const uniqueRoleIds = [...new Set(roleIds)];
    if (uniqueRoleIds.length === 0) {
        throw new DomainError('El usuario debe tener al menos un rol asignado', 400);
    }

    const user = await adminDb.query.authUsers.findFirst({
        where: eq(authUsers.id, userIdStr),
        columns: { id: true },
    });

    if (!user) {
        throw new DomainError('Usuario no encontrado', 404);
    }

    let organizationId: string;
    if (options.tx) {
        organizationId = await getTenantOrganizationId(companyId);
    } else {
        const [, membership] = await Promise.all([
            requireTenantMembership(currentUserId, companyId),
            requireTenantMembership(userIdStr, companyId),
        ]);
        organizationId = membership.organizationId;
        await assertCanManageTargetUser(currentUserId, userIdStr, companyId, 'modificar roles de');
    }

    const [oldRoles, isTargetSuperadmin, superadminRole] = await Promise.all([
        options.tx
            ? options.tx
                .select({ id: authUserRoles.role_id })
                .from(authUserRoles)
                .where(and(eq(authUserRoles.user_id, userIdStr), eq(authUserRoles.company_id, companyId)))
            : withTenantContext({ companyId }, async (tx) => tx
                .select({ id: authUserRoles.role_id })
                .from(authUserRoles)
                .where(and(eq(authUserRoles.user_id, userIdStr), eq(authUserRoles.company_id, companyId)))),
        isUserSuperadmin(userIdStr, companyId),
        adminDb.query.authRoles.findFirst({
            where: and(eq(authRoles.company_id, companyId), eq(authRoles.name, SYSTEM_ROLES.SUPERADMIN)),
        }),
    ]);
    const oldRoleIds = oldRoles.map((r) => r.id);

    const finalRoleIds = [...uniqueRoleIds];
    if (superadminRole) {
        if (isTargetSuperadmin) {
            if (!finalRoleIds.includes(superadminRole.id)) {
                finalRoleIds.push(superadminRole.id);
            }
        } else if (finalRoleIds.includes(superadminRole.id)) {
            throw new DomainError('El rol superadmin es exclusivo del propietario de la empresa y no puede ser asignado', 403);
        }
    }

    await assertCallerCanAssignRoles(currentUserId, finalRoleIds, companyId);

    const persistRoles = async (tx: Tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${companyId})`);

        if (!options.skipSeatQuotaCheck) {
            const usage = await getCompanySeatUsage(companyId, organizationId, tx);
            if (
                usage.freeAccountantUserId === userIdStr
                && !isExclusiveAccountantRole(finalRoleIds, usage.accountantRoleId)
            ) {
                const check = await canCreateUser(companyId, usage.regularActiveUsers, false);
                if (!check.allowed) {
                    throw new DomainError(
                        check.reason || 'Límite de usuarios alcanzado para tu plan actual. Actualiza tu plan para cambiar el rol de este usuario.',
                        403,
                        { code: 'PLAN_LIMIT_EXCEEDED' }
                    );
                }
            }
        }

        await tx.delete(authUserRoles).where(
            and(
                eq(authUserRoles.user_id, userIdStr),
                eq(authUserRoles.company_id, companyId)
            )
        );

        if (finalRoleIds.length > 0) {
            await tx.insert(authUserRoles).values(
                finalRoleIds.map((roleId) => ({
                    user_id: userIdStr,
                    role_id: roleId,
                    company_id: companyId,
                }))
            );
        }
    };

    if (options.tx) {
        await persistRoles(options.tx);
        return { success: true };
    }

    await withTenantContext({ companyId, userId: currentUserId }, persistRoles);

    await Promise.all([
        invalidateUserRbacCache(userIdStr, companyId),
        invalidateUserFacetsCache(companyId),
        invalidateRolesListCache(companyId),
    ]);
    broadcastToUser(userIdStr, RealtimeEvents.USER.RBAC_CHANGED, { userId: userIdStr });
    broadcastToTenant(companyId, RealtimeEvents.USER.UPDATED, { id: userIdStr }, RealtimeEvents.ROOMS.USERS);

    logAudit(currentUserId, 'UPDATE', 'auth_user_roles', userIdStr, { roleIds: finalRoleIds }, { roleIds: oldRoleIds }, companyId);

    return { success: true };
}

/** Remove a user from a specific role scoped to a company. */
export async function removeUserFromRole(
    userId: string | number,
    roleId: number,
    currentUserId: string | number,
    companyId: number,
) {
    const userIdStr = String(userId);
    const currentUserIdStr = String(currentUserId);
    if (userIdStr === currentUserIdStr) {
        throw new DomainError('No puedes remover tus propios roles', 403);
    }

    await Promise.all([
        requireTenantMembership(currentUserIdStr, companyId),
        requireTenantMembership(userIdStr, companyId, { active: false }),
    ]);
    await assertCanManageTargetUser(currentUserIdStr, userIdStr, companyId, 'remover roles de');

    await withTenantContext({ companyId, userId: currentUserIdStr }, async (tx) => {
        const role = await tx.query.authRoles.findFirst({
            where: and(eq(authRoles.id, roleId), eq(authRoles.company_id, companyId)),
        });
        if (!role) {
            throw new DomainError('Rol no encontrado', 404);
        }
        if (role.name === SYSTEM_ROLES.SUPERADMIN) {
            throw new DomainError('No se puede remover el rol superadmin del propietario de la empresa', 403);
        }

        await assertCanManageRole(currentUserIdStr, role, companyId, 'remover');

        const currentUserRoles = await tx
            .select({ roleId: authUserRoles.role_id })
            .from(authUserRoles)
            .where(and(
                eq(authUserRoles.user_id, userIdStr),
                eq(authUserRoles.company_id, companyId),
            ));

        if (currentUserRoles.length <= 1 && currentUserRoles.some((r) => r.roleId === roleId)) {
            throw new DomainError('No se puede dejar al usuario sin roles asignados en la empresa', 400);
        }

        await tx
            .delete(authUserRoles)
            .where(and(
                eq(authUserRoles.user_id, userIdStr),
                eq(authUserRoles.role_id, roleId),
                eq(authUserRoles.company_id, companyId),
            ))
            .returning();
    });

    await Promise.all([
        invalidateUserRbacCache(userIdStr, companyId),
        invalidateUserFacetsCache(companyId),
        invalidateRolesListCache(companyId),
    ]);
    broadcastToUser(userIdStr, RealtimeEvents.USER.RBAC_CHANGED, { userId: userIdStr });
    broadcastToTenant(companyId, RealtimeEvents.USER.UPDATED, { id: userIdStr }, RealtimeEvents.ROOMS.USERS);

    logAudit(currentUserIdStr, 'DELETE', 'auth_user_roles', userIdStr, { removedRoleId: roleId, companyId }, undefined, companyId);

    return { success: true };
}

/** Update user details (scoped to company context: roles, entity link, and membership status). */
export async function updateUser(
    userId: string | number,
    data: { roleIds?: number[]; entityId?: string | null; isActive?: boolean },
    currentUserId: string | number,
    companyId: number
) {
    const userIdStr = String(userId);
    const currentUserIdStr = String(currentUserId);

    const [user, , membership] = await Promise.all([
        adminDb.query.authUsers.findFirst({
            where: eq(authUsers.id, userIdStr),
            columns: { id: true, username: true, email: true, is_active: true },
        }),
        requireTenantMembership(currentUserIdStr, companyId),
        requireTenantMembership(userIdStr, companyId, { active: false }),
    ]);

    if (!user) {
        throw new DomainError('Usuario no encontrado', 404);
    }

    await assertCanManageTargetUser(currentUserIdStr, userIdStr, companyId, 'modificar');

    if (data.entityId !== undefined) {
        await assertEntityBelongsToCompany(data.entityId, companyId);
    }

    const companyOrgId = membership.organizationId;
    const isReactivating = data.isActive === true && membership.status !== 'ACTIVE';
    const isSuspending = data.isActive === false && membership.status !== 'SUSPENDED';

    if (isReactivating && membership.status === 'PENDING') {
        throw new DomainError('El usuario tiene una invitación pendiente de aceptación', 409);
    }

    await withTenantContext({ companyId, userId: currentUserIdStr }, async (tx) => {
        if (data.entityId !== undefined) {
            await tx.update(member)
                .set({ entityId: data.entityId || null })
                .where(and(
                    eq(member.userId, userIdStr),
                    eq(member.organizationId, companyOrgId)
                ));
        }

        if (isReactivating) {
            await tx.execute(sql`SELECT pg_advisory_xact_lock(${companyId})`);
            const userRolesRows = await tx
                .select({ roleId: authUserRoles.role_id })
                .from(authUserRoles)
                .where(and(
                    eq(authUserRoles.user_id, userIdStr),
                    eq(authUserRoles.company_id, companyId)
                ));
            const roleIds = data.roleIds ?? userRolesRows.map((r) => r.roleId);
            await checkCompanySeatQuota(companyId, roleIds, tx);

            await tx.update(member)
                .set({
                    status: 'ACTIVE',
                    suspendedAt: null,
                    suspendedBy: null,
                })
                .where(and(
                    eq(member.userId, userIdStr),
                    eq(member.organizationId, companyOrgId),
                ));
        }

        if (data.roleIds !== undefined) {
            await assignUserRoles(userIdStr, data.roleIds, currentUserIdStr, companyId, {
                tx,
                skipSeatQuotaCheck: isReactivating,
            });
        }

        if (isSuspending) {
            if (userIdStr === currentUserIdStr) {
                throw new DomainError('No puedes desactivar tu propia cuenta', 403);
            }
            await assertNotSuperadmin(userIdStr, companyId, 'desactivar');

            await tx.update(member)
                .set({
                    status: 'SUSPENDED',
                    suspendedAt: new Date(),
                    suspendedBy: currentUserIdStr,
                })
                .where(and(
                    eq(member.userId, userIdStr),
                    eq(member.organizationId, companyOrgId),
                ));
        }
    });

    if (isSuspending) {
        await revokeTenantUserSessions(userIdStr, companyId);
        broadcastToUser(userIdStr, RealtimeEvents.USER.SESSION_REVOKED, { userId: userIdStr });
    }

    await invalidateTenantMemberCaches(userIdStr, companyOrgId, companyId);
    if (data.roleIds !== undefined) {
        broadcastToUser(userIdStr, RealtimeEvents.USER.RBAC_CHANGED, { userId: userIdStr });
    }
    broadcastToTenant(companyId, RealtimeEvents.USER.UPDATED, { userId: userIdStr }, RealtimeEvents.ROOMS.USERS);

    const nextStatus = isReactivating ? 'ACTIVE' : isSuspending ? 'SUSPENDED' : membership.status;
    if (currentUserId) {
        const appliedChanges: Record<string, unknown> = {};
        if (data.roleIds !== undefined) appliedChanges.roleIds = data.roleIds;
        if (data.entityId !== undefined) appliedChanges.entityId = data.entityId;
        if (nextStatus !== membership.status) appliedChanges.status = nextStatus;

        if (Object.keys(appliedChanges).length > 0) {
            logAudit(currentUserId, 'UPDATE', 'member', userIdStr, appliedChanges, {
                username: user.username,
                email: user.email,
                membership_status: membership.status,
            }, companyId);
        }
    }

    return {
        id: user.id,
        username: user.username,
        email: user.email,
        isActive: Boolean(user.is_active && nextStatus === 'ACTIVE'),
        membershipStatus: nextStatus,
        company_id: companyId,
    };
}

/** Deactivate a user (soft-delete scoped to tenant context). */
export async function deactivateUser(userId: string | number, currentUserId: string | number, companyId: number) {
    const userIdStr = String(userId);
    const currentUserIdStr = String(currentUserId);
    if (userIdStr === currentUserIdStr) {
        throw new DomainError('No puedes desactivar tu propia cuenta', 403);
    }

    const [, membership] = await Promise.all([
        requireTenantMembership(currentUserIdStr, companyId),
        requireTenantMembership(userIdStr, companyId, { active: false }),
    ]);
    await assertNotSuperadmin(userIdStr, companyId, 'desactivar');
    await assertCanManageTargetUser(currentUserIdStr, userIdStr, companyId, 'desactivar');

    const [updated] = await adminDb
        .update(member)
        .set({ status: 'SUSPENDED', suspendedAt: new Date(), suspendedBy: currentUserIdStr })
        .where(and(
            eq(member.userId, userIdStr),
            eq(member.organizationId, membership.organizationId),
        ))
        .returning();

    if (!updated) throw new DomainError('Membresía no encontrada', 404);

    await revokeTenantUserSessions(userIdStr, companyId);
    await invalidateTenantMemberCaches(userIdStr, membership.organizationId, companyId);
    broadcastToUser(userIdStr, RealtimeEvents.USER.SESSION_REVOKED, { userId: userIdStr });
    broadcastToTenant(companyId, RealtimeEvents.USER.UPDATED, { userId: userIdStr }, RealtimeEvents.ROOMS.USERS);

    logAudit(currentUserId, 'UPDATE', 'member', userIdStr, { status: 'SUSPENDED' }, { status: membership.status }, companyId);

    return { success: true };
}

/** Restore a deactivated user with atomic seat quota enforcement. */
export async function restoreUser(userId: string | number, currentUserId: string | number, companyId: number) {
    const userIdStr = String(userId);
    const currentUserIdStr = String(currentUserId);
    if (userIdStr === currentUserIdStr) {
        throw new DomainError('No puedes restaurar tu propia cuenta', 403);
    }

    const [, membership] = await Promise.all([
        requireTenantMembership(currentUserIdStr, companyId),
        requireTenantMembership(userIdStr, companyId, { active: false }),
    ]);
    await assertCanManageTargetUser(currentUserIdStr, userIdStr, companyId, 'restaurar');

    if (membership.status === 'PENDING') {
        throw new DomainError('El usuario tiene una invitación pendiente de aceptación', 409);
    }

    await adminDb.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${companyId})`);

        const userRolesRows = await tx
            .select({ roleId: authUserRoles.role_id })
            .from(authUserRoles)
            .where(and(
                eq(authUserRoles.user_id, userIdStr),
                eq(authUserRoles.company_id, companyId)
            ));
        await checkCompanySeatQuota(companyId, userRolesRows.map((r) => r.roleId), tx);

        const [updated] = await tx
            .update(member)
            .set({ status: 'ACTIVE', suspendedAt: null, suspendedBy: null })
            .where(and(
                eq(member.userId, userIdStr),
                eq(member.organizationId, membership.organizationId),
            ))
            .returning();

        if (!updated) {
            throw new DomainError('Usuario no encontrado', 404);
        }
    });

    await invalidateTenantMemberCaches(userIdStr, membership.organizationId, companyId);
    broadcastToTenant(companyId, RealtimeEvents.USER.UPDATED, { userId: userIdStr }, RealtimeEvents.ROOMS.USERS);

    logAudit(currentUserId, 'UPDATE', 'member', userIdStr, { status: 'ACTIVE' }, { status: membership.status }, companyId);

    return { success: true };
}

/**
 * Unlink a user from the current organization (hard-delete of tenant membership & roles).
 * Preserves the global `user` account so ERP fiscal/operational FKs remain intact and
 * the person retains their Zelys identity (able to create a company or accept new invitations).
 *
 * Exception: if the user is an unclaimed invite stub (0 other memberships, emailVerified=false,
 * last_login=null, 0 rows in `account`), purges the placeholder `user` inside a savepoint so
 * typos during invitation do not leave orphan rows behind.
 */
export async function hardDeleteUser(userId: string | number, currentUserId: string | number, companyId: number) {
    const userIdStr = String(userId);
    const currentUserIdStr = String(currentUserId);
    if (userIdStr === currentUserIdStr) {
        throw new DomainError('No puedes desvincular tu propia cuenta', 403);
    }

    const [targetUser, , membership] = await Promise.all([
        adminDb.query.authUsers.findFirst({
            where: eq(authUsers.id, userIdStr),
            columns: {
                id: true,
                username: true,
                email: true,
                company_id: true,
                emailVerified: true,
                last_login: true,
            },
        }),
        requireTenantMembership(currentUserIdStr, companyId),
        requireTenantMembership(userIdStr, companyId, { active: false }),
    ]);
    if (!targetUser) {
        throw new DomainError('Usuario no encontrado', 404);
    }

    await assertNotSuperadmin(userIdStr, companyId, 'desvincular');
    await assertCanManageTargetUser(currentUserIdStr, userIdStr, companyId, 'desvincular');

    const companyOrgId = membership.organizationId;
    const normalizedEmail = targetUser.email.trim().toLowerCase();

    let purgedGlobalAccount = false;
    await withTenantContext({ companyId, userId: currentUserIdStr }, async (tx) => {
        await tx.delete(authUserRoles).where(
            and(
                eq(authUserRoles.user_id, userIdStr),
                eq(authUserRoles.company_id, companyId)
            )
        );

        await tx.delete(verification).where(
            eq(verification.identifier, `invitation:${normalizedEmail}:${companyOrgId}`)
        );

        await tx.delete(member).where(
            and(
                eq(member.userId, userIdStr),
                eq(member.organizationId, companyOrgId)
            )
        );

        const [remainingMemberships, userAccounts] = await Promise.all([
            tx.select({
                organizationId: member.organizationId,
                status: member.status,
                companyId: companies.id,
                companyActive: companies.is_active,
            })
                .from(member)
                .innerJoin(companies, eq(companies.organization_id, member.organizationId))
                .where(eq(member.userId, userIdStr))
                .orderBy(asc(member.createdAt)),
            tx.select({ id: account.id })
                .from(account)
                .where(eq(account.userId, userIdStr))
                .limit(1),
        ]);

        const isUnclaimedStub =
            remainingMemberships.length === 0
            && !targetUser.emailVerified
            && !targetUser.last_login
            && userAccounts.length === 0;

        if (isUnclaimedStub) {
            // Savepoint guarantees that even an unexpected FK reference will never fail org unlinking
            try {
                await tx.transaction(async (sp) => {
                    await sp.delete(authUsers).where(eq(authUsers.id, userIdStr));
                });
                purgedGlobalAccount = true;
            } catch (err: any) {
                if (err?.code !== '23503' && err?.cause?.code !== '23503') {
                    throw err;
                }
            }
        }

        if (!purgedGlobalAccount && targetUser.company_id === companyId) {
            const nextActiveCompany = remainingMemberships.find(
                (m) => m.status === 'ACTIVE' && m.companyActive
            );
            await tx
                .update(authUsers)
                .set({ company_id: nextActiveCompany?.companyId ?? null })
                .where(eq(authUsers.id, userIdStr));
        }
    });

    if (purgedGlobalAccount) {
        await revokeAllUserSessions(userIdStr);
    } else {
        await revokeTenantUserSessions(userIdStr, companyId);
        broadcastToUser(userIdStr, RealtimeEvents.USER.SESSION_REVOKED, { userId: userIdStr });
    }

    await invalidateTenantMemberCaches(userIdStr, companyOrgId, companyId, {
        includeSecurityFlags: purgedGlobalAccount,
    });
    broadcastToTenant(companyId, RealtimeEvents.USER.DELETED, { userId: userIdStr }, RealtimeEvents.ROOMS.USERS);

    logAudit(currentUserId, 'DELETE', 'member', userIdStr, undefined, {
        username: targetUser.username,
        email: targetUser.email,
        purgedGlobalAccount,
    }, companyId);

    return { success: true };
}

/**
 * Admin revocation of a specific tenant user session with membership, hierarchy, and audit enforcement.
 */
export async function revokeUserSessionFromRbac(
    targetUserId: string,
    sessionId: string,
    currentUserId: string | number,
    companyId: number,
) {
    const currentUserIdStr = String(currentUserId);
    const targetUserIdStr = String(targetUserId);

    await Promise.all([
        requireTenantMembership(currentUserIdStr, companyId),
        requireTenantMembership(targetUserIdStr, companyId, { active: false }),
    ]);

    if (targetUserIdStr !== currentUserIdStr) {
        await assertNotSuperadmin(targetUserIdStr, companyId, 'revocar sesiones de');
        await assertCanManageTargetUser(currentUserIdStr, targetUserIdStr, companyId, 'revocar sesiones de');
    }

    const result = await revokeSession(sessionId, targetUserIdStr, companyId);

    logAudit(
        currentUserIdStr,
        'DELETE',
        'session',
        sessionId,
        undefined,
        { targetUserId: targetUserIdStr },
        companyId,
    );

    return result;
}

/**
 * Request a Better Auth password reset for a tenant member.
 * Administrators never receive or write a user's password directly.
 * Blocked on superadmin, peers of equal/higher rank, and multi-tenant global users.
 */
export async function adminResetPassword(
    adminUserId: string | number,
    targetUserId: string | number,
    companyId: number,
) {
    const adminUserIdStr = String(adminUserId);
    const targetUserIdStr = String(targetUserId);
    if (adminUserIdStr === targetUserIdStr) {
        throw new DomainError('Usa el cambio de contraseña personal para tu propia cuenta', 400);
    }

    const [, targetMembership] = await Promise.all([
        requireTenantMembership(adminUserIdStr, companyId),
        requireTenantMembership(targetUserIdStr, companyId),
    ]);
    await assertNotSuperadmin(targetUserIdStr, companyId, 'restablecer la contraseña de');
    await assertCanManageTargetUser(adminUserIdStr, targetUserIdStr, companyId, 'restablecer la contraseña de');

    const [otherMemberships, user, [comp]] = await Promise.all([
        adminDb
            .select({ id: member.id })
            .from(member)
            .where(and(
                eq(member.userId, targetUserIdStr),
                ne(member.organizationId, targetMembership.organizationId),
            ))
            .limit(1),
        adminDb.query.authUsers.findFirst({
            where: eq(authUsers.id, targetUserIdStr),
            columns: { id: true, email: true },
        }),
        adminDb
            .select({ slug: companies.slug })
            .from(companies)
            .where(eq(companies.id, companyId))
            .limit(1),
    ]);

    if (otherMemberships.length > 0) {
        throw new DomainError(
            'Este usuario pertenece a múltiples empresas en Zelys. Por seguridad, debe restablecer su contraseña desde la opción de recuperación personal.',
            403
        );
    }
    if (!user) throw new DomainError('Usuario no encontrado', 404);

    await revokeAllUserSessions(targetUserIdStr);

    const response = await auth.api.requestPasswordReset({
        body: {
            email: user.email,
            redirectTo: `${resolveTenantUrl(comp?.slug ?? '')}/reset-password`,
        },
    });

    if (!response?.status) {
        throw new DomainError('No se pudo solicitar el restablecimiento de contraseña', 503);
    }

    logAudit(adminUserId, 'UPDATE', 'user', targetUserIdStr, { field: 'password', action: 'reset_requested', companyId }, undefined, companyId);

    return { success: true };
}

/**
 * Assign or unassign an entity to a user's organization membership.
 * Updates member.entityId (per-org entity mapping), NOT user.entity_id.
 */
export async function setUserEntity(
    userId: string | number,
    entityId: string | null,
    companyId: number,
    currentUserId?: string | number,
) {
    const userIdStr = String(userId);

    if (currentUserId) {
        await requireTenantMembership(currentUserId, companyId);
        await assertCanManageTargetUser(currentUserId, userIdStr, companyId, 'asignar entidad a');
    }

    await assertEntityBelongsToCompany(entityId, companyId);

    const orgId = await getTenantOrganizationId(companyId);

    const [memberRow] = await adminDb
        .select({ id: member.id, entityId: member.entityId })
        .from(member)
        .where(and(
            eq(member.userId, userIdStr),
            eq(member.organizationId, orgId),
        ))
        .limit(1);

    if (!memberRow) throw new DomainError('El usuario no es miembro de esta organización', 404);

    const oldEntityId = memberRow.entityId;

    const [updated] = await adminDb
        .update(member)
        .set({ entityId })
        .where(eq(member.id, memberRow.id))
        .returning({ id: member.id, entityId: member.entityId, userId: member.userId });

    if (!updated) throw new DomainError('No se pudo actualizar la entidad', 500);

    await invalidateMembershipCache(orgId, userIdStr);
    if (currentUserId) logAudit(currentUserId, 'UPDATE', 'member', memberRow.id, { entity_id: entityId }, { entity_id: oldEntityId ?? null }, companyId);
    broadcastToTenant(companyId, RealtimeEvents.USER.UPDATED, { userId: userIdStr }, RealtimeEvents.ROOMS.USERS);

    return { id: userIdStr, entityId };
}

/**
 * Helper to compute per-user superadmin flag + maxPriority in memory from a single batched role query.
 */
function buildTargetHierarchyMap(
    rows: Array<{ userId: string; roleId: number; name: string; priority: number | null }>,
) {
    const map = new Map<string, { isSuperadmin: boolean; maxPriority: number; roleIds: number[] }>();
    for (const row of rows) {
        let entry = map.get(row.userId);
        if (!entry) {
            entry = { isSuperadmin: false, maxPriority: -1, roleIds: [] };
            map.set(row.userId, entry);
        }
        entry.roleIds.push(row.roleId);
        if (row.name === SYSTEM_ROLES.SUPERADMIN) entry.isSuperadmin = true;
        const p = getEffectiveRolePriority(row);
        if (p > entry.maxPriority) entry.maxPriority = p;
    }
    return map;
}

/**
 * Batch deactivate multiple users — ZERO N+1 queries and ZERO phantom Redis SCANs.
 * Preloads memberships and role hierarchies in 2 batched SQL queries, then updates and invalidates in batch.
 */
export async function batchDeleteUsers(userIds: string[], currentUserId: string, companyId: number) {
    const currentUserIdStr = String(currentUserId);
    const idsStr = [...new Set(userIds.map((id) => String(id)))];
    if (idsStr.includes(currentUserIdStr)) {
        throw new DomainError('No puedes desactivar tu propia cuenta', 403);
    }

    const [, organizationId, callerCtx] = await Promise.all([
        requireTenantMembership(currentUserIdStr, companyId),
        getTenantOrganizationId(companyId),
        getUserAuthContext(currentUserIdStr, companyId),
    ]);

    if (idsStr.length === 0) return [];

    const [memberRows, roleRows] = await Promise.all([
        adminDb
            .select({ userId: member.userId, status: member.status })
            .from(member)
            .where(and(
                eq(member.organizationId, organizationId),
                inArray(member.userId, idsStr),
            )),
        adminDb
            .select({
                userId: authUserRoles.user_id,
                roleId: authUserRoles.role_id,
                name: authRoles.name,
                priority: authRoles.priority,
            })
            .from(authUserRoles)
            .innerJoin(authRoles, and(
                eq(authUserRoles.role_id, authRoles.id),
                eq(authUserRoles.company_id, authRoles.company_id),
            ))
            .where(and(
                eq(authUserRoles.company_id, companyId),
                inArray(authUserRoles.user_id, idsStr),
            )),
    ]);

    const membershipMap = new Map(memberRows.map((m) => [m.userId, m.status]));
    const hierarchyMap = buildTargetHierarchyMap(roleRows);
    const callerIsSuper = callerCtx.roles.includes(SYSTEM_ROLES.SUPERADMIN);

    const safeIds: string[] = [];
    const errors: { userId: string; success: false; error: string }[] = [];

    for (const userId of idsStr) {
        if (!membershipMap.has(userId)) {
            errors.push({ userId, success: false, error: 'El usuario no pertenece a esta empresa' });
            continue;
        }
        const target = hierarchyMap.get(userId);
        if (target?.isSuperadmin) {
            errors.push({ userId, success: false, error: 'No se puede desactivar al Superadmin / Propietario de la empresa' });
            continue;
        }
        if (!callerIsSuper && (target?.maxPriority ?? -1) >= callerCtx.maxPriority) {
            errors.push({ userId, success: false, error: 'No tienes jerarquía suficiente para desactivar a este usuario' });
            continue;
        }
        safeIds.push(userId);
    }

    if (safeIds.length > 0) {
        await adminDb.update(member)
            .set({ status: 'SUSPENDED', suspendedAt: new Date(), suspendedBy: currentUserIdStr })
            .where(and(
                eq(member.organizationId, organizationId),
                inArray(member.userId, safeIds),
            ));

        await Promise.all([
            revokeTenantUsersSessionsBatch(safeIds, companyId),
            invalidateUsersRbacCache(safeIds, companyId),
            invalidateMembershipCache(organizationId, safeIds),
            invalidateUserFacetsCache(companyId),
            invalidateRolesListCache(companyId),
        ]);
        broadcastToTenant(companyId, RealtimeEvents.USER.UPDATED, { userIds: safeIds }, RealtimeEvents.ROOMS.USERS);

        for (const id of safeIds) {
            logAudit(currentUserId, 'UPDATE', 'member', id, { status: 'SUSPENDED', companyId }, { status: membershipMap.get(id) ?? 'ACTIVE' }, companyId);
        }
    }

    return [
        ...safeIds.map((userId) => ({ userId, success: true as const })),
        ...errors,
    ];
}

/**
 * Batch restore multiple users with atomic seat quota enforcement — ZERO N+1 queries and ZERO phantom Redis SCANs.
 */
export async function batchRestoreUsers(userIds: string[], currentUserId: string, companyId: number) {
    const currentUserIdStr = String(currentUserId);
    const idsStr = [...new Set(userIds.map((id) => String(id)))];
    const [, organizationId, callerCtx] = await Promise.all([
        requireTenantMembership(currentUserIdStr, companyId),
        getTenantOrganizationId(companyId),
        getUserAuthContext(currentUserIdStr, companyId),
    ]);

    const safeIds = idsStr.filter((id) => id !== currentUserIdStr);
    const errors: { userId: string; success: false; error: string }[] = [];

    if (idsStr.includes(currentUserIdStr)) {
        errors.push({ userId: currentUserId, success: false, error: 'No puedes restaurar tu propia cuenta' });
    }

    const restoredIds: string[] = [];
    const callerIsSuper = callerCtx.roles.includes(SYSTEM_ROLES.SUPERADMIN);

    if (safeIds.length > 0) {
        await adminDb.transaction(async (tx) => {
            await tx.execute(sql`SELECT pg_advisory_xact_lock(${companyId})`);

            const [ent, seatUsage, memberRows, roleRows] = await Promise.all([
                getTenantEntitlements(companyId),
                getCompanySeatUsage(companyId, organizationId, tx),
                tx
                    .select({ userId: member.userId, status: member.status })
                    .from(member)
                    .where(and(
                        eq(member.organizationId, organizationId),
                        inArray(member.userId, safeIds),
                    )),
                tx
                    .select({
                        userId: authUserRoles.user_id,
                        roleId: authUserRoles.role_id,
                        name: authRoles.name,
                        priority: authRoles.priority,
                    })
                    .from(authUserRoles)
                    .innerJoin(authRoles, and(
                        eq(authUserRoles.role_id, authRoles.id),
                        eq(authUserRoles.company_id, authRoles.company_id),
                    ))
                    .where(and(
                        eq(authUserRoles.company_id, companyId),
                        inArray(authUserRoles.user_id, safeIds),
                    )),
            ]);

            const membershipMap = new Map(memberRows.map((m) => [m.userId, m.status]));
            const hierarchyMap = buildTargetHierarchyMap(roleRows);

            let regularActiveCount = seatUsage.regularActiveUsers;
            let freeAccountantSeatUsed = seatUsage.accountantAssigned;

            for (const id of safeIds) {
                const status = membershipMap.get(id);
                if (!status) {
                    errors.push({ userId: id, success: false, error: 'El usuario no pertenece a esta empresa' });
                    continue;
                }
                if (status === 'ACTIVE') continue;
                if (status === 'PENDING') {
                    errors.push({ userId: id, success: false, error: 'El usuario tiene una invitación pendiente de aceptación' });
                    continue;
                }

                const target = hierarchyMap.get(id);
                if (target?.isSuperadmin) {
                    errors.push({ userId: id, success: false, error: 'No se puede restaurar al Superadmin / Propietario de la empresa' });
                    continue;
                }
                if (!callerIsSuper && (target?.maxPriority ?? -1) >= callerCtx.maxPriority) {
                    errors.push({ userId: id, success: false, error: 'No tienes jerarquía suficiente para restaurar a este usuario' });
                    continue;
                }

                const usesFreeAccountant = Boolean(
                    ent.hasFreeAccountantSeat
                    && !freeAccountantSeatUsed
                    && isExclusiveAccountantRole(target?.roleIds ?? [], seatUsage.accountantRoleId)
                );

                const check = await canCreateUser(companyId, regularActiveCount, usesFreeAccountant);
                if (!check.allowed) {
                    errors.push({
                        userId: id,
                        success: false,
                        error: check.reason || 'Límite de usuarios alcanzado para tu plan actual.',
                    });
                    continue;
                }

                if (usesFreeAccountant) {
                    freeAccountantSeatUsed = true;
                } else {
                    regularActiveCount += 1;
                }
                restoredIds.push(id);
            }

            if (restoredIds.length > 0) {
                await tx.update(member)
                    .set({ status: 'ACTIVE', suspendedAt: null, suspendedBy: null })
                    .where(and(
                        eq(member.organizationId, organizationId),
                        inArray(member.userId, restoredIds),
                    ));
            }
        });

        if (restoredIds.length > 0) {
            await Promise.all([
                invalidateUsersRbacCache(restoredIds, companyId),
                invalidateMembershipCache(organizationId, restoredIds),
                invalidateUserFacetsCache(companyId),
                invalidateRolesListCache(companyId),
            ]);
            broadcastToTenant(companyId, RealtimeEvents.USER.UPDATED, { userIds: restoredIds }, RealtimeEvents.ROOMS.USERS);

            for (const id of restoredIds) {
                logAudit(currentUserId, 'UPDATE', 'member', id, { status: 'ACTIVE', companyId }, { status: 'SUSPENDED' }, companyId);
            }
        }
    }

    return [
        ...restoredIds.map((userId) => ({ userId, success: true as const })),
        ...errors,
    ];
}
