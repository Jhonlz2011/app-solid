import { createRoute, redirect, lazyRouteComponent, useNavigate } from '@tanstack/solid-router';
import { queryClient } from '@shared/lib/queryClient';
import { rbacQueries } from '@/modules/rbac/data/users.queries';

const LazyRoleNewRoute = lazyRouteComponent(() =>
    import('@/modules/rbac/components/RoleFormDialog').then(m => ({ default: (props: any) => <m.default mode="create" isOpen={true} {...props} /> }))
);
const LazyRoleEditRoute = lazyRouteComponent(() =>
    import('@/modules/rbac/components/RoleFormDialog').then(m => ({ default: (props: any) => <m.default mode="edit" isOpen={true} {...props} /> }))
);
const LazyRolePermissionsRoute = lazyRouteComponent(() =>
    import('@/modules/rbac/components/RoleFormDialog').then(m => ({ default: (props: any) => <m.default mode="permissions" isOpen={true} {...props} /> }))
);
const LazyRoleUsersRoute = lazyRouteComponent(() =>
    import('@/modules/rbac/components/RoleUsersDialog').then(m => ({ default: (props: any) => <m.default isOpen={true} roleId={null} roleName="" {...props} /> }))
);

export const createRoleModals = (parentRoute: any, basePath = 'role') => {
    const prefix = basePath ? `${basePath}/` : '';

    const wrapRoleRouteComponent = (Comp: any) => {
        return (routeProps: any) => {
            const navigate = useNavigate();
            const handleClose = () => {
                navigate({
                    to: parentRoute.fullPath,
                    search: ((prev: any) => ((prev && Object.keys(prev).length > 0) ? prev : { tab: 'roles' })) as any,
                });
            };
            return <Comp {...routeProps} onClose={handleClose} />;
        };
    };

    // --- CREATE ROLE (/users/role/new) ---
    const newRoute = createRoute({
        getParentRoute: () => parentRoute,
        path: `${prefix}new`,
        beforeLoad: async () => {
            const { useAuth } = await import('@modules/auth/store/auth.store');
            if (!useAuth().canAdd('roles')) {
                throw redirect({ to: parentRoute.fullPath });
            }
        },
        loader: async () => {
            await Promise.all([
                queryClient.ensureQueryData(rbacQueries.permissions()),
                queryClient.ensureQueryData(rbacQueries.roles()),
            ]);
        },
        component: wrapRoleRouteComponent(LazyRoleNewRoute),
    });

    // --- $roleId BASE (/users/role/$roleId) ---
    const baseRoute = createRoute({
        getParentRoute: () => parentRoute,
        path: `${prefix}$roleId`,
    });

    const indexRoute = createRoute({
        getParentRoute: () => baseRoute,
        path: `/`,
        beforeLoad: ({ search }) => {
            throw redirect({
                to: parentRoute.fullPath,
                search: ((search && Object.keys(search).length > 0) ? search : { tab: 'roles' }) as any,
            });
        },
    });

    // --- EDIT ROLE (/users/role/$roleId/edit) ---
    const editRoute = createRoute({
        getParentRoute: () => baseRoute,
        path: `edit`,
        beforeLoad: async () => {
            const { useAuth } = await import('@modules/auth/store/auth.store');
            if (!useAuth().canEdit('roles')) {
                throw redirect({ to: parentRoute.fullPath });
            }
        },
        loader: async ({ params }: { params: { roleId: string } }) => {
            const roleId = Number(params.roleId);
            if (!isNaN(roleId) && roleId > 0) {
                await Promise.all([
                    queryClient.ensureQueryData(rbacQueries.role(roleId)),
                    queryClient.ensureQueryData(rbacQueries.rolePermissions(roleId)),
                    queryClient.ensureQueryData(rbacQueries.permissions()),
                ]);
            }
        },
        component: wrapRoleRouteComponent(LazyRoleEditRoute),
    });

    // --- PERMISSIONS ONLY (/users/role/$roleId/permissions) ---
    const permissionsRoute = createRoute({
        getParentRoute: () => baseRoute,
        path: `permissions`,
        beforeLoad: async () => {
            const { useAuth } = await import('@modules/auth/store/auth.store');
            const auth = useAuth();
            const canViewPermissions =
                auth.canRead('roles') || auth.canEdit('roles') ||
                auth.canRead('permissions') || auth.canEdit('permissions');
            if (!canViewPermissions) {
                throw redirect({ to: parentRoute.fullPath });
            }
        },
        loader: async ({ params }: { params: { roleId: string } }) => {
            const roleId = Number(params.roleId);
            if (!isNaN(roleId) && roleId > 0) {
                await Promise.all([
                    queryClient.ensureQueryData(rbacQueries.role(roleId)),
                    queryClient.ensureQueryData(rbacQueries.rolePermissions(roleId)),
                    queryClient.ensureQueryData(rbacQueries.permissions()),
                ]);
            }
        },
        component: wrapRoleRouteComponent(LazyRolePermissionsRoute),
    });

    // --- ROLE USERS (/users/role/$roleId/users) ---
    const usersRoute = createRoute({
        getParentRoute: () => baseRoute,
        path: `users`,
        beforeLoad: async () => {
            const { useAuth } = await import('@modules/auth/store/auth.store');
            const auth = useAuth();
            if (!auth.canRead('roles')) {
                throw redirect({ to: parentRoute.fullPath });
            }
        },
        loader: async ({ params }: { params: { roleId: string } }) => {
            const roleId = Number(params.roleId);
            if (!isNaN(roleId) && roleId > 0) {
                await Promise.all([
                    queryClient.ensureQueryData(rbacQueries.role(roleId)),
                    queryClient.ensureQueryData(rbacQueries.roleUsers(roleId)),
                ]);
            }
        },
        component: wrapRoleRouteComponent(LazyRoleUsersRoute),
    });

    return [newRoute, baseRoute.addChildren([indexRoute, editRoute, permissionsRoute, usersRoute])];
};
