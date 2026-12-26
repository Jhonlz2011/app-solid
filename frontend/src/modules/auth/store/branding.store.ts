import { createStore } from "solid-js/store";
import { authApi } from "../api/auth.api";
import type { TenantBrandingType } from '@app/schema/dto';
import {
    BRANDING_CSS_VAR_KEYS,
    computeBrandingCssVars,
    isSafeAssetUrl,
    resolveSlugFromHost,
} from '@app/schema/utils';
import { getApiUrl } from '@shared/config/runtime-env';
import { ApiError } from '@shared/utils/api-errors';

export { isSafeAssetUrl };

// P1-8: AbortController for deduplicating concurrent branding API calls
let activeBrandingAbort: AbortController | null = null;
let isInitialLoad = true;

// Capture original Zelys favicons before any tenant mutation so applyBranding(null) restores them cleanly
const DEFAULT_FAVICON_FALLBACK = '/icons/logo-blank-192x192.png';
let originalFaviconHrefs: WeakMap<HTMLLinkElement, string> | null = null;

function captureDefaultFavicons(): void {
    if (typeof document === 'undefined' || originalFaviconHrefs !== null) return;
    originalFaviconHrefs = new WeakMap();
    const iconLinks = document.querySelectorAll<HTMLLinkElement>("link[rel*='icon'], link[rel='apple-touch-icon']");
    iconLinks.forEach((link) => {
        const href = link.getAttribute('href') || DEFAULT_FAVICON_FALLBACK;
        originalFaviconHrefs!.set(link, href);
    });
}

function restoreDefaultFavicons(): void {
    if (typeof document === 'undefined') return;
    const iconLinks = document.querySelectorAll<HTMLLinkElement>("link[rel*='icon'], link[rel='apple-touch-icon']");
    if (iconLinks.length === 0) return;
    iconLinks.forEach((link) => {
        const original = originalFaviconHrefs?.get(link);
        link.href = original && !original.startsWith('http') ? original : DEFAULT_FAVICON_FALLBACK;
    });
}

interface BrandingState {
    tenant: TenantBrandingType | null;
    loading: boolean;
    error: string | null;
    tenantUnavailable: boolean;
    unavailableSlug: string | null;
}

interface InitialTenantResult {
    tenant: TenantBrandingType | null;
    tenantUnavailable: boolean;
    unavailableSlug: string | null;
}

export const getSubdomain = (): string | null =>
    resolveSlugFromHost(window.location.hostname);

const getInitialTenantState = (): InitialTenantResult => {
    if (typeof window === 'undefined') {
        return { tenant: null, tenantUnavailable: false, unavailableSlug: null };
    }
    captureDefaultFavicons();

    const serverDataElement = document.getElementById("tenant-data");
    if (serverDataElement) {
        try {
            const parsed = JSON.parse(serverDataElement.textContent || "");
            if (parsed && parsed.invalid === true) {
                const invalidSlug = typeof parsed.slug === 'string' ? parsed.slug : getSubdomain();
                if (invalidSlug) {
                    localStorage.removeItem(`branding:${invalidSlug}`);
                }
                return { tenant: null, tenantUnavailable: true, unavailableSlug: invalidSlug ?? null };
            }
            return { tenant: parsed as TenantBrandingType, tenantUnavailable: false, unavailableSlug: null };
        } catch (e) {
            console.error("Error parsing server-injected tenant-data:", e);
        }
    }

    const slug = getSubdomain();
    if (!slug) return { tenant: null, tenantUnavailable: false, unavailableSlug: null };

    const cached = localStorage.getItem(`branding:${slug}`);
    if (cached) {
        try {
            return { tenant: JSON.parse(cached) as TenantBrandingType, tenantUnavailable: false, unavailableSlug: null };
        } catch {
            localStorage.removeItem(`branding:${slug}`);
            return { tenant: null, tenantUnavailable: false, unavailableSlug: null };
        }
    }
    return { tenant: null, tenantUnavailable: false, unavailableSlug: null };
};

const initial = getInitialTenantState();

const [state, setState] = createStore<BrandingState>({
    tenant: initial.tenant,
    loading: false,
    error: null,
    tenantUnavailable: initial.tenantUnavailable,
    unavailableSlug: initial.unavailableSlug,
});

function isNotFoundError(err: unknown): boolean {
    if (err instanceof ApiError) {
        return err.code === 'NOT_FOUND' || err.code === 'TENANT_NOT_FOUND';
    }
    const status = (err as { status?: number })?.status;
    return status === 404 || status === 410;
}

export const applyBranding = (tenant: TenantBrandingType | null) => {
    // Keep SolidJS reactive state updates OUTSIDE document.startViewTransition
    setState('tenant', tenant);
    if (tenant) {
        setState({ tenantUnavailable: false, unavailableSlug: null });
        if (tenant.slug && typeof localStorage !== 'undefined') {
            try {
                localStorage.setItem(`branding:${tenant.slug}`, JSON.stringify(tenant));
            } catch {}
        }
    }

    const updateDOM = () => {
        if (typeof document === 'undefined') return;
        captureDefaultFavicons();
        const root = document.documentElement;

        if (tenant) {
            const cssVars = computeBrandingCssVars(tenant.primaryColor, tenant.themeColor);
            for (const key of BRANDING_CSS_VAR_KEYS) {
                root.style.setProperty(key, cssVars[key]);
            }

            document.title = `${tenant.tradeName || tenant.businessName}`;
            if (isSafeAssetUrl(tenant.logoUrl)) {
                const iconLinks = document.querySelectorAll<HTMLLinkElement>("link[rel*='icon'], link[rel='apple-touch-icon']");
                if (iconLinks.length > 0) {
                    iconLinks.forEach((link) => {
                        link.href = tenant.logoUrl!;
                    });
                } else {
                    const favicon = document.createElement('link');
                    favicon.rel = 'shortcut icon';
                    favicon.href = tenant.logoUrl;
                    document.head.appendChild(favicon);
                }
            } else {
                restoreDefaultFavicons();
            }

            // Dynamic manifest updating via absolute backend endpoint (crossorigin)
            let link = document.querySelector('link[rel="manifest"]') as HTMLLinkElement | null;
            if (!link) {
                link = document.createElement('link');
                link.rel = 'manifest';
                document.head.appendChild(link);
            }
            link.setAttribute('crossorigin', 'use-credentials');
            const apiUrl = tenant.apiUrl || getApiUrl();
            link.href = `${apiUrl}/api/tenants/tenant-manifest?slug=${encodeURIComponent(tenant.slug)}`;
        } else {
            for (const key of BRANDING_CSS_VAR_KEYS) {
                root.style.removeProperty(key);
            }

            // Remove any pre-JS injected branding style tag if present
            document.getElementById('tenant-branding')?.remove();

            document.title = 'Zelys - Plataforma de Gestión';
            restoreDefaultFavicons();

            // Restore default manifest
            const link = document.querySelector('link[rel="manifest"]') as HTMLLinkElement | null;
            if (link) {
                link.removeAttribute('crossorigin');
                link.href = '/manifest.webmanifest';
            }
        }
    };

    // Smooth transition animations via native browser API (2026 standard) — DOM-only, abort-safe
    if (!isInitialLoad && typeof document !== 'undefined' && typeof (document as any).startViewTransition === 'function') {
        try {
            const transition = (document as any).startViewTransition(updateDOM);
            transition?.finished?.catch?.(() => {});
        } catch {
            updateDOM();
        }
    } else {
        isInitialLoad = false;
        updateDOM();
    }
};

export const brandingActions = {
    loadBranding: async () => {
        const slug = getSubdomain();
        if (!slug) {
            setState({ tenant: null, loading: false, error: null, tenantUnavailable: false, unavailableSlug: null });
            applyBranding(null);
            return;
        }

        // SSR explicitly signaled an inactive or non-existent tenant — purge stale cache & reset DOM
        if (state.tenantUnavailable && state.unavailableSlug === slug) {
            localStorage.removeItem(`branding:${slug}`);
            applyBranding(null);
            return;
        }

        const initialTenant = state.tenant;
        if (initialTenant && initialTenant.slug === slug) {
            localStorage.setItem(`branding:${slug}`, JSON.stringify(initialTenant));

            // Skip network sync if freshly SSR-injected; sync in background when hydrated from localStorage
            const wasSSRInjected = !!document.getElementById('tenant-data');
            if (!wasSSRInjected) {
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
                    if (isNotFoundError(err)) {
                        localStorage.removeItem(`branding:${slug}`);
                        setState({ tenantUnavailable: true, unavailableSlug: slug, error: 'Espacio no disponible' });
                        applyBranding(null);
                        return;
                    }
                    console.warn('Silent branding background sync failed:', err);
                } finally {
                    activeBrandingAbort = null;
                }
            }
            return;
        }

        // Standard load (primarily for dev or cold subdomain load without SSR injection)
        activeBrandingAbort?.abort();
        activeBrandingAbort = new AbortController();
        setState('loading', true);
        try {
            const tenantInfo = await authApi.getTenantInfo(slug, activeBrandingAbort.signal);
            setState({ tenant: tenantInfo, error: null, tenantUnavailable: false, unavailableSlug: null });
            localStorage.setItem(`branding:${slug}`, JSON.stringify(tenantInfo));
            applyBranding(tenantInfo);
        } catch (err: any) {
            if (err?.name === 'AbortError') return;
            if (isNotFoundError(err)) {
                localStorage.removeItem(`branding:${slug}`);
                setState({ tenant: null, error: null, tenantUnavailable: true, unavailableSlug: slug });
                applyBranding(null);
                return;
            }
            console.error('Error al resolver branding del tenant:', err);
            setState({ tenant: null, error: err.message || 'Error resolviendo branding' });
            applyBranding(null);
        } finally {
            activeBrandingAbort = null;
            setState('loading', false);
        }
    },

    /**
     * Load branding for a specific slug (post-login sync on global portal).
     */
    loadBrandingForSlug: async (slug: string) => {
        if (state.tenant?.slug === slug) return;

        let cachedTenant: TenantBrandingType | null = null;
        if (typeof localStorage !== 'undefined') {
            const cachedRaw = localStorage.getItem(`branding:${slug}`);
            if (cachedRaw) {
                try {
                    const parsed = JSON.parse(cachedRaw) as TenantBrandingType;
                    if (parsed && parsed.slug === slug) {
                        cachedTenant = parsed;
                        applyBranding(cachedTenant);
                    }
                } catch {
                    localStorage.removeItem(`branding:${slug}`);
                }
            }
        }

        activeBrandingAbort?.abort();
        activeBrandingAbort = new AbortController();
        try {
            const tenantInfo = await authApi.getTenantInfo(slug, activeBrandingAbort.signal);
            if (!cachedTenant || JSON.stringify(tenantInfo) !== JSON.stringify(cachedTenant)) {
                applyBranding(tenantInfo);
            }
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
        tenantUnavailable: () => state.tenantUnavailable,
        unavailableSlug: () => state.unavailableSlug,
    };
};
