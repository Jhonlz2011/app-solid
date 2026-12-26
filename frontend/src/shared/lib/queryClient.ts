import { QueryClient, QueryCache, MutationCache } from '@tanstack/solid-query';
import { get, set, del } from 'idb-keyval';
import { actions as authActions } from '@modules/auth/store/auth.store';

import { resolveSlugFromHost } from '@app/schema/utils';

// Helper to check for genuine HTTP 401s from Eden/BetterAuth clients
const isUnauthorizedError = (error: any) => {
  return error?.status === 401 || error?.statusCode === 401;
};

export const getTenantCacheKey = (): string => {
  if (typeof window === 'undefined') return 'tanstack-query-cache:global';
  const slug = resolveSlugFromHost(window.location.hostname);
  return slug ? `tanstack-query-cache:${slug}` : 'tanstack-query-cache:global';
};

// Configurar persister con IndexedDB para usar con PersistQueryClientProvider (Aislado por tenant)
// Trailing throttle (1500ms) evita serializar todo el cache en cada mutación individual.
const PERSIST_THROTTLE_MS = 1500;
let pendingPersistClient: unknown = null;
let hasPendingPersist = false;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

async function flushPersistClient(): Promise<void> {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!hasPendingPersist) return;
  const snapshot = pendingPersistClient;
  pendingPersistClient = null;
  hasPendingPersist = false;

  try {
    // Strip proxies, symbols or non-serializable objects (like Eden Treaty responses)
    // before passing to IDB, which relies on structuredClone and throws DataCloneError otherwise.
    const cleanClient = JSON.parse(JSON.stringify(snapshot));
    await set(getTenantCacheKey(), cleanClient);
  } catch (err) {
    console.warn('[TanStack Query] Failed to persist cache to IndexedDB:', err);
  }
}

if (typeof document !== 'undefined') {
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden' && hasPendingPersist) {
      void flushPersistClient();
    }
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (persistTimer !== null) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      pendingPersistClient = null;
      hasPendingPersist = false;
    });
  }
}

export const persister = {
  persistClient: async (client: any) => {
    pendingPersistClient = client;
    hasPendingPersist = true;
    if (persistTimer === null) {
      persistTimer = setTimeout(() => {
        void flushPersistClient();
      }, PERSIST_THROTTLE_MS);
    }
  },
  restoreClient: async () => {
    return await get(getTenantCacheKey());
  },
  removeClient: async () => {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    pendingPersistClient = null;
    hasPendingPersist = false;
    await del(getTenantCacheKey());
  },
};

// Global Error Handler for both Queries and Mutations
const handleGlobalError = (error: any) => {
  if (isUnauthorizedError(error)) {
    console.warn('[TanStack Query] Global 401 Unauthorized detected. Delegating to single-flight logout...');
    void authActions.handleUnauthorizedDrop();
  }
};

export const queryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: handleGlobalError,
  }),
  mutationCache: new MutationCache({
    onError: handleGlobalError,
  }),
  defaultOptions: {
    queries: {
      retry: (failureCount, error) => {
        // Do not retry 401s, fast-fail to trigger logout
        if (isUnauthorizedError(error)) return false;
        return failureCount < 1;
      },
      refetchOnWindowFocus: false,
      staleTime: 10 * 60 * 1000, 
      gcTime: 24 * 60 * 60 * 1000, 
      networkMode: 'online', // Hace que las consultas esperen conexión en lugar de fallar
    },
    mutations: {
      retry: 1,
      networkMode: 'online', // Pausa mutaciones cuando offline → se reanudan con resumePausedMutations()
    },
  },
});

// =============================================================================
// Mutation Defaults — Permite rehidratar mutationFn tras desconexión/recarga
// Las keys DEBEN coincidir exactamente con los mutationKey de cada hook
// =============================================================================

// Brands
queryClient.setMutationDefaults(['brands', 'create'], {
  mutationFn: async (vars: any) => {
    const { brandsApi } = await import('@modules/brands/data/brands.api');
    return brandsApi.create(vars);
  },
});
queryClient.setMutationDefaults(['brands', 'update'], {
  mutationFn: async (vars: any) => {
    const { brandsApi } = await import('@modules/brands/data/brands.api');
    return brandsApi.update(vars.id, vars.data);
  },
});

// Clients (usa eden directamente porque clients.api.ts inline lo hace)
queryClient.setMutationDefaults(['clients', 'create'], {
  mutationFn: async (vars: any) => {
    const { api } = await import('@shared/lib/eden');
    const { data, error } = await api.clients.post(vars);
    if (error) throw error;
    return data!;
  },
});
queryClient.setMutationDefaults(['clients', 'update'], {
  mutationFn: async (vars: any) => {
    const { api } = await import('@shared/lib/eden');
    const { data, error } = await api.clients({ id: vars.id }).put(vars.data);
    if (error) throw error;
    return data!;
  },
});

// Suppliers (misma estructura que clients)
queryClient.setMutationDefaults(['suppliers', 'create'], {
  mutationFn: async (vars: any) => {
    const { api } = await import('@shared/lib/eden');
    const { data, error } = await api.suppliers.post(vars);
    if (error) throw error;
    return data!;
  },
});
queryClient.setMutationDefaults(['suppliers', 'update'], {
  mutationFn: async (vars: any) => {
    const { api } = await import('@shared/lib/eden');
    const { data, error } = await api.suppliers({ id: vars.id }).put(vars.data);
    if (error) throw error;
    return data!;
  },
});

// Employees (misma estructura canónica que clients y suppliers)
queryClient.setMutationDefaults(['employees', 'create'], {
  mutationFn: async (vars: any) => {
    const { api } = await import('@shared/lib/eden');
    const { data, error } = await api.employees.post(vars);
    if (error) throw error;
    return data!;
  },
});
queryClient.setMutationDefaults(['employees', 'update'], {
  mutationFn: async (vars: any) => {
    const { api } = await import('@shared/lib/eden');
    const { data, error } = await api.employees({ id: vars.id }).put(vars.data);
    if (error) throw error;
    return data!;
  },
});

// Products
queryClient.setMutationDefaults(['products', 'create'], {
  mutationFn: async (vars: any) => {
    const { api } = await import('@shared/lib/eden');
    const { data, error } = await api.products.post(vars);
    if (error) throw error;
    return data!;
  },
});
queryClient.setMutationDefaults(['products', 'update'], {
  mutationFn: async (vars: any) => {
    const { api } = await import('@shared/lib/eden');
    const { data, error } = await api.products({ id: vars.id }).put(vars.data);
    if (error) throw error;
    return data!;
  },
});

// Categories
queryClient.setMutationDefaults(['catalogs', 'categories', 'create'], {
  mutationFn: async (vars: any) => {
    const { categoriesApi } = await import('@modules/categories/data/categories.api');
    return categoriesApi.createCategory(vars);
  },
});
queryClient.setMutationDefaults(['catalogs', 'categories', 'update'], {
  mutationFn: async (vars: any) => {
    const { categoriesApi } = await import('@modules/categories/data/categories.api');
    return categoriesApi.updateCategory(vars.id, vars.data);
  },
});

// Locations
queryClient.setMutationDefaults(['locations', 'create'], {
  mutationFn: async (vars: any) => {
    const { locationsApi } = await import('@modules/locations/data/locations.api');
    return locationsApi.create(vars);
  },
});
queryClient.setMutationDefaults(['locations', 'update'], {
  mutationFn: async (vars: any) => {
    const { locationsApi } = await import('@modules/locations/data/locations.api');
    return locationsApi.update(vars.id, vars.data);
  },
});

// Attributes
queryClient.setMutationDefaults(['attributes', 'create'], {
  mutationFn: async (vars: any) => {
    const { attributesApi } = await import('@modules/attributes/data/attributes.api');
    return attributesApi.create(vars);
  },
});
queryClient.setMutationDefaults(['attributes', 'update'], {
  mutationFn: async (vars: any) => {
    const { attributesApi } = await import('@modules/attributes/data/attributes.api');
    return attributesApi.update(vars.id, vars.data);
  },
});

// UOM
queryClient.setMutationDefaults(['uom', 'create'], {
  mutationFn: async (vars: any) => {
    const { uomApi } = await import('@modules/uom/data/uom.api');
    return uomApi.create(vars);
  },
});
queryClient.setMutationDefaults(['uom', 'update'], {
  mutationFn: async (vars: any) => {
    const { uomApi } = await import('@modules/uom/data/uom.api');
    return uomApi.update(vars.id, vars.data);
  },
});

// Warehouses
queryClient.setMutationDefaults(['inventory', 'warehouses', 'create'], {
  mutationFn: async (vars: any) => {
    const { warehousesApi } = await import('@modules/settings/data/warehouses.api');
    return warehousesApi.create(vars);
  },
});
queryClient.setMutationDefaults(['inventory', 'warehouses', 'update'], {
  mutationFn: async (vars: any) => {
    const { warehousesApi } = await import('@modules/settings/data/warehouses.api');
    return warehousesApi.update(vars.id, vars.data);
  },
});

// Vehicles
queryClient.setMutationDefaults(['settings', 'vehicles', 'create'], {
  mutationFn: async (vars: any) => {
    const { vehiclesApi } = await import('@modules/settings/data/vehicles.api');
    return vehiclesApi.create(vars);
  },
});
queryClient.setMutationDefaults(['settings', 'vehicles', 'update'], {
  mutationFn: async (vars: any) => {
    const { vehiclesApi } = await import('@modules/settings/data/vehicles.api');
    return vehiclesApi.update(vars.id, vars.data);
  },
});

// =============================================================================
// Realtime SSE Invalidation Listeners for Settings & Inventory
// =============================================================================
if (typeof window !== 'undefined') {
  window.addEventListener('company:branding_updated', async (e: Event) => {
    queryClient.invalidateQueries({ queryKey: ['settings', 'branding'] });
    const detail = (e as CustomEvent).detail;
    if (detail) {
      const { applyBranding } = await import('@modules/auth/store/branding.store');
      applyBranding(detail);
    }
  });

  const invalidateVehicles = () => {
    queryClient.invalidateQueries({ queryKey: ['settings', 'vehicles'] });
  };
  window.addEventListener('vehicle:created', invalidateVehicles);
  window.addEventListener('vehicle:updated', invalidateVehicles);
  window.addEventListener('vehicle:deleted', invalidateVehicles);

  const invalidateWarehouses = () => {
    queryClient.invalidateQueries({ queryKey: ['inventory', 'warehouses'] });
  };
  window.addEventListener('warehouse:created', invalidateWarehouses);
  window.addEventListener('warehouse:updated', invalidateWarehouses);
  window.addEventListener('warehouse:deleted', invalidateWarehouses);
}


