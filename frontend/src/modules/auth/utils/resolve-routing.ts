import { authClient } from '@shared/lib/auth-client';
import { authApi } from '../api/auth.api';
import type { DiscoverTenantItemType } from '@app/schema/dto';
import { redirect } from '@tanstack/solid-router';
import { toRealPath } from '@shared/utils/route-alias';
import { redirectSafely, navigateSafely } from '@shared/utils/navigation';

// ============================================================================
// Organization → Tenant Mapper (M-01: single typed implementation)
// ============================================================================

export interface BetterAuthOrg {
    id: string;
    name: string;
    slug: string | null;
    logo?: string | null;
}

/**
 * Maps a Better Auth organization to the DiscoverTenantItemType used by the UI.
 * Single source of truth — replaces 5 duplicated `(o: any) => ({ ... })` blocks.
 */
export function mapOrgToTenant(org: BetterAuthOrg): DiscoverTenantItemType {
    return {
        organizationId: org.id,
        slug: org.slug || '',
        businessName: org.name,
        tradeName: org.name,
        logoUrl: org.logo || null,
    };
}

/**
 * Safely merges a validated internal target path (including its query params and hash)
 * into a tenant handoff redirect URL while preserving the `?handoff=<ticket>` parameter.
 */
export function buildHandoffTargetUrl(handoffRedirectUrl: string, targetPath: string): string {
    const normalizedPath = targetPath.startsWith('/') ? targetPath : `/${targetPath}`;
    try {
        const handoffUrl = new URL(handoffRedirectUrl);
        const ticket = handoffUrl.searchParams.get('handoff');
        const targetUrl = new URL(normalizedPath, 'http://dummy.local');
        if (targetUrl.origin !== 'http://dummy.local') {
            return handoffRedirectUrl;
        }

        handoffUrl.pathname = targetUrl.pathname;
        handoffUrl.search = '';
        targetUrl.searchParams.forEach((value, key) => {
            if (key !== 'handoff') {
                handoffUrl.searchParams.append(key, value);
            }
        });
        if (ticket) {
            handoffUrl.searchParams.set('handoff', ticket);
        }
        handoffUrl.hash = targetUrl.hash;
        return handoffUrl.toString();
    } catch {
        return handoffRedirectUrl;
    }
}

async function redirectToTenantWithHandoff(slug: string, path: string): Promise<void> {
    const orgs = await fetchUserOrganizations();
    const organization = orgs.find(org => org.slug === slug);
    if (!organization) throw new Error('No tienes acceso a la empresa solicitada');
    const handoff = await authApi.requestTenantHandoff(organization.id, slug);
    window.location.href = buildHandoffTargetUrl(handoff.redirectUrl, path);
}

// ============================================================================
// Fetch Organizations (H-06: centralized, deduplicated)
// ============================================================================

let cachedOrgs: BetterAuthOrg[] | null = null;
let cacheTimestamp = 0;
let fetchPromise: Promise<BetterAuthOrg[]> | null = null;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Fetches user organizations from Better Auth with in-memory caching
 * AND in-flight request deduplication.
 *
 * Multiple concurrent callers (auth.routes.tsx, router.tsx, SidebarHeader)
 * share the same HTTP request instead of firing N separate ones.
 *
 * @param forceRefresh - Bypass cache and re-fetch from server
 */
export async function fetchUserOrganizations(forceRefresh = false): Promise<BetterAuthOrg[]> {
    const now = Date.now();

    // Return from cache if valid and not forced
    if (!forceRefresh && cachedOrgs && (now - cacheTimestamp) < CACHE_TTL_MS) {
        return cachedOrgs;
    }

    // In-flight dedup: if a request is already in progress, piggyback on it
    if (fetchPromise && !forceRefresh) {
        return fetchPromise;
    }

    fetchPromise = (async () => {
        try {
            const res = await authClient.organization.list();
            cachedOrgs = (res?.data || []) as BetterAuthOrg[];
            cacheTimestamp = Date.now();
            return cachedOrgs;
        } catch (err) {
            console.error('[Auth] Failed to fetch organizations:', err);
            return cachedOrgs || [];
        } finally {
            fetchPromise = null;
        }
    })();

    return fetchPromise;
}

/**
 * Primes the in-memory organization cache from an already-completed organization.list()
 * call (e.g. hydrateAuthenticatedSession) so immediate post-login routing skips a second request.
 */
export function primeOrgCache(orgs: BetterAuthOrg[]): void {
    cachedOrgs = orgs;
    cacheTimestamp = Date.now();
}

/**
 * Invalidate the cached org list (e.g. after creating a new org or switching).
 */
export function invalidateOrgCache(): void {
    cachedOrgs = null;
    cacheTimestamp = 0;
}

/**
 * Safely extracts and validates a redirect path, always normalizing to the canonical route.
 * Prevents open redirects, infinite auth loops, and invalid destinations.
 * Defaults to '/dashboard' if the candidate path is missing or unsafe.
 */
export function getSafeRedirectPath(
    candidate?: string | Record<string, unknown> | (() => Record<string, unknown>) | null
): string {
    let raw: string | null = null;

    if (typeof candidate === 'function') {
        try {
            const res = candidate();
            if (res && typeof res === 'object' && 'redirect' in res && typeof (res as Record<string, unknown>).redirect === 'string') {
                raw = (res as Record<string, unknown>).redirect as string;
            }
        } catch {}
    } else if (typeof candidate === 'string') {
        raw = candidate;
    } else if (candidate && typeof candidate === 'object') {
        const fromObj = (candidate as Record<string, unknown>).redirect;
        if (typeof fromObj === 'string') raw = fromObj;
    }

    if (!raw && typeof window !== 'undefined') {
        raw = new URLSearchParams(window.location.search).get('redirect');
    }

    if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) {
        return '/dashboard';
    }

    try {
        const url = new URL(raw, 'http://dummy.local');
        // Strict same-origin guard against protocol-relative or backslash open redirects (e.g. /\evil.com)
        if (url.origin !== 'http://dummy.local') {
            return '/dashboard';
        }
        const pathOnly = url.pathname;
        const unsafePrefixes = [
            '/login',
            '/register',
            '/verify-email',
            '/accept-invitation',
            '/forgot-password',
            '/reset-password',
            '/create-company',
        ];
        if (!pathOnly || pathOnly === '/' || unsafePrefixes.some(prefix => pathOnly.startsWith(prefix))) {
            return '/dashboard';
        }

        // Always resolve to the canonical route (e.g. /clientes or /pacientes -> /clients)
        const canonical = toRealPath(pathOnly);
        return `${canonical}${url.search}${url.hash}`;
    } catch {
        return '/dashboard';
    }
}

/**
 * Executes a routing decision within a TanStack Router beforeLoad guard.
 * Handles cross-tenant URL transitions, org switching, and route redirects in a single place.
 */
export async function executeAuthGuard(
    decision: RoutingDecision,
    options: {
        targetPath: string;
        currentPathname: string;
        isAuthPage?: boolean;
        switchOrg: (orgId: string) => Promise<any>;
    }
): Promise<void> {
    switch (decision.action) {
        case 'onboard':
            if (options.currentPathname.includes('/register')) return;
            throw redirect({ to: '/register' });

        case 'show-selector':
        case 'no-access':
            if (options.isAuthPage) return; // Allow /login to render tenant selector
            throw redirect({ to: '/login' });

        case 'redirect-tenant':
            await redirectToTenantWithHandoff(decision.slug, decision.path);
            return;

        case 'stay':
            if (decision.organizationId) {
                await options.switchOrg(decision.organizationId);
            }
            if (options.isAuthPage) {
                if (options.currentPathname.includes('/register')) return;
                throw redirectSafely(options.targetPath);
            }
            return;
    }
}

/**
 * Executes post-auth navigation from a UI handler (e.g. Login form onSubmit).
 * Returns true if navigation occurred, or false if tenant selector should remain visible in the UI.
 */
export async function executeAuthNavigation(
    decision: RoutingDecision,
    options: {
        safePath: string;
        switchOrg: (orgId: string) => Promise<any>;
    }
): Promise<boolean> {
    switch (decision.action) {
        case 'redirect-tenant':
            await redirectToTenantWithHandoff(decision.slug, decision.path);
            return true;

        case 'onboard':
            await navigateSafely('/register', { replace: true });
            return true;

        case 'stay':
            if (decision.organizationId) {
                await options.switchOrg(decision.organizationId);
            }
            await navigateSafely(options.safePath, { replace: true });
            return true;

        case 'show-selector':
        case 'no-access':
            return false;
    }
}


// ============================================================================
// Post-Auth Routing Decision (H-05: single implementation)
// ============================================================================

export type RoutingDecision =
    | { action: 'show-selector'; tenants: DiscoverTenantItemType[] }
    | { action: 'redirect-tenant'; slug: string; path: string }
    | { action: 'onboard' }
    | { action: 'stay'; organizationId?: string }
    | { action: 'no-access'; currentSlug: string; tenants: DiscoverTenantItemType[] };

/**
 * Determines what should happen after a user is authenticated.
 * Single source of truth for post-auth routing — replaces 3 duplicated
 * `handleAuthenticatedRouting` / `enforceTenantHost` implementations.
 *
 * Rules:
 * - On a tenant subdomain (acme.zelys.app): ONLY allow access if user belongs to that tenant.
 *   Never show the org selector — either grant access or deny with 'no-access'.
 * - On the global portal (in.zelys.app, localhost): Show selector if >1 org, fast-path if 1 org.
 *
 * @param user - The authenticated user profile (from getMe or auth store)
 * @param isGlobalPortal - Whether the current host is the global portal (in.zelys.app, localhost, etc.)
 * @param currentSlug - The current subdomain slug (null if global portal)
 * @param targetPath - Where the user intended to go (default: /dashboard)
 */
export async function resolvePostAuthRouting(
    user: { companySlug?: string | null } | null,
    isGlobalPortal: boolean,
    currentSlug: string | null,
    targetPath = '/dashboard',
    currentPathname?: string,
): Promise<RoutingDecision> {
    // Special path: creating a new company is allowed for any authenticated user
    // on either the global portal (in.zelys.app) or a tenant subdomain.
    const activePath = currentPathname || targetPath;
    if (
        activePath === '/create-company' ||
        activePath.startsWith('/create-company') ||
        targetPath === '/create-company' ||
        targetPath.startsWith('/create-company')
    ) {
        return { action: 'stay' };
    }

    const orgs = await fetchUserOrganizations();

    // ══════════════════════════════════════════════════════════════════════
    // TENANT SUBDOMAIN (e.g. dev.zelys.app) — strict membership enforcement
    // ══════════════════════════════════════════════════════════════════════
    if (!isGlobalPortal && currentSlug) {
        const matchingOrg = orgs.find(o => o.slug === currentSlug);
        if (matchingOrg) {
            // User belongs to this tenant — stay; only switch if active org is not already this tenant
            const needsSwitch = user?.companySlug !== currentSlug;
            return {
                action: 'stay',
                organizationId: needsSwitch ? matchingOrg.id : undefined,
            };
        }

        // Case: User belongs to other tenant(s) (none matches current subdomain) → show denial & selector
        if (orgs.length > 0) {
            return {
                action: 'no-access',
                currentSlug,
                tenants: orgs.map(mapOrgToTenant),
            };
        }

        // Case: User has no organizations or does not belong to this tenant → access denied (never onboard on a tenant domain)
        return {
            action: 'no-access',
            currentSlug,
            tenants: [],
        };
    }

    // ══════════════════════════════════════════════════════════════════════
    // GLOBAL PORTAL (in.zelys.app, localhost) — show selector, fast-path or onboarding
    // ══════════════════════════════════════════════════════════════════════

    // Case 0: No organizations on global portal → onboarding required
    if (orgs.length === 0) {
        return { action: 'onboard' };
    }

    // Case 2: Multiple orgs → show selector
    if (isGlobalPortal && orgs.length > 1) {
        return { action: 'show-selector', tenants: orgs.map(mapOrgToTenant) };
    }

    // Case 3: Exactly 1 org → fast-path redirect
    if (isGlobalPortal && orgs.length === 1 && orgs[0].slug) {
        return { action: 'redirect-tenant', slug: orgs[0].slug, path: targetPath };
    }

    // Default: stay on current page
    return { action: 'stay' };
}

// ============================================================================
// Activate New Tenant & Redirect (A-03: centralized, replaces 3 duplicates)
// ============================================================================

/**
 * Centralizes the post-company-creation flow:
 * 1. Invalidates and re-fetches org cache
 * 2. Finds the matching org by slug
 * 3. Sets it active in Better Auth
 * 4. Initializes session
 * 5. Redirects to the tenant subdomain (or navigates locally)
 *
 * @returns true if navigation was handled locally (non-global portal)
 */
export async function activateNewTenantAndRedirect(
    slug: string,
    targetPath = '/dashboard',
): Promise<boolean> {
    const { isGlobalPortalHost, resolveSlugFromHost } = await import('@app/schema/utils');

    invalidateOrgCache();
    const orgs = await fetchUserOrganizations(true);
    const matchingOrg = orgs.find(o => o.slug === slug);

    if (!matchingOrg) throw new Error('La empresa recién creada no está disponible para tu usuario');

    const { actions } = await import('@modules/auth/store/auth.store');
    await actions.initSession();

    const hostname = window.location.hostname.toLowerCase();
    const isRawIpHost = hostname === '127.0.0.1'
        || /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(hostname);
    const isGlobal = isGlobalPortalHost(hostname);
    const currentSlug = resolveSlugFromHost(hostname);

    // Redirect via authenticated tenant handoff when on global portal (in.zelys.app / localhost)
    // OR when creating a new company from a different tenant subdomain (e.g. empresa1 -> empresa2)
    if (slug && !isRawIpHost && (isGlobal || currentSlug !== slug)) {
        const handoff = await authApi.requestTenantHandoff(matchingOrg.id, slug);
        window.location.href = buildHandoffTargetUrl(handoff.redirectUrl, targetPath);
        return false; // navigation via full redirect
    }

    await authClient.organization.setActive({ organizationId: matchingOrg.id });

    return true; // caller should navigate locally
}
