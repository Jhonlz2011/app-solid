import { Elysia, t } from 'elysia';
import { tenantGuard } from '../../plugins/tenant-guard';
import { rbac } from '../../plugins/rbac';
import {
    getAllRoles,
    getAllPermissions,
    getAllUsersWithRoles,
    createRole,
    updateRole,
    deleteRole,
    getRolePermissions,
    updateRolePermissions,
    assignUserRoles,
    getUserRolesById,
    createUser,
    getUsersByRole,
    removeUserFromRole,
    updateUser,
    deactivateUser,
    hardDeleteUser,
    restoreUser,
    checkUserReferences,
    batchDeleteUsers,
    batchRestoreUsers,
    getUserById,
    getRoleById,
    getUserFacets,
    getUserAuditLog,
    adminResetPassword,
    setUserEntity,
    checkUserEmail,
    resendUserInvitation,
} from './rbac.service';
import { getActiveSessions, revokeSession } from '../auth/session.service';
import { assertCanManageTargetUser, assertNotSuperadmin } from './rbac.permission.service';
import { mfaStepUp } from '../../plugins/mfa-step-up';
import {
    RoleBodySchema,
    RolePermissionsUpdateBodySchema,
    RbacUserCreateBodySchema,
    RbacUserCreateResponseSchema,
    RbacResendInvitationResponseSchema,
    RbacUserUpdateBodySchema,
    RbacUserResetPasswordBodySchema,
    RbacUserAssignEntityBodySchema,
    UserRolesAssignBodySchema,
    UserSessionResponseSchema,
    UserReferencesResponseSchema,
    CheckUserEmailQuerySchema,
    CheckUserEmailResponseSchema,
    BatchResultItemSchema,
    PaginationQuerySchema,
    UserFacetsQuerySchema,
    UserListQuerySchema,
    AuditLogResponseSchema,
    IdParamSchema,
    IdStringParamSchema,
    BulkStringIdsBodySchema,
} from '@app/schema/backend';

export const rbacRoutes = new Elysia({ prefix: '/rbac', tags: ['RBAC'] })
    .use(tenantGuard)
    .use(mfaStepUp)
    .use(rbac)
    .get('/roles', async ({ currentCompanyId }) => {
        return await getAllRoles(currentCompanyId);
    }, { permission: 'roles.read' })

    .post('/roles', async ({ body, currentUserId, currentCompanyId }) => {
        return await createRole(body.name, body.description, currentUserId, currentCompanyId, body.permissionSlugs);
    }, {
        permission: 'roles.create',
        body: RoleBodySchema,
    })

    .put('/roles/:id', async ({ params, body, currentUserId, currentCompanyId }) => {
        return await updateRole(Number(params.id), body.name, body.description, currentUserId, currentCompanyId, body.permissionSlugs);
    }, {
        permission: 'roles.update',
        params: IdParamSchema,
        body: RoleBodySchema,
    })

    .delete('/roles/:id', async ({ params, currentUserId, currentCompanyId }) => {
        return await deleteRole(Number(params.id), currentUserId, currentCompanyId);
    }, {
        permission: 'roles.delete',
        params: IdParamSchema,
    })

    // Single role by ID (with is_system, permissionCount, userCount)
    .get('/roles/:id', async ({ params, currentCompanyId }) => {
        return await getRoleById(Number(params.id), currentCompanyId);
    }, {
        permission: 'roles.read',
        params: IdParamSchema,
    })

    .get('/roles/:id/permissions', async ({ params, currentCompanyId }) => {
        return await getRolePermissions(Number(params.id), currentCompanyId);
    }, {
        permission: 'roles.read',
        params: IdParamSchema,
    })

    .put('/roles/:id/permissions', async ({ params, body, currentUserId, currentCompanyId }) => {
        return await updateRolePermissions(Number(params.id), currentCompanyId, body.permissionSlugs, currentUserId);
    }, {
        permission: 'permissions.update',
        params: IdParamSchema,
        body: RolePermissionsUpdateBodySchema,
    })

    // Permissions (read-only)
    .get('/permissions', async ({ currentCompanyId }) => {
        return await getAllPermissions(currentCompanyId);
    }, { permission: 'permissions.read' })

    // Role users
    .get('/roles/:id/users', async ({ params, currentCompanyId }) => {
        return await getUsersByRole(Number(params.id), currentCompanyId);
    }, {
        permission: 'roles.read',
        params: IdParamSchema,
    })

    .delete('/roles/:id/users/:userId', async ({ params, currentUserId, currentCompanyId }) => {
        return await removeUserFromRole(params.userId, Number(params.id), currentUserId, currentCompanyId);
    }, {
        permission: 'roles.update',
        params: t.Object({ id: t.Numeric(), userId: t.String() }),
    })

    // Parse arrays
    .get('/users/facets', async ({ query, currentCompanyId }) => {
        const parseArray = (val?: string) => val?.split(',').filter(Boolean);
        return await getUserFacets({
            search: query.search,
            isActive: parseArray(query.isActive),
            roles: parseArray(query.roles),
        }, currentCompanyId);
    }, {
        permission: 'users.read',
        query: UserFacetsQuerySchema,
    })

    // Users with roles (paginated)
    .get('/users', async ({ query, currentCompanyId }) => {
        const parseArray = (val?: string) => val?.split(',').filter(Boolean);
        return await getAllUsersWithRoles({
            search: query.search,
            page: query.page ? Number(query.page) : undefined,
            limit: query.limit ? Number(query.limit) : undefined,
            sortBy: query.sortBy,
            sortOrder: query.sortOrder as 'asc' | 'desc' | undefined,
            isActive: parseArray(query.isActive),
            roles: parseArray(query.roles),
        }, currentCompanyId);
    }, {
        permission: 'users.read',
        query: UserListQuerySchema,
    })

    // Check if email already exists or belongs to current company
    .get('/users/check-email', async ({ query, currentCompanyId }) => {
        return await checkUserEmail(query.email, currentCompanyId);
    }, {
        permission: 'users.read',
        query: CheckUserEmailQuerySchema,
        response: CheckUserEmailResponseSchema,
    })

    // Single user by ID
    .get('/users/:id', async ({ params, currentCompanyId }) => {
        return await getUserById(params.id, currentCompanyId);
    }, {
        permission: 'users.read',
        params: IdStringParamSchema,
    })

    .post('/users', async ({ body, currentUserId, currentCompanyId }) => {
        return await createUser(body, currentUserId, currentCompanyId);
    }, {
        permission: 'users.create',
        body: RbacUserCreateBodySchema,
        response: RbacUserCreateResponseSchema,
    })

    .post('/users/:id/resend-invitation', async ({ params, currentUserId, currentCompanyId }) => {
        return await resendUserInvitation(params.id, currentUserId, currentCompanyId);
    }, {
        permission: 'users.update',
        params: IdStringParamSchema,
        response: RbacResendInvitationResponseSchema,
    })

    .put('/users/:id', async ({ params, body, currentUserId, currentCompanyId }) => {
        return await updateUser(params.id, body, currentUserId, currentCompanyId);
    }, {
        permission: 'users.update',
        params: IdStringParamSchema,
        body: RbacUserUpdateBodySchema,
    })

    // Soft-delete (deactivate) — preserves roles
    .patch('/users/:id/deactivate', async ({ params, currentUserId, currentCompanyId }) => {
        return await deactivateUser(params.id, currentUserId, currentCompanyId);
    }, {
        permission: 'users.delete',
        params: IdStringParamSchema,
        response: t.Object({ success: t.Boolean() }),
    })

    // Hard-delete (destroy) — removes user from tenant
    .delete('/users/:id', async ({ params, currentUserId, currentCompanyId }) => {
        return await hardDeleteUser(params.id, currentUserId, currentCompanyId);
    }, {
        permission: 'users.destroy',
        params: IdStringParamSchema,
        response: t.Object({ success: t.Boolean() }),
    })

    // Restore a deactivated user
    .patch('/users/:id/restore', async ({ params, currentUserId, currentCompanyId }) => {
        return await restoreUser(params.id, currentUserId, currentCompanyId);
    }, {
        permission: 'users.restore',
        params: IdStringParamSchema,
        response: t.Object({ success: t.Boolean() }),
    })

    // Pre-flight hard-delete reference check
    .get('/users/:id/can-delete', async ({ params, currentCompanyId }) => {
        return await checkUserReferences(params.id, currentCompanyId);
    }, {
        permission: 'users.destroy',
        params: IdStringParamSchema,
        response: UserReferencesResponseSchema,
    })

    .get('/users/:id/roles', async ({ params, currentCompanyId }) => {
        return await getUserRolesById(params.id, currentCompanyId);
    }, {
        permission: 'users.read',
        params: IdStringParamSchema,
    })

    .put('/users/:id/roles', async ({ params, body, currentUserId, currentCompanyId }) => {
        return await assignUserRoles(params.id, body.roleIds, currentUserId, currentCompanyId);
    }, {
        permission: 'users.update',
        params: IdStringParamSchema,
        body: UserRolesAssignBodySchema,
    })

    // =========================================================================
    // User Sessions, Audit, Password Reset, Entity
    // =========================================================================

    // Admin: view sessions for a specific user
    .get('/users/:id/sessions', async ({ params, currentCompanyId }) => {
        return await getActiveSessions(params.id, currentCompanyId);
    }, {
        permission: 'users.read',
        params: IdStringParamSchema,
        response: t.Array(UserSessionResponseSchema),
    })

    // Admin: revoke a specific session for a user
    .delete('/users/:id/sessions/:sessionId', async ({ params, currentUserId, currentCompanyId }) => {
        if (params.id !== String(currentUserId)) {
            await assertNotSuperadmin(params.id, currentCompanyId, 'revocar sesiones de');
            await assertCanManageTargetUser(currentUserId, params.id, currentCompanyId, 'revocar sesiones de');
        }
        return await revokeSession(params.sessionId, params.id, currentCompanyId);
    }, {
        permission: 'users.update',
        params: t.Object({ id: t.String(), sessionId: t.String() }),
        response: t.Object({ success: t.Boolean() }),
    })

    // Paginated audit log for a user
    .get('/users/:id/audit-log', async ({ params, query, currentCompanyId }) => {
        return await getUserAuditLog(
            params.id,
            currentCompanyId,
            query.page ? Number(query.page) : 1,
            query.limit ? Number(query.limit) : 20,
        );
    }, {
        permission: 'users.read',
        params: IdStringParamSchema,
        query: PaginationQuerySchema,
        response: AuditLogResponseSchema,
    })

    // Admin password reset (no current password required)
    .post('/users/:id/reset-password', async ({ params, currentUserId, currentCompanyId }) => {
        return await adminResetPassword(currentUserId, params.id, currentCompanyId);
    }, {
        permission: 'users.update',
        params: IdStringParamSchema,
        body: RbacUserResetPasswordBodySchema,
        response: t.Object({ success: t.Boolean() }),
    })

    // Assign/unassign entity to user's org membership
    .patch('/users/:id/entity', async ({ params, body, currentUserId, currentCompanyId }) => {
        return await setUserEntity(params.id, body.entityId, currentCompanyId, currentUserId);
    }, {
        permission: 'users.update',
        params: IdStringParamSchema,
        body: RbacUserAssignEntityBodySchema,
        response: t.Object({
            id: t.Union([t.String(), t.Number()]),
            entityId: t.Union([t.String(), t.Null()]),
        }),
    })

    // =========================================================================
    // Batch Operations
    // =========================================================================
    // Bulk soft-delete (deactivate)
    .post('/users/bulk/delete', async ({ body, currentUserId, currentCompanyId }) => {
        return await batchDeleteUsers(body.ids, currentUserId, currentCompanyId);
    }, {
        permission: 'users.delete',
        body: BulkStringIdsBodySchema,
        response: t.Array(BatchResultItemSchema),
    })

    // Bulk restore
    .patch('/users/bulk/restore', async ({ body, currentUserId, currentCompanyId }) => {
        return await batchRestoreUsers(body.ids, currentUserId, currentCompanyId);
    }, {
        permission: 'users.restore',
        body: BulkStringIdsBodySchema,
        response: t.Array(BatchResultItemSchema),
    });
