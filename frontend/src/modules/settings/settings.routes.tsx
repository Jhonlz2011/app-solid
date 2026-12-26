import { createRoute, redirect, lazyRouteComponent } from '@tanstack/solid-router';
import { queryClient } from '@shared/lib/queryClient';
import { STALE_TIME } from '@shared/constants/cache.constants';
import GlobalPageLoader from '@/shared/ui/display/GlobalPageLoader';

// Data layer imports
import { warehousesApi } from './data/warehouses.api';
import { warehouseKeys } from './data/warehouses.keys';
import { brandingApi } from './data/branding.api';
import { brandingKeys } from './data/branding.keys';

import { vehiclesApi } from './data/vehicles.api';
import { vehicleKeys } from './data/vehicles.keys';

import { menuApi } from './data/menu.api';
import { menuKeys } from './data/menu.keys';
import { saasQueries } from '@modules/saas/data/saas.queries';

// Lazy-loaded views
const SettingsPage = lazyRouteComponent(() => import('./views/SettingsPage'));
const WarehouseList = lazyRouteComponent(() => import('./components/warehouses/WarehouseList'));
const BrandingSettings = lazyRouteComponent(() => import('./views/BrandingSettings'));
const CompanyProfileSettings = lazyRouteComponent(() => import('./views/CompanyProfileSettings'));
const FiscalSettings = lazyRouteComponent(() => import('./views/FiscalSettings'));
const BillingSettings = lazyRouteComponent(() => import('./views/BillingSettings'));

export const createSettingsRoutes = (layoutRoute: any) => {
    // ── Parent layout route with sidebar ──
    const settingsRoute = createRoute({
        getParentRoute: () => layoutRoute,
        path: 'settings',
        pendingComponent: GlobalPageLoader,
        component: SettingsPage,
        beforeLoad: async ({ location }) => {
            const { useAuth } = await import('@modules/auth/store/auth.store');
            const auth = useAuth();
            if (!auth.canRead('config') && !auth.canRead('inventory')) {
                throw redirect({ to: '/dashboard' });
            }
            // Redirect bare /settings to appropriate default tab
            if (location.pathname === '/settings' || location.pathname === '/settings/') {
                const target = auth.canRead('config') ? '/settings/company' : '/settings/warehouses';
                throw redirect({ to: target });
            }
        },
        // Prefetch branding data for ALL settings tabs — eliminates skeleton when switching
        loader: async () => {
            await queryClient.ensureQueryData({
                queryKey: brandingKeys.branding,
                queryFn: () => brandingApi.get(),
                staleTime: STALE_TIME.LONG,
            });
        },
    });

    // Redirect /settings/attributes → /attributes (standalone module)
    const attributesRedirectRoute = createRoute({
        getParentRoute: () => settingsRoute,
        path: 'attributes',
        beforeLoad: () => { throw redirect({ to: '/attributes' }); },
    });

    // ── Warehouses ──
    const warehousesRoute = createRoute({
        getParentRoute: () => settingsRoute,
        path: 'warehouses',
        loader: async () => {
            await queryClient.ensureQueryData({
                queryKey: warehouseKeys.warehouses,
                queryFn: () => warehousesApi.list(),
                staleTime: STALE_TIME.LONG,
            });
        },
        component: WarehouseList,
    });

    // Warehouse modals (new, edit) + locations sub-route
    const warehouseBaseRoute = createRoute({
        getParentRoute: () => warehousesRoute,
        path: '$warehouseId',
    });

    const warehouseEditRoute = createRoute({
        getParentRoute: () => warehouseBaseRoute,
        path: 'edit',
        beforeLoad: async () => {
            const { useAuth } = await import('@modules/auth/store/auth.store');
            if (!useAuth().canEdit('inventory')) {
                throw redirect({ to: '/settings/warehouses' });
            }
        },
        component: lazyRouteComponent(() => import('./components/warehouses/WarehouseEditSheet')),
    });

    const warehouseLocationsRoute = createRoute({
        getParentRoute: () => warehouseBaseRoute,
        path: 'locations',
        beforeLoad: ({ params }) => {
            throw redirect({
                to: '/locations',
                search: { warehouseId: Number(params.warehouseId) },
            });
        },
    });

    const warehouseNewRoute = createRoute({
        getParentRoute: () => warehousesRoute,
        path: 'new',
        beforeLoad: async () => {
            const { useAuth } = await import('@modules/auth/store/auth.store');
            if (!useAuth().canAdd('inventory')) {
                throw redirect({ to: '/settings/warehouses' });
            }
        },
        component: lazyRouteComponent(() => import('./components/warehouses/WarehouseNewSheet')),
    });

    warehousesRoute.addChildren([
        warehouseNewRoute,
        warehouseBaseRoute.addChildren([
            warehouseEditRoute,
            warehouseLocationsRoute,
        ]),
    ]);

    const companyRoute = createRoute({
        getParentRoute: () => settingsRoute,
        path: 'company',
        component: CompanyProfileSettings,
    });

    const brandingRoute = createRoute({
        getParentRoute: () => settingsRoute,
        path: 'branding',
        component: BrandingSettings,
    });

    const fiscalRoute = createRoute({
        getParentRoute: () => settingsRoute,
        path: 'fiscal',
        component: FiscalSettings,
    });

    const billingRoute = createRoute({
        getParentRoute: () => settingsRoute,
        path: 'billing',
        loader: async () => {
            await Promise.all([
                queryClient.ensureQueryData(saasQueries.subscription()),
                queryClient.ensureQueryData(saasQueries.plans()),
            ]);
        },
        component: BillingSettings,
    });

    // ── Vehicles ──
    const vehiclesRoute = createRoute({
        getParentRoute: () => settingsRoute,
        path: 'vehicles',
        loader: async () => {
            await queryClient.ensureQueryData({
                queryKey: vehicleKeys.list(),
                queryFn: () => vehiclesApi.list(),
                staleTime: STALE_TIME.MEDIUM,
            });
        },
        component: lazyRouteComponent(() => import('./views/VehiclesSettings')),
    });

    const vehicleNewRoute = createRoute({
        getParentRoute: () => vehiclesRoute,
        path: 'new',
        beforeLoad: async () => {
            const { useAuth } = await import('@modules/auth/store/auth.store');
            if (!useAuth().canAdd('config')) {
                throw redirect({ to: '/settings/vehicles' });
            }
        },
        component: lazyRouteComponent(() => import('./components/vehicles/VehicleNewSheet')),
    });

    const vehicleBaseRoute = createRoute({
        getParentRoute: () => vehiclesRoute,
        path: '$vehicleId',
    });

    const vehicleEditRoute = createRoute({
        getParentRoute: () => vehicleBaseRoute,
        path: 'edit',
        beforeLoad: async () => {
            const { useAuth } = await import('@modules/auth/store/auth.store');
            if (!useAuth().canEdit('config')) {
                throw redirect({ to: '/settings/vehicles' });
            }
        },
        component: lazyRouteComponent(() => import('./components/vehicles/VehicleEditSheet')),
    });

    vehiclesRoute.addChildren([
        vehicleNewRoute,
        vehicleBaseRoute.addChildren([
            vehicleEditRoute,
        ]),
    ]);

    // ── Modules / Navigation ──
    const modulesRoute = createRoute({
        getParentRoute: () => settingsRoute,
        path: 'modules',
        loader: async () => {
            await queryClient.ensureQueryData({
                queryKey: menuKeys.list(),
                queryFn: () => menuApi.list(),
                staleTime: STALE_TIME.MEDIUM,
            });
        },
        component: lazyRouteComponent(() => import('./views/ModulesSettings')),
    });

    const moduleEditRoute = createRoute({
        getParentRoute: () => modulesRoute,
        path: '$moduleId/edit',
        beforeLoad: async () => {
            const { useAuth } = await import('@modules/auth/store/auth.store');
            if (!useAuth().canEdit('menu') && !useAuth().canEdit('config')) {
                throw redirect({ to: '/settings/modules' });
            }
        },
        component: lazyRouteComponent(() => import('./components/navigation/MenuItemEditSheet')),
    });

    modulesRoute.addChildren([
        moduleEditRoute,
    ]);

    // ── Return single parent with children ──
    return settingsRoute.addChildren([
        attributesRedirectRoute,
        warehousesRoute,
        companyRoute,
        brandingRoute,
        fiscalRoute,
        billingRoute,
        vehiclesRoute,
        modulesRoute,
    ]);
};
