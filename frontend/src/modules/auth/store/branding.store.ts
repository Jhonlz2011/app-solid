import { createStore } from "solid-js/store";
import { authApi } from "../api/auth.api";
import type { TenantBrandingType } from '@app/schema/dto';
import { getContrastColor, isHexColor } from '@app/schema/utils/color';
import { THEME_PRESETS, BRANDING_DEFAULTS, resolveSlugFromHost } from '@app/schema/utils';
import { getApiUrl } from '@shared/config/runtime-env';

/** Validates an asset URL (logoUrl / loginBgUrl) to block javascript:, data:, and CSS url() breakouts. */
export function isSafeAssetUrl(url: string | null | undefined): url is string {
    if (!url || typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed || /["'()\s<>\\]/.test(trimmed)) return false;
    return trimmed.startsWith('https://') || (trimmed.startsWith('/') && !trimmed.startsWith('//'));
}

// P1-8: AbortController for deduplicating concurrent branding API calls
let activeBrandingAbort: AbortController | null = null;
let isInitialLoad = true;


interface BrandingState {
    tenant: TenantBrandingType | null;
    loading: boolean;
    error: string | null;
}

export const getSubdomain = (): string | null =>
    resolveSlugFromHost(window.location.hostname);

const getInitialTenant = (): TenantBrandingType | null => {
    if (typeof window === 'undefined') return null;
    const serverDataElement = document.getElementById("tenant-data");
    if (serverDataElement) {
        try {
            return JSON.parse(serverDataElement.textContent || "");
        } catch (e) {
            console.error("Error parsing server-injected tenant-data:", e);
        }
    }
    const slug = getSubdomain();
    if (!slug) return null;
    const cached = localStorage.getItem(`branding:${slug}`);
    if (cached) {
        try {
            return JSON.parse(cached);
        } catch {
            return null;
        }
    }
    return null;
};

const [state, setState] = createStore<BrandingState>({
    tenant: getInitialTenant(),
    loading: false,
    error: null,
});

export const applyBranding = (tenant: TenantBrandingType | null) => {
    const updateDOM = () => {
        setState('tenant', tenant);
        const root = document.documentElement;
        if (tenant) {
            const safePrimary = isHexColor(tenant.primaryColor) ? tenant.primaryColor : BRANDING_DEFAULTS.primaryColor;
            const safeTheme = isHexColor(tenant.themeColor) ? tenant.themeColor : BRANDING_DEFAULTS.themeColor;

            root.style.setProperty('--primary', safePrimary);
            root.style.setProperty('--on-primary', getContrastColor(safePrimary));
            root.style.setProperty('--secondary', safeTheme);
            root.style.setProperty('--on-secondary', getContrastColor(safeTheme));

            // Apply background theme variables based on secondary color
            const theme = THEME_PRESETS[safeTheme] || THEME_PRESETS['#64748b'];
            root.style.setProperty('--bg-light-val', theme.bgLight);
            root.style.setProperty('--bg-dark-val', theme.bgDark);
            root.style.setProperty('--surface-light-val', theme.surfaceLight);
            root.style.setProperty('--surface-dark-val', theme.surfaceDark);
            root.style.setProperty('--card-light-val', theme.cardLight);
            root.style.setProperty('--card-dark-val', theme.cardDark);
            root.style.setProperty('--card-alt-light-val', theme.cardAltLight);
            root.style.setProperty('--card-alt-dark-val', theme.cardAltDark);
            root.style.setProperty('--border-light-val', theme.borderLight);
            root.style.setProperty('--border-dark-val', theme.borderDark);
            
            document.title = `${tenant.tradeName || tenant.businessName}`;
            if (isSafeAssetUrl(tenant.logoUrl)) {
                const iconLinks = document.querySelectorAll("link[rel*='icon'], link[rel='apple-touch-icon']");
                if (iconLinks.length > 0) {
                    iconLinks.forEach(link => {
                        (link as HTMLLinkElement).href = tenant.logoUrl!;
                    });
                } else {
                    const favicon = document.createElement('link');
                    favicon.rel = 'shortcut icon';
                    favicon.href = tenant.logoUrl;
                    document.head.appendChild(favicon);
                }
            }
            
            // Dynamic manifest updating via absolute backend endpoint (crossorigin)
            let link = document.querySelector('link[rel="manifest"]') as HTMLLinkElement;
            if (!link) {
                link = document.createElement('link');
                link.rel = 'manifest';
                document.head.appendChild(link);
            }
            link.setAttribute('crossorigin', 'use-credentials');
            const apiUrl = tenant.apiUrl || getApiUrl();
            link.href = `${apiUrl}/api/tenants/tenant-manifest?slug=${tenant.slug}`;
            
        } else {
            root.style.removeProperty('--primary');
            root.style.removeProperty('--on-primary');
            root.style.removeProperty('--secondary');
            root.style.removeProperty('--on-secondary');

            // Remove background theme variables
            root.style.removeProperty('--bg-light-val');
            root.style.removeProperty('--bg-dark-val');
            root.style.removeProperty('--surface-light-val');
            root.style.removeProperty('--surface-dark-val');
            root.style.removeProperty('--card-light-val');
            root.style.removeProperty('--card-dark-val');
            root.style.removeProperty('--card-alt-light-val');
            root.style.removeProperty('--card-alt-dark-val');
            root.style.removeProperty('--border-light-val');
            root.style.removeProperty('--border-dark-val');

            document.title = 'Zelys - Plataforma de Gestión';
            
            // Restore default manifest
            let link = document.querySelector('link[rel="manifest"]') as HTMLLinkElement;
            if (link) {
                link.removeAttribute('crossorigin');
                link.href = '/manifest.webmanifest'; // Default build PWA manifest path
            }
        }
    };

    // Smooth transition animations via native browser API (2026 standard) — only on subsequent dynamic updates
    if (!isInitialLoad && typeof document !== 'undefined' && 'startViewTransition' in document) {
        (document as any).startViewTransition(updateDOM);
    } else {
        isInitialLoad = false;
        updateDOM();
    }
};

export const brandingActions = {
    loadBranding: async () => {
        const slug = getSubdomain();
        if (!slug) {
            setState({ tenant: null, loading: false });
            applyBranding(null);
            return;
        }

        // If pre-hydrated from the server, save/sync silently in the background
        const initialTenant = state.tenant;
        if (initialTenant && initialTenant.slug === slug) {
            localStorage.setItem(`branding:${slug}`, JSON.stringify(initialTenant));
            
            // Skip sync if data was SSR-injected (always fresh from the DB, max 2 min TTL).
            // Only do background sync if data came from localStorage cache (stale from a previous session).
            const wasSSRInjected = !!document.getElementById('tenant-data');
            if (!wasSSRInjected) {
                // P1-8: Cancel any in-flight branding request before starting a new one
                activeBrandingAbort?.abort();
                activeBrandingAbort = new AbortController();
                try {
                    const tenantInfo = await authApi.getTenantInfo(slug, activeBrandingAbort.signal);
                    localStorage.setItem(`branding:${slug}`, JSON.stringify(tenantInfo));
                    if (JSON.stringify(tenantInfo) !== JSON.stringify(initialTenant)) {
                        applyBranding(tenantInfo);
                    }
                } catch (err) {
                    if ((err as Error)?.name === 'AbortError') return;
                    console.warn('Silent branding background sync failed:', err);
                } finally {
                    activeBrandingAbort = null;
                }
            }
            return;
        }

        // Fallback standard load (primarily for development environment)
        // P1-8: Cancel any in-flight branding request
        activeBrandingAbort?.abort();
        activeBrandingAbort = new AbortController();
        setState('loading', true);
        try {
            const tenantInfo = await authApi.getTenantInfo(slug, activeBrandingAbort.signal);
            setState({ tenant: tenantInfo, error: null });
            localStorage.setItem(`branding:${slug}`, JSON.stringify(tenantInfo));
            applyBranding(tenantInfo);
        } catch (err: any) {
            if (err?.name === 'AbortError') return;
            console.error('Error al resolver branding del tenant:', err);
            setState({ tenant: null, error: err.message || 'Error resolviendo branding' });
            applyBranding(null);
        } finally {
            activeBrandingAbort = null;
            setState('loading', false);
        }
    },

    /**
     * Load branding for a specific slug (post-login sync).
     * Used when a user logs in via zelys.app (no subdomain) and we know their
     * companySlug from getMe(). Allows the sidebar to show the tenant's logo.
     */
    loadBrandingForSlug: async (slug: string) => {
        // Skip if already loaded for this slug
        if (state.tenant?.slug === slug) return;

        // P1-8: Cancel any in-flight branding request to prevent race condition
        activeBrandingAbort?.abort();
        activeBrandingAbort = new AbortController();
        try {
            const tenantInfo = await authApi.getTenantInfo(slug, activeBrandingAbort.signal);
            setState({ tenant: tenantInfo, error: null });
            localStorage.setItem(`branding:${slug}`, JSON.stringify(tenantInfo));
            applyBranding(tenantInfo);
        } catch (err: any) {
            if (err?.name === 'AbortError') return;
            console.warn('Branding sync for slug failed:', err);
        } finally {
            activeBrandingAbort = null;
        }
    }
};

export const useBranding = () => {
    return {
        tenant: () => state.tenant,
        isLoading: () => state.loading,
        error: () => state.error,
    };
};