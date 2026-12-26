
/* @refresh reload */
import { render } from 'solid-js/web';
import { createEffect } from 'solid-js';
import './index.css';

import { RouterApp } from './router';
import { PersistQueryClientProvider } from '@tanstack/solid-query-persist-client';
import { queryClient, persister } from './shared/lib/queryClient';
import { ThemeProvider, useTheme } from './contexts/ThemeContext';
import { Toaster, toast } from 'solid-sonner';
import { useRegisterSW } from 'virtual:pwa-register/solid';

import { actions as authActions, markSessionHintActive } from './modules/auth/store/auth.store';
import { brandingActions } from './modules/auth/store/branding.store';
import { wasRecentlySynchronized } from './shared/hooks/useOnlineStatus';

// --- REDIRECT SESSION HANDLER FOR CROSS-SUBDOMAIN LOCAL STORAGE ---
if (typeof window !== 'undefined') {
    const params = new URLSearchParams(window.location.search);
    if (params.get('session') === 'true') {
        markSessionHintActive();
        params.delete('session');
        const newSearch = params.toString();
        const cleanUrl = window.location.pathname + (newSearch ? `?${newSearch}` : '') + window.location.hash;
        window.history.replaceState({}, '', cleanUrl);
    }

    // Auto-recover from stale dynamic chunk hashes after new deployments / builds
    // Guarded by a 15-second cooldown to prevent infinite reload loops on persistent network errors
    window.addEventListener('vite:preloadError', () => {
        try {
            const key = 'vite_preload_reloaded_at';
            const lastReload = Number(sessionStorage.getItem(key) || '0');
            if (Date.now() - lastReload < 15_000) return;
            sessionStorage.setItem(key, String(Date.now()));
        } catch {}
        window.location.reload();
    });
}

const root = document.getElementById('root');

if (import.meta.env.DEV && !(root instanceof HTMLElement)) {
    throw new Error(
        'Root element not found. Did you forget to add it to your index.html? Or maybe the id attribute got misspelled?',
    );
}

// Initialize auth listeners once before rendering (storage, BroadcastChannel, WS events)
authActions.initStore();

// Start branding resolution immediately (before render).
// The SSR-injected data is already parsed synchronously by getInitialTenant(),
// so this just starts the background sync if needed — no waterfall.
brandingActions.loadBranding();

// Mount the app with QueryClient and Router
render(
    () => {
        // Registro reactivo de Service Worker y detección de actualizaciones
        const {
            needRefresh: [needRefresh],
            offlineReady: [offlineReady],
            updateServiceWorker,
        } = useRegisterSW({
            onRegistered(r) {
                console.log('🚀 Service Worker registrado con éxito en Zelys:', r?.scope);
            },
            onRegisterError(error) {
                console.error('❌ Error al registrar el Service Worker:', error);
            },
        });

        // Reactive: fires whenever SW detects a new version (even after mount)
        createEffect(() => {
            if (needRefresh()) {
                // P1-9: Use fixed toastId to prevent infinite-duration toasts from stacking
                toast.info('Nueva versión de Zelys disponible', {
                    id: 'sw-update',
                    description: 'Se han realizado optimizaciones. Haz clic para actualizar.',
                    duration: Infinity,
                    action: {
                        label: 'Actualizar',
                        onClick: () => {
                            updateServiceWorker(true);
                        }
                    }
                });
            }
        });

        const EXCLUDED_PERSIST_KEY_PARTS = new Set(['sessions', 'audit-log', 'check-email', 'can-delete']);

        return (
            <PersistQueryClientProvider 
                client={queryClient} 
                persistOptions={{ 
                    persister,
                    buster: 'zelys-v2',
                    maxAge: 24 * 60 * 60 * 1000,
                    dehydrateOptions: {
                        shouldDehydrateQuery: (query) => {
                            if (query.state.status !== 'success') return false;
                            return !query.queryKey.some(
                                (part) => typeof part === 'string' && EXCLUDED_PERSIST_KEY_PARTS.has(part),
                            );
                        },
                        shouldDehydrateMutation: (mutation) => {
                            // Solo persistir mutaciones que tengan un mutationKey estructurado
                            return !!mutation.options.mutationKey;
                        },
                    },
                }}
                onSuccess={() => {
                    // Only refetch active queries after rehydration when paused offline mutations exist;
                    // otherwise rely on TanStack Query staleTime to avoid a full boot-time refetch storm.
                    if (!wasRecentlySynchronized()) {
                        const pausedCount = queryClient
                            .getMutationCache()
                            .getAll()
                            .filter((m) => m.state.isPaused).length;
                        if (pausedCount > 0) {
                            queryClient.resumePausedMutations().then(() => {
                                queryClient.invalidateQueries({ refetchType: 'active' });
                            });
                        }
                    }
                }}
            >
                <ThemeProvider>
                    <RouterApp />
                    <Toaster offset={6} position="top-center" richColors theme={useTheme().theme()} />
                </ThemeProvider>
            </PersistQueryClientProvider>
        );
    },
    root!
);