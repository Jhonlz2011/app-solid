import { ParentComponent, Show } from 'solid-js';
import { Outlet } from '@tanstack/solid-router';
import { useBranding, isSafeAssetUrl } from '@modules/auth/store/branding.store';
import { buildTenantUrl } from '@app/schema/utils';
import AuthCard from '@modules/auth/components/AuthCard';
import Button from '@form/Button';

const AuthLayout: ParentComponent = () => {
    const branding = useBranding();
    const safeLoginBgUrl = () => {
        const raw = branding.tenant()?.loginBgUrl;
        return isSafeAssetUrl(raw) ? raw : null;
    };

    return (
        <div 
            class="relative min-h-screen flex items-center justify-center bg-bg overflow-x-hidden overflow-y-auto transition-all duration-300"
            style={safeLoginBgUrl() ? { 
                "background-image": `url("${safeLoginBgUrl()}")`,
                "background-size": "cover",
                "background-position": "center"
            } : undefined}
        >
            {/* Gradient overlay for background images */}
            <Show when={safeLoginBgUrl()}>
                <div 
                    class="absolute inset-0 pointer-events-none z-0"
                    style={{
                        "background": "radial-gradient(ellipse at center, rgba(0,0,0,0.35) 0%, rgba(0,0,0,0.65) 100%)"
                    }}
                />
            </Show>

            {/* Decorative background when no loginBgUrl */}
            <Show when={!safeLoginBgUrl()}>
                <div class="absolute inset-0 pointer-events-none z-0 overflow-hidden">
                    {/* Subtle radial tint from primary color */}
                    <div 
                        class="absolute inset-0 opacity-[0.04]"
                        style={{
                            "background": "radial-gradient(ellipse 80% 50% at 50% 40%, var(--primary, #1f86c2), transparent)"
                        }}
                    />
                    {/* Decorative orb — top right */}
                    <div 
                        class="absolute -top-32 -right-32 w-96 h-96 rounded-full opacity-[0.045] blur-3xl"
                        style={{ "background": "var(--primary, #1f86c2)" }}
                    />
                    {/* Decorative orb — bottom left */}
                    <div 
                        class="absolute -bottom-24 -left-24 w-80 h-80 rounded-full opacity-[0.03] blur-3xl"
                        style={{ "background": "var(--primary, #1f86c2)" }}
                    />
                </div>
            </Show>

            {/* Main content — expands smoothly for medium registration forms or wide plan grids */}
            <div class="w-full max-w-xl has-[[data-medium-step]]:max-w-2xl has-[[data-wide-step]]:max-w-5xl px-4 sm:px-8 py-8 relative z-10 transition-[max-width] duration-300 ease-out">
                <Show
                    when={!branding.tenantUnavailable()}
                    fallback={
                        <AuthCard>
                            <div class="flex flex-col items-center text-center gap-4 py-3">
                                <div class="size-14 rounded-2xl overflow-hidden ring-1 ring-border/50 bg-primary/5 flex items-center justify-center p-2.5">
                                    <img
                                        src="/icons/logo-blank-192x192.png"
                                        alt="Zelys"
                                        class="size-full object-contain"
                                    />
                                </div>
                                <div class="space-y-1.5">
                                    <h1 class="text-xl font-bold text-heading tracking-tight">
                                        Espacio no disponible
                                    </h1>
                                    <p class="text-xs sm:text-sm text-muted leading-relaxed">
                                        El espacio de trabajo{' '}
                                        <Show when={branding.unavailableSlug()}>
                                            <strong class="text-heading">{branding.unavailableSlug()}.zelys.app</strong>{' '}
                                        </Show>
                                        no existe o se encuentra temporalmente suspendido.
                                    </p>
                                </div>
                                <Button
                                    fullWidth
                                    radius="xl"
                                    onClick={() => {
                                        window.location.href = buildTenantUrl('', '/login');
                                    }}
                                >
                                    Ir al portal principal de Zelys
                                </Button>
                            </div>
                        </AuthCard>
                    }
                >
                    <Outlet />
                </Show>
            </div>

            {/* Subtle platform branding */}
            <div class="absolute bottom-3 left-0 right-0 z-10 flex justify-center pointer-events-none">
                <span class="text-[11px] text-muted/45 tracking-wide select-none pointer-events-auto">
                    Powered by{' '}
                    <a 
                        href="https://zelys.app" 
                        target="_blank" 
                        rel="noopener noreferrer"
                        class="hover:text-muted/50 transition-colors duration-200"
                    >
                        zelys.app
                    </a>
                </span>
            </div>
        </div>
    );
};

export default AuthLayout;
