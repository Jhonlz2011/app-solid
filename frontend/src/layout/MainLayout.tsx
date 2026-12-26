import { Component, Show, For, createEffect, onCleanup } from 'solid-js';
import { Outlet } from '@tanstack/solid-router';
import { Sidebar } from '@layout/components/sidebar/Sidebar';
import MobileHeader from './components/MobileHeader';
import { Skeleton } from '@display/Skeleton';
import { useOnlineStatus } from '@shared/hooks/useOnlineStatus';
import { OfflineBanner } from '@/shared/ui/display/OfflineBanner';
import { toast } from 'solid-sonner';
import { isUsableSubscriptionStatus } from '@app/schema/backend';
import { useAuth } from '@modules/auth/store/auth.store';
import { connect as connectSSE, disconnect as disconnectSSE } from '@shared/store/sse.store';
import { GlobalSearchPalette } from './components/search/GlobalSearchPalette';
import { SubscriptionBanner, SubscriptionBlockedView } from './components/SubscriptionStatusGate';
import { ForcePasswordChangeGate } from './components/ForcePasswordChangeGate';

export const LayoutSkeleton: Component = () => {
    return (
        <div class="flex h-dvh bg-background overflow-hidden relative">
            {/* Sidebar Skeleton */}
            <div class="w-64 h-full hidden sm:flex flex-col border-r border-border bg-surface shrink-0">
               
               {/* Header: App Logo + Toggles (Matches SidebarHeader) */}
               <div class="flex items-center justify-between h-20 px-4 sm:pl-5 sm:pr-4 border-b border-border shrink-0">
                   <div class="flex items-center min-w-0">
                       <Skeleton class="size-10 rounded-xl shrink-0" />
                       <div class="flex flex-col justify-center ml-3 space-y-1.5">
                           <Skeleton class="h-5 w-16 rounded" />
                           <Skeleton class="h-3 w-20 rounded" />
                       </div>
                   </div>
                   <div class="flex items-center gap-2 shrink-0">
                       <Skeleton class="size-6 rounded-lg opacity-80" />
                       <Skeleton class="size-6 rounded-lg opacity-80" />
                   </div>
               </div>

               {/* Navigation Links (Matches SidebarNav + SidebarNavItem) */}
               <div class="flex-1 flex flex-col gap-1 px-3 py-4 overflow-hidden">
                   {/* Selected Link */}
                   <div class="w-full flex items-center gap-3 h-11 px-4 rounded-xl relative">
                       <Skeleton class="size-5 rounded shrink-0 opacity-100" />
                       <Skeleton class="h-4 w-32 rounded opacity-100" />
                   </div>
                   
                   {/* Normal Links */}
                    <For each={Array(8).fill(null)}>
                        {() => (
                            <div class="w-full flex items-center gap-3 h-11 px-4 rounded-xl relative">
                                <Skeleton class="size-5 rounded shrink-0 opacity-60" />
                                <Skeleton class="h-4 w-28 rounded opacity-60" />
                                <Skeleton class="size-3 w-3 rounded shrink-0 ml-auto opacity-40 xl:mr-2" />
                            </div>
                        )}
                    </For>
               </div>

               {/* Footer: User Profile (Matches SidebarFooter) */}
               <div class="flex items-center justify-between h-20 px-4 sm:pl-5 sm:pr-4 border-t border-border shrink-0">
                   <div class="flex items-center flex-1 min-w-0">
                       <Skeleton class="size-10 rounded-xl shrink-0" />
                       <div class="flex-1 min-w-0 ml-3 space-y-1.5">
                           <Skeleton class="h-4 w-24 rounded" />
                           <Skeleton class="h-3 w-20 rounded" />
                       </div>
                   </div>
                   <Skeleton class="size-8 rounded-xl shrink-0 opacity-60" />
               </div>
            </div>
            
            {/* Main Content Area */}
            <main class="flex-1 relative min-w-0 bg-bg pt-14 sm:pt-0" />
        </div>
    );
};

const MainLayout: Component = () => {
    const isOnline = useOnlineStatus();
    const auth = useAuth();
    const requiresPasswordChange = () => auth.mustChangePassword();
    const isBillingBlocked = () => !isUsableSubscriptionStatus(auth.planStatus());
    const isGateActive = () => requiresPasswordChange() || isBillingBlocked();

    // Sincronizar el EventSource de Server-Sent Events con el estado de conexión
    createEffect(() => {
        if (isOnline()) {
            console.log('🔌 MainLayout: Conexión online detectada. Conectando SSE...');
            connectSSE();
        } else {
            console.log('🔌 MainLayout: Modo offline detectado. Cerrando SSE...');
            disconnectSSE();
        }
    });

    // Asegurar cierre limpio de SSE al desmontar MainLayout (ej. logout hacia /login)
    onCleanup(() => {
        disconnectSSE();
    });

    // Notificaciones reactivas cuando la conexión cambia de estado
    createEffect((prev) => {
        const current = isOnline();
        if (prev !== undefined && current !== prev) {
            if (current) {
                toast.success('Conexión restablecida', {
                    description: 'Se ha recuperado el acceso a internet. Sincronizando datos con el servidor...',
                    duration: 4000,
                });
            } else {
                toast.error('Sin conexión a internet', {
                    description: 'Se ha cambiado modo local. Puedes seguir usando la app.',
                    duration: 5000,
                });
            }
        }
        return current;
    }, isOnline());

    return (
        <div class="flex h-dvh bg-bg overflow-hidden relative">
            <Show when={!isGateActive()}>
                <MobileHeader />
                <Sidebar />
                <GlobalSearchPalette />
            </Show>

            <main class="flex-1 relative min-w-0 bg-bg overflow-hidden">
                <div class={`flex flex-col h-full ${isGateActive() ? '' : 'pt-14 sm:pt-0'} overflow-hidden relative min-h-0`}>
                    <Show when={!isOnline()}>
                        <OfflineBanner />
                    </Show>
                    <SubscriptionBanner />
                    <div class="flex-1 min-h-0 relative">
                        <Show when={!requiresPasswordChange()} fallback={<ForcePasswordChangeGate />}>
                            <Show when={!isBillingBlocked()} fallback={<SubscriptionBlockedView />}>
                                <Outlet />
                            </Show>
                        </Show>
                    </div>
                </div>
            </main>
        </div>
    );
};

export default MainLayout;