import { createRoute, redirect, lazyRouteComponent, useNavigate, useRouter } from '@tanstack/solid-router';
import { queryClient } from '@shared/lib/queryClient';
import { rbacQueries } from '@/modules/rbac/data/users.queries';
import { FormDialog } from '@/shared/ui/overlay/FormDialog';
import { ErrorState } from '@display/ErrorState';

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

export interface CreateRoleModalsOptions {
    /** Mount only the `/role/new` route (used when nested inside UserNewSheet / UserEditSheet). */
    onlyNew?: boolean;
}

export const createRoleModals = (
    parentRoute: any,
    basePath = 'role',
    options?: CreateRoleModalsOptions,
) => {
    const prefix = basePath ? `${basePath}/` : '';

    const navigateBack = (navigate: ReturnType<typeof useNavigate>) => {
        navigate({
            to: parentRoute.fullPath,
            search: ((prev: any) => ((prev && Object.keys(prev).length > 0) ? prev : { tab: 'roles' })) as any,
        });
    };

    const wrapRoleRouteComponent = (Comp: any) => {
        return (routeProps: any) => {
            const navigate = useNavigate();
            return <Comp {...routeProps} onClose={() => navigateBack(navigate)} />;
        };
    };

    /**
     * Modal-scoped error boundary: renders cleanly inside a FormDialog with Retry + Close,
     * preventing child route failures from injecting full-page banners above UsersRolesPage.
     */
    const RoleModalErrorFallback = (props: { error: unknown; reset?: () => void }) => {
        const navigate = useNavigate();
        const router = useRouter();
        const handleClose = () => navigateBack(navigate);
        const handleRetry = () => {
            props.reset?.();
            router.invalidate();
        };
        const message = props.error instanceof Error && props.error.message
            ? props.error.message
            : 'No se pudo cargar la información del rol.';

        return (
            <FormDialog
                isOpen={true}
                onClose={handleClose}
                title="No se pudo abrir el rol"
                onSubmit={(e) => { e.preventDefault(); handleRetry(); }}
                hideFooter={true}
                maxWidth="md"
            >
                <ErrorState
                    title="Error al cargar"
                    description={message}
                    onRetry={handleRetry}
                    retryLabel="Reintentar"
                    class="py-6"
                />
            </FormDialog>
        );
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
        loader: () => {
            void queryClient.prefetchQuery(rbacQueries.permissions());
            void queryClient.prefetchQuery(rbacQueries.roles());
        },
        errorComponent: RoleModalErrorFallback,
        component: wrapRoleRouteComponent(LazyRoleNewRoute),
    });

    if (options?.onlyNew) {
        return [newRoute];
    }

    // --- $roleId BASE (/users/role/$roleId) ---
    const baseRoute = createRoute({
        getParentRoute: () => parentRoute,
        path: `${prefix}$roleId`,
        errorComponent: RoleModalErrorFallback,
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

    const prefetchRoleAndPermissions = (roleIdRaw: string) => {
        const roleId = Number(roleIdRaw);
        if (!Number.isNaN(roleId) && roleId > 0) {
            void queryClient.prefetchQuery(rbacQueries.role(roleId));
            void queryClient.prefetchQuery(rbacQueries.rolePermissions(roleId));
            void queryClient.prefetchQuery(rbacQueries.permissions());
        }
    };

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
        loader: ({ params }: { params: { roleId: string } }) => {
            prefetchRoleAndPermissions(params.roleId);
        },
        errorComponent: RoleModalErrorFallback,
        component: wrapRoleRouteComponent(LazyRoleEditRoute),
    });

    // --- PERMISSIONS ONLY (/users/role/$roleId/permissions) ---
    const permissionsRoute = createRoute({
        getParentRoute: () => baseRoute,
        path: `permissions`,
        beforeLoad: async () => {
            const { useAuth } = await import('@modules/auth/store/auth.store');
            const auth = useAuth();
            const canViewRolePermissions = auth.canRead('roles') || auth.canEdit('roles');
            if (!canViewRolePermissions) {
                throw redirect({ to: parentRoute.fullPath });
            }
        },
        loader: ({ params }: { params: { roleId: string } }) => {
            prefetchRoleAndPermissions(params.roleId);
        },
        errorComponent: RoleModalErrorFallback,
        component: wrapRoleRouteComponent(LazyRolePermissionsRoute),
    });

    // --- ROLE USERS (/users/role/$roleId/users) ---
    const usersRoute = createRoute({
        getParentRoute: () => baseRoute,
        path: `users`,
        beforeLoad: async () => {
            const { useAuth } = await import('@modules/auth/store/auth.store');
            if (!useAuth().canRead('roles')) {
                throw redirect({ to: parentRoute.fullPath });
            }
        },
        loader: ({ params }: { params: { roleId: string } }) => {
            const roleId = Number(params.roleId);
            if (!Number.isNaN(roleId) && roleId > 0) {
                void queryClient.prefetchQuery(rbacQueries.role(roleId));
                void queryClient.prefetchQuery(rbacQueries.roleUsers(roleId));
            }
        },
        errorComponent: RoleModalErrorFallback,
        component: wrapRoleRouteComponent(LazyRoleUsersRoute),
    });

    return [newRoute, baseRoute.addChildren([indexRoute, editRoute, permissionsRoute, usersRoute])];
};
