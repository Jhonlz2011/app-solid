import { createRoute, redirect } from '@tanstack/solid-router';
import { queryClient } from '@shared/lib/queryClient';
import { rbacQueries } from './data/users.queries';
import { DEFAULT_USERS_PAGE_SIZE } from './data/users.keys';
import { saasQueries } from '@modules/saas/data/saas.queries';
import { createUserModals } from '@shared/routes/users.factory';
import { createRoleModals } from '@shared/routes/roles.factory';
import { createEmployeeModals } from '@shared/routes/employees.factory';
import { createClientsModals } from '@shared/routes/clients.factory';
import { createSupplierModals } from '@shared/routes/suppliers.factory';

// ─── Lazy page ──────────────────────────────────────────────────────────────
import { lazyRouteComponent } from '@tanstack/solid-router';
const UsersRolesPage = lazyRouteComponent(() => import('./views/UsersRolesPage'));

export interface UsersRouteSearch {
    tab?: 'users' | 'roles';
    role?: string;
}

// ─── Route factory ──────────────────────────────────────────────────────────
export const createUsersRoutes = (layoutRoute: any) => {
    const usersRoute = createRoute({
        getParentRoute: () => layoutRoute,
        path: 'users',
        validateSearch: (raw: Record<string, unknown>): UsersRouteSearch => {
            const role = typeof raw.role === 'string' && raw.role.trim() ? raw.role.trim() : undefined;

            return {
                tab: raw.tab === 'roles' ? 'roles' : raw.tab === 'users' ? 'users' : undefined,
                role,
            };
        },
        beforeLoad: async () => {
            const { useAuth } = await import('@modules/auth/store/auth.store');
            if (!useAuth().canRead('users')) {
                throw redirect({ to: '/dashboard' });
            }
        },
        loaderDeps: ({ search }) => ({
            tab: search.tab ?? 'users',
        }),
        loader: ({ deps }) => {
            if (deps.tab === 'roles') {
                void queryClient.prefetchQuery(rbacQueries.roles());
            } else {
                void queryClient.prefetchQuery(rbacQueries.list({ page: 1, limit: DEFAULT_USERS_PAGE_SIZE }));
                void queryClient.prefetchQuery(rbacQueries.facets());
                void queryClient.prefetchQuery(saasQueries.subscription());
            }
        },
        staleTime: Infinity, // TanStack Router: don't re-run loader once loaded (TanStack Query handles freshness)
        component: UsersRolesPage,
    });

    // Inject deep nested modals (standardized to plural)
    usersRoute.addChildren([
        ...createUserModals(usersRoute),
        ...createRoleModals(usersRoute, 'role'),
        ...createEmployeeModals(usersRoute, 'employees'),
        ...createClientsModals(usersRoute, 'clients'),
        ...createSupplierModals(usersRoute, 'suppliers'),
    ]);

    return usersRoute;
};
