/**
 * users.mutations.ts — TanStack Mutation Hooks for Users/RBAC module
 *
 * All `useMutation` hooks with optimistic updates, cache manipulation helpers,
 * and shared invalidation logic.
 */
import { createMutation, useQueryClient } from '@tanstack/solid-query';
import { addOptimisticItem, removeCacheItems, updateCacheItem, type CacheShape } from '@shared/utils/query.utils';
import { rbacKeys } from './users.keys';
import { saasKeys } from '@modules/saas/data/saas.queries';
import { usersApi } from './users.api';
import type {
    UserListItemType,
    RoleType,
    RoleBodyType,
    RoleUserType,
} from '@app/schema/dto';
import type { PermissionSlug } from '@app/schema/enums';

// =============================================================================
// Shared Mutation Helpers
// =============================================================================

/** Standardized onSettled for user lifecycle mutations — invalidates lists, facets, roles & SaaS seat quota */
function userOnSettled(queryClient: ReturnType<typeof useQueryClient>) {
    return () => {
        queryClient.invalidateQueries({ queryKey: rbacKeys.lists() });
        queryClient.invalidateQueries({ queryKey: rbacKeys.facetsAll(), exact: false });
        queryClient.invalidateQueries({ queryKey: rbacKeys.roles() });
        queryClient.invalidateQueries({ queryKey: saasKeys.subscription() });
    };
}

/** Resolves RoleType objects from cached roles list so optimistic updates match UserListItemType['roles'] */
function resolveCachedRoles(
    queryClient: ReturnType<typeof useQueryClient>,
    roleIds: number[],
): Array<{ id: number; name: string }> | undefined {
    const allRoles = queryClient.getQueryData<RoleType[]>(rbacKeys.roles());
    if (!allRoles || allRoles.length === 0) return undefined;
    const roleMap = new Map(allRoles.map((r) => [r.id, r]));
    const resolved: Array<{ id: number; name: string }> = [];
    for (const id of roleIds) {
        const match = roleMap.get(id);
        if (!match) return undefined;
        resolved.push({ id: match.id, name: match.name });
    }
    return resolved;
}

/** Apply is_active and membershipStatus change to all cached user lists (optimistic) */
function applyIsActiveToCache(
    queryClient: ReturnType<typeof useQueryClient>,
    ids: string[],
    isActive: boolean
) {
    const membershipStatus = isActive ? 'ACTIVE' : 'SUSPENDED';
    queryClient.setQueriesData<CacheShape<UserListItemType>>({ queryKey: rbacKeys.lists() }, (old) => {
        if (!old) return old;
        return ids.reduce<CacheShape<UserListItemType>>(
            (acc, id) => updateCacheItem(acc, { id, isActive, membershipStatus } as unknown as UserListItemType) ?? acc,
            old
        );
    });
}

// =============================================================================
// Role Mutations
// =============================================================================

export function useCreateRole() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: (data: RoleBodyType) => usersApi.createRole(data),
        onMutate: async (newRole) => {
            await queryClient.cancelQueries({ queryKey: rbacKeys.roles() });
            const previous = queryClient.getQueryData<RoleType[]>(rbacKeys.roles());
            queryClient.setQueryData<RoleType[]>(rbacKeys.roles(), (old) => [
                ...(old ?? []),
                {
                    id: -Date.now(),
                    name: newRole.name,
                    description: newRole.description ?? null,
                    userCount: 0,
                    is_system: false,
                    priority: 0,
                    permissionCount: newRole.permissionSlugs?.length ?? 0,
                } as RoleType,
            ]);
            return { previous };
        },
        onError: (_err, _vars, context) => {
            if (context?.previous) queryClient.setQueryData(rbacKeys.roles(), context.previous);
        },
        onSettled: () => {
            queryClient.invalidateQueries({ queryKey: rbacKeys.roles() });
        },
    }));
}

export function useUpdateRole() {
    const queryClient = useQueryClient();
    return createMutation(() => ({
        mutationFn: ({ id, ...data }: { id: number } & RoleBodyType) =>
            usersApi.updateRole(id, data),
        onMutate: async ({ id, name, description, permissionSlugs }) => {
            await queryClient.cancelQueries({ queryKey: rbacKeys.roles() });
            const previous = queryClient.getQueryData<RoleType[]>(rbacKeys.roles());
            queryClient.setQueryData<RoleType[]>(rbacKeys.roles(), (old) =>
                old?.map(r => r.id === id
                    ? {
                        ...r,
                        name,
                        description: description ?? null,
                        permissionCount: permissionSlugs !== undefined ? permissionSlugs.length : r.permissionCount,
                    }
                    : r
                ) ?? []
            );
            return { previous };
        },
        onError: (_err, _vars, context) => {
            if (context?.previous) queryClient.setQueryData(rbacKeys.roles(), context.previous);
        },
        onSettled: (_data, _err, { id }) => {
            queryClient.invalidateQueries({ queryKey: rbacKeys.roles() });
            queryClient.invalidateQueries({ queryKey: rbacKeys.role(id) });
            queryClient.invalidateQueries({ queryKey: rbacKeys.rolePermissions(id) });
        },
    }));
}

export function useDeleteRole() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: (id: number) => usersApi.deleteRole(id),
        onMutate: async (id) => {
            await queryClient.cancelQueries({ queryKey: rbacKeys.roles() });
            const previous = queryClient.getQueryData<RoleType[]>(rbacKeys.roles());
            queryClient.setQueryData<RoleType[]>(rbacKeys.roles(), (old) =>
                old?.filter(r => r.id !== id) ?? []
            );
            return { previous };
        },
        onError: (_err, _id, context) => {
            if (context?.previous) queryClient.setQueryData(rbacKeys.roles(), context.previous);
        },
        onSettled: () => {
            queryClient.invalidateQueries({ queryKey: rbacKeys.roles() });
        },
    }));
}

export function useUpdateRolePermissions() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: ({ roleId, permissionSlugs }: { roleId: number; permissionSlugs: PermissionSlug[] }) =>
            usersApi.updateRolePermissions(roleId, permissionSlugs),
        onSettled: (_data, _err, variables) => {
            queryClient.invalidateQueries({ queryKey: rbacKeys.rolePermissions(variables.roleId) });
            queryClient.invalidateQueries({ queryKey: rbacKeys.roles() });
        },
    }));
}

// =============================================================================
// User Role Assignment Mutations
// =============================================================================

export function useAssignUserRoles() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: ({ userId, roleIds }: { userId: string; roleIds: number[] }) =>
            usersApi.assignUserRoles(userId, roleIds),
        onMutate: async ({ userId, roleIds }) => {
            await queryClient.cancelQueries({ queryKey: rbacKeys.lists() });
            const previousLists = queryClient.getQueriesData({ queryKey: rbacKeys.lists() });

            const resolvedRoles = resolveCachedRoles(queryClient, roleIds);
            if (resolvedRoles) {
                queryClient.setQueriesData<CacheShape<UserListItemType>>({ queryKey: rbacKeys.lists() }, (old) => {
                    if (!old) return old;
                    return updateCacheItem(old, { id: userId, roles: resolvedRoles } as unknown as UserListItemType);
                });
            }

            return { previousLists };
        },
        onError: (_err, _vars, context) => {
            if (context?.previousLists) {
                for (const [key, data] of context.previousLists) {
                    queryClient.setQueryData(key, data);
                }
            }
        },
        onSettled: (_data, _err, { userId }) => {
            queryClient.invalidateQueries({ queryKey: rbacKeys.lists() });
            queryClient.invalidateQueries({ queryKey: rbacKeys.user(userId) });
            queryClient.invalidateQueries({ queryKey: rbacKeys.roles() });
            queryClient.invalidateQueries({ queryKey: [...rbacKeys.all, 'role-users'], exact: false });
        },
    }));
}

export function useRemoveUserFromRole() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: ({ roleId, userId }: { roleId: number; userId: string }) =>
            usersApi.removeUserFromRole(roleId, userId),
        onMutate: async ({ roleId, userId }) => {
            await queryClient.cancelQueries({ queryKey: rbacKeys.roleUsers(roleId) });
            const previous = queryClient.getQueryData<RoleUserType[]>(rbacKeys.roleUsers(roleId));
            queryClient.setQueryData<RoleUserType[]>(rbacKeys.roleUsers(roleId), (old) =>
                old?.filter(u => u.id !== userId) ?? []
            );
            return { previous, roleId };
        },
        onError: (_err, _vars, context) => {
            if (context?.previous) {
                queryClient.setQueryData(rbacKeys.roleUsers(context.roleId), context.previous);
            }
        },
        onSettled: (_data, _err, { roleId, userId }) => {
            queryClient.invalidateQueries({ queryKey: rbacKeys.roleUsers(roleId) });
            queryClient.invalidateQueries({ queryKey: rbacKeys.lists() });
            queryClient.invalidateQueries({ queryKey: rbacKeys.user(userId) });
            queryClient.invalidateQueries({ queryKey: rbacKeys.roles() });
        },
    }));
}

// =============================================================================
// User CRUD Mutations
// =============================================================================

export function useCreateUser() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: (data: Parameters<typeof usersApi.createUser>[0]) =>
            usersApi.createUser(data),
        onMutate: async (newUser) => {
            await queryClient.cancelQueries({ queryKey: rbacKeys.lists() });
            const previousLists = queryClient.getQueriesData({ queryKey: rbacKeys.lists() });
            const cachedRoles = queryClient.getQueryData<RoleType[]>(rbacKeys.roles()) ?? [];
            const assignedRoles = (newUser.roleIds ?? [])
                .map(id => cachedRoles.find(r => r.id === id))
                .filter((r): r is RoleType => Boolean(r))
                .map(r => ({ id: r.id, name: r.name, description: r.description ?? null }));
            const isDirect = newUser.mode === 'direct';

            queryClient.setQueriesData<CacheShape<UserListItemType>>({ queryKey: rbacKeys.lists() }, (old) => {
                if (!old) return old;
                const optimistic = {
                    id: String(-Date.now()),
                    username: newUser.username || newUser.email.split('@')[0],
                    email: newUser.email,
                    image: null,
                    isActive: isDirect,
                    membershipStatus: isDirect ? 'ACTIVE' : 'PENDING',
                    lastLogin: null,
                    entityId: newUser.entityId ?? null,
                    entity: null,
                    roles: assignedRoles,
                } as unknown as UserListItemType;
                return addOptimisticItem(old, optimistic);
            });

            return { previousLists };
        },
        onError: (_err, _vars, context) => {
            context?.previousLists?.forEach(([key, data]) => queryClient.setQueryData(key, data));
        },
        onSettled: userOnSettled(queryClient),
    }));
}

export function useResendUserInvitation() {
    return createMutation(() => ({
        mutationFn: (userId: string) => usersApi.resendInvitation(userId),
    }));
}

export function useUpdateUser() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: ({ id, ...data }: { id: string } & Parameters<typeof usersApi.updateUser>[1]) =>
            usersApi.updateUser(id, data),
        onMutate: async ({ id, ...updates }) => {
            await Promise.all([
                queryClient.cancelQueries({ queryKey: rbacKeys.user(id) }),
                queryClient.cancelQueries({ queryKey: rbacKeys.lists() }),
            ]);
            const previousUser = queryClient.getQueryData(rbacKeys.user(id));
            const previousLists = queryClient.getQueriesData({ queryKey: rbacKeys.lists() });

            const resolvedRoles = updates.roleIds ? resolveCachedRoles(queryClient, updates.roleIds) : undefined;
            const optimisticPatch: Record<string, unknown> = {};
            if (updates.isActive !== undefined) {
                optimisticPatch.isActive = updates.isActive;
                optimisticPatch.membershipStatus = updates.isActive ? 'ACTIVE' : 'SUSPENDED';
            }
            if (resolvedRoles) {
                optimisticPatch.roles = resolvedRoles;
            }
            if (updates.entityId === null) {
                optimisticPatch.entity = null;
            }

            if (Object.keys(optimisticPatch).length > 0) {
                if (previousUser) {
                    queryClient.setQueryData(rbacKeys.user(id), (old: unknown) => {
                        if (!old || typeof old !== 'object') return old;
                        return { ...(old as object), ...optimisticPatch };
                    });
                }

                queryClient.setQueriesData<CacheShape<UserListItemType>>({ queryKey: rbacKeys.lists() }, (old) => {
                    if (!old) return old;
                    return updateCacheItem(old, { id, ...optimisticPatch } as unknown as UserListItemType);
                });
            }

            return { previousUser, previousLists };
        },
        onError: (_err, { id }, context) => {
            if (context?.previousUser) queryClient.setQueryData(rbacKeys.user(id), context.previousUser);
            context?.previousLists?.forEach(([key, data]) => queryClient.setQueryData(key, data));
        },
        onSettled: (_data, _err, { id }) => {
            queryClient.invalidateQueries({ queryKey: rbacKeys.lists() });
            queryClient.invalidateQueries({ queryKey: rbacKeys.user(id) });
            queryClient.invalidateQueries({ queryKey: [...rbacKeys.all, 'facets'], exact: false });
            queryClient.invalidateQueries({ queryKey: rbacKeys.roles() });
            queryClient.invalidateQueries({ queryKey: saasKeys.subscription() });
        },
    }));
}

// =============================================================================
// User Lifecycle Mutations (Deactivate / Restore / Hard Delete)
// =============================================================================

export function useDeactivateUser() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: async (id: string) => {
            await usersApi.deactivateUser(id);
            return id;
        },
        onMutate: async (id) => {
            await queryClient.cancelQueries({ queryKey: rbacKeys.lists() });
            const previousLists = queryClient.getQueriesData({ queryKey: rbacKeys.lists() });
            applyIsActiveToCache(queryClient, [id], false);
            return { previousLists };
        },
        onError: (_err, _id, context) => {
            context?.previousLists?.forEach(([key, data]) => queryClient.setQueryData(key, data));
        },
        onSettled: (_data, _err, id) => {
            userOnSettled(queryClient)();
            queryClient.invalidateQueries({ queryKey: rbacKeys.user(id) });
        },
    }));
}

export function useRestoreUser() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: async (id: string) => {
            await usersApi.restoreUser(id);
            return id;
        },
        onMutate: async (id) => {
            await queryClient.cancelQueries({ queryKey: rbacKeys.lists() });
            const previousLists = queryClient.getQueriesData({ queryKey: rbacKeys.lists() });
            applyIsActiveToCache(queryClient, [id], true);
            return { previousLists };
        },
        onError: (_err, _id, context) => {
            context?.previousLists?.forEach(([key, data]) => queryClient.setQueryData(key, data));
        },
        onSettled: (_data, _err, id) => {
            userOnSettled(queryClient)();
            queryClient.invalidateQueries({ queryKey: rbacKeys.user(id) });
        },
    }));
}

export function useHardDeleteUser() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: async (id: string) => {
            await usersApi.hardDeleteUser(id);
            return id;
        },
        onMutate: async (id) => {
            await queryClient.cancelQueries({ queryKey: rbacKeys.lists() });
            const previousLists = queryClient.getQueriesData({ queryKey: rbacKeys.lists() });

            queryClient.setQueriesData<CacheShape<UserListItemType>>({ queryKey: rbacKeys.lists() }, (old) => {
                if (!old) return old;
                return removeCacheItems(old, [id]);
            });

            return { previousLists };
        },
        onError: (_err, _id, context) => {
            context?.previousLists?.forEach(([key, data]) => queryClient.setQueryData(key, data));
        },
        onSettled: (_data, _err, id) => {
            userOnSettled(queryClient)();
            queryClient.invalidateQueries({ queryKey: rbacKeys.user(id) });
        },
    }));
}

// =============================================================================
// Bulk Operations
// =============================================================================

export function useBulkDeactivateUsers() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: async (ids: string[]) => {
            return await usersApi.bulkDeactivateUsers(ids);
        },
        onMutate: async (ids) => {
            await queryClient.cancelQueries({ queryKey: rbacKeys.lists() });
            const previousLists = queryClient.getQueriesData({ queryKey: rbacKeys.lists() });
            applyIsActiveToCache(queryClient, ids, false);
            return { previousLists };
        },
        onError: (_err, _ids, context) => {
            context?.previousLists?.forEach(([key, data]) => queryClient.setQueryData(key, data));
        },
        onSettled: userOnSettled(queryClient),
    }));
}

export function useBulkRestoreUsers() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: async (ids: string[]) => {
            return await usersApi.bulkRestoreUsers(ids);
        },
        onMutate: async (ids) => {
            await queryClient.cancelQueries({ queryKey: rbacKeys.lists() });
            const previousLists = queryClient.getQueriesData({ queryKey: rbacKeys.lists() });
            applyIsActiveToCache(queryClient, ids, true);
            return { previousLists };
        },
        onError: (_err, _ids, context) => {
            context?.previousLists?.forEach(([key, data]) => queryClient.setQueryData(key, data));
        },
        onSettled: userOnSettled(queryClient),
    }));
}

// =============================================================================
// Session & Admin Mutations
// =============================================================================

export function useRevokeUserSession() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: ({ userId, sessionId }: { userId: string; sessionId: string }) =>
            usersApi.revokeUserSession(userId, sessionId),
        onSuccess: (_data, { userId }) => {
            queryClient.invalidateQueries({ queryKey: rbacKeys.userSessions(userId) });
        },
    }));
}

export function useAdminResetPassword() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: ({ userId }: { userId: string }) =>
            usersApi.adminResetPassword(userId),
        onSuccess: (_data, { userId }) => {
            queryClient.invalidateQueries({ queryKey: rbacKeys.userSessions(userId) });
            queryClient.invalidateQueries({ queryKey: rbacKeys.user(userId) });
        },
    }));
}

export function useSetUserEntity() {
    const queryClient = useQueryClient();

    return createMutation(() => ({
        mutationFn: ({ userId, entityId }: { userId: string; entityId: string | null }) =>
            usersApi.setUserEntity(userId, entityId),
        onSuccess: (_data, { userId }) => {
            queryClient.invalidateQueries({ queryKey: rbacKeys.user(userId) });
            queryClient.invalidateQueries({ queryKey: rbacKeys.lists() });
        },
    }));
}
